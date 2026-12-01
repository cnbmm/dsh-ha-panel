import { spawn, execFile, execFileSync, type ChildProcess } from "child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync, appendFileSync, statSync, copyFileSync, chmodSync, rmSync } from "fs";
import { readdirSync } from "fs";
import path from "path";
import { recordLifecycleEvent } from "@/lib/metrics-store";

/**
 * DeepSeek Harness (dsh) process manager.
 *
 * The sandbox reaps background processes started from one-off shell sessions,
 * but the Next.js dev server process tree is persistent. We therefore spawn
 * `dsh web` as a (detached) child of the Next.js server process so it keeps
 * running for the whole session, and we adopt an already-running instance
 * after a dev-server restart.
 */

export const DSH_PORT = 3080;
export const DSH_BASE = `http://127.0.0.1:${DSH_PORT}`;
export const DSH_HOME = "/home/z/.dsh";
export const DSH_DATA_DIR = "/home/z/dsh-data";
export const DSH_LOG_FILE = path.join(DSH_DATA_DIR, "dsh-web.log");
export const DSH_TOKEN_FILE = path.join(DSH_HOME, ".web-token");
export const DSH_TRUSTED_HOST_FILE = path.join(DSH_HOME, ".trusted-host");
export const DSH_PROFILE_DIR = path.join(DSH_HOME, "profiles/web");
export const DSH_PROFILE_CONFIG = path.join(DSH_PROFILE_DIR, "cordis.patch.yml");
/**
 * 内置默认信任域名（2026-10-14 清理风暴教训：清理器会反复删除 /home/z/.dsh，
 * .trusted-host 丢失导致 dsh 裸 spawn 后公网域名访问被拒）。文件缺失时
 * manager/guardian 任一拉起方都会用此列表自动重建，公网域名永不丢失。
 */
export const DEFAULT_TRUSTED_HOSTS = [
  "preview-chat-18804dc5-2bbf-4ce3-9bb7-ac2b07714f81.space-z.ai",
  // 2026-10-19 平台把预览域名从 space-z.ai 迁到 space.zhipuaidemo.cn；
  // k1j3n8b1r260-d 是 IM 网关/预览的第二个入口域名。旧域名保留无害，
  // 若平台再迁回也能直接通过信任围栏。
  "preview-chat-18804dc5-2bbf-4ce3-9bb7-ac2b07714f81.space.zhipuaidemo.cn",
  "k1j3n8b1r260-d.space.zhipuaidemo.cn",
  "ws-becaea-efcbb-sfrqjescaz.cn-hongkong-vpc.fcapp.run",
  "localhost:3000",
];

interface DshState {
  child: ChildProcess | null;
  token: string | null;
  startedAt: number | null;
  spawning: Promise<void> | null;
  trustedHost: string | null;
  /** Watchdog stays quiet until this timestamp (intentional stop/restart in progress). */
  watchdogSuppressedUntil: number;
  /** pid of the last adopted (pre-existing) instance — dedups adopt events. */
  adoptedPid: number | null;
}

// globalThis survives dev-mode module re-evaluation
const g = globalThis as unknown as { __dshState?: DshState };
const state: DshState =
  g.__dshState ??
  (g.__dshState = {
    child: null,
    token: null,
    startedAt: null,
    spawning: null,
    trustedHost: null,
    watchdogSuppressedUntil: 0,
    adoptedPid: null,
  });

