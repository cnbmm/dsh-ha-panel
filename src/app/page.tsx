"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTheme } from "next-themes";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { ConfigEditor } from "@/components/panel/config-editor";
import { EventTimeline } from "@/components/panel/event-timeline";
import { LogViewer } from "@/components/panel/log-viewer";
import { ModelsSessions } from "@/components/panel/models-sessions";
import { SystemMonitor } from "@/components/panel/system-monitor";
import { ThemeToggle } from "@/components/theme-toggle";
import { UpgradeCard } from "@/components/panel/upgrade-card";
import {
  Activity,
  Boxes,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileDown,
  HeartPulse,
  KeyRound,
  LifeBuoy,
  Loader2,
  RefreshCw,
  Server,
  ShieldCheck,
  ShieldAlert,
  Terminal,
  XCircle,
} from "lucide-react";

interface DshStatus {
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
  tokenUrl: string | null;
  watchdog?: {
    enabled: boolean;
    intervalMs: number;
    lastCheckAt: number | null;
    lastOkAt: number | null;
    lastRecoveryAt: number | null;
    recoveries: number;
    failures: number;
  };
}

interface PanelGuardInfo {
  available: boolean;
  pid?: number;
  startedAt?: number;
  panel?: {
    alive: boolean;
    consecutiveFails: number;
    lastOkAtLabel: string | null;
    lastOkLatencyMs: number | null;
  };
  stats?: {
    totalChecks: number;
    totalRestarts: number;
    restartsLastHour: number;
  };
  memAvailableMb?: number | null;
}

const CONFIG_EXAMPLE = `# $DSH_HOME/profiles/web/cordis.patch.yml
# 自定义模型 API 示例（OpenAI 兼容网关）
- id: llm-pi-ai
  config:
    providers:
      my-gateway:                # 小写 provider id，永久不可改
        apiKeyEnv: MY_API_KEY    # 或改用 Web UI 中直接粘贴密钥
        api: openai-completions  # openai-completions | openai-responses | anthropic-messages
        baseURL: https://your-gateway.example/v1
        # 多数中转网关需要这两行兼容开关：
        compat:
          supportsDeveloperRole: false
          maxTokensField: max_tokens
        models:
          - id: my-model
          - id: my-vision-model
            input: [text, image]`;

