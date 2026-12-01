import { db } from "@/lib/db";

/**
 * SQLite-backed persistence for the panel's telemetry + lifecycle timeline.
 *
 * The live ring buffer (globalThis, 90 points) keeps the sparkline responsive;
 * this store adds durable history across dev-server restarts so the panel can
 * render 1h/6h/24h trends.
 *
 * Writes are rate-limited (the status poller hits /api/dsh/system every 5s,
 * but one row every ~20s is plenty for trend charts) and samples older than
 * RETENTION_MS are purged lazily to keep the DB tiny.
 */

export const METRIC_WRITE_INTERVAL_MS = 20_000;
export const METRIC_RETENTION_MS = 48 * 3600 * 1000;
const PURGE_EVERY_MS = 10 * 60 * 1000;

export interface MetricSampleInput {
  cpu: number; // 0..1
  mem: number; // 0..1
  disk: number; // 0..1 (0 when unavailable)
  load1: number;
  dshRss: number; // bytes
  dshRunning: boolean;
  panelRss?: number; // bytes; panel's own process RSS
}

const g = globalThis as unknown as {
  __metricsLastWrite?: number;
  __metricsLastPurge?: number;
};

/** Fire-and-forget persist of one sample (rate-limited; never throws). */
export function recordMetricSample(sample: MetricSampleInput): void {
  const now = Date.now();
  if (g.__metricsLastWrite && now - g.__metricsLastWrite < METRIC_WRITE_INTERVAL_MS) return;
  g.__metricsLastWrite = now;

  void (async () => {
    try {
      await db.metricSample.create({
        data: {
          cpu: sample.cpu,
          mem: sample.mem,
          disk: sample.disk,
          load1: sample.load1,
          dshRss: BigInt(Math.max(0, Math.round(sample.dshRss))),
          dshRunning: sample.dshRunning,
          panelRss: sample.panelRss != null ? BigInt(Math.max(0, Math.round(sample.panelRss))) : null,
          ts: new Date(now),
        },
      });
    } catch {
      /* telemetry must never break the API */
    }
    // Lazy retention purge
    if (!g.__metricsLastPurge || now - g.__metricsLastPurge > PURGE_EVERY_MS) {
      g.__metricsLastPurge = now;
      try {
        await db.metricSample.deleteMany({ where: { ts: { lt: new Date(now - METRIC_RETENTION_MS) } } });
        await db.lifecycleEvent.deleteMany({ where: { ts: { lt: new Date(now - 14 * 24 * 3600 * 1000) } } });
      } catch {
        /* ignore */
      }
    }
  })();
}

export interface HistoryBucket {
  t: number;
  cpu: number;
  mem: number;
  disk: number;
  rssMb: number;
  panelMb: number;
}

/**
 * Downsample persisted samples into `bucketCount` time buckets covering
 * `[now - rangeMs, now]`. Empty buckets interpolate the previous value so the
 * sparkline stays continuous; leading empty buckets are dropped.
 */
export async function queryMetricHistory(rangeMs: number, bucketCount = 120): Promise<HistoryBucket[]> {
  const now = Date.now();
  const since = new Date(now - rangeMs);
  let rows: Array<{ ts: Date; cpu: number; mem: number; disk: number; dshRss: bigint; panelRss: bigint | null }>;
  try {
    rows = await db.metricSample.findMany({
      where: { ts: { gte: since } },
      orderBy: { ts: "asc" },
      select: { ts: true, cpu: true, mem: true, disk: true, dshRss: true, panelRss: true },
    });
  } catch {
    return [];
  }
  if (rows.length === 0) return [];

  const bucketMs = rangeMs / bucketCount;
  const buckets: Array<{ sumCpu: number; sumMem: number; sumDisk: number; sumRss: number; sumPanel: number; n: number }> =
    Array.from({ length: bucketCount }, () => ({ sumCpu: 0, sumMem: 0, sumDisk: 0, sumRss: 0, sumPanel: 0, n: 0 }));
  for (const r of rows) {
    const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((r.ts.getTime() - since.getTime()) / bucketMs)));
    const b = buckets[idx];
    b.sumCpu += r.cpu;
    b.sumMem += r.mem;
    b.sumDisk += r.disk;
    b.sumRss += Number(r.dshRss) / (1024 * 1024);
    b.sumPanel += (r.panelRss ? Number(r.panelRss) : 0) / (1024 * 1024);
    b.n += 1;
  }

  const out: HistoryBucket[] = [];
  let last: HistoryBucket | null = null;
  for (let i = 0; i < bucketCount; i++) {
    const b = buckets[i];
    const t = since.getTime() + (i + 1) * bucketMs;
    let point: HistoryBucket;
    if (b.n > 0) {
      point = {
        t,
        cpu: Math.round((b.sumCpu / b.n) * 100),
        mem: Math.round((b.sumMem / b.n) * 100),
        disk: Math.round((b.sumDisk / b.n) * 100),
        rssMb: Math.round(b.sumRss / b.n),
        panelMb: Math.round(b.sumPanel / b.n),
      };
      last = point;
    } else {
      // no samples in this bucket: hold previous value (or skip leading gap)
      if (!last) continue;
      point = { ...last, t };
    }
    out.push(point);
  }
  return out;
}

export type LifecycleEventType =
  | "started"
  | "exited"
  | "adopted"
  | "restart_requested"
  | "watchdog_trigger"
  | "watchdog_recovered"
  | "watchdog_failed"
  | "upgrade_started"
  | "upgrade_done"
  | "upgrade_failed";

/** Fire-and-forget lifecycle audit record (never throws). */
export function recordLifecycleEvent(type: LifecycleEventType, detail?: string): void {
  void db.lifecycleEvent
    .create({ data: { type, detail: detail ?? null } })
    .catch(() => {
      /* ignore */
    });
}
