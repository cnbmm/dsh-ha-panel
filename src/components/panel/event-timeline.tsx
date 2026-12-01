"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useToast } from "@/hooks/use-toast";
import { RefreshCw, FileSpreadsheet, BellRing, BellOff, SlidersHorizontal } from "lucide-react";
import {
  AlertTriangle,
  ArrowDownToLine,
  CheckCircle2,
  History,
  Play,
  RotateCcw,
  ShieldCheck,
  ShieldX,
  Siren,
  Square,
} from "lucide-react";

/**
 * dsh lifecycle audit timeline — recent spawn / exit / restart / upgrade
 * milestones recorded by the process manager into SQLite, so restarts and
 * upgrades have a reviewable trail even across dev-server restarts.
 */

interface LifecycleEventItem {
  id: number;
  ts: number;
  type: string;
  detail: string | null;
}

const TYPE_META: Record<
  string,
  { label: string; icon: React.ReactNode; chip: string; dot: string }
> = {
  started: {
    label: "服务启动",
    icon: <Play className="h-3 w-3" />,
    chip: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300",
    dot: "bg-emerald-500",
  },
  exited: {
    label: "进程退出",
    icon: <Square className="h-3 w-3" />,
    chip: "bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300",
    dot: "bg-red-500",
  },
  adopted: {
    label: "接管实例",
    icon: <RotateCcw className="h-3 w-3" />,
    chip: "bg-sky-100 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300",
    dot: "bg-sky-500",
  },
  restart_requested: {
    label: "请求重启",
    icon: <RotateCcw className="h-3 w-3" />,
    chip: "bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300",
    dot: "bg-amber-500",
  },
  watchdog_trigger: {
    label: "看门狗触发",
    icon: <Siren className="h-3 w-3" />,
    chip: "bg-orange-100 text-orange-700 dark:bg-orange-950/60 dark:text-orange-300",
    dot: "bg-orange-500",
  },
  watchdog_recovered: {
    label: "看门狗自愈",
    icon: <ShieldCheck className="h-3 w-3" />,
    chip: "bg-cyan-100 text-cyan-700 dark:bg-cyan-950/60 dark:text-cyan-300",
    dot: "bg-cyan-500",
  },
  watchdog_failed: {
    label: "自愈失败",
    icon: <ShieldX className="h-3 w-3" />,
    chip: "bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300",
    dot: "bg-red-500",
  },
  upgrade_started: {
    label: "开始升级",
    icon: <ArrowDownToLine className="h-3 w-3" />,
    chip: "bg-violet-100 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300",
    dot: "bg-violet-500",
  },
  upgrade_done: {
    label: "升级完成",
    icon: <CheckCircle2 className="h-3 w-3" />,
    chip: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300",
    dot: "bg-emerald-500",
  },
  upgrade_failed: {
    label: "升级失败",
    icon: <AlertTriangle className="h-3 w-3" />,
    chip: "bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300",
    dot: "bg-red-500",
  },
};

function meta(type: string) {
  return (
    TYPE_META[type] ?? {
      label: type,
      icon: <History className="h-3 w-3" />,
      chip: "bg-neutral-100 text-neutral-600 dark:bg-neutral-900 dark:text-neutral-300",
      dot: "bg-neutral-400",
    }
  );
}

