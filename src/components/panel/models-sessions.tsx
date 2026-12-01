"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import { useToast } from "@/hooks/use-toast";
import {
  Bot,
  Boxes,
  CheckCircle2,
  CircleDashed,
  Cpu,
  ExternalLink,
  Gauge,
  Info,
  Layers,
  Loader2,
  MessageSquare,
  Plug,
  RefreshCw,
  Search,
  Star,
  Stethoscope,
  AlertTriangle,
  XCircle,
} from "lucide-react";

// ── dsh RPC 数据形状（防御式类型）──────────────────────────────────────────

interface ProviderInfo {
  id: string;
  name?: string;
}

interface ConfigurableProvider {
  provider: string;
  displayName?: string;
  settingsNs?: string;
  declared?: boolean;
}

interface ReasoningEffort {
  id: string;
  name?: string;
  description?: string;
}

interface ModelEntry {
  id: string;
  name?: string;
  description?: string;
  input?: string[];
  reasoning?: { efforts?: ReasoningEffort[]; defaultEffort?: string };
}

interface ModelGroup {
  id: string;
  name?: string;
  models?: ModelEntry[];
}

interface ModelCatalog {
  default?: { provider?: string; model?: string };
  routableProviders?: string[];
  groups?: ModelGroup[];
}

interface AgentPreset {
  id: string;
  name?: string;
  description?: string;
  isDefault?: boolean;
  trust?: string;
}

interface SessionItem {
  sessionId?: string;
  updatedAt?: number;
  running?: boolean;
  blank?: boolean;
  cwd?: string;
  origin?: string;
}

interface RuntimeData {
  providers: ProviderInfo[] | null;
  configurable: ConfigurableProvider[] | null;
  catalog: ModelCatalog | null;
  presets: AgentPreset[] | null;
  sessions: SessionItem[] | null;
}

// ── Provider 健康探测（/api/dsh/providers-health）───────────────────

interface ProviderCheck {
  ok: boolean;
  level: "ok" | "info" | "warn" | "error";
  text: string;
}

interface ProviderHealthItem {
  id: string;
  label: string | null;
  routable: boolean;
  inConfig: boolean;
  kind: "builtin" | "custom";
  level: "ok" | "info" | "warn" | "error";
  checks: ProviderCheck[];
}

interface ProviderHealthResponse {
  rpcOk: boolean;
  configParseError: string | null;
  configFound: boolean;
  envPidCount: number;
  providers: ProviderHealthItem[];
}

const HEALTH_LEVEL_META: Record<
  ProviderHealthItem["level"],
  { icon: React.ReactNode; chip: string; label: string }
> = {
  ok: { icon: <CheckCircle2 className="h-3.5 w-3.5" />, chip: "text-emerald-600 dark:text-emerald-400", label: "健康" },
  info: { icon: <Info className="h-3.5 w-3.5" />, chip: "text-sky-600 dark:text-sky-400", label: "提示" },
  warn: { icon: <AlertTriangle className="h-3.5 w-3.5" />, chip: "text-amber-600 dark:text-amber-400", label: "警告" },
  error: { icon: <XCircle className="h-3.5 w-3.5" />, chip: "text-red-600 dark:text-red-400", label: "错误" },
};

const CHECK_LEVEL_ICON: Record<ProviderCheck["level"], React.ReactNode> = {
  ok: <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-500" />,
  info: <Info className="h-3 w-3 shrink-0 text-sky-500" />,
  warn: <AlertTriangle className="h-3 w-3 shrink-0 text-amber-500" />,
  error: <XCircle className="h-3 w-3 shrink-0 text-red-500" />,
};

