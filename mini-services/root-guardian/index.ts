/**
 * root-guardian — 全栈根守护（独立于 Next.js 进程树的最外层安全网）。
 *
 * 用户要求：dsh 智能体尽可能永不掉线（除非平台关闭沙箱）。既有防护层：
 *
 *   L1 dsh-watchdog（dev server 进程内，30s 巡检）    → dsh 崩溃自愈
 *   L2 ws-relay-manager（dev server 进程内，90s 探针）→ ws-relay 崩溃自愈
 *   L3 panel-watchdog（:3090 独立进程，30s 巡检）     → dev server 崩溃自愈
 *
 * 仍存在三个单点：
 *   S1 panel-watchdog 自身死亡 → dev server 失去 L3
 *   S2 dev server 死亡期间 dsh / ws-relay 也死了 → L3 只拉 dev，dev 启动后
 *      instrumentation 虽会补拉 dsh/relay，但若 dev 起不来则全栈瘫痪
 *   S3 沙箱整机重启 → 全部进程消失，无人自启
 *
 * 本守护（:3096 独立进程，20s 周期）补齐以上缺口：
 *   - 探测四服务：dev(:3000 HTTP)、dsh(:3080 TCP)、panel-watchdog(:3090 TCP)、
 *     ws-relay(:3095 TCP)；连续 2 次失联才动手（防抖）
 *   - 分工委托制：dev 存活时，dsh / ws-relay 的复活委托给进程内 manager
 *     （它们持有 token 捕获、抑制位等上下文，避免双 spawner 打架）；
 *     dev 死亡或刚被拉起时，guardian 接管全栈冷启动
 *   - dev server 预防性内存重启：next dev RSS > 1.8GB 连续 3 次 → 优雅重启
 *     （OOM 暴毙 = 90s+ 停机，主动重启 = 一次受控停机，前者更糟）
 *   - 冷启动顺序：dev + dsh 并行拉起，panel-watchdog / ws-relay 随即补齐
 *   - 每服务独立冷却 + 每小时上限 + 内存护栏（MemAvailable 不足不动作）
 *   - 状态经 GET :3096 暴露（healthz），动作写 JSONL（guardian.log，2MB 轮转）
 *   - 自身被两层监护：Next.js instrumentation 收养/拉起（双向自愈）+ 外部
 *     cron agent 每 15 分钟全栈体检（终极兜底，覆盖沙箱整机重启）
 */

