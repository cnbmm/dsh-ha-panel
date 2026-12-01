import { spawn, type ChildProcess } from "child_process";
import { appendFileSync } from "fs";
import path from "path";

/**
 * Supervisor for the ws-relay mini-service (mini-services/ws-relay).
 *
 * The relay terminates the browser's dsh WebSocket mux (which dsh fences by
 * loopback Host/Origin — impossible through the gateway) and re-dials dsh
 * locally. Runs as a detached child of the persistent Next.js server process;
 * adopted instead of re-spawned when already healthy (dev-server restarts).
 */

const RELAY_PORT = 3095;
const RELAY_DIR = path.join(process.cwd(), "mini-services", "ws-relay");
const RELAY_LOG = path.join(RELAY_DIR, "stdout.log");

interface RelayState {
  spawning?: Promise<boolean>;
  child?: ChildProcess;
}

const store = globalThis as unknown as { __wsRelayState?: RelayState };
const state = (store.__wsRelayState ??= {});

export async function isRelayReady(timeoutMs = 1200): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${RELAY_PORT}/healthz`, {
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
    appendFileSync(RELAY_LOG, line);
  } catch {
    /* ignore */
  }
}

function spawnRelay(): ChildProcess {
  const bunBin = process.execPath?.includes("bun") ? process.execPath : "bun";
  const child = spawn(bunBin, ["--hot", "index.ts"], {
    cwd: RELAY_DIR,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.unref();
  appendLog(`\n[ws-relay-manager] spawned pid=${child.pid} at ${new Date().toISOString()}\n`);
  child.stdout?.on("data", (c: Buffer) => appendLog(c.toString()));
  child.stderr?.on("data", (c: Buffer) => appendLog(c.toString()));
  child.on("exit", (code, signal) => {
    appendLog(`[ws-relay-manager] relay exited code=${code} signal=${signal}\n`);
    if (state.child === child) state.child = undefined;
  });
  child.on("error", (err) => appendLog(`[ws-relay-manager] spawn error: ${err.message}\n`));
  state.child = child;
  return child;
}

/** Ensure the relay answers on :3095; spawn it if not. Never throws. */
export async function ensureWsRelayRunning(waitMs = 10_000): Promise<boolean> {
  if (await isRelayReady()) return true;
  if (state.spawning) return state.spawning;
  state.spawning = (async () => {
    try {
      const child = spawnRelay();
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        if (await isRelayReady(800)) {
          appendLog(`[ws-relay-manager] relay ready (pid=${child.pid})\n`);
          return true;
        }
        if (child.exitCode !== null) break;
      }
      return isRelayReady(800);
    } finally {
      state.spawning = undefined;
    }
  })();
  return state.spawning;
}

// Periodic self-healing probe: if the relay process dies mid-session (it is
// a detached child — the Next.js process outlives it), respawn it. Runs at a
// relaxed cadence; the relay is stateless so respawn is transparent to the
// dsh client's own reconnect loop.
const guard = globalThis as unknown as { __wsRelayGuard?: boolean };
if (!guard.__wsRelayGuard) {
  guard.__wsRelayGuard = true;
  const timer = setInterval(() => {
    void isRelayReady(1500).then((ok) => {
      if (!ok) {
        appendLog(`[ws-relay-manager] probe failed — respawning at ${new Date().toISOString()}\n`);
        void ensureWsRelayRunning().catch(() => {});
      }
    });
  }, 90_000);
  timer.unref?.();
}
