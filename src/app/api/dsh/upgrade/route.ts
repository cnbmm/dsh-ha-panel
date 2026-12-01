import { NextRequest, NextResponse } from "next/server";
import { execFile } from "child_process";
import { getDshVersion, restartDsh } from "@/lib/dsh-manager";
import { recordLifecycleEvent } from "@/lib/metrics-store";
import { applyDshComboPatch } from "@/lib/dsh-combo-patch";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Version check & one-click upgrade for the globally installed
 * `@deepseek-ai/dsh` package. `npm view` results are cached in-memory for
 * 10 minutes to avoid hammering the registry on every panel poll.
 */

const CHECK_TTL_MS = 10 * 60 * 1000;

const g = globalThis as unknown as {
  __dshUpgradeCheck?: { at: number; latest: string | null; error?: string };
  __dshUpgrading?: Promise<UpgradeResult>;
};

function npmBin(): string {
  return process.env.NPM_BIN || "npm";
}

function runNpm(args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      npmBin(),
      args,
      {
        timeout: timeoutMs,
        env: {
          ...process.env,
          PATH: `/home/z/.npm-global/bin:${process.env.PATH ?? ""}`,
        },
        maxBuffer: 1024 * 1024,
      },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout ?? "").trim());
      },
    );
  });
}

async function fetchLatestVersion(): Promise<string | null> {
  const cached = g.__dshUpgradeCheck;
  if (cached && Date.now() - cached.at < CHECK_TTL_MS) return cached.latest;
  try {
    const out = await runNpm(
      ["view", "@deepseek-ai/dsh", "version", "--registry-config", "default"],
      20_000,
    );
    const latest = out.split("\n").pop()?.trim() ?? null;
    g.__dshUpgradeCheck = { at: Date.now(), latest };
    return latest;
  } catch {
    // registry unreachable (offline sandbox) — cache the failure for a shorter while
    g.__dshUpgradeCheck = { at: Date.now() - (CHECK_TTL_MS - 60_000), latest: null, error: "registry_unreachable" };
    return null;
  }
}

function normalizeVersion(v: string | null): string | null {
  if (!v) return null;
  const m = v.match(/(\d+\.\d+\.\d+(?:-[\w.]+)?)/);
  return m ? m[1] : v.trim();
}

function cmpVersion(a: string, b: string): number {
  const pa = a.split(".").map((x) => parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

export async function GET() {
  const [currentRaw, latest] = await Promise.all([getDshVersion(), fetchLatestVersion()]);
  const current = normalizeVersion(currentRaw);
  const latestNorm = normalizeVersion(latest);
  const updateAvailable =
    current !== null && latestNorm !== null && cmpVersion(latestNorm, current) > 0;
  return NextResponse.json({
    current,
    latest: latestNorm,
    updateAvailable,
    checkedAt: g.__dshUpgradeCheck?.at ?? null,
    registryReachable: latestNorm !== null,
  });
}

interface UpgradeResult {
  ok: boolean;
  version: string | null;
  error?: string;
}

export async function POST() {
  // serialize concurrent upgrade requests
  if (g.__dshUpgrading) {
    const r = await g.__dshUpgrading;
    return NextResponse.json(r, { status: r.ok ? 200 : 500 });
  }
  g.__dshUpgrading = (async (): Promise<UpgradeResult> => {
    try {
      recordLifecycleEvent("upgrade_started");
      await runNpm(["install", "-g", "@deepseek-ai/dsh@latest"], 240_000);
      // 重装覆盖安装包 → 组合查找补丁必须补回（Task 18 事故修复），
      // 否则公网入口所有单独加载的插件 chunk 会再次 404
      const patchResult = applyDshComboPatch();
      if (patchResult === "applied") recordLifecycleEvent("dsh_patched", "upgrade 后组合查找补丁已重新应用");
      // invalidate check cache so the next GET re-reads the registry
      g.__dshUpgradeCheck = { at: Date.now(), latest: null };
      const ok = await restartDsh(45_000);
      const version = await getDshVersion();
      if (!ok) {
        recordLifecycleEvent("upgrade_failed", "安装完成但服务重启未就绪");
        return { ok: false, version, error: "升级包安装完成，但服务重启未就绪，请查看日志" };
      }
      recordLifecycleEvent("upgrade_done", `version=${version ?? "unknown"}`);
      return { ok: true, version };
    } catch (err) {
      recordLifecycleEvent(
        "upgrade_failed",
        err instanceof Error ? err.message.slice(0, 200) : "unknown",
      );
      return {
        ok: false,
        version: await getDshVersion(),
        error: err instanceof Error ? err.message.slice(0, 300) : "升级失败",
      };
    } finally {
      g.__dshUpgrading = undefined;
    }
  })();
  const r = await g.__dshUpgrading;
  return NextResponse.json(r, { status: r.ok ? 200 : 500 });
}
