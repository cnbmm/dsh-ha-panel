import { readFileSync, statfsSync } from "fs";
import os from "os";
import { findDshPids } from "@/lib/dsh-manager";
import { recordMetricSample } from "@/lib/metrics-store";

/**
 * Shared system telemetry sampler.
 *
 * Previously lived inside /api/dsh/system — extracted so both the HTTP route
 * (panel polling) and the background sampler in instrumentation.ts (keeps
 * recording even when nobody has the panel open) use the exact same logic and
 * share one ring buffer / CPU-delta baseline via globalThis.
 */

export interface Sample {
  t: number;
  cpu: number; // 0..1
  mem: number; // 0..1
  rss: number; // dsh RSS in bytes (0 if not running)
  panelRss: number; // panel's own next-server RSS in bytes
}

export const MAX_SAMPLES = 90;

const g = globalThis as unknown as {
  __dshSysSamples?: Sample[];
  __dshSysPrevCpu?: { idle: number; total: number; t: number };
};

const samples: Sample[] = (g.__dshSysSamples ??= []);

export function getLiveSamples(): Sample[] {
  return samples;
}

function readProcStat(): { idle: number; total: number } {
  try {
    const line = readFileSync("/proc/stat", "utf8").split("\n")[0] ?? "";
    const parts = line
      .trim()
      .split(/\s+/)
      .slice(1)
      .map((n) => Number(n));
    const idle = (parts[3] ?? 0) + (parts[4] ?? 0); // idle + iowait
    const total = parts.reduce((acc, n) => acc + (Number.isFinite(n) ? n : 0), 0);
    return { idle, total };
  } catch {
    return { idle: 0, total: 0 };
  }
}

export function readMemInfo(): { memTotal: number; memAvailable: number } {
  try {
    const text = readFileSync("/proc/meminfo", "utf8");
    const get = (key: string): number => {
      const m = text.match(new RegExp(`^${key}:\\s+(\\d+) kB`, "m"));
      return m ? Number(m[1]) * 1024 : 0;
    };
    return { memTotal: get("MemTotal"), memAvailable: get("MemAvailable") };
  } catch {
    return { memTotal: os.totalmem(), memAvailable: os.freemem() };
  }
}

export function readDiskUsage(): { total: number; free: number } | null {
  try {
    const fsStat = statfsSync("/");
    const total = Number(fsStat.blocks) * Number(fsStat.bsize);
    const free = Number(fsStat.bavail) * Number(fsStat.bsize);
    return { total, free };
  } catch {
    return null;
  }
}

function readDshRss(pids: number[]): number {
  for (const pid of pids) {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const m = status.match(/^VmRSS:\s+(\d+) kB/m);
      if (m) return Number(m[1]) * 1024;
    } catch {
      /* process vanished */
    }
  }
  return 0;
}

/**
 * Take one sample, push it into the live ring buffer and (fire-and-forget)
 * persist it to SQLite with the store's built-in rate limiting.
 */
export function takeSample(): Sample {
  const now = Date.now();
  const prev = g.__dshSysPrevCpu;
  const cur = readProcStat();
  let cpu = 0;
  if (prev && cur.total > prev.total) {
    cpu = 1 - (cur.idle - prev.idle) / (cur.total - prev.total);
    cpu = Math.min(1, Math.max(0, cpu));
  }
  if (!prev || now - prev.t > 1500) {
    g.__dshSysPrevCpu = { idle: cur.idle, total: cur.total, t: now };
  }
  const { memTotal, memAvailable } = readMemInfo();
  const mem = memTotal > 0 ? Math.min(1, (memTotal - memAvailable) / memTotal) : 0;
  const pids = findDshPids();
  const rss = readDshRss(pids);
  const panelRss = process.memoryUsage().rss;
  const sample: Sample = { t: now, cpu, mem, rss, panelRss };
  samples.push(sample);
  if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);

  const disk = readDiskUsage();
  const load = os.loadavg();
  recordMetricSample({
    cpu: sample.cpu,
    mem: sample.mem,
    disk: disk ? (disk.total - disk.free) / disk.total : 0,
    load1: load[0] ?? 0,
    dshRss: sample.rss,
    dshRunning: pids.length > 0,
    panelRss: sample.panelRss,
  });
  return sample;
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

const SAMPLER_INTERVAL_MS = 30_000;

/**
 * Background telemetry sampler — keeps recording CPU / memory / disk / dsh RSS
 * into SQLite even when nobody has the panel open, so the 1h/6h/24h trend
 * charts stay continuous instead of only covering panel-open periods.
 *
 * Idempotent + globalThis-guarded: safe to call from instrumentation.register()
 * (fresh boot) and from the /api/dsh/system route (dev hot reloads never
 * re-run register(), so the first API request picks up the slack). Multiple
 * module instances across hot reloads still share the one globalThis flag.
 */
export function ensureTelemetrySampler(): void {
  const g = globalThis as unknown as { __dshTelemetryTimer?: ReturnType<typeof setInterval> };
  if (g.__dshTelemetryTimer) return;

  const run = () => {
    try {
      takeSample();
    } catch {
      /* telemetry must never break the server */
    }
  };

  g.__dshTelemetryTimer = setInterval(run, SAMPLER_INTERVAL_MS);
  g.__dshTelemetryTimer.unref?.();
}