async function fetchProviderHealth(): Promise<ProviderHealthResponse | null> {
  try {
    const res = await fetch("/api/dsh/providers-health", { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as ProviderHealthResponse;
  } catch {
    return null;
  }
}

type LoadState = "loading" | "ready" | "unreachable";

async function rpc<T>(method: string): Promise<T | null> {
  try {
    const res = await fetch("/api/dsh/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method }),
      cache: "no-store",
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { ok?: boolean; value?: T };
    return json.ok ? (json.value ?? null) : null;
  } catch {
    return null;
  }
}

function asArray<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

function relativeTime(ts: number | undefined): string {
  if (!ts || !Number.isFinite(ts)) return "—";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

export function ModelsSessions({ dshRunning }: { dshRunning: boolean }) {
  const [data, setData] = useState<RuntimeData>({
    providers: null,
    configurable: null,
    catalog: null,
    presets: null,
    sessions: null,
  });
  const [state, setState] = useState<LoadState>("loading");
  const [refreshing, setRefreshing] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [health, setHealth] = useState<ProviderHealthResponse | null>(null);
  const { toast } = useToast();
  const mountedRef = useRef(true);

  const fetchAll = useCallback(async () => {
    const [providers, configurable, catalog, presetsRes, sessions, healthRes] = await Promise.all([
      rpc<ProviderInfo[]>("llm/listProviders"),
      rpc<ConfigurableProvider[]>("llm/listConfigurableProviders"),
      rpc<ModelCatalog>("session/modelCatalog"),
      rpc<{ presets?: AgentPreset[] }>("agentPresets/list"),
      rpc<{ items?: SessionItem[] }>("session/list"),
      fetchProviderHealth(),
    ]);
    if (!mountedRef.current) return;
    const gotAny = providers !== null || catalog !== null || sessions !== null;
    setData({
      providers,
      configurable,
      catalog,
      presets: presetsRes?.presets ?? null,
      sessions: asArray(sessions?.items),
    });
    if (healthRes !== null) setHealth(healthRes);
    setState(gotAny ? "ready" : "unreachable");
    setLastUpdated(Date.now());
    setRefreshing(false);
  }, []);

  // 手动/定时轮询：带 spinner；首次挂载由 effect 直接拉取（初始 loading 态覆盖）
  const poll = useCallback(() => {
    setRefreshing(true);
    void fetchAll();
  }, [fetchAll]);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    const tick = () => {
      if (!cancelled) void fetchAll();
    };
    tick();
    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, [fetchAll, dshRunning]);

  // 15s auto refresh (paused when the tab is hidden)
  useEffect(() => {
    if (!autoRefresh) return;
    const t = setInterval(() => {
      if (!document.hidden) poll();
    }, 15_000);
    return () => clearInterval(t);
  }, [autoRefresh, poll]);

  const copyModelId = useCallback(
    (id: string) => {
      navigator.clipboard.writeText(id).then(
        () => toast({ title: "模型 ID 已复制", description: id }),
        () => toast({ title: "复制失败", description: "请手动选择复制" }),
      );
    },
    [toast],
  );

  const configuredIds = useMemo(
    () => new Set(asArray(data.providers).map((p) => p.id)),
    [data.providers],
  );

  const filteredConfigurable = useMemo(() => {
    const list = asArray(data.configurable);
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (p) =>
        p.provider?.toLowerCase().includes(q) ||
        p.displayName?.toLowerCase().includes(q),
    );
  }, [data.configurable, query]);

  const totalModels = useMemo(
    () =>
      asArray(data.catalog?.groups).reduce(
        (acc, g) => acc + asArray(g.models).length,
        0,
      ),
    [data.catalog],
  );

  if (state === "loading") {
    return (
      <div className="flex items-center justify-center py-16 text-neutral-500">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 读取 dsh 运行时数据…
      </div>
    );
  }

  if (state === "unreachable") {
    return (
      <Card className="border-dashed">
        <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
          <CircleDashed className="h-8 w-8 text-neutral-300 dark:text-neutral-700" />
          <div>
            <p className="text-sm font-medium">无法连接 dsh RPC</p>
            <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
              DeepSeek Harness 尚未就绪。请先在「概览」页启动服务，或稍后重试。
            </p>
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setState("loading");
              void fetchAll();
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" /> 重试
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {/* ── 工具行 ── */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2 text-xs text-neutral-500 dark:text-neutral-400">
          {refreshing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
          )}
          <span>
            实时读取 dsh RPC
            {lastUpdated && (
              <span className="ml-1 text-neutral-400">
                · {new Date(lastUpdated).toLocaleTimeString("zh-CN")}
              </span>
            )}
          </span>
        </div>
        <div className="ml-auto flex items-center gap-3">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-neutral-500 dark:text-neutral-400">
            <Switch checked={autoRefresh} onCheckedChange={setAutoRefresh} aria-label="自动刷新" />
            15s 自动刷新
          </label>
          <Button size="sm" variant="outline" className="h-8 gap-1.5 text-xs" onClick={poll}>
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} /> 刷新
          </Button>
        </div>
      </div>

      {/* ── Provider 状态 ── */}
      <Card className="transition-shadow hover:shadow-md">
        <CardHeader className="pb-3">
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            <Plug className="h-4 w-4" /> 模型 Provider
            <Badge variant="outline" className="font-mono text-[10px]">
              已配置 {asArray(data.providers).length}
            </Badge>
            <Badge variant="outline" className="font-mono text-[10px]">
              可配置 {asArray(data.configurable).length}
            </Badge>
          </CardTitle>
          <CardDescription>
            「已配置」为 dsh 当前可路由的 Provider；添加自定义模型后这里会实时出现。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <p className="mb-2 text-xs font-medium text-neutral-500 dark:text-neutral-400">已配置</p>
            {asArray(data.providers).length === 0 ? (
              <p className="rounded-lg border border-dashed px-3 py-3 text-xs text-neutral-400">
                尚无已配置 Provider — 在 Web UI「设置 → 模型」添加后自动出现。
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {asArray(data.providers).map((p) => (
                  <span
                    key={p.id}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-xs font-medium text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300 transition-shadow hover:shadow-sm"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    {p.name ?? p.id}
                    <span className="font-mono text-[10px] opacity-60">{p.id}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
          <Separator />
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-neutral-500 dark:text-neutral-400">
                全部可配置（{filteredConfigurable.length}）
              </p>
              <div className="relative w-48 sm:w-60">
                <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-neutral-400" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索 provider…"
                  className="h-8 pl-8 text-xs"
                />
              </div>
            </div>
            <div className="max-h-64 overflow-y-auto thin-scroll rounded-lg border p-2">
              <div className="flex flex-wrap gap-1.5">
                {filteredConfigurable.map((p) => {
                  const configured = configuredIds.has(p.provider);
                  return (
                    <span
                      key={p.provider}
                      title={configured ? "已配置，可路由" : "未配置 — 需要填入 API 密钥或 patch 配置"}
                      className={`inline-flex cursor-default items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors ${
                        configured
                          ? "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300"
                          : "border-neutral-200 bg-neutral-50 text-neutral-500 hover:border-neutral-300 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400 dark:hover:border-neutral-700"
                      }`}
                    >
                      {configured && <CheckCircle2 className="h-3 w-3" />}
                      {p.displayName ?? p.provider}
                      {p.declared === false && (
                        <span className="rounded bg-neutral-200/70 px-1 font-mono text-[9px] dark:bg-neutral-800">
                          内置
                        </span>
                      )}
                    </span>
                  );
                })}
                {filteredConfigurable.length === 0 && (
                  <p className="px-2 py-4 text-xs text-neutral-400">没有匹配「{query}」的 provider</p>
                )}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* ── Provider 体检 ── */}
      {health !== null && (
        <Card className="transition-shadow hover:shadow-md">
          <CardHeader className="pb-3">
            <CardTitle className="flex flex-wrap items-center gap-2 text-base">
              <Stethoscope className="h-4 w-4" /> Provider 体检
              {health.providers.some((p) => p.level === "error" || p.level === "warn") ? (
                <Badge className="border-transparent bg-amber-100 text-[10px] text-amber-800 hover:bg-amber-100 dark:bg-amber-950/60 dark:text-amber-300">
                  {health.providers.filter((p) => p.level === "error" || p.level === "warn").length} 项待处理
                </Badge>
              ) : (
                <Badge className="border-transparent bg-emerald-100 text-[10px] text-emerald-800 hover:bg-emerald-100 dark:bg-emerald-950/60 dark:text-emerald-300">
                  全部通过
                </Badge>
              )}
            </CardTitle>
            <CardDescription>
              交叉核对 dsh 运行时、patch 配置与进程环境变量：apiKeyEnv 是否注入、baseURL/协议是否合法、patch 是否已生效。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {!health.rpcOk && (
              <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                dsh 未就绪，无法确认「已路由」状态——仅展示配置文件侧检查。
              </div>
            )}
            {health.configParseError && (
              <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300">
                <XCircle className="h-3.5 w-3.5 shrink-0" />
                patch 配置解析失败：{health.configParseError}
              </div>
            )}
            {health.providers.length === 0 && (
              <p className="rounded-lg border border-dashed px-3 py-4 text-center text-xs text-neutral-400">
                暂无可检查的 provider — 在「配置文件」中添加自定义 provider 后自动出现。
              </p>
            )}
            {health.providers.map((p) => {
              const m = HEALTH_LEVEL_META[p.level];
              return (
                <div
                  key={p.id}
                  className="rounded-lg border p-3 transition-colors hover:border-neutral-300 dark:hover:border-neutral-700"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`shrink-0 ${m.chip}`}>{m.icon}</span>
                    <span className="text-sm font-medium">{p.label ?? p.id}</span>
                    <span className="font-mono text-[10px] text-neutral-400">{p.id}</span>
                    <Badge
                      variant="outline"
                      className={`h-4 px-1 text-[9px] ${
                        p.kind === "custom"
                          ? "border-violet-300 text-violet-600 dark:border-violet-800 dark:text-violet-400"
                          : "border-neutral-300 text-neutral-500 dark:border-neutral-700 dark:text-neutral-400"
                      }`}
                    >
                      {p.kind === "custom" ? "自定义" : "内置"}
                    </Badge>
                    <Badge
                      variant="outline"
                      className={`h-4 px-1 text-[9px] ${
                        p.routable
                          ? "border-emerald-300 text-emerald-600 dark:border-emerald-800 dark:text-emerald-400"
                          : "border-neutral-300 text-neutral-400 dark:border-neutral-700"
                      }`}
                    >
                      {p.routable ? "可路由" : "未路由"}
                    </Badge>
                    <span className={`ml-auto shrink-0 text-[10px] font-medium ${m.chip}`}>{m.label}</span>
                  </div>
                  <ul className="mt-2 space-y-1 pl-6">
                    {p.checks.map((c, i) => (
                      <li key={i} className="flex items-start gap-1.5 text-[11px] leading-relaxed text-neutral-600 dark:text-neutral-400">
                        {CHECK_LEVEL_ICON[c.level]}
                        <span className={c.level === "error" ? "text-red-600 dark:text-red-400" : ""}>{c.text}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      {/* ── 模型目录 ── */}
      <Card className="transition-shadow hover:shadow-md">
        <CardHeader className="pb-3">
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            <Boxes className="h-4 w-4" /> 模型目录
            <Badge variant="outline" className="font-mono text-[10px]">
              {asArray(data.catalog?.groups).length} 组 · {totalModels} 个模型
            </Badge>
          </CardTitle>
          <CardDescription>
            当前 dsh 可路由的全部模型。点击任意模型 ID 复制，便于写进 patch 配置。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {data.catalog?.default?.model && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 dark:border-amber-900 dark:bg-amber-950/30">
              <Star className="h-4 w-4 fill-amber-400 text-amber-500" />
              <span className="text-xs font-medium text-amber-800 dark:text-amber-300">默认模型</span>
              <code className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[11px] text-amber-900 dark:bg-amber-900/50 dark:text-amber-200">
                {data.catalog.default.provider}/{data.catalog.default.model}
              </code>
              <span className="text-[11px] text-amber-700/80 dark:text-amber-400/80">
                可在 Web UI 对话框顶部或 patch 配置中切换
              </span>
            </div>
          )}
          <div className="grid gap-3 md:grid-cols-2">
            {asArray(data.catalog?.groups).map((g) => (
              <div key={g.id} className="rounded-lg border p-3 transition-colors hover:border-neutral-300 dark:hover:border-neutral-700">
                <div className="mb-2.5 flex items-center gap-2">
                  <Layers className="h-3.5 w-3.5 text-neutral-400" />
                  <span className="text-sm font-medium">{g.name ?? g.id}</span>
                  <span className="ml-auto font-mono text-[10px] text-neutral-400">
                    {asArray(g.models).length} 模型
                  </span>
                </div>
                <div className="space-y-1.5">
                  {asArray(g.models).map((m) => {
                    const efforts = asArray(m.reasoning?.efforts);
                    const isDefault = data.catalog?.default?.model === m.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => copyModelId(m.id)}
                        className="group flex w-full items-center gap-2 rounded-md border border-transparent px-2 py-1.5 text-left transition-colors hover:border-neutral-200 hover:bg-neutral-50 dark:hover:border-neutral-800 dark:hover:bg-neutral-900"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-medium">{m.name ?? m.id}</span>
                            {isDefault && (
                              <Badge className="h-4 bg-amber-500 px-1 text-[9px] text-white hover:bg-amber-500">
                                默认
                              </Badge>
                            )}
                          </div>
                          <code className="block truncate font-mono text-[10px] text-neutral-400 group-hover:text-neutral-500 dark:text-neutral-500">
                            {m.id}
                          </code>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {m.input?.includes("image") && (
                            <Badge variant="outline" className="h-4 px-1 text-[9px]">
                              图像
                            </Badge>
                          )}
                          {efforts.length > 1 && (
                            <Badge variant="outline" className="h-4 gap-0.5 px-1 font-mono text-[9px]">
                              <Gauge className="h-2.5 w-2.5" />
                              {efforts.length} 档
                            </Badge>
                          )}
                        </div>
                      </button>
                    );
                  })}
                  {asArray(g.models).length === 0 && (
                    <p className="px-2 py-2 text-xs text-neutral-400">该组暂无模型</p>
                  )}
                </div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* ── 会话列表 ── */}
      <Card className="transition-shadow hover:shadow-md">
        <CardHeader className="pb-3">
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            <MessageSquare className="h-4 w-4" /> 会话
            <Badge variant="outline" className="font-mono text-[10px]">
              {asArray(data.sessions).length}
            </Badge>
          </CardTitle>
          <CardDescription>dsh 工作区中的全部会话，按最近活动排序。</CardDescription>
        </CardHeader>
        <CardContent>
          {asArray(data.sessions).length === 0 ? (
            <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed py-10 text-center">
              <Bot className="h-8 w-8 text-neutral-300 dark:text-neutral-700" />
              <div>
                <p className="text-sm font-medium">还没有会话</p>
                <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                  打开 Harness Web UI，选择工作区后创建第一个会话；创建后会自动出现在这里。
                </p>
              </div>
              <Button size="sm" variant="outline" className="gap-1.5 text-xs" asChild>
                <a href="/dsh" target="_blank" rel="noreferrer">
                  打开 Web UI <ExternalLink className="h-3 w-3" />
                </a>
              </Button>
            </div>
          ) : (
            <div className="divide-y rounded-lg border">
              {asArray(data.sessions).map((s, i) => (
                <div key={s.sessionId ?? i} className="flex items-center gap-3 px-3 py-2.5 transition-colors hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                  <span
                    className={`inline-block h-2 w-2 shrink-0 rounded-full ${
                      s.running ? "bg-emerald-500 animate-pulse" : "bg-neutral-300 dark:bg-neutral-700"
                    }`}
                    title={s.running ? "运行中" : "空闲"}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-xs font-medium">
                        {s.origin ?? s.sessionId ?? "未命名会话"}
                      </span>
                      {s.running && (
                        <Badge className="h-4 bg-emerald-600 px-1 text-[9px] hover:bg-emerald-600">运行中</Badge>
                      )}
                      {s.blank && (
                        <Badge variant="outline" className="h-4 px-1 text-[9px] text-neutral-400">
                          空白
                        </Badge>
                      )}
                    </div>
                    {s.cwd && (
                      <code className="block truncate font-mono text-[10px] text-neutral-400">{s.cwd}</code>
                    )}
                  </div>
                  <span className="shrink-0 text-[10px] text-neutral-400">{relativeTime(s.updatedAt)}</span>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── 运行模式 ── */}
      {asArray(data.presets).length > 0 && (
        <Card className="transition-shadow hover:shadow-md">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <Cpu className="h-4 w-4" /> 运行模式（Agent Presets）
            </CardTitle>
            <CardDescription>dsh 内置的 Agent 运行模式，在 Web UI 输入框左下角切换。</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="grid gap-2 sm:grid-cols-2">
              {asArray(data.presets).map((p) => (
                <div
                  key={p.id}
                  className="rounded-lg border p-3 transition-colors hover:border-neutral-300 dark:hover:border-neutral-700"
                >
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">{p.name ?? p.id}</span>
                    {p.isDefault && (
                      <Badge variant="outline" className="h-4 border-amber-300 px-1 text-[9px] text-amber-600 dark:border-amber-800 dark:text-amber-400">
                        默认
                      </Badge>
                    )}
                    <code className="ml-auto font-mono text-[10px] text-neutral-400">{p.id}</code>
                  </div>
                  {p.description && (
                    <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-neutral-500 dark:text-neutral-400">
                      {p.description}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
