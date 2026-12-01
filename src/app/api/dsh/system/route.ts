import { NextResponse, NextRequest } from "next/server";
import os from "os";
import { findDshPids, DSH_PORT } from "@/lib/dsh-manager";
import { queryMetricHistory } from "@/lib/metrics-store";
import { takeSample, getLiveSamples, readMemInfo, readDiskUsage, formatBytes, ensureTelemetrySampler } from "@/lib/system-metrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Lightweight server telemetry for the panel's monitoring card.
 *
 * Sampling logic lives in lib/system-metrics.ts (shared with the background
 * sampler in instrumentation.ts). CPU% is derived from two /proc/stat samples
 * (delta between requests, so at least ~2s apart gives a meaningful window).
 * A ring buffer of the most recent samples survives dev-module reloads via
 * globalThis, so the sparkline keeps its history across hot reloads.
 */
export async function GET(req: NextRequest) {
  // Dev hot reloads never re-run instrumentation.register(), so make every
  // entry point idempotently ensure the background sampler is alive.
  ensureTelemetrySampler();

  const sample = takeSample();
  const load = os.loadavg();
  const disk = readDiskUsage();
  const mem = readMemInfo();
  const osUptime = os.uptime();
  const pids = findDshPids();

  // Optional durable history view: ?range=1h|6h|24h aggregates SQLite rows.
  const rangeParam = req.nextUrl.searchParams.get("range");
  const RANGE_MS: Record<string, number> = { "1h": 3600_000, "6h": 6 * 3600_000, "24h": 24 * 3600_000 };
  let dbHistory: Array<{ t: number; cpu: number; mem: number; rssMb: number; panelMb: number }> | null = null;
  if (rangeParam && RANGE_MS[rangeParam]) {
    const rows = await queryMetricHistory(RANGE_MS[rangeParam]);
    dbHistory = rows.map((r) => ({ t: r.t, cpu: r.cpu, mem: r.mem, rssMb: r.rssMb, panelMb: r.panelMb }));
  }

  return NextResponse.json({
    now: sample.t,
    cpu: {
      percent: Math.round(sample.cpu * 100),
      cores: os.cpus()?.length ?? 0,
      model: (os.cpus()?.[0]?.model ?? "").trim() || null,
    },
    memory: {
      percent: Math.round(sample.mem * 100),
      used: mem.memTotal - mem.memAvailable,
      total: mem.memTotal,
      usedLabel: formatBytes(mem.memTotal - mem.memAvailable),
      totalLabel: formatBytes(mem.memTotal),
    },
    disk: disk
      ? {
          percent: Math.round(((disk.total - disk.free) / disk.total) * 100),
          used: disk.total - disk.free,
          total: disk.total,
          usedLabel: formatBytes(disk.total - disk.free),
          totalLabel: formatBytes(disk.total),
        }
      : null,
    load: {
      l1: Number(load[0].toFixed(2)),
      l5: Number(load[1].toFixed(2)),
      l15: Number(load[2].toFixed(2)),
      cores: os.cpus()?.length ?? 0,
    },
    hostUptimeSec: Math.floor(osUptime),
    dsh: {
      running: pids.length > 0,
      pid: pids[0] ?? null,
      pids,
      rss: sample.rss,
      rssLabel: formatBytes(sample.rss),
      port: DSH_PORT,
    },
    panel: {
      pid: process.pid,
      rss: sample.panelRss,
      rssLabel: formatBytes(sample.panelRss),
      nodeVersion: process.version,
    },
    history: getLiveSamples().map((s) => ({
      t: s.t,
      cpu: Math.round(s.cpu * 100),
      mem: Math.round(s.mem * 100),
      rssMb: Math.round(s.rss / (1024 * 1024)),
      panelMb: Math.round(s.panelRss / (1024 * 1024)),
    })),
    dbHistory,
    dbHistoryRange: dbHistory ? (rangeParam as string) : null,
  });
}
