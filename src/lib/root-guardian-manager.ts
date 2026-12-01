import { spawn, type ChildProcess } from "child_process";
import { appendFileSync } from "fs";
import path from "path";

/**
 * Supervisor for the root-guardian mini-service (mini-services/root-guardian).
 *
 * The guardian is the outermost layer of the keep-alive stack: a standalone
 * Bun process (:3096) that probes the dev server, dsh, panel-watchdog and
 * ws-relay every 20s and revives whatever is dead (with per-service cooldowns,
 * hourly caps, a memory guard, and a preventive restart when the dev server's
 * RSS crosses 1.8GB). It closes the last single points of failure:
 *
 *   - panel-watchdog dies            → guardian revives it (dev stays guarded)
 *   - dev server dies with dsh/relay → guardian cold-starts the whole stack
 *   - sandbox-wide process wipe      → the external cron agent's runbook
 *                                      (worklog.md) restarts the guardian first
 *
 * This manager is the mirror side of that relationship: when the dev server
 * boots (instrumentation.register), it adopts a healthy guardian or spawns a
 * detached one, so dev ⇄ guardian supervise each other. Port-truth based
 * (HTTP healthz), therefore safe against double-spawn races: a second
 * guardian fails to bind :3096 and exits.
 */

const GUARDIAN_PORT = 3096;
const GUARDIAN_DIR = path.join(process.cwd(), "mini-services", "root-guardian");
const GUARDIAN_LOG = path.join(GUARDIAN_DIR, "guardian-stdout.log");

interface GuardianMgrState {
  spawning?: Promise<boolean>;
  child?: ChildProcess;
}

const store = globalThis as unknown as { __rootGuardianState?: GuardianMgrState };
const state = (store.__rootGuardianState ??= {});

export async function isGuardianReady(timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${GUARDIAN_PORT}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    await res.arrayBuffer().catch(() => {});
    return res.ok;
  } catch {
    return false;
  }
}

function appendLog(line: string): void {
  try {
    appendFileSync(GUARDIAN_LOG, line);
  } catch {
    /* ignore */
  }
}

function spawnGuardian(): ChildProcess {
  const bunBin = process.execPath?.includes("bun") ? process.execPath : "bun";
  // Plain `bun index.ts` (no --hot): the guardian is the last line of defense
  // and must never reload itself on file edits; update it deliberately.
  const child = spawn(bunBin, ["index.ts"], {
    cwd: GUARDIAN_DIR,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.unref();
  appendLog(`\n[root-guardian-manager] spawned pid=${child.pid} at ${new Date().toISOString()}\n`);
  child.stdout?.on("data", (c: Buffer) => appendLog(c.toString()));
  child.stderr?.on("data", (c: Buffer) => appendLog(c.toString()));
  child.on("exit", (code, signal) => {
    appendLog(`[root-guardian-manager] guardian exited code=${code} signal=${signal}\n`);
    if (state.child === child) state.child = undefined;
  });
  child.on("error", (err) => appendLog(`[root-guardian-manager] spawn error: ${err.message}\n`));
  state.child = child;
  return child;
}

/** Ensure the guardian answers on :3096; spawn it if not. Never throws. */
export async function ensureRootGuardianRunning(waitMs = 10_000): Promise<boolean> {
  if (await isGuardianReady()) return true;
  if (state.spawning) return state.spawning;
  state.spawning = (async () => {
    try {
      const child = spawnGuardian();
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        if (await isGuardianReady(800)) {
          appendLog(`[root-guardian-manager] guardian ready (pid=${child.pid})\n`);
          return true;
        }
        if (child.exitCode !== null) break;
      }
      return isGuardianReady(800);
    } finally {
      state.spawning = undefined;
    }
  })();
  return state.spawning;
}
