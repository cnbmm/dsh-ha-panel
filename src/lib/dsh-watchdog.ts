import { isPortReady, ensureDshRunning, findDshPids } from "@/lib/dsh-manager";
import { recordLifecycleEvent } from "@/lib/metrics-store";

/**
 * dsh process watchdog — self-healing for the managed dsh web service.
 *
 * The dsh process is spawned by instrumentation.ts as a child of the Next.js
 * server, but it can still die (OOM kill, crash, accidental SIGKILL…). This
 * watchdog polls the service port on a fixed interval and automatically brings
 * dsh back when it stops answering, recording everything into the lifecycle
 * event timeline so recoveries are auditable from the panel.
 *
 * Intentional restarts/stops set `watchdogSuppressedUntil` in dsh-manager so
 * the watchdog never fights the human-driven lifecycle.
 */

/**
 * Poll interval, configurable via DSH_WATCHDOG_INTERVAL_MS (ms).
 * Clamped to >= 10s so a typo can't turn the watchdog into a hot loop.
 */
const CHECK_INTERVAL_MS = (() => {
  const n = Number(process.env.DSH_WATCHDOG_INTERVAL_MS);
  return Number.isFinite(n) && n >= 10_000 ? n : 30_000;
})();
const CONFIRM_DELAY_MS = 5_000; // double-check before declaring it dead

interface WatchdogState {
  timer: ReturnType<typeof setInterval> | null;
  checking: boolean;
  lastCheckAt: number | null;
  lastOkAt: number | null;
  lastRecoveryAt: number | null;
  recoveries: number;
  failures: number; // recovery attempts that did not bring dsh back
}

const g = globalThis as unknown as { __dshWatchdog?: WatchdogState };
const w: WatchdogState =
  g.__dshWatchdog ??
  (g.__dshWatchdog = {
    timer: null,
    checking: false,
    lastCheckAt: null,
    lastOkAt: null,
    lastRecoveryAt: null,
    recoveries: 0,
    failures: 0,
  });

export interface WatchdogInfo {
  enabled: boolean;
  intervalMs: number;
  lastCheckAt: number | null;
  lastOkAt: number | null;
  lastRecoveryAt: number | null;
  recoveries: number;
  failures: number;
}

export function getWatchdogInfo(): WatchdogInfo {
  return {
    enabled: w.timer !== null,
    intervalMs: CHECK_INTERVAL_MS,
    lastCheckAt: w.lastCheckAt,
    lastOkAt: w.lastOkAt,
    lastRecoveryAt: w.lastRecoveryAt,
    recoveries: w.recoveries,
    failures: w.failures,
  };
}

async function checkOnce(): Promise<void> {
  if (w.checking) return;
  w.checking = true;
  try {
    const { isWatchdogSuppressed } = await import("@/lib/dsh-manager");
    w.lastCheckAt = Date.now();

    if (isWatchdogSuppressed()) return; // intentional stop/restart in progress

    const alive = (await isPortReady(1500)) || findDshPids().length > 0;
    if (alive) {
      w.lastOkAt = Date.now();
      return;
    }

    // Confirm after a short grace period (port could be mid-restart)
    await new Promise((r) => setTimeout(r, CONFIRM_DELAY_MS));
    const { isWatchdogSuppressed: suppressedAgain } = await import("@/lib/dsh-manager");
    if (suppressedAgain()) return;
    if ((await isPortReady(1500)) || findDshPids().length > 0) {
      w.lastOkAt = Date.now();
      return;
    }

    // dsh is down — bring it back
    recordLifecycleEvent("watchdog_trigger", "dsh 端口无响应且进程不存在，看门狗自动拉起");
    const ok = await ensureDshRunning(60_000);
    if (ok) {
      w.recoveries++;
      w.lastRecoveryAt = Date.now();
      w.lastOkAt = Date.now();
      recordLifecycleEvent("watchdog_recovered", "dsh 已由看门狗自动恢复运行");
    } else {
      w.failures++;
      recordLifecycleEvent("watchdog_failed", "看门狗拉起 dsh 失败，将在下一轮继续重试");
    }
  } catch {
    /* the watchdog must never crash the host process */
  } finally {
    w.checking = false;
  }
}

/** Idempotent — safe to call from instrumentation and API routes. */
export function ensureDshWatchdog(): void {
  if (w.timer) return;
  w.timer = setInterval(() => void checkOnce(), CHECK_INTERVAL_MS);
  // Don't hold the process open just for the watchdog
  if (typeof w.timer === "object" && "unref" in w.timer) w.timer.unref();
  // Run one check shortly after boot so lastCheckAt is fresh for the panel
  setTimeout(() => void checkOnce(), 8_000).unref();
}
