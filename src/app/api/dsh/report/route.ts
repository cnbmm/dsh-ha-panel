import { NextResponse } from "next/server";
import { statSync, existsSync, readFileSync } from "fs";
import os from "os";
import { getDshStatus, getLogTail, DSH_PROFILE_CONFIG } from "@/lib/dsh-manager";
import { getWatchdogInfo } from "@/lib/dsh-watchdog";
import { getLiveSamples, readMemInfo, readDiskUsage } from "@/lib/system-metrics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * One-click diagnostic report (Markdown) bundling everything needed to
 * troubleshoot the dsh deployment: service status, system snapshot, watchdog
 * stats, config summary and the log tail. The config file CONTENT is
 * intentionally NOT included (it may reference secrets); only metadata +
 * enabled patch entry ids — the report is safe to share.
 */
export async function GET() {
  try {
    const status = await getDshStatus();
    const watchdog = getWatchdogInfo();
    const samples = getLiveSamples();
    const mem = readMemInfo();
    const disk = readDiskUsage();
    const latest = samples.length > 0 ? samples[samples.length - 1] : null;

    const lines: string[] = [];
    const p = (s = "") => lines.push(s);
    const pad = (n: number) => String(n).padStart(2, "0");
    const fmtTime = (ts: number | null | undefined) => {
      if (!ts) return "—";
      const d = new Date(ts);
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    };
    const gb = (n: number) => `${(n / 1024 ** 3).toFixed(2)} GB`;
    const mb = (n: number) => `${(n / 1024 ** 2).toFixed(1)} MB`;

    p("# DeepSeek Harness 诊断报告");
    p();
    p(`- 生成时间：${fmtTime(Date.now())}`);
    p(`- 主机：${os.hostname()} (${os.type()} ${os.release()} · ${os.arch()})`);
    p("- 面板：Next.js 控制面板 @ 端口 3000");
    p();

    p("## 1. 服务状态");
    p();
    p(`- dsh 版本：${status.version ?? "未检测到"}`);
    p(`- 运行状态：${status.running ? "运行中" : "已停止"}`);
    p(`- 进程 PID：${status.pid ?? "—"}`);
    p(`- 端口：${status.port}`);
    p(`- 已运行时长：${status.uptimeMs ? `${Math.round(status.uptimeMs / 1000)} 秒` : "—"}`);
    p(`- 鉴权凭据：${status.tokenAvailable ? "已生成" : "未生成"}`);
    p(
      `- 凭据权限安全：${
        status.credentialsSecure === null
          ? "文件不存在"
          : status.credentialsSecure
            ? "0600 ✓"
            : "过宽 ✗（建议 chmod 600）"
      }`,
    );
    p(`- DSH_HOME：${status.home}`);
    p(`- Profile 配置：${status.profileConfig}`);
    p();

    p("## 2. 看门狗");
    p();
    p(`- 状态：${watchdog.enabled ? `已启用（每 ${Math.round(watchdog.intervalMs / 1000)}s 巡检）` : "未启用"}`);
    p(`- 最近巡检：${fmtTime(watchdog.lastCheckAt)}`);
    p(`- 最近存活确认：${fmtTime(watchdog.lastOkAt)}`);
    p(`- 累计自愈：${watchdog.recoveries} 次（失败 ${watchdog.failures} 次）`);
    p(`- 最近自愈：${fmtTime(watchdog.lastRecoveryAt)}`);
    p();

    p("## 3. 系统资源快照");
    p();
    p(
      `- CPU 核心数：${os.cpus().length} · 系统负载：${os
        .loadavg()
        .map((n) => n.toFixed(2))
        .join(" / ")}`,
    );
    p(`- 主机运行时长：${Math.round(os.uptime() / 60)} 分钟`);
    p(`- 内存：${gb(mem.memTotal - mem.memAvailable)} / ${gb(mem.memTotal)} 已用`);
    if (disk) p(`- 磁盘 (/)：${gb(disk.total - disk.free)} / ${gb(disk.total)} 已用`);
    if (latest) {
      p(
        `- 面板采样（${fmtTime(latest.t)}）：CPU ${(latest.cpu * 100).toFixed(0)}% · 内存 ${(latest.mem * 100).toFixed(0)}% · dsh RSS ${mb(latest.rss)}`,
      );
      p(`- 面板采样点数：${samples.length}`);
    } else {
      p("- 面板采样：暂无");
    }
    p();

    p("## 4. 配置概要");
    p();
    try {
      if (existsSync(DSH_PROFILE_CONFIG)) {
        const st = statSync(DSH_PROFILE_CONFIG);
        const content = readFileSync(DSH_PROFILE_CONFIG, "utf8");
        const ids = [...content.matchAll(/^\s*-\s+id:\s*(.+?)\s*$/gm)]
          .filter((m) => !m[0].trimStart().startsWith("#"))
          .map((m) => m[1]);
        p(`- 文件：${DSH_PROFILE_CONFIG}`);
        p(`- 大小：${st.size} 字节 · 修改时间：${fmtTime(st.mtimeMs)}`);
        p(`- 启用的 patch 条目（${ids.length}）：${ids.length ? ids.join("、") : "无"}`);
      } else {
        p(`- 文件不存在：${DSH_PROFILE_CONFIG}`);
      }
    } catch {
      p("- 配置文件读取失败");
    }
    p();

    p("## 5. 生命周期事件（最近 15 条）");
    p();
    try {
      const { db } = await import("@/lib/db");
      const events = await db.lifecycleEvent.findMany({
        orderBy: [{ ts: "desc" }, { id: "desc" }],
        take: 15,
      });
      if (events.length === 0) {
        p("(暂无事件记录)");
      } else {
        for (const e of events) {
          p(`- ${fmtTime(e.ts.getTime())} · ${e.type}${e.detail ? ` · ${e.detail}` : ""}`);
        }
      }
    } catch {
      p("(事件数据库暂不可用)");
    }
    p();

    p("## 6. 面板守护进程（panel-watchdog）");
    p();
    try {
      const res = await fetch("http://127.0.0.1:3090/", {
        signal: AbortSignal.timeout(2500),
        cache: "no-store",
      });
      const g = (await res.json()) as {
        pid?: number;
        startedAt?: number;
        panel?: { alive?: boolean; consecutiveFails?: number; lastOkAtLabel?: string | null };
        stats?: { totalChecks?: number; totalRestarts?: number; restartsLastHour?: number };
        memAvailableMb?: number | null;
      };
      p(`- 状态：运行中（pid=${g.pid ?? "?"}，端口 3090，启动于 ${g.startedAt ? fmtTime(g.startedAt) : "—"}）`);
      p(`- 面板心跳：${g.panel?.alive ? "存活" : `失联（连续失败 ${g.panel?.consecutiveFails ?? "?"} 次）`}`);
      p(`- 最近成功心跳：${g.panel?.lastOkAtLabel ?? "—"}`);
      p(`- 累计巡检 ${g.stats?.totalChecks ?? 0} 次 · 守护重启 ${g.stats?.totalRestarts ?? 0} 次（最近一小时 ${g.stats?.restartsLastHour ?? 0} 次）`);
      if (g.memAvailableMb != null) p(`- 系统可用内存：${g.memAvailableMb} MB（低于 600MB 时守护重启自动熔断）`);
    } catch {
      p("- 状态：未响应（端口 3090）——面板失联时将无人自动恢复");
    }
    p();

    p("## 7. dsh 日志尾部（最近 60 行）");
    p();
    p("```");
    const tail = getLogTail(60).trimEnd();
    p(tail || "(空)");
    p("```");
    p();
    p("> 提示：本报告不包含配置文件内容与 API 密钥，可安全分享。完整日志可在面板「日志」页下载。");

    const d = new Date();
    const filename = `dsh-diagnostic-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.md`;
    return new NextResponse(lines.join("\n"), {
      status: 200,
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
        "cache-control": "no-store",
      },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "unknown error" },
      { status: 500 },
    );
  }
}