import { appendFileSync, statSync, renameSync, mkdirSync, writeFileSync, readFileSync, readdirSync, readlinkSync, copyFileSync, existsSync, chmodSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

const PORT = 3096;
const PROJECT_DIR = "/home/z/my-project";
const DSH_HOME = "/home/z/.dsh";
const DSH_DATA_DIR = "/home/z/dsh-data";
const DSH_BIN = "/home/z/.npm-global/bin/dsh";
const DSH_TOKEN_FILE = path.join(DSH_HOME, ".web-token");
const DSH_TRUSTED_HOST_FILE = path.join(DSH_HOME, ".trusted-host");
const DSH_LOG_FILE = path.join(DSH_DATA_DIR, "dsh-web.log");
const DSH_BACKUP_DIR = path.join(import.meta.dir, "..", "..", "dsh-backup");
/**
 * CNB 平台外持久层：dsh 配置快照的异地备份仓库（private）。
 * 2026-10-14 事故教训：本地 dsh-backup/ 与 /home/z/.dsh 会被清理器/沙箱重置
 * 一起带走，用户的 API key 每次都要重填。私有仓库是唯一可靠的持久层。
 */
const CNB_BACKUP_REPO_HOST = "cnb.cool/cnbvv/dsh-config-backup.git";
const CNB_BACKUP_WORKDIR = "/tmp/dsh-config-backup";
const CNB_TOKEN_FILES = ["/home/z/.config/cnb-token", path.join(PROJECT_DIR, ".cnb-token")];
let lastCnbPushAt = 0;
let lastCnbPullAt = 0;
/**
 * 内置默认信任域名（2026-10-14 清理风暴教训：清理器会反复删除 /home/z/.dsh，
 * .trusted-host 丢失导致 dsh 冷启动只带 localhost，公网域名访问被拒）。
 * 文件缺失时 guardian 用此列表自动重建，保证每次冷启动都带公网域名。
 */
const DEFAULT_TRUSTED_HOSTS = [
  "preview-chat-18804dc5-2bbf-4ce3-9bb7-ac2b07714f81.space-z.ai",
  // 2026-10-19 平台把预览域名从 space-z.ai 迁到 space.zhipuaidemo.cn，与
  // dsh-manager.ts 保持同步；旧域名保留，若平台迁回可直接通过信任围栏。
  "preview-chat-18804dc5-2bbf-4ce3-9bb7-ac2b07714f81.space.zhipuaidemo.cn",
  "k1j3n8b1r260-d.space.zhipuaidemo.cn",
  "ws-becaea-efcbb-sfrqjescaz.cn-hongkong-vpc.fcapp.run",
  "localhost:3000",
];
/** 定期快照的 dsh 关键配置（沙箱清理事故中用户配置全丢的教训） */
const DSH_BACKUP_FILES = [
  path.join(DSH_HOME, ".credentials.yaml"),
  path.join(DSH_HOME, ".trusted-host"),
  path.join(DSH_HOME, ".web-token"),
  path.join(DSH_HOME, "settings.yaml"),
  path.join(DSH_HOME, "profiles/web/cordis.patch.yml"),
];
const LOG_FILE = path.join(import.meta.dir, "guardian.log");
const MAX_LOG_BYTES = 2 * 1024 * 1024;

const CHECK_INTERVAL_MS = 20_000;
const PROBE_TIMEOUT_MS = 4_000;
const FAIL_THRESHOLD = 2; // 连续 2 次失联才动手（防端口启动窗口误判）
const MIN_MEM_AVAILABLE_MB = 500; // 内存护栏：不足时不拉任何新进程

// dev server 预防性重启阈值
const DEV_RSS_RESTART_BYTES = 1.8 * 1024 * 1024 * 1024; // 1.8GB
const DEV_RSS_CONSECUTIVE = 3;
const DEV_PREVENTIVE_COOLDOWN_MS = 30 * 60_000;

interface SvcState {
  key: string;
  label: string;
  alive: boolean | null;
  lastProbeAt: number | null;
  lastOkAt: number | null;
  lastAliveLatencyMs: number | null;
  consecutiveFails: number;
  lastReviveAt: number | null;
  revives: number;
  reviveTimestamps: number[];
  reviving: boolean;
  cooldownMs: number;
  maxPerHour: number;
  /** 每服务独立探针超时：dev 需容忍 Next dev 按需编译的慢响应（Task 18 实战） */
  probeTimeoutMs: number;
  /** 每服务独立失联阈值：dev 更宽容，避免编译卡顿被误判为死亡（Task 18） */
  failThreshold: number;
  lastNote: string;
}

function svc(
  key: string, label: string, cooldownMs: number, maxPerHour: number,
  probeTimeoutMs: number = PROBE_TIMEOUT_MS, failThreshold: number = FAIL_THRESHOLD,
): SvcState {
  return {
    key, label, alive: null, lastProbeAt: null, lastOkAt: null,
    lastAliveLatencyMs: null, consecutiveFails: 0, lastReviveAt: null,
    revives: 0, reviveTimestamps: [], reviving: false, cooldownMs,
    maxPerHour, probeTimeoutMs, failThreshold, lastNote: "",
  };
}

const services: Record<string, SvcState> = {
  // dev：8s 超时 + 3 次阈值（~60s+ 持续无响应才拉起）。实战教训：Next dev
  // 按需编译 / cron agent 改文件触发热重载时，4s 探针会被误判连续失败 →
  // 盲目重复拉起 → 新实例漂移 :3001 成寄生虫 → dedupe 反复清理（21:19-21:30 每
  // 5 分钟一轮的自伤式抖动）。宽容探针从源头减少误杀。
  dev: svc("dev", "Next.js dev server :3000", 150_000, 3, 8_000, 3),
  dsh: svc("dsh", "dsh web :3080", 90_000, 4),
  watchdog: svc("watchdog", "panel-watchdog :3090", 90_000, 4),
  relay: svc("relay", "ws-relay :3095", 90_000, 4),
};

const startedAt = Date.now();
let preventiveRestartAt: number | null = null;
let devRssOverCount = 0;

// ---------------------------------------------------------------------------
// dsh binary self-heal (npm global package may be wiped by the sandbox)
// ---------------------------------------------------------------------------

let dshInstallInFlight: Promise<boolean> | null = null;

function dshBinUsable(): boolean {
  try {
    statSync(DSH_BIN); // follows symlink — broken link throws
    return true;
  } catch {
    return false;
  }
}

async function ensureDshBinInstalled(): Promise<boolean> {
  if (dshBinUsable()) return true;
  if (dshInstallInFlight) return dshInstallInFlight;
  dshInstallInFlight = (async () => {
    try {
      log("dsh_install", "dsh 二进制缺失 → npm install -g @deepseek-ai/dsh（最长 240s）");
      const p = Bun.spawn(["npm", "install", "-g", "@deepseek-ai/dsh"], {
        stdout: "ignore",
        stderr: "ignore",
        stdin: "ignore",
        env: { ...process.env, HOME: "/home/z" },
      });
      const timer = setTimeout(() => {
        try { p.kill(); } catch { /* already dead */ }
      }, 240_000);
      const code = await p.exited;
      clearTimeout(timer);
      p.unref();
      const ok = code === 0 && dshBinUsable();
      if (ok) {
        log("dsh_install", "dsh 重装完成，立即拉起（不等下一轮探针）");
        ensureDshComboPatch();
        // 立即拉起：原实现等下一轮探针触发 revive，实测多等 ~60s（Task 18）。
        // reviveDsh 内部有 dshPidAlive 防重，双 spawner 安全。
        try { reviveDsh(); } catch { /* 下轮探针兑底 */ }
      } else log("dsh_install_fail", `npm install 退出码=${code} 或二进制仍缺失`);
      return ok;
    } catch (err) {
      log("dsh_install_fail", err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      dshInstallInFlight = null;
    }
  })();
  return dshInstallInFlight;
}

// ---------------------------------------------------------------------------
// dsh combo-query tolerance patch（Task 18 实战事故修复）
// ---------------------------------------------------------------------------

/**
 * dsh 的 /plugins 组合资源查找是字节级精确匹配（pathname+search 作 map key）。
 * 公网网关用 XTransformPort query 参数路由，动态 import() 会把它从
 * import.meta.url 继承进组合 URL —— 多出的参数让查找 miss，所有单独加载的
 * 插件 chunk 404，页面呈现 "Failed to load plugins"。补丁在查找前剥除该参数。
 * 重装会覆盖安装包，因此每次安装后（及每轮探针）都要校验补丁存在。
 */
const DSH_COMBO_FILE =
  "/home/z/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-modules/lib/index.js";
const DSH_COMBO_PATCH_MARKER = "dsh-ha-patch (Task 18)";

function ensureDshComboPatch(): void {
  try {
    let src: string;
    try {
      src = readFileSync(DSH_COMBO_FILE, "utf8");
    } catch {
      return; // 未安装（dshBinUsable 已负责重装流程）
    }
    if (src.includes(DSH_COMBO_PATCH_MARKER)) return;
    const OLD = "const resourceUrl = `${requestUrl.pathname}${requestUrl.search}`;";
    if (!src.includes(OLD)) {
      log("dsh_patch_skip", "dsh-client-modules 结构变化，补丁不适用");
      return;
    }
    const NEW = [
      "/* " + DSH_COMBO_PATCH_MARKER + ": gateway XTransformPort routing param must", 
      "   never leak into the byte-exact combo lookup (see root-guardian). */",
      "const __rawSearch = requestUrl.search;",
      "const __cleanParts = __rawSearch.replace(/^\\?/, \"\").split(\"&\").filter((part) => part !== \"\" && !part.startsWith(\"XTransformPort=\"));",
      "const resourceUrl = `${requestUrl.pathname}${__cleanParts.length > 0 ? `?${__cleanParts.join(\"&\")}` : \"\"}`;",
    ].join("\n\t\t\t");
    writeFileSync(DSH_COMBO_FILE, src.replace(OLD, NEW));
    log("dsh_patch", "dsh-client-modules 组合查找已补丁（容忍 XTransformPort 参数）");
  } catch (err) {
    log("dsh_patch_fail", err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// dsh config backup / restore（项目目录不受沙箱清理波及，存放配置快照）
// ---------------------------------------------------------------------------

let lastDshBackupAt = 0;

function backupDshConfig(): void {
  const now = Date.now();
  if (now - lastDshBackupAt < 10 * 60_000) return; // 10 分钟节流
  try {
    mkdirSync(DSH_BACKUP_DIR, { recursive: true });
    let n = 0;
    for (const f of DSH_BACKUP_FILES) {
      try {
        if (!statSync(f).isFile()) continue;
        copyFileSync(f, path.join(DSH_BACKUP_DIR, path.basename(f)));
        n += 1;
      } catch { /* file absent — skip */ }
    }
    if (n > 0 && lastDshBackupAt === 0) log("dsh_backup", `配置快照就绪（${n} 个文件）`);
    lastDshBackupAt = now;
    if (n > 0) setTimeout(() => pushConfigBackupToCnb(), 500); // 异步推异地，不阻塞探针
  } catch { /* backup is best-effort */ }
}

function readCnbToken(): string | null {
  for (const f of CNB_TOKEN_FILES) {
    try {
      const t = readFileSync(f, "utf8").trim();
      if (t) return t;
    } catch { /* try next */ }
  }
  return null;
}

/** 异地备份：把本地配置快照推送到 CNB 私有仓库（30 分钟节流，内容变化才推）。
 * 用 setTimeout 异步执行避免阻塞探针循环；git 全程 execFileSync，失败静默。 */
function pushConfigBackupToCnb(): void {
  const now = Date.now();
  if (now - lastCnbPushAt < 30 * 60_000) return;
  const token = readCnbToken();
  if (!token) return;
  let pushed = 0;
  try {
    rmSync(CNB_BACKUP_WORKDIR, { recursive: true, force: true });
    execFileSync("git", ["clone", "--depth", "1", `https://cnb:${token}@${CNB_BACKUP_REPO_HOST}`, CNB_BACKUP_WORKDIR], { timeout: 90_000, stdio: "ignore" });
    for (const f of DSH_BACKUP_FILES) {
      try {
        if (!statSync(f).isFile()) continue;
        copyFileSync(f, path.join(CNB_BACKUP_WORKDIR, path.basename(f)));
        pushed += 1;
      } catch { /* file absent — skip */ }
    }
    if (pushed === 0) return;
    execFileSync("git", ["add", "-A"], { cwd: CNB_BACKUP_WORKDIR, timeout: 15_000 });
    try {
      execFileSync("git", ["diff", "--cached", "--quiet"], { cwd: CNB_BACKUP_WORKDIR, timeout: 15_000 });
      lastCnbPushAt = now; // 无变化 — 视为已同步
      return;
    } catch { /* exit≠0 = 有变化，继续提交 */ }
    execFileSync("git", ["-c", "user.name=guardian", "-c", "user.email=guardian@cnb.cool", "commit", "-m", `config snapshot ${new Date().toISOString()}`], { cwd: CNB_BACKUP_WORKDIR, timeout: 15_000, stdio: "ignore" });
    execFileSync("git", ["push", "origin", "HEAD:main"], { cwd: CNB_BACKUP_WORKDIR, timeout: 90_000, stdio: "ignore" });
    log("cnb_backup_push", `配置已异地备份到 CNB 私有仓库（${pushed} 个文件）`);
    lastCnbPushAt = now;
  } catch (err) {
    log("cnb_backup_error", `异地备份失败：${err instanceof Error ? err.message : String(err)}`.slice(0, 160));
  } finally {
    try { rmSync(CNB_BACKUP_WORKDIR, { recursive: true, force: true }); } catch { /* tmp */ }
  }
}

/** 异地恢复：本地 dsh-backup/ 也被清时，从 CNB 私有仓库拉回配置快照。
 * 返回是否还原了文件（5 分钟节流，防止清理器风暴下反复 clone）。 */
function pullConfigBackupFromCnb(): boolean {
  const now = Date.now();
  if (now - lastCnbPullAt < 5 * 60_000) return false;
  lastCnbPullAt = now;
  const token = readCnbToken();
  if (!token) return false;
  let n = 0;
  try {
    rmSync(CNB_BACKUP_WORKDIR, { recursive: true, force: true });
    execFileSync("git", ["clone", "--depth", "1", `https://cnb:${token}@${CNB_BACKUP_REPO_HOST}`, CNB_BACKUP_WORKDIR], { timeout: 90_000, stdio: "ignore" });
    for (const f of DSH_BACKUP_FILES) {
      try {
        if (existsSync(f)) continue; // 目标健在不动
        const src = path.join(CNB_BACKUP_WORKDIR, path.basename(f));
        if (!existsSync(src)) continue;
        mkdirSync(path.dirname(f), { recursive: true });
        copyFileSync(src, f);
        chmodSync(f, 0o600);
        n += 1;
      } catch { /* per-file best effort */ }
    }
    if (n > 0) log("cnb_backup_pull", `本地备份丢失 → 已从 CNB 私有仓库还原 ${n} 个配置文件`);
    return n > 0;
  } catch {
    return false;
  } finally {
    try { rmSync(CNB_BACKUP_WORKDIR, { recursive: true, force: true }); } catch { /* tmp */ }
  }
}

/** dsh 冷启动前：配置被清而备份健在 → 还原（避免用户重填 key/重装插件）。
 * 本地备份也被清 → 先从 CNB 私有仓库异地拉回，再还原。 */
function restoreDshConfigIfWiped(): void {
  const anyMissing = DSH_BACKUP_FILES.some((f) => !existsSync(f));
  if (anyMissing && !existsSync(path.join(DSH_BACKUP_DIR, ".credentials.yaml")) && !existsSync(path.join(DSH_BACKUP_DIR, ".web-token"))) {
    // 本地快照也丢了 → 异地拉回（5 分钟节流在函数内部）
    pullConfigBackupFromCnb();
  }
  for (const f of DSH_BACKUP_FILES) {
    try {
      if (existsSync(f)) continue;
      const bak = path.join(DSH_BACKUP_DIR, path.basename(f));
      if (!existsSync(bak)) continue;
      mkdirSync(path.dirname(f), { recursive: true });
      copyFileSync(bak, f);
      log("dsh_restore", `检测到 ${path.basename(f)} 丢失，已从项目备份还原`);
    } catch { /* best-effort */ }
  }
}

// ---------------------------------------------------------------------------
// logging
// ---------------------------------------------------------------------------

function rotateLogIfNeeded(): void {
  try {
    if (statSync(LOG_FILE).size > MAX_LOG_BYTES) {
      renameSync(LOG_FILE, LOG_FILE + ".old");
    }
  } catch { /* first run */ }
}

function log(type: string, detail: string): void {
  rotateLogIfNeeded();
  const line = JSON.stringify({ at: Date.now(), type, detail }) + "\n";
  try {
    appendFileSync(LOG_FILE, line);
  } catch { /* ignore */ }
  if (type !== "check_ok") console.log(`[root-guardian] ${type}: ${detail}`);
}

// ---------------------------------------------------------------------------
// probes
// ---------------------------------------------------------------------------

/**
 * HTTP 存活：任何状态码（含 401/500）都算活；仅网络级失败算死。
 * 注：此版 Bun 的 Bun.connect 需强制 socket 参数，不可用于裸 TCP 探测。
 */
async function probeAlive(url: string, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<boolean> {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    const res = await fetch(url, { signal: ctl.signal, headers: { connection: "close" } });
    clearTimeout(t);
    void res.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// process helpers
// ---------------------------------------------------------------------------

function memAvailableMb(): number | null {
  try {
    const info = readFileSync("/proc/meminfo", "utf8");
    const m = info.match(/MemAvailable:\s+(\d+) kB/);
    return m ? Math.floor(Number(m[1]) / 1024) : null;
  } catch {
    return null;
  }
}

/**
 * 量测 dev server 真实内存占用（字节）。
 *
 * 历史坑（2026-09-25 巡检 #14 定位）：旧实现 rssOfCmdlineMatch("next","dev")
 * 取 /proc 里**第一个**同时含 "next" 与 "dev" 的进程——那恰好是 dev.sh 留下的
 * shell 包装进程 `bash -c next dev -p 3000 | tee dev.log`（约 2.8MB）。于是
 * rssNow 永远远低于 1.8GB 阈值，devRssOverCount 永远为 0，**预防性 OOM 重启
 * 实际上是死代码**（worklog 里「内存爬升根因未解、阈值未实测」的真身）。
 * 真正吃内存的是被改名的 `next-server (v16.1.3)`（cmdline 不含 "next dev"），
 * 所以这里显式匹配 next-server / node+next+dev，排除 shell 包装与 postcss 子进程，
 * 并取整棵进程树里的最大值（只测一个进程会漏掉 Turbopack 的真实占用）。
 */
function devRssBytes(): number | null {
  let max: number | null = null;
  for (const entry of readdirSafe("/proc")) {
    let cmdline: string;
    try {
      cmdline = readFileSync(path.join("/proc", entry, "cmdline"), "utf8").replace(/\0/g, " ");
    } catch { continue; }
    if (!cmdline) continue;
    const lc = cmdline.toLowerCase();
    // 排除 shell 包装（dev.sh 的 `bash -c next dev ... | tee`）与 Turbopack 的 postcss helper
    if (lc.includes("bash -c") || lc.includes("sh -c") || lc.includes("postcss")) continue;
    // 真正的 dev server：改名后的 next-server；或 node 直跑的 next CLI
    if (!(lc.includes("next-server") || (lc.includes("next") && lc.includes("dev") && lc.includes("node")))) continue;
    try {
      const m = readFileSync(path.join("/proc", entry, "status"), "utf8").match(/VmRSS:\s+(\d+)\s+kB/);
      if (!m) continue;
      const bytes = Number(m[1]) * 1024;
      if (max === null || bytes > max) max = bytes;
    } catch { /* 进程刚退出 —— 跳过 */ }
  }
  return max;
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir).filter((e: string) => /^\d+$/.test(e));
  } catch {
    return [];
  }
}

/** /proc/<pid>/cwd 的真实工作目录（读不到返回 null）。 */
function procCwd(pid: string): string | null {
  try {
    return readlinkSync(path.join("/proc", pid, "cwd"));
  } catch {
    return null;
  }
}

/**
 * 判断某进程是否属于 dev server 进程树（预防性重启的击杀目标）。
 *
 * 两个实战坑（2026-09-25 干跑实测）：
 *   ① `bun run dev` 的 cmdline 里**不含目录信息**，所以旧代码那句
 *      `!cmdline.includes("mini-services")` 永远为真——panel-watchdog 和
 *      ws-relay 的包装进程（cwd 在 mini-services/ 下）会被一起 TERM。改用
 *      /proc/<pid>/cwd 判定：cwd 落在 mini-services/ 下的一律不碰。
 *   ② 真正的服务进程被 Next 改名为 `next-server (v16.1.3)`，cmdline 不含
 *      "next dev"——旧代码 TERM/KILL 都打不到它，端口 :3000 不释放，
 *      reviveDev 重拉的新实例会漂移到 :3001（worklog 记载过的「内存寄生虫」
 *      故障模式）。现在显式把 next-server 纳入击杀目标。
 */
function isDevServerProc(pid: string, cmdline: string): boolean {
  if (cmdline.includes("root-guardian") || cmdline.includes("panel-watchdog") || cmdline.includes("ws-relay")) return false;
  const cwd = procCwd(pid);
  if (cwd && cwd.includes("/mini-services")) return false;
  if (cmdline.includes("next-server") || cmdline.includes("next dev")) return true;
  // dev.sh 的 `bun run dev` 包装：只有 cwd 正好是项目根才算
  return cmdline.includes("bun run dev") && cwd === PROJECT_DIR;
}

function dshPidAlive(): boolean {
  try {
    for (const entry of readdirSafe("/proc")) {
      const cmdline = readFileSync(path.join("/proc", entry, "cmdline"), "utf8").replace(/\0/g, " ");
      // 收紧匹配：旧条件（含 "dsh"/"web"/"3080" 三个子串）会被任何一条
      // 含这些字样的 shell 命令（grep/ps/agent 探针）误命中，于是 dsh 真死了
      // 也判成"活着"→ 跳过复活。要求命中 dsh 的安装路径才算。
      const looksLikeDsh = cmdline.includes("bin/dsh") || cmdline.includes("deepseek-ai/dsh");
      if (looksLikeDsh && cmdline.includes(" web ") && cmdline.includes("3080")) return true;
    }
  } catch { /* ignore */ }
  return false;
}

/** 双重 fork（沙箱实测：setsid/nohup 会被会话回收，双重 fork 存活）。 */
function doubleFork(cmd: string): boolean {
  try {
    const proc = Bun.spawn(["bash", "-c", cmd], {
      stdout: "ignore", stderr: "ignore", stdin: "ignore",
    });
    void proc.exited;
    return true;
  } catch (err) {
    log("spawn_error", `${cmd} → ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// revive actions
// ---------------------------------------------------------------------------

function reviveDev(): void {
  doubleFork(`cd ${PROJECT_DIR} && (bun run dev >> ${PROJECT_DIR}/dev.log 2>&1 &)`);
}

function reviveWatchdog(): void {
  doubleFork(`cd ${PROJECT_DIR}/mini-services/panel-watchdog && (bun run dev >> ${import.meta.dir}/panel-watchdog.log 2>&1 &)`);
}

function reviveRelay(): void {
  doubleFork(`cd ${PROJECT_DIR}/mini-services/ws-relay && (bun run dev >> ${import.meta.dir}/ws-relay.log 2>&1 &)`);
}

/**
 * dsh 冷启动：dev server 不在场时的兜底拉起。必须自捕 token（否则代理栈
 * loopback 握手全挂）：dsh 把带 token 的 URL 打到 stdout，正则捕获后写
 * .web-token（0600），与 dsh-manager 行为一致。
 */
function reviveDsh(): void {
  if (dshPidAlive()) {
    log("revive_skip", "dsh: 进程已在（/proc 扫描命中），等待端口就绪");
    return;
  }
  // 安装态自愈：沙箱环境清理过 npm 全局包（实战事故：包被删 → spawn ENOENT
  // → watchdog 三次重试全部失败 → 服务长时间不可用）。二进制缺失时先触发
  // 重装，装完后下一轮探针周期自然拉起，本轮不阻塞。
  if (!dshBinUsable()) {
    log("revive_skip", "dsh: 二进制缺失，触发重装（完成后下轮自动拉起）");
    void ensureDshBinInstalled();
    return;
  }
  restoreDshConfigIfWiped();
  mkdirSync(DSH_DATA_DIR, { recursive: true });
  // .trusted-host may hold several authorities (one per line) — pass them all.
  // Self-healing: if the file was wiped by the sandbox cleaner, rebuild it from
  // DEFAULT_TRUSTED_HOSTS so public domains always survive cold starts.
  const trustedHosts: string[] = (() => {
    try {
      const t = readFileSync(DSH_TRUSTED_HOST_FILE, "utf8");
      const list = t.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
      if (list.length > 0) return list;
    } catch { /* file missing — fall through to rebuild */ }
    try {
      mkdirSync(DSH_HOME, { recursive: true });
      writeFileSync(DSH_TRUSTED_HOST_FILE, DEFAULT_TRUSTED_HOSTS.join("\n") + "\n", { mode: 0o600 });
      log("trusted_host_restored", `清理器删除检测：.trusted-host 已用内置默认重建（${DEFAULT_TRUSTED_HOSTS.length} 个域名）`);
    } catch { /* best effort */ }
    return [...DEFAULT_TRUSTED_HOSTS];
  })();
  const trustArgs = trustedHosts.flatMap((h) => ["--trusted-host", h]);
  try {
    const proc = Bun.spawn(
      [DSH_BIN, "web", "--no-open", "--port", "3080", ...trustArgs],
      { cwd: DSH_DATA_DIR, env: { ...process.env, DSH_HOME }, detached: true, stdout: "pipe", stderr: "pipe", stdin: "ignore" },
    );
    proc.unref();
    const decoder = new TextDecoder();
    const tokenStream = async (stream: ReadableStream<Uint8Array> | null) => {
      if (!stream) return;
      try {
        const reader = stream.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const text = decoder.decode(value);
          try { appendFileSync(DSH_LOG_FILE, text); } catch { /* ignore */ }
          const m = text.match(/token=([A-Za-z0-9_-]+)/);
          if (m) {
            try { writeFileSync(DSH_TOKEN_FILE, m[1], { mode: 0o600 }); } catch { /* ignore */ }
            log("dsh_token", "冷启动 dsh token 已捕获并写入 .web-token");
          }
        }
      } catch { /* stream ended */ }
    };
    void tokenStream(proc.stdout);
    void tokenStream(proc.stderr);
    log("revive", `dsh 冷启动 spawn pid=${proc.pid} trusted-hosts=${trustedHosts.join(",")}`);
  } catch (err) {
    log("spawn_error", `dsh → ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------------------------------------------------------------------------
// preventive dev-server memory restart
// ---------------------------------------------------------------------------

/**
 * 彻底清场 dev server 进程树：TERM → 等端口释放（maxWaitSec 秒）→ KILL 残余。
 * 供两处调用：① guardian 拉起 dev 前的净场（防 :3001 漂移寄生虫，Task 18）；
 * ② 预防性内存重启（原逻辑内联，行为不变）。
 */
async function killDevTree(maxWaitSec: number): Promise<void> {
  try {
    for (const entry of readdirSafe("/proc")) {
      const cmdline = readFileSync(path.join("/proc", entry, "cmdline"), "utf8").replace(/\0/g, " ");
      if (isDevServerProc(entry, cmdline)) {
        try { process.kill(Number(entry), "SIGTERM"); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  for (let i = 0; i < maxWaitSec; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (portOwnerPid(3000) === null) return;
  }
  try {
    for (const entry of readdirSafe("/proc")) {
      const cmdline = readFileSync(path.join("/proc", entry, "cmdline"), "utf8").replace(/\0/g, " ");
      if (isDevServerProc(entry, cmdline)) { try { process.kill(Number(entry), "SIGKILL"); } catch { /* ignore */ } }
    }
  } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 1500));
}

async function maybePreventiveRestart(): Promise<void> {
  if (preventiveRestartAt && Date.now() - preventiveRestartAt < DEV_PREVENTIVE_COOLDOWN_MS) return;
  const rss = devRssBytes();
  if (rss === null) { devRssOverCount = 0; return; }
  if (rss > DEV_RSS_RESTART_BYTES) {
    devRssOverCount += 1;
    if (devRssOverCount < DEV_RSS_CONSECUTIVE) return;
    devRssOverCount = 0;
    preventiveRestartAt = Date.now();
    log("preventive_restart", `dev server RSS ${(rss / 1024 / 1024).toFixed(0)}MB 连续 ${DEV_RSS_CONSECUTIVE} 次超阈值，优雅重启（先 TERM 后重拉）`);
    await killDevTree(15);
    // 重拉（dev 状态会由下一轮探活自然收敛；这里直接重置计数避免立刻误判）
    services.dev.consecutiveFails = 0;
    reviveDev();
    log("preventive_restart_done", "dev server 已重拉，等待端口就绪");
  } else {
    devRssOverCount = 0;
  }
}

// ---------------------------------------------------------------------------
// core loop
// ---------------------------------------------------------------------------

function recentReviveCount(s: SvcState): number {
  const oneHourAgo = Date.now() - 3600_000;
  s.reviveTimestamps = s.reviveTimestamps.filter((t) => t > oneHourAgo);
  return s.reviveTimestamps.length;
}

const PROBE_URLS: Record<string, string> = {
  dev: "http://127.0.0.1:3000/api/dsh/status",
  dsh: "http://127.0.0.1:3080/",
  watchdog: "http://127.0.0.1:3090/",
  relay: "http://127.0.0.1:3095/healthz",
};

async function checkAndHeal(key: string): Promise<void> {
  const s = services[key];
  const t0 = Date.now();
  const alive = await probeAlive(PROBE_URLS[key], s.probeTimeoutMs);
  s.alive = alive;
  s.lastProbeAt = Date.now();
  s.lastAliveLatencyMs = Date.now() - t0;
  if (alive) {
    if (s.consecutiveFails > 0) log("recovered", `${s.label} 恢复响应`);
    s.consecutiveFails = 0;
    s.lastOkAt = Date.now();
    return;
  }
  s.consecutiveFails += 1;
  if (s.consecutiveFails < s.failThreshold) {
    s.lastNote = `fail ${s.consecutiveFails}/${s.failThreshold}`;
    return;
  }
  // 决定是否由本守护动手
  // dsh：dev 存活时委托进程内 dsh-watchdog（持有 token 捕获/抑制位/收养逻辑，
  // 实测 20s 自愈且避免双 spawner）。但若委托后持续失联（watchdog 无能为力，
  // 如二进制被删 ENOENT），连续 4 次失败（~80s）后 guardian 介入兜底。
  const devAlive = services.dev.alive === true;
  if (key === "dsh" && devAlive && s.consecutiveFails < 4) {
    s.lastNote = "dev 存活，委托进程内 dsh-watchdog 处理";
    return;
  }
  if (key === "dsh" && devAlive && s.consecutiveFails >= 4) {
    log("revive_escalate", `dsh 委托超时（连续 ${s.consecutiveFails} 次失联，watchdog 无能为力），guardian 介入兜底`);
    void ensureDshBinInstalled();
  }
  // relay：不委托——进程内 ws-relay-manager 的 90s 定时器在 dev server 中
  // 实测从不触发（历史零自愈记录），guardian 直接负责（20s 级恢复）。
  if (s.reviving) return;
  const mem = memAvailableMb();
  if (mem !== null && mem < MIN_MEM_AVAILABLE_MB) {
    s.lastNote = `内存不足（${mem}MB），跳过拉起防 OOM 抖动`;
    log("heal_skipped", `${s.label}: ${s.lastNote}`);
    return;
  }
  if (s.lastReviveAt && Date.now() - s.lastReviveAt < s.cooldownMs) {
    s.lastNote = "冷却期内";
    return;
  }
  if (recentReviveCount(s) >= s.maxPerHour) {
    s.lastNote = `小时上限 ${s.maxPerHour} 次已用尽`;
    log("heal_skipped", `${s.label}: ${s.lastNote}`);
    return;
  }
  s.reviving = true;
  s.lastReviveAt = Date.now();
  s.reviveTimestamps.push(Date.now());
  s.revives += 1;
  try {
    log("revive", `${s.label} 连续 ${s.consecutiveFails} 次失联，执行拉起`);
    if (key === "dev") {
      // 先清干净旧进程树再拉起（Task 18 教训：旧实例假死但仍占 :3000 时，
      // 直接双 fork 会漂移 :3001 成寄生虫，之后靠 dedupe 反复追杀，拉长故障）
      await killDevTree(12);
      reviveDev();
    }
    else if (key === "dsh") reviveDsh();
    else if (key === "watchdog") reviveWatchdog();
    else if (key === "relay") reviveRelay();
    s.lastNote = "已执行拉起，等待恢复";
  } finally {
    s.reviving = false;
  }
}

async function tick(): Promise<void> {
  // dev 与 dsh 并行探测/拉起（冷启动时两者都要尽快动起来）
  await Promise.all([checkAndHeal("dev"), checkAndHeal("dsh"), checkAndHeal("watchdog"), checkAndHeal("relay")]);
  // dev 预防性内存重启只在 dev 本轮探活为健康时评估（死亡场景交给 revive 路径）
  if (services.dev.alive === true) await maybePreventiveRestart();
  dedupeNextDev(services.dev.alive === true);
  // dsh 组合查找补丁校验（重装/升级覆盖包后自动补回，幂等、命中标记即跳过）
  ensureDshComboPatch();
  // dsh 配置快照（内部 10 分钟节流，防沙箱清理导致用户配置丢失）
  backupDshConfig();
}

/**
 * next dev 去重：dev 被两个守护（guardian + panel-watchdog）竞争拉起时，
 * 后启动的实例发现 :3000 被占会漂移到 3001 继续跑，成为内存寄生虫。
 *
 * 三个实测约束（本轮踩坑后修正）：
 *  1. 同一实例是「bash 包装 + node next dev」父子两进程（dev 脚本含
 *     `| tee dev.log`），cmdline 都匹配 —— 必须按祖先树聚类成实例，
 *     不能按匹配数计数（否则把父子当副本误杀）；
 *  2. :3000 属主必须用 socket 归属（/proc/net/tcp inode → pid）定位，
 *     PID 新旧在并行 fork 下不可靠（实测杀错过存活实例）；
 *  3. 仅 dev 探活健康时执行 + 连续 2 周期确认，防瞬态窗口误杀。
 */
let dedupeCooldown = 0;
let dedupeSightings = 0;

function ppidOf(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const m = status.match(/PPid:\s+(\d+)/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function portOwnerPid(port: number): number | null {
  try {
    const hexPort = port.toString(16).toUpperCase().padStart(4, "0");
    // next dev 绑定 IPv6 通配（[::]:3000），监听记录在 tcp6 —— 两张表都要扫
    for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
      let content: string;
      try {
        content = readFileSync(table, "utf8");
      } catch {
        continue;
      }
      for (const line of content.split("\n")) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 10) continue;
        if (cols[3] !== "0A") continue; // LISTEN
        if ((cols[1]?.split(":")[1] ?? "").toUpperCase() !== hexPort) continue;
        const inode = cols[9];
        for (const entry of readdirSafe("/proc")) {
          try {
            for (const fd of readdirSync(`/proc/${entry}/fd`)) {
              const link = readlinkSync(`/proc/${entry}/fd/${fd}`);
              if (link === `socket:[${inode}]`) return Number(entry);
            }
          } catch { /* vanished */ }
        }
      }
    }
  } catch { /* ignore */ }
  return null;
}

function dedupeNextDev(devAlive: boolean): void {
  if (Date.now() < dedupeCooldown) return;
  if (!devAlive) { dedupeSightings = 0; return; }
  try {
    const pids: number[] = [];
    for (const entry of readdirSafe("/proc")) {
      const cmdline = readFileSync(path.join("/proc", entry, "cmdline"), "utf8").replace(/\0/g, " ");
      // 匹配三种真实形态：bash 包装（"next dev -p 3000 …"）、node 启动器
      // （".bin/next dev -p 3000"）、改名的服务进程（"next-server (v16…)"）。
      // 不能用裸 "next"+"dev" —— .next/dev/build/postcss.js 会误匹配（实测）。
      const isDevInstance =
        (cmdline.includes("next dev") && cmdline.includes("3000")) ||
        cmdline.includes("next-server");
      if (isDevInstance) pids.push(Number(entry));
    }
    if (pids.length === 0) { dedupeSightings = 0; return; }
    // 祖先树聚类：一个实例 = 匹配集合中互不为祖先的「根」进程（含其全部匹配后代）
    const pidSet = new Set(pids);
    const roots = pids.filter((p) => {
      let cur = p;
      for (let i = 0; i < 16; i++) {
        const pp = ppidOf(cur);
        if (pp === null || pp <= 1) return true;
        if (pidSet.has(pp)) return false; // 祖先也是匹配进程 → 非根
        cur = pp;
      }
      return true;
    });
    if (roots.length <= 1) { dedupeSightings = 0; return; }
    dedupeSightings += 1;
    if (dedupeSightings < 2) return; // 连续 2 个周期确认
    const owner = portOwnerPid(3000);
    if (owner === null) {
      log("dedupe_skip", "多实例但无法定位 :3000 属主，不动作");
      dedupeSightings = 0;
      dedupeCooldown = Date.now() + 60_000;
      return;
    }
    // 属主根 = 包含属主进程（或其祖先）的那个根
    const ownerRoot = roots.find((root) => {
      let cur: number | null = owner;
      for (let i = 0; i < 16 && cur !== null; i++) {
        if (cur === root) return true;
        cur = ppidOf(cur);
      }
      return false;
    });
    if (ownerRoot === undefined) {
      log("dedupe_skip", `属主 ${owner} 不在任何根的后代中，不动作`);
      dedupeSightings = 0;
      dedupeCooldown = Date.now() + 60_000;
      return;
    }
    const strays = roots.filter((r) => r !== ownerRoot);
    if (strays.length === 0) { dedupeSightings = 0; return; }
    // TERM 漂移根及其全部后代（含 tee 等管道辅助进程，防孤儿 node 继续漂移占内存）
    const killList = new Set<number>();
    const collectDescendants = (root: number): void => {
      if (killList.has(root)) return;
      killList.add(root);
      for (const entry of readdirSafe("/proc")) {
        const pp = ppidOf(Number(entry));
        if (pp === root) collectDescendants(Number(entry));
      }
    };
    for (const root of strays) collectDescendants(root);
    log("dedupe", `发现 ${roots.length} 个 dev 实例树，:3000 属主树根=${ownerRoot}，TERM 漂移树 ${[...killList].join(",")}`);
    for (const pid of killList) { try { process.kill(pid, "SIGTERM"); } catch { /* ignore */ } }
    dedupeSightings = 0;
    dedupeCooldown = Date.now() + 60_000;
  } catch { /* ignore */ }
}

function loop(): void {
  tick().catch((err) => log("tick_error", err instanceof Error ? err.message : String(err))).finally(() => {
    setTimeout(loop, CHECK_INTERVAL_MS);
  });
}

/**
 * 开机预检（Task 18 加固）：guardian 启动时不等探针失败累计，直接对四个
 * 服务各探一次，死了立刻拉起 / 触发安装。此前冷启动路径要等 2-4 个探针周期
 * （40-80s）才动手，白白拉长沙箱重启后的恢复窗口（实战 ~2.4 分钟 → 预期 <1 分钟）。
 * 非冷启动场景（bun --hot 重载、代码更新重启）全绿时预检无任何副作用。
 */
async function preflight(): Promise<void> {
  const results = await Promise.all([
    probeAlive(PROBE_URLS.dev, services.dev.probeTimeoutMs),
    probeAlive(PROBE_URLS.dsh, services.dsh.probeTimeoutMs),
    probeAlive(PROBE_URLS.watchdog, services.watchdog.probeTimeoutMs),
    probeAlive(PROBE_URLS.relay, services.relay.probeTimeoutMs),
  ]);
  const [devOk, dshOk, watchdogOk, relayOk] = results;
  log("preflight", `dev=${devOk} dsh=${dshOk} watchdog=${watchdogOk} relay=${relayOk}`);
  if (!devOk) { await killDevTree(8); reviveDev(); log("preflight", "dev :3000 未响应 → 已净场拉起"); }
  if (!dshOk) {
    restoreDshConfigIfWiped();
    if (!dshBinUsable()) {
      log("preflight", "dsh 二进制缺失 → 预检触发安装（完成后自动拉起）");
      void ensureDshBinInstalled();
    } else {
      reviveDsh();
      log("preflight", "dsh :3080 未响应 → 已冷启动拉起");
    }
  }
  if (!watchdogOk) { reviveWatchdog(); log("preflight", "panel-watchdog :3090 未响应 → 已拉起"); }
  if (!relayOk) { reviveRelay(); log("preflight", "ws-relay :3095 未响应 → 已拉起"); }
  ensureDshComboPatch();
}

// ---------------------------------------------------------------------------
// status endpoint
// ---------------------------------------------------------------------------

Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") {
      return Response.json({ ok: true, uptimeMs: Date.now() - startedAt });
    }
    if (url.pathname === "/") {
      return Response.json({
        guardian: { startedAt, uptimeMs: Date.now() - startedAt, memAvailableMb: memAvailableMb() },
        services: Object.fromEntries(
          Object.values(services).map((s) => [s.key, {
            label: s.label, alive: s.alive, consecutiveFails: s.consecutiveFails,
            lastProbeAt: s.lastProbeAt, lastOkAt: s.lastOkAt, lastAliveLatencyMs: s.lastAliveLatencyMs,
            revives: s.revives, lastReviveAt: s.lastReviveAt, note: s.lastNote,
          }]),
        ),
        preventive: { devRssOverCount, lastPreventiveRestartAt: preventiveRestartAt, rssNow: devRssBytes() },
      });
    }
    return new Response("root-guardian: use / or /healthz", { status: 404 });
  },
});

log("start", `root-guardian listening on :${PORT}（全栈守护：dev/dsh/watchdog/relay，预防性内存重启阈值 1.8GB）`);
preflight()
  .catch((err) => log("preflight_error", err instanceof Error ? err.message : String(err)))
  .finally(() => loop());