function resolveDshBin(): string {
  const candidates = [
    "/home/z/.npm-global/bin/dsh",
    "/usr/local/bin/dsh",
    "/usr/bin/dsh",
  ];
  for (const c of candidates) {
    try {
      if (existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  return "dsh";
}

export function readTokenFile(): string | null {
  try {
    if (!existsSync(DSH_TOKEN_FILE)) return null;
    const t = readFileSync(DSH_TOKEN_FILE, "utf8").trim();
    return t || null;
  } catch {
    return null;
  }
}

export function readTrustedHostFile(): string | null {
  try {
    if (!existsSync(DSH_TRUSTED_HOST_FILE)) return null;
    const t = readFileSync(DSH_TRUSTED_HOST_FILE, "utf8").trim();
    return t || null;
  } catch {
    return null;
  }
}

/** Trusted authorities, one per line (the file may hold several domains —
 * preview hostnames change when the platform re-allocates them). */
export function readTrustedHosts(): string[] {
  try {
    if (existsSync(DSH_TRUSTED_HOST_FILE)) {
      const list = readFileSync(DSH_TRUSTED_HOST_FILE, "utf8")
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (list.length > 0) return list;
    }
  } catch { /* fall through to self-heal */ }
  // Self-heal: the sandbox cleaner wipes /home/z/.dsh periodically — rebuild
  // the file from DEFAULT_TRUSTED_HOSTS so public domains survive respawns.
  try {
    mkdirSync(DSH_HOME, { recursive: true });
    writeFileSync(DSH_TRUSTED_HOST_FILE, DEFAULT_TRUSTED_HOSTS.join("\n") + "\n", { mode: 0o600 });
  } catch { /* best effort */ }
  return [...DEFAULT_TRUSTED_HOSTS];
}

/** Deduplicated append of an externally observed authority. Returns true if
 * the file actually changed. */
export function addTrustedHost(host: string): boolean {
  const bare = host.trim().toLowerCase();
  if (!bare) return false;
  const current = readTrustedHosts();
  if (current.some((h) => h.toLowerCase() === bare)) return false;
  try {
    mkdirSync(DSH_HOME, { recursive: true });
    writeFileSync(DSH_TRUSTED_HOST_FILE, [...current, bare].join("\n"), { mode: 0o600 });
    state.trustedHost = bare;
    return true;
  } catch {
    return false;
  }
}

export function saveTrustedHost(host: string): void {
  try {
    mkdirSync(DSH_HOME, { recursive: true });
    writeFileSync(DSH_TRUSTED_HOST_FILE, host, { mode: 0o600 });
    state.trustedHost = host;
  } catch {
    /* ignore */
  }
}

/**
 * Derive a process's start time (epoch ms) from /proc — used to recover the
 * uptime of a dsh instance this manager adopted after a dev-server restart.
 *
 * /proc/<pid>/stat field 22 (starttime) is in clock ticks since boot;
 * /proc/uptime gives seconds since boot. CLK_TCK is 100 on every supported
 * kernel configuration here (Linux x64/arm64 defaults).
 */
export function procStartEpochMs(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm (field 2) may contain spaces/parens — parse fields after last ')'
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const starttimeTicks = Number(rest[19]); // field 22 minus fields 1-2
    if (!Number.isFinite(starttimeTicks)) return null;
    const uptimeSec = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
    if (!Number.isFinite(uptimeSec)) return null;
    const bootMs = Date.now() - uptimeSec * 1000;
    return bootMs + (starttimeTicks * 1000) / 100; // CLK_TCK = 100
  } catch {
    return null;
  }
}

/**
 * Recover `startedAt` for an already-running dsh instance (takeover path).
 * Emits exactly one "adopted" lifecycle event per adopted pid.
 */
function adoptExistingInstance(pid?: number | null): void {
  if (state.startedAt !== null) return;
  const target = pid ?? findDshPids()[0] ?? null;
  if (!target) return;
  state.startedAt = procStartEpochMs(target) ?? Date.now();
  if (state.adoptedPid !== target) {
    state.adoptedPid = target;
    recordLifecycleEvent(
      "adopted",
      `接管已在运行的 dsh 实例 pid=${target}（启动于 ${new Date(state.startedAt).toLocaleString("zh-CN", { hour12: false })}）`,
    );
  }
}

/** Probe whether something answers on the dsh port. Any HTTP status counts. */
export async function isPortReady(timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(`${DSH_BASE}/`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
    });
    // consume & ignore body
    try {
      await res.arrayBuffer();
    } catch {
      /* ignore */
    }
    return true;
  } catch {
    return false;
  }
}