function formatUptime(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h} 小时 ${m} 分 ${s % 60} 秒`;
  if (m > 0) return `${m} 分 ${s % 60} 秒`;
  return `${s} 秒`;
}

export default function Home() {
  const [status, setStatus] = useState<DshStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [acting, setActing] = useState<"start" | "restart" | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [guard, setGuard] = useState<PanelGuardInfo | null>(null);
  const { toast } = useToast();
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/dsh/status", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        setStatus(data);
      }
    } catch {
      /* keep last known status */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    timerRef.current = setInterval(refresh, 5000);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [refresh]);

  // realtime uptime tick (1s) so the counter moves between polls
  useEffect(() => {
    tickRef.current = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      if (tickRef.current) clearInterval(tickRef.current);
    };
  }, []);

  // panel-guard heartbeat status (independent mini-service, :3090)
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const res = await fetch("/api/dsh/panel-guard", { cache: "no-store" });
        if (res.ok && !cancelled) setGuard(await res.json());
      } catch {
        /* keep last known */
      }
    };
    void load();
    const t = setInterval(() => {
      if (!document.hidden) void load();
    }, 15_000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, []);

  const act = useCallback(
    async (kind: "start" | "restart") => {
      setActing(kind);
      try {
        const res = await fetch(`/api/dsh/${kind}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ trustedHost: typeof window !== "undefined" ? window.location.host : null }),
        });
        const data = await res.json();
        if (data.status) setStatus(data.status);
        toast({
          title: kind === "start" ? (data.ok ? "服务已就绪" : "启动未完成") : data.ok ? "重启成功" : "重启未完成",
          description: data.ok
            ? `dsh web 正在端口 ${data.status?.port ?? 3080} 上运行`
            : (data.error ?? "请查看日志排查"),
        });
      } catch {
        toast({ title: "操作失败", description: "网络错误，请重试" });
      } finally {
        setActing(null);
        refresh();
      }
    },
    [toast, refresh],
  );

  const copyText = useCallback(
    (text: string, label: string) => {
      navigator.clipboard.writeText(text).then(
        () => toast({ title: `${label}已复制` }),
        () => toast({ title: "复制失败", description: "请手动选择复制" }),
      );
    },
    [toast],
  );

  const [downloadingReport, setDownloadingReport] = useState(false);
  const [activeTab, setActiveTab] = useState("overview");
  const downloadReport = useCallback(async () => {
    if (downloadingReport) return;
    setDownloadingReport(true);
    try {
      const res = await fetch("/api/dsh/report", { cache: "no-store" });
      if (!res.ok) throw new Error();
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.headers.get("content-disposition")?.match(/filename="(.+)"/)?.[1] ?? "dsh-diagnostic.md";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast({ title: "诊断报告已生成", description: "Markdown 格式，不含密钥，可安全分享" });
    } catch {
      toast({ title: "诊断报告生成失败", description: "请稍后重试", variant: "destructive" });
    } finally {
      setDownloadingReport(false);
    }
  }, [downloadingReport, toast]);

  const running = status?.running ?? false;
  const liveUptime = status?.startedAt ? formatUptime(now - status.startedAt) : null;

  // Keyboard shortcuts: 1–5 switch tabs, T toggles theme. Ignored while the
  // user is typing in an input/textarea/select or with modifier keys held.
  const { resolvedTheme, setTheme } = useTheme();
  useEffect(() => {
    const TAB_ORDER = ["overview", "runtime", "models", "config", "logs"];
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (
        t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.tagName === "SELECT" ||
          t.isContentEditable)
      ) {
        return;
      }
      const idx = Number(e.key) - 1;
      if (idx >= 0 && idx < TAB_ORDER.length) {
        setActiveTab(TAB_ORDER[idx]);
        return;
      }
      if (e.key === "t" || e.key === "T") {
        setTheme(resolvedTheme === "dark" ? "light" : "dark");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [resolvedTheme, setTheme]);

  return (
    <div className="min-h-screen flex flex-col bg-neutral-50 dark:bg-neutral-950">
      {/* Header */}
      <header className="sticky top-0 z-20 border-b bg-white/85 dark:bg-neutral-900/85 backdrop-blur supports-[backdrop-filter]:bg-white/70 dark:supports-[backdrop-filter]:bg-neutral-900/70">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-3.5 flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="h-10 w-10 rounded-xl bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 flex items-center justify-center shrink-0 shadow-sm">
              <Terminal className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <h1 className="text-base sm:text-lg font-semibold tracking-tight truncate">
                DeepSeek Harness 控制面板
              </h1>
              <p className="text-xs text-neutral-500 dark:text-neutral-400 truncate">
                dsh · 一切皆插件的 Agent 运行时 · 已部署于本云服务器
              </p>
            </div>
          </div>
          <div className="ml-auto flex items-center gap-2">
            {status?.version && (
              <Badge variant="outline" className="font-mono hidden sm:inline-flex">
                v{status.version}
              </Badge>
            )}
            {status?.port && (
              <Badge variant="outline" className="font-mono hidden md:inline-flex">
                :{status.port}
              </Badge>
            )}
            {loading ? (
              <Badge variant="outline">
                <Loader2 className="h-3 w-3 animate-spin" /> 检测中
              </Badge>
            ) : running ? (
              <Badge className="bg-emerald-600 hover:bg-emerald-600 text-white gap-1.5">
                <span className="pulse-dot inline-block h-1.5 w-1.5 rounded-full bg-emerald-200" />
                运行中
              </Badge>
            ) : (
              <Badge variant="destructive">
                <XCircle className="h-3 w-3" /> 已停止
              </Badge>
            )}
            <ThemeToggle />
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl flex-1 px-4 sm:px-6 py-6">
        <Tabs value={activeTab} onValueChange={setActiveTab} className="animate-in fade-in slide-in-from-bottom-2 duration-500">
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <TabsList className="grid h-10 w-full grid-cols-5 p-1 sm:inline-flex sm:w-auto">
            <TabsTrigger value="overview" className="px-1 text-[13px] gap-1 sm:px-4 sm:text-sm sm:gap-1.5">
              <Server className="h-3.5 w-3.5" /> 概览
            </TabsTrigger>
            <TabsTrigger value="runtime" className="px-1 text-[13px] gap-1 sm:px-4 sm:text-sm sm:gap-1.5">
              <Boxes className="h-3.5 w-3.5" />
              <span className="sm:hidden">数据</span>
              <span className="hidden sm:inline">模型与会话</span>
            </TabsTrigger>
            <TabsTrigger value="models" className="px-1 text-[13px] gap-1 sm:px-4 sm:text-sm sm:gap-1.5">
              <KeyRound className="h-3.5 w-3.5" />
              <span className="sm:hidden">指南</span>
              <span className="hidden sm:inline">模型配置指南</span>
            </TabsTrigger>
            <TabsTrigger value="config" className="px-1 text-[13px] gap-1 sm:px-4 sm:text-sm sm:gap-1.5">
              <Terminal className="h-3.5 w-3.5" /> 配置文件
            </TabsTrigger>
            <TabsTrigger value="logs" className="px-1 text-[13px] gap-1 sm:px-4 sm:text-sm sm:gap-1.5">
              <Activity className="h-3.5 w-3.5" /> 日志
            </TabsTrigger>
            </TabsList>
            <span
              className="hidden items-center gap-1.5 text-[10px] text-neutral-400 dark:text-neutral-600 lg:flex"
              title="键盘快捷键：数字 1–5 切换页签，T 切换深浅主题（输入框内不触发）"
            >
              {[
                ["1", "概览"],
                ["2", "数据"],
                ["3", "指南"],
                ["4", "配置"],
                ["5", "日志"],
                ["T", "主题"],
              ].map(([key, label]) => (
                <span key={key} className="flex items-center gap-1">
                  <kbd className="rounded border bg-neutral-100 px-1 py-px font-mono text-[9px] text-neutral-500 shadow-sm dark:bg-neutral-900 dark:text-neutral-400">
                    {key}
                  </kbd>
                  {label}
                </span>
              ))}
            </span>
          </div>

          {/* ── Overview ─────────────────────────────────────────────── */}
          <TabsContent value="overview" className="mt-0 space-y-6 focus-visible:outline-none">
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-base">
                  <Server className="h-4 w-4" /> 服务状态
                </CardTitle>
                <CardDescription>
                  dsh Web UI 通过服务端口 {status?.port ?? 3080} 提供，由面板进程托管拉起，会话期间常驻。
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  {[
                    { label: "运行状态", value: running ? "运行中" : status ? "已停止" : "—" },
                    { label: "进程 PID", value: status?.pid ? String(status.pid) : "—" },
                    { label: "已运行时长", value: liveUptime ?? "—" },
                    {
                      label: "鉴权凭据",
                      value: status?.tokenAvailable ? "已生成" : "待启动生成",
                    },
                  ].map((item) => (
                    <div
                      key={item.label}
                      className="rounded-lg border bg-white dark:bg-neutral-900 px-3 py-2.5 transition-colors hover:border-neutral-300 dark:hover:border-neutral-700"
                    >
                      <div className="text-xs text-neutral-500 dark:text-neutral-400">{item.label}</div>
                      <div className="mt-0.5 text-sm font-medium font-mono truncate">{item.value}</div>
                    </div>
                  ))}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button asChild disabled={!running}>
                    <a href={status?.tokenUrl ?? "/dsh"} target="_blank" rel="noreferrer">
                      <ExternalLink className="h-4 w-4" /> 打开 Harness Web UI
                    </a>
                  </Button>
                  <Button variant="outline" onClick={() => act("start")} disabled={acting !== null}>
                    {acting === "start" ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <CheckCircle2 className="h-4 w-4" />
                    )}
                    启动服务
                  </Button>
                  <Button variant="outline" onClick={() => act("restart")} disabled={acting !== null}>
                    {acting === "restart" ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <RefreshCw className="h-4 w-4" />
                    )}
                    重启服务
                  </Button>
                  <Button variant="outline" onClick={downloadReport} disabled={downloadingReport} title="生成 Markdown 诊断报告（含状态/资源/事件/日志，不含密钥）">
                    {downloadingReport ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileDown className="h-4 w-4" />}
                    诊断报告
                  </Button>
                </div>
                {status?.watchdog?.enabled && (
                  <div
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-cyan-200/70 bg-cyan-50/60 px-3 py-2 text-[11px] text-cyan-800 dark:border-cyan-900/60 dark:bg-cyan-950/30 dark:text-cyan-300"
                    role="status"
                  >
                    <span className="flex items-center gap-1.5 font-medium">
                      <LifeBuoy className="h-3.5 w-3.5" /> 看门狗已启用
                    </span>
                    <span className="text-cyan-700/80 dark:text-cyan-400/80">
                      每 {Math.round(status.watchdog.intervalMs / 1000)}s 巡检 · 累计自愈 {status.watchdog.recoveries} 次
                      {status.watchdog.failures > 0 ? ` · 失败 ${status.watchdog.failures} 次` : ""}
                      {status.watchdog.lastCheckAt
                        ? ` · 最近巡检 ${new Date(status.watchdog.lastCheckAt).toLocaleTimeString("zh-CN", { hour12: false })}`
                        : ""}
                    </span>
                  </div>
                )}
                {guard && (
                  <div
                    className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-3 py-2 text-[11px] ${
                      guard.available
                        ? "border-violet-200/70 bg-violet-50/60 text-violet-800 dark:border-violet-900/60 dark:bg-violet-950/30 dark:text-violet-300"
                        : "border-amber-300/70 bg-amber-50/60 text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300"
                    }`}
                    role="status"
                  >
                    <span className="flex items-center gap-1.5 font-medium">
                      <HeartPulse className="h-3.5 w-3.5" />
                      {guard.available ? "面板守护运行中" : "面板守护未运行"}
                    </span>
                    {guard.available && guard.panel && guard.stats ? (
                      <span className="opacity-80">
                        30s 心跳 · 最近成功心跳 {guard.panel.lastOkAtLabel?.split(" ")[1] ?? "—"}
                        {guard.panel.lastOkLatencyMs != null ? `（${guard.panel.lastOkLatencyMs}ms）` : ""}
                        · 巡检 {guard.stats.totalChecks} 次
                        {guard.stats.totalRestarts > 0 ? ` · 守护重启 ${guard.stats.totalRestarts} 次` : ""}
                        {guard.memAvailableMb != null ? ` · 可用内存 ${guard.memAvailableMb}MB` : ""}
                      </span>
                    ) : (
                      <span className="opacity-80">
                        面板失联时将无人自动恢复——请检查 mini-services/panel-watchdog（:3090）
                      </span>
                    )}
                  </div>
                )}
                {!status?.installed && !loading && (
                  <p className="text-sm text-amber-600">
                    未检测到 dsh 可执行文件，请先安装：
                    <code className="font-mono">npm install -g @deepseek-ai/dsh</code>
                  </p>
                )}
              </CardContent>
            </Card>

            <SystemMonitor />

            <div className="grid gap-4 md:grid-cols-2">
              <EventTimeline />
              <UpgradeCard onUpdated={refresh} />
            </div>

            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              <Card className="transition-shadow hover:shadow-md">
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm">服务器信息</CardTitle>
                </CardHeader>
                <CardContent className="space-y-2.5 text-xs text-neutral-600 dark:text-neutral-400">
                  {[
                    ["DSH_HOME", status?.home ?? "/home/z/.dsh"],
                    ["Profile 配置", status?.profileConfig ?? "~/.dsh/profiles/web/cordis.patch.yml"],
                    ["备份目录", "~/.dsh/profiles/web/backups/"],
                    ["命令行模式", 'dsh --profile headless "任务描述"'],
                  ].map(([label, value]) => (
                    <div key={label} className="flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-3">
                      <span className="font-medium text-neutral-800 dark:text-neutral-200 shrink-0 sm:w-28">
                        {label}
                      </span>
                      <code className="font-mono break-all">{value}</code>
                    </div>
                  ))}
                </CardContent>
              </Card>

              <Card className="transition-shadow hover:shadow-md">
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm flex items-center gap-2">
                    安全检查
                    {status?.credentialsSecure === true && (
                      <Badge variant="outline" className="text-emerald-600 border-emerald-300 dark:border-emerald-800">
                        <ShieldCheck className="h-3 w-3" /> 通过
                      </Badge>
                    )}
                    {status?.credentialsSecure === false && (
                      <Badge variant="destructive">
                        <ShieldAlert className="h-3 w-3" /> 权限过宽
                      </Badge>
                    )}
                  </CardTitle>
                  <CardDescription>密钥文件与凭据存储的权限状态。</CardDescription>
                </CardHeader>
                <CardContent className="space-y-2.5 text-xs text-neutral-600 dark:text-neutral-400">
                  <div className="flex items-start gap-2">
                    {status?.credentialsSecure === false ? (
                      <ShieldAlert className="h-4 w-4 text-red-500 shrink-0 mt-0.5" />
                    ) : (
                      <ShieldCheck className="h-4 w-4 text-emerald-600 shrink-0 mt-0.5" />
                    )}
                    <div className="min-w-0">
                      <code className="font-mono break-all">{status?.credentialsPath ?? "~/.dsh/.credentials.yaml"}</code>
                      <p className="mt-0.5">
                        {status?.credentialsSecure === false
                          ? "权限过宽（group/other 可读）——建议立即修复为 0600。"
                          : "权限为 0600（仅所有者可读写），密钥只写存储，界面永不回显明文。"}
                      </p>
                    </div>
                  </div>
                  <Separator />
                  <p>
                    dsh 的浏览器信任围栏只允许本机回环访问 <code className="font-mono">/api</code>，
                    外部访问均经由本面板代理完成鉴权。
                  </p>
                </CardContent>
              </Card>
            </div>
          </TabsContent>

          {/* Runtime data (RPC live view) */}
          <TabsContent value="runtime" className="mt-0 focus-visible:outline-none">
            <ModelsSessions dshRunning={running} />
          </TabsContent>

          {/* ── Model guide ──────────────────────────────────────────── */}
          <TabsContent value="models" className="mt-0 focus-visible:outline-none">
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-base">
                  <KeyRound className="h-4 w-4" /> 配置自定义模型
                </CardTitle>
                <CardDescription>
                  dsh 是模型无关（model-agnostic）的：DeepSeek 官方模型、中转站、公司网关、自建模型服务都可以接入。两种方式任选。
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="grid gap-5 lg:grid-cols-2">
                  <div className="space-y-3">
                    <h3 className="text-sm font-semibold">方式一 · Web UI（推荐）</h3>
                    <ol className="list-decimal list-inside space-y-2 text-sm text-neutral-700 dark:text-neutral-300">
                      <li>点击「打开 Harness Web UI」（首次进入自动完成授权）。</li>
                      <li>
                        进入 <b>设置 → 模型</b>；DeepSeek 卡片填入官方 API Key 即可用官方模型。
                      </li>
                      <li>
                        点击 <b>Add provider</b>：
                        <ul className="list-disc list-inside ml-5 mt-1 space-y-1 text-neutral-600 dark:text-neutral-400">
                          <li>
                            内置提供商：直接选 <code className="font-mono text-xs">openai / anthropic / moonshotai / zai</code> 等，填密钥保存。
                          </li>
                          <li>
                            <b>Add a custom provider</b>：填小写 Provider ID、Base URL、API 协议（OpenAI Chat Completions / OpenAI Responses / Anthropic Messages）、密钥和至少一个模型 ID。
                          </li>
                        </ul>
                      </li>
                      <li>可用「获取可用模型」一键探测网关的模型列表；保存后模型立即出现在选择器中，无需重启。</li>
                    </ol>
                    <div className="rounded-lg border border-emerald-200 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/40 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-300">
                      提示：若网关拒绝所有请求（密钥与地址都正确），通常是请求形状不兼容，在配置文件中给该提供商加
                      <code className="font-mono mx-1">compat.supportsDeveloperRole: false</code> 与
                      <code className="font-mono">compat.maxTokensField: max_tokens</code>。
                    </div>
                  </div>
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <h3 className="text-sm font-semibold">方式二 · 直接编辑配置文件</h3>
                      <Button variant="ghost" size="sm" onClick={() => copyText(CONFIG_EXAMPLE, "示例配置 ")}>
                        <Copy className="h-3.5 w-3.5" /> 复制示例
                      </Button>
                    </div>
                    <p className="text-xs text-neutral-500 dark:text-neutral-400 break-all">
                      也可以在「配置文件」标签页中在线编辑并保存。
                    </p>
                    <pre className="max-h-72 overflow-y-auto rounded-lg bg-neutral-950 text-neutral-100 p-3 text-[11px] leading-relaxed font-mono border">
                      {CONFIG_EXAMPLE}
                    </pre>
                  </div>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          {/* ── Config editor ────────────────────────────────────────── */}
          <TabsContent value="config" className="mt-0 focus-visible:outline-none">
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-base">
                  <Terminal className="h-4 w-4" /> cordis.patch.yml 在线编辑
                </CardTitle>
                <CardDescription>
                  直接编辑 dsh 的模型提供商 patch 配置。保存前自动校验 YAML 语法与条目结构，并创建时间戳备份。
                </CardDescription>
              </CardHeader>
              <CardContent>
                <ConfigEditor />
              </CardContent>
            </Card>
          </TabsContent>

          {/* ── Logs ─────────────────────────────────────────────────── */}
          <TabsContent value="logs" className="mt-0 focus-visible:outline-none">
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-base">
                  <Activity className="h-4 w-4" /> 服务日志
                </CardTitle>
                <CardDescription>dsh web 进程的标准输出与错误输出。</CardDescription>
              </CardHeader>
              <CardContent>
                <LogViewer logPath="/home/z/dsh-data/dsh-web.log" />
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </main>

      <footer className="mt-auto border-t bg-white dark:bg-neutral-900">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-500 dark:text-neutral-400">
          <span>
            DeepSeek Harness（MIT）· 开发者预览版 · 仓库
            <a
              className="ml-1 underline underline-offset-2 hover:text-neutral-800 dark:hover:text-neutral-200"
              href="https://github.com/deepseek-ai/deepseek-harness"
              target="_blank"
              rel="noreferrer"
            >
              deepseek-ai/deepseek-harness
            </a>
          </span>
          <span>状态与资源每 5 秒自动刷新 · 日志每 3 秒刷新</span>
        </div>
      </footer>
    </div>
  );
}
