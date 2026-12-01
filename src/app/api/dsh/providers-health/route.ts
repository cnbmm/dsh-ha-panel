import fs from "node:fs";
import yaml from "js-yaml";
import { callDshRpc } from "@/lib/dsh-rpc";
import { DSH_PROFILE_CONFIG, findDshPids, getDshStatus } from "@/lib/dsh-manager";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Provider configuration health probe.
 *
 * Cross-checks three sources that must agree for a custom model provider to
 * actually work at request time:
 *   1. dsh runtime (RPC llm/listProviders) — what is routable right now
 *   2. cordis.patch.yml (disk)            — what the patch layer defines
 *   3. dsh process environment (/proc)    — whether declared apiKeyEnv vars exist
 *
 * This turns "I added a provider but requests fail" into a visible, actionable
 * checklist instead of a mystery.
 */

const KNOWN_API_TYPES = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);

interface ConfigProvider {
  apiKeyEnv?: string;
  baseURL?: string;
  api?: string;
  models?: unknown;
}

interface ProviderCheck {
  ok: boolean;
  level: "ok" | "info" | "warn" | "error";
  text: string;
}

interface ProviderHealth {
  id: string;
  label: string | null;
  /** dsh can route requests to it right now (from RPC). */
  routable: boolean;
  /** Defined in cordis.patch.yml on disk. */
  inConfig: boolean;
  kind: "builtin" | "custom";
  level: "ok" | "info" | "warn" | "error";
  checks: ProviderCheck[];
}

function readDshProcessEnvVarNames(): Set<string> {
  const names = new Set<string>();
  for (const pid of findDshPids()) {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
      for (const entry of raw.split("\0")) {
        const eq = entry.indexOf("=");
        if (eq > 0) names.add(entry.slice(0, eq));
      }
    } catch {
      /* process may have exited between listing and reading — skip */
    }
  }
  return names;
}

function parseConfigProviders(): { providers: Map<string, ConfigProvider>; parseError: string | null } {
  const providers = new Map<string, ConfigProvider>();
  let content: string;
  try {
    content = fs.readFileSync(DSH_PROFILE_CONFIG, "utf8");
  } catch {
    return { providers, parseError: null }; // no config file yet — not an error
  }
  let doc: unknown;
  try {
    doc = yaml.load(content, { schema: yaml.JSON_SCHEMA });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { providers, parseError: msg };
  }
  if (!Array.isArray(doc)) return { providers, parseError: null };
  for (const entry of doc) {
    if (entry === null || typeof entry !== "object") continue;
    const config = (entry as { config?: unknown }).config;
    if (config === null || typeof config !== "object") continue;
    const provs = (config as { providers?: unknown }).providers;
    if (provs === null || typeof provs !== "object" || Array.isArray(provs)) continue;
    for (const [name, def] of Object.entries(provs as Record<string, unknown>)) {
      if (def !== null && typeof def === "object" && !Array.isArray(def)) {
        providers.set(name, def as ConfigProvider);
      } else {
        providers.set(name, {});
      }
    }
  }
  return { providers, parseError: null };
}

function looksLikeHttpUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** Build the health report. Never throws: every failure degrades to a field. */
async function buildHealth(): Promise<{
  rpcOk: boolean;
  configParseError: string | null;
  configFound: boolean;
  envPidCount: number;
  providers: ProviderHealth[];
}> {
  const { providers: configProviders, parseError } = parseConfigProviders();
  const out: ProviderHealth[] = [];

  // 1. Ask dsh what it can route right now (may fail if service is down)
  let rpcOk = false;
  let routableIds: string[] = [];
  let labelById = new Map<string, string | null>();
  try {
    const { result } = await callDshRpc<{ id: string; name?: string }[]>({
      method: "llm/listProviders",
    });
    rpcOk = result.ok;
    if (result.ok && Array.isArray(result.value)) {
      routableIds = result.value.map((p) => String(p?.id ?? "")).filter(Boolean);
      labelById = new Map(result.value.map((p) => [String(p?.id ?? ""), typeof p?.name === "string" ? p.name : null]));
    }
  } catch {
    rpcOk = false;
  }

  const configFound = configProviders.size > 0;
  const envNames = readDshProcessEnvVarNames();
  const envPidCount = findDshPids().length;
  const status = getDshStatus();

  // 2. Health for each config-defined (custom) provider
  for (const [id, def] of configProviders) {
    const routable = routableIds.includes(id);
    const checks: ProviderCheck[] = [];

    if (typeof def.apiKeyEnv === "string" && def.apiKeyEnv.length > 0) {
      if (envNames.size === 0 && status.running) {
        checks.push({ ok: false, level: "warn", text: `无法读取 dsh 进程环境（/proc），未能确认 ${def.apiKeyEnv}` });
      } else if (envNames.has(def.apiKeyEnv)) {
        checks.push({ ok: true, level: "ok", text: `密钥环境变量 ${def.apiKeyEnv} 已注入 dsh 进程` });
      } else {
        checks.push({
          ok: false,
          level: "error",
          text: `环境变量 ${def.apiKeyEnv} 未注入 dsh 进程 — 请求将因缺少密钥失败，请设置后重启 dsh`,
        });
      }
    } else {
      checks.push({ ok: true, level: "info", text: "未声明 apiKeyEnv（凭据可由 Web UI 配置或上层提供）" });
    }

    if (typeof def.baseURL === "string" && def.baseURL.length > 0) {
      if (looksLikeHttpUrl(def.baseURL)) {
        checks.push({ ok: true, level: "ok", text: `baseURL 合法（${def.baseURL}）` });
      } else {
        checks.push({ ok: false, level: "error", text: `baseURL 不是合法的 http(s) 地址：${def.baseURL}` });
      }
    } else {
      checks.push({ ok: true, level: "info", text: "未设置 baseURL（使用提供商默认端点）" });
    }

    if (typeof def.api === "string" && def.api.length > 0) {
      if (KNOWN_API_TYPES.has(def.api)) {
        checks.push({ ok: true, level: "ok", text: `协议 ${def.api}` });
      } else {
        checks.push({
          ok: false,
          level: "error",
          text: `未知协议 ${def.api}（可用：${Array.from(KNOWN_API_TYPES).join(" | ")}）`,
        });
      }
    } else {
      checks.push({ ok: true, level: "info", text: "未指定协议（默认 openai-completions）" });
    }

    const modelCount = Array.isArray(def.models) ? def.models.length : 0;
    if (modelCount > 0) {
      checks.push({ ok: true, level: "ok", text: `声明了 ${modelCount} 个模型` });
    }

    if (!routable && rpcOk) {
      checks.push({
        ok: false,
        level: "warn",
        text: "patch 已定义但 dsh 尚未路由该 provider — 可能需要内联重启或检查 patch 语法",
      });
    }

    const level: ProviderHealth["level"] = checks.some((c) => c.level === "error")
      ? "error"
      : checks.some((c) => c.level === "warn")
        ? "warn"
        : "ok";
    out.push({
      id,
      label: labelById.get(id) ?? id,
      routable,
      inConfig: true,
      kind: "custom",
      level,
      checks,
    });
  }

  // 3. Health for routable providers not in config (built-in / other layers)
  for (const id of routableIds) {
    if (configProviders.has(id)) continue;
    const builtin = id.includes("deepseek") || id === "openai-official" || id.includes("official");
    out.push({
      id,
      label: labelById.get(id) ?? id,
      routable: true,
      inConfig: false,
      kind: "builtin",
      level: "ok",
      checks: [
        {
          ok: true,
          level: "ok",
          text: builtin ? "内置/官方凭据，由 dsh 直接管理" : "已由其他配置层提供并可路由",
        },
      ],
    });
  }

  return {
    rpcOk,
    configParseError: parseError,
    configFound,
    envPidCount,
    providers: out,
  };
}

export async function GET() {
  try {
    const health = await buildHealth();
    return Response.json(health, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return Response.json({ ok: false, error: msg }, { status: 500 });
  }
}