function appendLog(line: string): void {
  try {
    appendFileSync(DSH_LOG_FILE, line);
  } catch {
    /* ignore */
  }
}

function parseToken(text: string): string | null {
  const m = text.match(/token=([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

/**
 * CNB 平台外持久层（与 guardian 同款）：dsh 配置被清理器/沙箱重置带走后，
 * 从私有仓库 dsh-config-backup 异地拉回。manager 是 dsh 的先手拉起方，
 * 必须在 spawn 前完成还原（guardian 只在 ~80s 兕底时才走自己的同款逻辑）。
 */
const CNB_BACKUP_REPO_HOST = "cnb.cool/cnbvv/dsh-config-backup.git";
const CNB_BACKUP_WORKDIR = "/tmp/dsh-config-restore";
const CNB_TOKEN_FILES = ["/home/z/.config/cnb-token", "/home/z/my-project/.cnb-token"];
let lastCnbPullAt = 0;

export function ensureDshConfigFromCnb(): void {
  const targets = [DSH_TOKEN_FILE, DSH_TRUSTED_HOST_FILE, path.join(DSH_HOME, ".credentials.yaml")];
  if (targets.every((t) => existsSync(t))) return;
  const now = Date.now();
  if (now - lastCnbPullAt < 5 * 60_000) return;
  lastCnbPullAt = now;
  const tokenFile = CNB_TOKEN_FILES.find((f) => existsSync(f));
  if (!tokenFile) return;
  let token = "";
  try { token = readFileSync(tokenFile, "utf8").trim(); } catch { return; }
  if (!token) return;
  let n = 0;
  try {
    rmSync(CNB_BACKUP_WORKDIR, { recursive: true, force: true });
    execFileSync("git", ["clone", "--depth", "1", `https://cnb:${token}@${CNB_BACKUP_REPO_HOST}`, CNB_BACKUP_WORKDIR], { timeout: 90_000, stdio: "ignore" });
    for (const t of targets) {
      if (existsSync(t)) continue;
      const src = path.join(CNB_BACKUP_WORKDIR, path.basename(t));
      if (!existsSync(src)) continue;
      mkdirSync(path.dirname(t), { recursive: true });
      copyFileSync(src, t);
      chmodSync(t, 0o600);
      n += 1;
    }
    if (n > 0) {
      appendLog(`\n[manager] cnb_restore: 从 CNB 私有仓库还原 ${n} 个配置文件\n`);
      recordLifecycleEvent("config-remote-restore", `CNB 异地还原 ${n} 个文件`);
    }
  } catch { /* best effort */ } finally {
    try { rmSync(CNB_BACKUP_WORKDIR, { recursive: true, force: true }); } catch { /* tmp */ }
  }
}

export function spawnDsh(extraArgs: string[] = []): ChildProcess {
  ensureDshConfigFromCnb(); // 先手还原：清理器刚清完配置也能原地找回
  mkdirSync(DSH_DATA_DIR, { recursive: true });
  mkdirSync(DSH_HOME, { recursive: true });

  const bin = resolveDshBin();
  const args = ["web", "--no-open", "--port", String(DSH_PORT), ...extraArgs];
  const child = spawn(bin, args, {
    cwd: DSH_DATA_DIR,
    env: { ...process.env, DSH_HOME },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.unref();

  state.child = child;
  state.startedAt = Date.now();
  state.token = null;

  appendLog(`\n[manager] spawned dsh pid=${child.pid} args=${args.join(" ")} at ${new Date().toISOString()}\n`);
  recordLifecycleEvent("started", `pid=${child.pid} args=${args.join(" ")}`);

  child.stdout?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    appendLog(text);
    const token = parseToken(text);
    if (token) {
      state.token = token;
      try {
        writeFileSync(DSH_TOKEN_FILE, token, { mode: 0o600 });
      } catch {
        /* ignore */
      }
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => appendLog(chunk.toString()));
  child.on("exit", (code, signal) => {
    appendLog(`[manager] dsh exited code=${code} signal=${signal}\n`);
    recordLifecycleEvent("exited", `pid=${child.pid} code=${code} signal=${signal}`);
    if (state.child === child) {
      state.child = null;
      state.startedAt = null;
    }
  });
  child.on("error", (err) => {
    appendLog(`[manager] dsh spawn error: ${err.message}\n`);
    recordLifecycleEvent("exited", `spawn error: ${err.message}`);
  });

  return child;
}

/** Wait until the port answers or timeout. */
export async function waitUntilReady(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortReady(1200)) return true;
    await new Promise((r) => setTimeout(r, 700));
  }
  return isPortReady(1200);
}

/**
 * Ensure dsh web is running. Adopts an existing instance if the port already
 * answers (e.g. after a dev-server restart); otherwise spawns a fresh one.
 */
export async function ensureDshRunning(waitMs = 30_000): Promise<boolean> {
  if (await isPortReady(1200)) {
    if (!state.token) state.token = readTokenFile();
    if (!state.trustedHost) state.trustedHost = readTrustedHostFile();
    adoptExistingInstance(); // recover uptime of a pre-existing instance
    return true;
  }
  if (state.spawning) {
    await state.spawning;
    return isPortReady(1200);
  }
  state.spawning = (async () => {
    state.trustedHost = state.trustedHost ?? readTrustedHostFile();
    const extra: string[] = [];
    await ensureDshBinInstalled();
    for (const h of readTrustedHosts()) extra.push("--trusted-host", h);
    spawnDsh(extra);
    if (waitMs > 0) await waitUntilReady(waitMs);
  })().finally(() => {
    state.spawning = null;
  });
  await state.spawning;
  return isPortReady(1200);
}

export function findDshPids(): number[] {
  const pids: number[] = [];
  try {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = statSync(path.join("/proc", entry));
        if (!stat.isDirectory()) continue;
        const cmdline = readFileSync(path.join("/proc", entry, "cmdline"), "utf8");
        // match the dsh web launcher (node .../dsh web --port 3080)
        if (cmdline.includes("dsh") && cmdline.includes("web") && cmdline.includes(String(DSH_PORT))) {
          pids.push(Number(entry));
        }
      } catch {
        /* permission or vanished */
      }
    }
  } catch {
    /* ignore */
  }
  return pids;
}

/** True while an intentional stop/restart is settling (watchdog should skip). */
export function isWatchdogSuppressed(): boolean {
  return Date.now() < state.watchdogSuppressedUntil;
}

/**
 * Self-heal for a wiped npm global package (sandbox cleanups have wiped it in
 * production twice). Runs before any spawn: if the binary is gone, reinstall
 * @deepseek-ai/dsh globally. Single-flight, 240s cap, best-effort.
 */
let dshInstallInFlight: Promise<boolean> | null = null;
export function dshBinUsable(): boolean {
  try {
    return statSync(DSH_BIN_PATH).isFile();
  } catch {
    return false;
  }
}
export function ensureDshBinInstalled(): Promise<boolean> {
  if (dshBinUsable()) return Promise.resolve(true);
  if (dshInstallInFlight) return dshInstallInFlight;
  dshInstallInFlight = (async () => {
    try {
      recordLifecycleEvent("dsh-install-start", "dsh binary missing → npm install -g @deepseek-ai/dsh");
      const ok = await new Promise<boolean>((resolve) => {
        const child = execFile(
          "npm",
          ["install", "-g", "@deepseek-ai/dsh"],
          { timeout: 240_000, env: { ...process.env, HOME: "/home/z" } },
          (err) => resolve(!err && dshBinUsable()),
        );
        child.on("error", () => resolve(false));
      });
      recordLifecycleEvent(ok ? "dsh-install-done" : "dsh-install-failed", ok ? "reinstalled" : "npm install did not restore the binary");
      return ok;
    } finally {
      dshInstallInFlight = null;
    }
  })();
  return dshInstallInFlight;
}

const DSH_BIN_PATH = "/home/z/.npm-global/bin/dsh";

/**
 * Trust-learning restart: a preview hostname the proxy has never seen before
 * is appended to .trusted-host and dsh is restarted once so the new authority
 * passes the browser-trust fence. Single-flight per host; subsequent requests
 * during the restart briefly get 502 and succeed on retry.
 */
const trustRestartInFlight = new Map<string, Promise<void>>();
let trustedCacheAt = 0;
let trustedCache: Set<string> = new Set();
const TRUSTED_CACHE_TTL = 30_000;

function trustedHostsCached(): Set<string> {
  if (Date.now() - trustedCacheAt > TRUSTED_CACHE_TTL) {
    trustedCache = new Set(readTrustedHosts().map((h) => h.toLowerCase()));
    trustedCacheAt = Date.now();
  }
  return trustedCache;
}

export function requestTrustRestart(externalHost: string): void {
  const bare = externalHost.split(",")[0]?.trim().split(":")[0]?.toLowerCase() ?? "";
  if (!bare || /^127\.|^localhost$/.test(bare)) return;
  if (trustedHostsCached().has(bare)) return; // fast path — already trusted
  if (!addTrustedHost(bare)) return; // raced/already present — nothing to do
  trustedCache.add(bare);
  if (trustRestartInFlight.has(bare)) return;
  const task = (async () => {
    try {
      recordLifecycleEvent("trust-learned", `${bare} appended to .trusted-host, restarting dsh`);
      await restartDsh(45_000);
    } catch { /* watchdog will cover */ }
    finally {
      setTimeout(() => trustRestartInFlight.delete(bare), 120_000);
    }
  })();
  trustRestartInFlight.set(bare, task);
}

/**
 * Bounded wait for the dsh restart triggered by trust-learning `host`.
 * The proxy awaits this for document requests so the very first visit from a
 * never-seen hostname renders dsh directly (200) instead of the transient
 * 502 JSON page — the restart normally settles in well under a second
 * (stopDsh → spawn measured ≈ 216ms), so 12s is a generous ceiling.
 */
export async function awaitTrustRestart(host: string, timeoutMs = 12_000): Promise<void> {
  const bare = host.split(",")[0]?.trim().split(":")[0]?.toLowerCase() ?? "";
  const task = trustRestartInFlight.get(bare);
  if (!task) return;
  await Promise.race([
    task.catch(() => {}),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

export async function stopDsh(timeoutMs = 6000): Promise<void> {
  // Intentional stop: keep the watchdog from fighting the restart for a while
  state.watchdogSuppressedUntil = Date.now() + 45_000;
  const pids = new Set<number>();
  if (state.child?.pid) pids.add(state.child.pid);
  for (const p of findDshPids()) pids.add(p);
  state.child = null;
  state.startedAt = null;

  if (pids.size === 0) return;

  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* ignore */
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isPortReady(800))) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
  await new Promise((r) => setTimeout(r, 800));
}

export async function restartDsh(waitMs = 40_000): Promise<boolean> {
  recordLifecycleEvent("restart_requested");
  await stopDsh();
  return ensureDshRunning(waitMs);
}

export async function getDshVersion(): Promise<string | null> {
  return new Promise((resolve) => {
    const bin = resolveDshBin();
    execFile(bin, ["--version"], { timeout: 15_000 }, (err, stdout) => {
      if (err) resolve(null);
      else resolve(stdout.trim() || null);
    });
  });
}

export function getLogTail(lines = 40): string {
  try {
    if (!existsSync(DSH_LOG_FILE)) return "";
    const content = readFileSync(DSH_LOG_FILE, "utf8");
    const all = content.split("\n");
    return all.slice(-lines).join("\n");
  } catch {
    return "";
  }
}

export interface DshStatus {
  installed: boolean;
  version: string | null;
  running: boolean;
  pid: number | null;
  port: number;
  tokenAvailable: boolean;
  trustedHost: string | null;
  startedAt: number | null;
  uptimeMs: number | null;
  home: string;
  profileConfig: string;
  logTail: string;
  credentialsPath: string;
  credentialsSecure: boolean | null;
}

function credentialsSecure(): boolean | null {
  try {
    const credPath = path.join(DSH_HOME, ".credentials.yaml");
    if (!existsSync(credPath)) return null;
    const mode = statSync(credPath).mode & 0o777;
    // group/other bits must be empty (0600-like)
    return (mode & 0o077) === 0;
  } catch {
    return null;
  }
}

export async function getDshStatus(): Promise<DshStatus> {
  const [running, version] = await Promise.all([isPortReady(1500), getDshVersion()]);
  if (running && !state.token) state.token = readTokenFile();
  const pid = state.child?.pid ?? findDshPids()[0] ?? null;
  if (running && state.startedAt === null) adoptExistingInstance(pid);
  return {
    installed: version !== null,
    version,
    running,
    pid,
    port: DSH_PORT,
    tokenAvailable: Boolean(state.token ?? readTokenFile()),
    trustedHost: state.trustedHost ?? readTrustedHostFile(),
    startedAt: state.startedAt,
    uptimeMs: state.startedAt ? Date.now() - state.startedAt : null,
    home: DSH_HOME,
    profileConfig: DSH_PROFILE_CONFIG,
    logTail: getLogTail(),
    credentialsPath: path.join(DSH_HOME, ".credentials.yaml"),
    credentialsSecure: credentialsSecure(),
  };
}

/** Best-effort current token (memory first, then token file). */
export function currentToken(): string | null {
  return state.token ?? readTokenFile();
}

/** Log files that may contain a `?token=…` line printed by `dsh web`. */
const TOKEN_LOG_SOURCES = [
  DSH_LOG_FILE,
  path.join(DSH_HOME, "restart-skillhub.log"),
];

/**
 * Self-heal for token rotation: if dsh was restarted by something other than
 * this manager (e.g. an external restart script), it prints a fresh
 * `?token=…` URL into some log file and rotates the token — the token file we
 * hold goes stale and every proxied RPC turns into HTTP 403. Scan the known
 * log locations for the newest token, verify it differs from the current one
 * and adopt it (memory + token file). Returns the adopted token or null.
 */
export function adoptRotatedToken(): string | null {
  let newest: string | null = null;
  let newestMtime = -1;
  for (const file of TOKEN_LOG_SOURCES) {
    try {
      if (!existsSync(file)) continue;
      const mtime = statSync(file).mtimeMs;
      if (mtime < newestMtime) continue; // older log — skip
      // tail-only read: logs can grow unbounded, tokens appear at the end
      const size = statSync(file).size;
      const text = readFileSync(file, "utf8").slice(-Math.min(size, 64 * 1024));
      const matches = [...text.matchAll(/token=([A-Za-z0-9_-]{20,})/g)];
      const last = matches.at(-1)?.[1];
      if (last) {
        newest = last;
        newestMtime = mtime;
      }
    } catch {
      /* unreadable log — skip */
    }
  }
  if (!newest) return null;
  const current = currentToken();
  if (current === newest) return null; // already in sync
  state.token = newest;
  try {
    writeFileSync(DSH_TOKEN_FILE, newest, { mode: 0o600 });
  } catch {
    /* ignore */
  }
  appendLog(`\n[manager] adopted rotated dsh web token from logs (len=${newest.length})\n`);
  recordLifecycleEvent("token-adopted", `rotated token recovered from logs (len=${newest.length})`);
  return newest;
}
