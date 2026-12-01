/**
 * panel-watchdog — 面板心跳守护（独立于 Next.js 进程树的安全网）。
 *
 * 背景：dsh 有面板内看门狗自愈（dsh-watchdog.ts），但 dev server 本身没有——
 * 一旦 OOM kill 或崩溃，面板与 dsh 一起失联且无人拉起。本 mini-service 以
 * 独立 bun 进程常驻（3090 端口），持续心跳探测面板：
 *
 *   - 每 CHECK_INTERVAL_MS 探测一次 GET http://127.0.0.1:3000/api/dsh/status
 *     （任何 HTTP 响应都算存活；只有网络级失败才计为失联）
 *   - 连续 FAIL_THRESHOLD 次失联 → 守护重启面板：
 *       双重 fork `(bun run dev &)`（沙箱实测：setsid/nohup 会被会话回收，
 *       双重 fork 存活）+ 内存护栏（MemAvailable 不足则跳过，防 OOM 抖动）
 *   - 限流：冷却 COOLDOWN_MS、每小时最多 MAX_RESTARTS_PER_HOUR 次
 *   - 同时探活最外层 root-guardian(:3096)：连续 2 次无响应 → 双重 fork 拉起。
 *     guardian 是 dev/dsh/relay/watchdog 的总兜底，但它自己此前只有「dev 启动时
 *     收养一次」+「15 分钟外部 cron」两层监护——它中途猝死时最长可裸奔 15 分钟
 *     （2026-09-25 05:18 实测：guardian 被 SIGTERM 后正是 cron 才把它拉回来）。
 *     本探针把这条路径压到 ~60s，并与 guardian 形成「面板守护 ⇄ guardian 互监」。
 *   - 全部动作写 JSONL 日志（guard.log），状态经 3090 HTTP 暴露供面板展示
 *
 * 状态端点：GET http://127.0.0.1:3090/ → JSON（面板经 /api/dsh/panel-guard 代理）
 */

import { appendFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import path from "node:path";

const PORT = 3090;
const PROJECT_DIR = "/home/z/my-project";
const PANEL_URL = "http://127.0.0.1:3000/api/dsh/status";
const LOG_FILE = path.join(import.meta.dir, "guard.log");

const CHECK_INTERVAL_MS = 30_000;
const CHECK_TIMEOUT_MS = 6_000;
const FAIL_THRESHOLD = 3; // 连续 3 次失联（约 90s）才动手
const COOLDOWN_MS = 120_000; // 一次重启尝试后的冷却期
const MAX_RESTARTS_PER_HOUR = 3;
const MIN_MEM_AVAILABLE_MB = 600; // 内存不足时不重启（防 OOM 恶性循环）
const VERIFY_DELAY_MS = 20_000; // 重启后等待再验证

// --- root-guardian(:3096) 互监 ---
const GUARDIAN_DIR = path.join(PROJECT_DIR, "mini-services", "root-guardian");
const GUARDIAN_HEALTH_URL = "http://127.0.0.1:3096/healthz";
const GUARDIAN_STDOUT_LOG = path.join(GUARDIAN_DIR, "guardian-stdout.log");
const GUARDIAN_PROBE_TIMEOUT_MS = 3_000;
const GUARDIAN_FAIL_THRESHOLD = 2; // 连续 2 次（约 60s）才动手
const GUARDIAN_COOLDOWN_MS = 120_000;
const GUARDIAN_MAX_REVIVES_PER_HOUR = 4;
const GUARDIAN_VERIFY_DELAY_MS = 6_000; // guardian 起监听很快，6s 足够

interface GuardEvent {
  at: number;
  type:
    | "start"
    | "check_ok"
    | "check_fail"
    | "restart_attempt"
    | "restart_success"
    | "restart_failed"
    | "restart_skipped"
    | "guardian_ok"
    | "guardian_check_fail"
    | "guardian_revive_attempt"
    | "guardian_revive_success"
    | "guardian_revive_failed"
    | "guardian_revive_skipped";
  detail: string;
}

interface GuardState {
  startedAt: number;
  lastCheckAt: number | null;
  lastOkAt: number | null;
  lastFailAt: number | null;
  lastOkLatencyMs: number | null;
  consecutiveFails: number;
  totalChecks: number;
  totalRestarts: number;
  lastRestartAt: number | null;
  restartTimestamps: number[];
  // root-guardian 互监状态
  guardianAlive: boolean | null;
  guardianLastProbeAt: number | null;
  guardianLastOkAt: number | null;
  guardianConsecutiveFails: number;
  guardianRevives: number;
  guardianLastReviveAt: number | null;
  guardianReviveTimestamps: number[];
  events: GuardEvent[];
  memAvailableMb: number | null;
}

const state: GuardState = {
  startedAt: Date.now(),
  lastCheckAt: null,
  lastOkAt: null,
  lastFailAt: null,
  lastOkLatencyMs: null,
  consecutiveFails: 0,
  totalChecks: 0,
  totalRestarts: 0,
  lastRestartAt: null,
  restartTimestamps: [],
  guardianAlive: null,
  guardianLastProbeAt: null,
  guardianLastOkAt: null,
  guardianConsecutiveFails: 0,
  guardianRevives: 0,
  guardianLastReviveAt: null,
  guardianReviveTimestamps: [],
  events: [],
  memAvailableMb: null,
};

function log(type: GuardEvent["type"], detail: string): void {
  const ev: GuardEvent = { at: Date.now(), type, detail };
  state.events.push(ev);
  if (state.events.length > 100) state.events.splice(0, state.events.length - 100);
  const line = JSON.stringify(ev) + "\n";
  try {
    appendFileSync(LOG_FILE, line);
  } catch {
    /* ignore */
  }
  console.log(`[panel-watchdog] ${type}: ${detail}`);
}

function readMemAvailableMb(): number | null {
  try {
    const m = readFileSync("/proc/meminfo", "utf8");
    const match = m.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    return match ? Math.round(Number(match[1]) / 1024) : null;
  } catch {
    return null;
  }
}

async function probePanel(): Promise<boolean> {
  const started = Date.now();
  try {
    const res = await fetch(PANEL_URL, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    // Consume body so the socket is released; any HTTP status = alive.
    try {
      await res.arrayBuffer();
    } catch {
      /* ignore */
    }
    state.lastOkLatencyMs = Date.now() - started;
    return true;
  } catch {
    return false;
  }
}

/** 探活最外层 root-guardian：/healthz 返回 2xx 才算活。 */
async function probeGuardian(): Promise<boolean> {
  try {
    const res = await fetch(GUARDIAN_HEALTH_URL, {
      signal: AbortSignal.timeout(GUARDIAN_PROBE_TIMEOUT_MS),
    });
    try {
      await res.arrayBuffer();
    } catch {
      /* ignore */
    }
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * TCP-level port check. If something still ACCEPTS connections on 3000 while
 * HTTP is unresponsive, the process is hung — restarting `next dev` then would
 * make it drift to port 3001 (port-in-use fallback) and the panel would never
 * come back on 3000. In that case we skip and keep logging.
 */
async function isPortOccupied(timeoutMs = 2000): Promise<boolean> {
  try {
    const conn = await Promise.race([
      Bun.connect({ hostname: "127.0.0.1", port: 3000 }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), timeoutMs)),
    ]);
    conn.end();
    return true;
  } catch {
    return false;
  }
}

async function restartPanel(): Promise<boolean> {
  if (await isPortOccupied()) {
    log(
      "restart_skipped",
      "端口 3000 仍有进程监听但 HTTP 无响应（疑似挂起），跳过重启以防 next dev 漂移到 3001",
    );
    return false;
  }
  state.memAvailableMb = readMemAvailableMb();
  if (state.memAvailableMb !== null && state.memAvailableMb < MIN_MEM_AVAILABLE_MB) {
    log(
      "restart_skipped",
      `可用内存不足（${state.memAvailableMb}MB < ${MIN_MEM_AVAILABLE_MB}MB），跳过本轮重启以防 OOM 恶性循环`,
    );
    return false;
  }
  log("restart_attempt", "面板连续失联，执行守护重启（双重 fork bun run dev）");
  try {
    const proc = Bun.spawn(
      ["bash", "-c", `cd ${PROJECT_DIR} && (bun run dev >> ${PROJECT_DIR}/dev.log 2>&1 &)`],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    );
    await proc.exited;
  } catch (err) {
    log("restart_failed", `重启命令执行失败: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  // Wait for the dev server to come up, then verify.
  await new Promise((r) => setTimeout(r, VERIFY_DELAY_MS));
  const ok = await probePanel();
  if (ok) {
    log("restart_success", `面板已恢复响应（延迟 ${state.lastOkLatencyMs ?? "?"}ms）`);
    return true;
  }
  // Give it a second chance within this attempt (dev cold start can be slow)
  await new Promise((r) => setTimeout(r, VERIFY_DELAY_MS));
  const ok2 = await probePanel();
  if (ok2) {
    log("restart_success", "面板已恢复响应（冷启动较慢，二次验证通过）");
    return true;
  }
  log("restart_failed", "重启后 40s 面板仍未响应，将在冷却期后重试");
  return false;
}

async function checkGuardian(): Promise<void> {
  state.guardianLastProbeAt = Date.now();
  const alive = await probeGuardian();
  if (alive) {
    if (state.guardianConsecutiveFails >= GUARDIAN_FAIL_THRESHOLD) {
      log("guardian_ok", "root-guardian 恢复响应（未经本守护操作，可能被外部/cron 恢复）");
    }
    state.guardianConsecutiveFails = 0;
    state.guardianLastOkAt = Date.now();
    state.guardianAlive = true;
    return;
  }

  state.guardianAlive = false;
  state.guardianConsecutiveFails++;
  log(
    "guardian_check_fail",
    `root-guardian :3096 无响应（连续 ${state.guardianConsecutiveFails}/${GUARDIAN_FAIL_THRESHOLD} 次）`,
  );
  if (state.guardianConsecutiveFails < GUARDIAN_FAIL_THRESHOLD) return;

  // 限流：冷却 + 每小时上限
  const now = Date.now();
  if (state.guardianLastReviveAt && now - state.guardianLastReviveAt < GUARDIAN_COOLDOWN_MS) {
    return; // 冷却中
  }
  state.guardianReviveTimestamps = state.guardianReviveTimestamps.filter((t) => now - t < 3600_000);
  if (state.guardianReviveTimestamps.length >= GUARDIAN_MAX_REVIVES_PER_HOUR) {
    log(
      "guardian_revive_skipped",
      `一小时内已拉起 root-guardian ${state.guardianReviveTimestamps.length} 次，达到上限，本轮跳过`,
    );
    return;
  }
  state.guardianLastReviveAt = now;
  state.guardianReviveTimestamps.push(now);
  state.guardianRevives++;

  log("guardian_revive_attempt", "root-guardian 连续失联，双重 fork 拉起（bun index.ts）");
  try {
    const proc = Bun.spawn(
      ["bash", "-c", `cd ${GUARDIAN_DIR} && (bun index.ts >> ${GUARDIAN_STDOUT_LOG} 2>&1 &)`],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    );
    await proc.exited;
  } catch (err) {
    log("guardian_revive_failed", `拉起命令执行失败: ${err instanceof Error ? err.message : String(err)}`);
    state.guardianConsecutiveFails = 1;
    return;
  }

  await new Promise((r) => setTimeout(r, GUARDIAN_VERIFY_DELAY_MS));
  if (await probeGuardian()) {
    log("guardian_revive_success", "root-guardian 已恢复响应");
    state.guardianConsecutiveFails = 0;
    state.guardianLastOkAt = Date.now();
    state.guardianAlive = true;
  } else {
    log("guardian_revive_failed", `拉起后 ${GUARDIAN_VERIFY_DELAY_MS / 1000}s 仍无响应，将在冷却期后重试`);
    state.guardianConsecutiveFails = 1;
  }
}

async function checkOnce(): Promise<void> {
  state.totalChecks++;
  state.lastCheckAt = Date.now();
  state.memAvailableMb = readMemAvailableMb();

  // 最外层 guardian 的互监：独立于面板健康状态，不能被下面的 early return 跳过
  await checkGuardian();

  const alive = await probePanel();
  if (alive) {
    if (state.consecutiveFails >= FAIL_THRESHOLD) {
      log("check_ok", "面板恢复响应（未经守护操作，可能被外部恢复）");
    }
    state.consecutiveFails = 0;
    state.lastOkAt = Date.now();
    return;
  }

  state.consecutiveFails++;
  state.lastFailAt = Date.now();
  log("check_fail", `面板失联（连续 ${state.consecutiveFails}/${FAIL_THRESHOLD} 次）`);

  if (state.consecutiveFails < FAIL_THRESHOLD) return;

  // Rate limiting
  const now = Date.now();
  if (state.lastRestartAt && now - state.lastRestartAt < COOLDOWN_MS) {
    return; // still cooling down
  }
  state.restartTimestamps = state.restartTimestamps.filter((t) => now - t < 3600_000);
  if (state.restartTimestamps.length >= MAX_RESTARTS_PER_HOUR) {
    log("restart_skipped", `一小时内已重启 ${state.restartTimestamps.length} 次，达到上限，本轮跳过`);
    return;
  }

  state.lastRestartAt = now;
  state.restartTimestamps.push(now);
  state.totalRestarts++;
  const ok = await restartPanel();
  // After an attempt, require the full threshold again before the next action
  // (set to 1 so a persistently dead panel retries after ~2 more cycles).
  state.consecutiveFails = ok ? 0 : 1;
}

async function loop(): Promise<void> {
  while (true) {
    try {
      await checkOnce();
    } catch (err) {
      log("check_fail", `巡检异常: ${err instanceof Error ? err.message : String(err)}`);
    }
    await new Promise((r) => setTimeout(r, CHECK_INTERVAL_MS));
  }
}

function fmtTime(ts: number | null): string | null {
  return ts ? new Date(ts).toLocaleString("zh-CN", { hour12: false }) : null;
}

Bun.serve({
  port: PORT,
  async fetch() {
    const body = {
      ok: true,
      service: "panel-watchdog",
      pid: process.pid,
      startedAt: state.startedAt,
      config: {
        checkIntervalMs: CHECK_INTERVAL_MS,
        failThreshold: FAIL_THRESHOLD,
        cooldownMs: COOLDOWN_MS,
        maxRestartsPerHour: MAX_RESTARTS_PER_HOUR,
        minMemAvailableMb: MIN_MEM_AVAILABLE_MB,
      },
      panel: {
        url: PANEL_URL,
        alive: state.lastOkAt !== null && state.consecutiveFails === 0,
        consecutiveFails: state.consecutiveFails,
        lastOkAt: state.lastOkAt,
        lastOkAtLabel: fmtTime(state.lastOkAt),
        lastFailAtLabel: fmtTime(state.lastFailAt),
        lastOkLatencyMs: state.lastOkLatencyMs,
      },
      stats: {
        totalChecks: state.totalChecks,
        totalRestarts: state.totalRestarts,
        lastRestartAtLabel: fmtTime(state.lastRestartAt),
        restartsLastHour: state.restartTimestamps.filter((t) => Date.now() - t < 3600_000).length,
      },
      guardian: {
        url: GUARDIAN_HEALTH_URL,
        alive: state.guardianAlive,
        consecutiveFails: state.guardianConsecutiveFails,
        lastProbeAtLabel: fmtTime(state.guardianLastProbeAt),
        lastOkAtLabel: fmtTime(state.guardianLastOkAt),
        revives: state.guardianRevives,
        lastReviveAtLabel: fmtTime(state.guardianLastReviveAt),
        revivesLastHour: state.guardianReviveTimestamps.filter((t) => Date.now() - t < 3600_000).length,
        failThreshold: GUARDIAN_FAIL_THRESHOLD,
      },
      memAvailableMb: state.memAvailableMb,
      recentEvents: state.events.slice(-20).reverse(),
    };
    return Response.json(body, { headers: { "cache-control": "no-store" } });
  },
});

log(
  "start",
  `面板守护已启动 pid=${process.pid} port=${PORT}（每 ${CHECK_INTERVAL_MS / 1000}s 心跳；互监 root-guardian :3096，阈值 ${GUARDIAN_FAIL_THRESHOLD} 次）`,
);
void loop();