function relativeTime(ts: number, now: number): string {
  const diff = Math.max(0, now - ts);
  const s = Math.floor(diff / 1000);
  if (s < 10) return "刚刚";
  if (s < 60) return `${s} 秒前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.floor(h / 24);
  return `${d} 天前`;
}

function absTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Compact per-category counts for the currently loaded event window. */
function countByCategory(items: LifecycleEventItem[]): Array<{ label: string; dot: string; n: number }> {
  const order = [
    "started",
    "exited",
    "restart_requested",
    "watchdog_trigger",
    "watchdog_recovered",
    "watchdog_failed",
    "upgrade_started",
    "upgrade_done",
    "upgrade_failed",
  ] as const;
  const counts = new Map<string, number>();
  for (const e of items) counts.set(e.type, (counts.get(e.type) ?? 0) + 1);
  const out: Array<{ label: string; dot: string; n: number }> = [];
  for (const t of order) {
    const n = counts.get(t) ?? 0;
    if (n <= 0) continue;
    out.push({ label: meta(t).label, dot: meta(t).dot, n });
    counts.delete(t);
  }
  for (const [t, n] of counts) out.push({ label: meta(t).label, dot: meta(t).dot, n });
  return out;
}

const NOTIFY_STORAGE_KEY = "dsh-event-notify";
const NOTIFY_TYPES_STORAGE_KEY = "dsh-event-notify-types";

/** Default event types worth a desktop notification when the user hasn't customized. */
const NOTIFY_DEFAULT_TYPES = ["exited", "watchdog_trigger", "watchdog_failed", "upgrade_failed"];

/** Every lifecycle event type that can be opted into for notifications. */
const ALL_NOTIFY_TYPES = [
  "exited",
  "watchdog_trigger",
  "watchdog_failed",
  "upgrade_failed",
  "upgrade_started",
  "restart_requested",
  "started",
  "adopted",
  "watchdog_recovered",
  "upgrade_done",
] as const;

function sanitizeNotifyTypes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return NOTIFY_DEFAULT_TYPES;
  const valid = raw.filter((t): t is string => typeof t === "string" && (ALL_NOTIFY_TYPES as readonly string[]).includes(t));
  return Array.from(new Set(valid));
}

function loadNotifyTypes(): string[] {
  try {
    const raw = localStorage.getItem(NOTIFY_TYPES_STORAGE_KEY);
    if (raw === null) return NOTIFY_DEFAULT_TYPES;
    return sanitizeNotifyTypes(JSON.parse(raw));
  } catch {
    return NOTIFY_DEFAULT_TYPES;
  }
}

export function EventTimeline() {
  const [events, setEvents] = useState<LifecycleEventItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [notifyOn, setNotifyOn] = useState(false);
  const [notifyTypes, setNotifyTypes] = useState<string[]>(NOTIFY_DEFAULT_TYPES);
  const [typePopoverOpen, setTypePopoverOpen] = useState(false);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastSeenTsRef = useRef<number | null>(null);
  const notifyOnRef = useRef(false);
  const notifyTypesRef = useRef<string[]>(NOTIFY_DEFAULT_TYPES);
  const { toast } = useToast();

  // Restore notification preferences (client only — avoid SSR mismatch)
  useEffect(() => {
    try {
      const on = localStorage.getItem(NOTIFY_STORAGE_KEY) === "1";
      setNotifyOn(on);
      notifyOnRef.current = on;
    } catch {
      /* ignore */
    }
    const types = loadNotifyTypes();
    setNotifyTypes(types);
    notifyTypesRef.current = types;
  }, []);

  /** Persist a new selection (state + ref + localStorage in one place). */
  const applyNotifyTypes = useCallback((next: string[]) => {
    const clean = sanitizeNotifyTypes(next);
    setNotifyTypes(clean);
    notifyTypesRef.current = clean;
    try {
      if (clean.length === NOTIFY_DEFAULT_TYPES.length && NOTIFY_DEFAULT_TYPES.every((t) => clean.includes(t))) {
        // Default selection — remove the override so future default changes apply
        localStorage.removeItem(NOTIFY_TYPES_STORAGE_KEY);
      } else {
        localStorage.setItem(NOTIFY_TYPES_STORAGE_KEY, JSON.stringify(clean));
      }
    } catch {
      /* ignore */
    }
  }, []);

  const toggleNotify = useCallback(async () => {
    if (notifyOnRef.current) {
      notifyOnRef.current = false;
      setNotifyOn(false);
      try {
        localStorage.removeItem(NOTIFY_STORAGE_KEY);
      } catch {
        /* ignore */
      }
      return;
    }
    if (typeof Notification === "undefined") {
      toast({ title: "当前浏览器不支持桌面通知", variant: "destructive" });
      return;
    }
    let permission = Notification.permission;
    if (permission === "default") {
      try {
        permission = await Notification.requestPermission();
      } catch {
        permission = "denied";
      }
    }
    if (permission !== "granted") {
      toast({
        title: "桌面通知权限被拒绝",
        description: "请在浏览器地址栏权限设置中允许通知后重试",
        variant: "destructive",
      });
      return;
    }
    notifyOnRef.current = true;
    setNotifyOn(true);
    try {
      localStorage.setItem(NOTIFY_STORAGE_KEY, "1");
    } catch {
      /* ignore */
    }
    // Never run with an empty selection: fall back to the recommended set
    if (notifyTypesRef.current.length === 0) applyNotifyTypes(NOTIFY_DEFAULT_TYPES);
    toast({
      title: "桌面通知已开启",
      description: `将在 ${notifyTypesRef.current.length || NOTIFY_DEFAULT_TYPES.length} 类事件发生时提醒你（可点击滑块按钮自定义）`,
    });
  }, [toast, applyNotifyTypes]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await fetch("/api/dsh/events?limit=30", { cache: "no-store" });
      if (res.ok) {
        const json = (await res.json()) as { events?: LifecycleEventItem[] };
        const list = json.events ?? [];
        setEvents(list);
        setFailed(false);

        // Desktop notifications for alarming events newer than last seen.
        const newest = list.length > 0 ? list[0].ts : null;
        const seen = lastSeenTsRef.current;
        if (seen !== null && notifyOnRef.current && typeof Notification !== "undefined" && Notification.permission === "granted") {
          const enabled = new Set(notifyTypesRef.current);
          for (const e of list) {
            if (e.ts <= seen || !enabled.has(e.type)) continue;
            const m = meta(e.type);
            try {
              const n = new Notification(`dsh ${m.label}`, {
                body: `${e.detail ?? ""}${e.detail ? "\n" : ""}${absTime(e.ts)}`.trim(),
                tag: `dsh-event-${e.id}`, // dedupe same event across refreshes
                silent: false,
              });
              n.onclick = () => {
                window.focus();
                n.close();
              };
            } catch {
              /* notification failures must never break the timeline */
            }
          }
        }
        if (newest !== null && (seen === null || newest > seen)) lastSeenTsRef.current = newest;
      } else {
        setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setRefreshing(false);
      setNow(Date.now());
    }
  }, []);

  useEffect(() => {
    void refresh();
    tickRef.current = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 30_000);
    // 1s tick keeps relative labels fresh without refetching
    const labelTick = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      if (tickRef.current) clearInterval(tickRef.current);
      if (labelTick) clearInterval(labelTick);
    };
  }, [refresh]);

  return (
    <Card className="transition-shadow hover:shadow-md">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <History className="h-4 w-4" /> 生命周期事件
          </CardTitle>
          <div className="flex items-center gap-2">
            <CardDescription className="font-mono text-[11px]">30s 自动刷新</CardDescription>
            <Button
              variant="ghost"
              size="icon"
              className={`h-7 w-7 ${notifyOn ? "text-amber-500 dark:text-amber-400" : ""}`}
              onClick={() => void toggleNotify()}
              aria-pressed={notifyOn}
              aria-label={notifyOn ? "关闭桌面通知" : "开启桌面通知"}
              title={
                notifyOn
                  ? `桌面通知已开启（${notifyTypes.length} 类事件：${notifyTypes.map((t) => meta(t).label).join("、")}）`
                  : "开启桌面通知（默认在 dsh 退出/看门狗触发/升级失败时提醒，可自定义事件类型）"
              }
            >
              {notifyOn ? <BellRing className="h-3.5 w-3.5" /> : <BellOff className="h-3.5 w-3.5" />}
            </Button>
            <Popover open={typePopoverOpen} onOpenChange={setTypePopoverOpen}>
              <PopoverTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className={`relative h-7 w-7 ${notifyOn ? "text-amber-500/80 dark:text-amber-400/80" : "text-neutral-400 dark:text-neutral-500"}`}
                  aria-label="自定义通知事件类型"
                  title={notifyOn ? "自定义哪些事件触发桌面通知" : "先开启桌面通知后可自定义事件类型"}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  {notifyOn && (
                    <span
                      className="absolute -right-0.5 -top-0.5 flex h-3 min-w-3 items-center justify-center rounded-full bg-amber-500 px-0.5 font-mono text-[8px] font-bold leading-none text-white"
                      aria-hidden
                    >
                      {notifyTypes.length}
                    </span>
                  )}
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-64 p-0">
                <div className="border-b px-3 py-2.5">
                  <div className="text-xs font-semibold">通知事件类型</div>
                  <p className="mt-0.5 text-[11px] leading-snug text-neutral-500 dark:text-neutral-400">
                    {notifyOn ? `已选择 ${notifyTypes.length} / ${ALL_NOTIFY_TYPES.length} 类` : "当前通知未开启，选择将保存并生效"}
                  </p>
                </div>
                <div className="max-h-64 overflow-y-auto px-1 py-1.5 slim-scroll">
                  {ALL_NOTIFY_TYPES.map((t) => {
                    const m = meta(t);
                    const checked = notifyTypes.includes(t);
                    return (
                      <label
                        key={t}
                        className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-neutral-100 dark:hover:bg-neutral-800"
                      >
                        <Checkbox
                          checked={checked}
                          onCheckedChange={(v) => {
                            const next = v === true ? [...notifyTypes, t] : notifyTypes.filter((x) => x !== t);
                            applyNotifyTypes(next);
                          }}
                          aria-label={`通知：${m.label}`}
                        />
                        <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${m.dot}`} aria-hidden />
                        <span className="flex-1 truncate">{m.label}</span>
                        <span className="font-mono text-[9px] text-neutral-400 dark:text-neutral-500">{t}</span>
                      </label>
                    );
                  })}
                </div>
                <div className="flex items-center justify-between border-t px-2 py-1.5">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => applyNotifyTypes(ALL_NOTIFY_TYPES as unknown as string[])}
                  >
                    全选
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => applyNotifyTypes([])}
                  >
                    清空
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-6 px-2 text-[11px]"
                    onClick={() => applyNotifyTypes(NOTIFY_DEFAULT_TYPES)}
                  >
                    恢复默认
                  </Button>
                </div>
                {notifyOn && notifyTypes.length === 0 && (
                  <div className="border-t bg-amber-50 px-3 py-1.5 text-[11px] text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
                    未选择任何类型，开启时将自动回退到推荐默认值
                  </div>
                )}
              </PopoverContent>
            </Popover>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={() => window.open("/api/dsh/events?limit=100&format=csv")}
              aria-label="导出事件 CSV"
              title="导出最近 100 条事件为 CSV"
            >
              <FileSpreadsheet className="h-3.5 w-3.5" />
            </Button>
            <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => void refresh()} aria-label="刷新事件">
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {events !== null && events.length > 0 && (
          <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-neutral-50/60 px-2.5 py-1.5 text-[10px] text-neutral-500 dark:bg-neutral-900/60 dark:text-neutral-400">
            <span className="font-medium">统计（近 {events.length} 条）：</span>
            {countByCategory(events).map((c) => (
              <span key={c.label} className="flex items-center gap-1">
                <span className={`inline-block h-2 w-2 rounded-full ${c.dot}`} aria-hidden />
                {c.label}
                <span className="font-mono font-semibold text-neutral-700 dark:text-neutral-200">×{c.n}</span>
              </span>
            ))}
          </div>
        )}
        {events === null && !failed && (
          <div className="space-y-2">
            <Skeleton className="h-8" />
            <Skeleton className="h-8" />
            <Skeleton className="h-8" />
          </div>
        )}
        {failed && (
          <div className="flex items-center gap-2 py-4 text-sm text-neutral-500">
            <History className="h-4 w-4" /> 事件记录暂不可用（数据库未就绪），稍后自动重试
          </div>
        )}
        {events !== null && events.length === 0 && (
          <div className="py-6 text-center text-sm text-neutral-500">
            暂无事件——服务启动、重启与升级都会记录在这里
          </div>
        )}
        {events !== null && events.length > 0 && (
          <ol className="relative max-h-72 space-y-0 overflow-y-auto pr-1 slim-scroll" aria-label="dsh 生命周期事件列表">
            {events.map((e, idx) => {
              const m = meta(e.type);
              return (
                <li key={e.id} className="relative flex gap-3 pb-3 last:pb-0">
                  {/* connector */}
                  {idx < events.length - 1 && (
                    <span
                      className="absolute left-[7px] top-4 h-full w-px bg-neutral-200 dark:bg-neutral-800"
                      aria-hidden
                    />
                  )}
                  <span className={`relative mt-1.5 h-[15px] w-[15px] shrink-0 rounded-full border-2 border-white dark:border-neutral-950 ${m.dot}`} aria-hidden />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="secondary" className={`gap-1 px-1.5 py-0 text-[10px] font-medium ${m.chip}`}>
                        {m.icon}
                        {m.label}
                      </Badge>
                      <time className="font-mono text-[10px] text-neutral-400 dark:text-neutral-500" dateTime={new Date(e.ts).toISOString()} title={absTime(e.ts)}>
                        {relativeTime(e.ts, now)} · {absTime(e.ts)}
                      </time>
                    </div>
                    {e.detail && (
                      <div className="mt-0.5 break-all font-mono text-[11px] text-neutral-500 dark:text-neutral-400">
                        {e.detail}
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}
