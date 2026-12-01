"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTheme } from "next-themes";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Cpu, Gauge, HardDrive, MemoryStick, Server, AppWindow, ImageDown, Loader2 } from "lucide-react";
import { useToast } from "@/hooks/use-toast";

interface HistoryPoint {
  t: number;
  cpu: number;
  mem: number;
  rssMb: number;
  panelMb?: number;
}

interface Marker {
  t: number;
  type: string;
}

/** HistoryPoint plus the plotted value for this particular chart. */
type ChartPoint = HistoryPoint & { _v: number };

interface SystemInfo {
  now: number;
  cpu: { percent: number; cores: number; model: string | null };
  memory: { percent: number; usedLabel: string; totalLabel: string };
  disk: { percent: number; usedLabel: string; totalLabel: string } | null;
  load: { l1: number; l5: number; l15: number; cores: number };
  hostUptimeSec: number;
  dsh: { running: boolean; pid: number | null; rssLabel: string; port: number };
  panel?: { pid: number; rss: number; rssLabel: string; nodeVersion: string };
  history: HistoryPoint[];
  dbHistory: HistoryPoint[] | null;
  dbHistoryRange: string | null;
}

type RangeKey = "live" | "1h" | "6h" | "24h";

const RANGE_OPTIONS: Array<{ key: RangeKey; label: string; pollMs: number; rangeMs: number }> = [
  { key: "live", label: "实时", pollMs: 5000, rangeMs: 450_000 },
  { key: "1h", label: "1 小时", pollMs: 60_000, rangeMs: 3600_000 },
  { key: "6h", label: "6 小时", pollMs: 120_000, rangeMs: 6 * 3600_000 },
  { key: "24h", label: "24 小时", pollMs: 300_000, rangeMs: 24 * 3600_000 },
];

const MARKER_COLORS: Record<string, string> = {
  started: "#10b981",
  exited: "#ef4444",
  adopted: "#0ea5e9",
  restart_requested: "#f59e0b",
  watchdog_trigger: "#f97316",
  watchdog_recovered: "#06b6d4",
  watchdog_failed: "#ef4444",
  upgrade_started: "#8b5cf6",
  upgrade_done: "#8b5cf6",
  upgrade_failed: "#ef4444",
};

const MARKER_LABELS: Record<string, string> = {
  started: "服务启动",
  exited: "进程退出",
  adopted: "接管实例",
  restart_requested: "请求重启",
  watchdog_trigger: "看门狗触发",
  watchdog_recovered: "看门狗自愈",
  watchdog_failed: "自愈失败",
  upgrade_started: "开始升级",
  upgrade_done: "升级完成",
  upgrade_failed: "升级失败",
};

function formatHostUptime(sec: number): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  return `${m} 分钟`;
}

function formatClock(ts: number, spanMs: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (spanMs <= 2 * 3600_000) return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  if (spanMs <= 7 * 3600_000) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Tiny inline SVG sparkline with a soft gradient fill, faint grid lines,
 * hover crosshair + value tooltip, and optional lifecycle event markers.
 */
function Sparkline({
  points,
  color,
  height = 40,
  max = 100,
  markers = [],
  formatValue,
  ariaLabel = "历史趋势图",
}: {
  points: ChartPoint[];
  color: string;
  height?: number;
  max?: number;
  markers?: Marker[];
  formatValue?: (v: number) => string;
  ariaLabel?: string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const w = 240;
  const h = height;
  const pts = points.slice(-160);
  const gradId = `spark-${color.replace(/[^a-z0-9]/gi, "")}-${max.toFixed(0)}`;
  const fmt = formatValue ?? ((v: number) => `${v}%`);

  const spanMs = pts.length >= 2 ? pts[pts.length - 1].t - pts[0].t : 0;

  // Map marker timestamps into the chart's time domain → x positions.
  const rawMarkers: Array<{ x: number; type: string; t: number }> = [];
  if (pts.length >= 2 && markers.length > 0 && spanMs > 0) {
    const t0 = pts[0].t;
    for (const m of markers) {
      if (m.t < t0 || m.t > pts[pts.length - 1].t) continue;
      rawMarkers.push({ x: ((m.t - t0) / spanMs) * w, type: m.type, t: m.t });
    }
  }

  // Aggregate markers closer than AGG_PX into one visual marker (dense 24h
  // views otherwise pile up into an unreadable strip). The count renders as
  // a tiny numeral next to the dot and the <title> lists every event.
  const AGG_PX = 6;
  const visibleMarkers: Array<{
    x: number;
    color: string;
    count: number;
    tooltip: string;
  }> = [];
  if (rawMarkers.length > 0) {
    rawMarkers.sort((a, b) => a.x - b.x);
    let bucket: typeof rawMarkers = [];
    const flush = () => {
      if (bucket.length === 0) return;
      const x = bucket.reduce((s, m) => s + m.x, 0) / bucket.length;
      const color =
        MARKER_COLORS[bucket[0].type] ?? "#a3a3a3";
      const tooltip = bucket
        .map((m) => `${MARKER_LABELS[m.type] ?? m.type} · ${formatClock(m.t, spanMs)}`)
        .join("\n");
      visibleMarkers.push({ x, color, count: bucket.length, tooltip });
      bucket = [];
    };
    for (const m of rawMarkers) {
      if (bucket.length > 0 && m.x - bucket[bucket.length - 1].x >= AGG_PX) flush();
      bucket.push(m);
    }
    flush();
  }

  const handleMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (pts.length < 2 || !svgRef.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    setHoverIdx(Math.round(ratio * (pts.length - 1)));
  };

  if (pts.length < 2) {
    return (
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full" style={{ height }} role="img" aria-label="等待采样数据">
        <line x1="0" y1={h - 2} x2={w} y2={h - 2} stroke="currentColor" strokeOpacity="0.15" strokeWidth="2" strokeDasharray="4 4" className="text-neutral-400" />
      </svg>
    );
  }

  const step = w / (pts.length - 1);
  const y = (v: number) => h - 3 - (Math.min(v, max) / max) * (h - 6);
  const line = pts.map((p, i) => `${(i * step).toFixed(1)},${y(p._v).toFixed(1)}`).join(" ");
  const area = `0,${h} ${line} ${w},${h}`;

  const hp = hoverIdx !== null ? pts[hoverIdx] : null;
  const hoverLeftPct = hp ? Math.min(88, Math.max(12, ((hoverIdx! * step) / w) * 100)) : 0;

  return (
    <div className="relative">
      <svg
        ref={svgRef}
        viewBox={`0 0 ${w} ${h}`}
        className="w-full cursor-crosshair"
        style={{ height }}
        role="img"
        aria-label={ariaLabel}
        preserveAspectRatio="none"
        onMouseMove={handleMove}
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.28" />
            <stop offset="100%" stopColor={color} stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {/* faint grid lines */}
        {[0.25, 0.5, 0.75].map((f) => (
          <line
            key={f}
            x1="0"
            y1={(h - 6) * f + 3}
            x2={w}
            y2={(h - 6) * f + 3}
            stroke="currentColor"
            strokeOpacity="0.08"
            strokeWidth="1"
            strokeDasharray="2 4"
            className="text-neutral-400"
          />
        ))}
        <polygon points={area} fill={`url(#${gradId})`} />
        <polyline
          points={line}
          fill="none"
          stroke={color}
          strokeWidth="1.8"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        {/* lifecycle event markers (aggregated when dense) */}
        {visibleMarkers.map((m, i) => (
          <g key={`${m.x.toFixed(1)}-${i}`} pointerEvents="all">
            <line
              x1={m.x}
              y1="0"
              x2={m.x}
              y2={h}
              stroke={m.color}
              strokeOpacity="0.55"
              strokeWidth="1.2"
              strokeDasharray="3 3"
            />
            <circle cx={m.x} cy="3.5" r="2.4" fill={m.color} stroke="#fff" strokeWidth="0.8" className="dark:stroke-neutral-950" />
            {m.count > 1 && (
              <text
                x={m.x + 4}
                y="6.5"
                fontSize="6.5"
                fontWeight="700"
                fill={m.color}
                stroke="#fff"
                strokeWidth="0.35"
                paintOrder="stroke"
                className="dark:stroke-neutral-950"
              >
                ×{m.count}
              </text>
            )}
            <title>{m.tooltip}</title>
          </g>
        ))}
        {/* hover crosshair */}
        {hp && (
          <g pointerEvents="none">
            <line
              x1={hoverIdx! * step}
              y1="0"
              x2={hoverIdx! * step}
              y2={h}
              stroke={color}
              strokeOpacity="0.5"
              strokeWidth="1"
            />
            <circle cx={hoverIdx! * step} cy={y(hp._v)} r="3" fill={color} stroke="#fff" strokeWidth="1" className="dark:stroke-neutral-950" />
          </g>
        )}
        {hoverIdx === null && <circle cx={w} cy={y(pts[pts.length - 1]._v)} r="2.6" fill={color} />}
      </svg>
      {/* hover tooltip */}
      {hp && (
        <div
          className="pointer-events-none absolute -top-1 z-10 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-md border bg-white/95 px-1.5 py-0.5 font-mono text-[10px] leading-tight text-neutral-700 shadow-sm dark:bg-neutral-900/95 dark:text-neutral-200"
          style={{ left: `${hoverLeftPct}%` }}
          role="status"
        >
          <span className="font-semibold">{fmt(hp._v)}</span>
          <span className="ml-1 text-neutral-400 dark:text-neutral-500">{formatClock(hp.t, spanMs)}</span>
        </div>
      )}
    </div>
  );
}

function usageTone(percent: number): { bar: string; text: string } {
  if (percent >= 90) return { bar: "bg-red-500", text: "text-red-600 dark:text-red-400" };
  if (percent >= 70) return { bar: "bg-amber-500", text: "text-amber-600 dark:text-amber-400" };
  return { bar: "bg-emerald-500", text: "text-emerald-600 dark:text-emerald-400" };
}

function MetricRow({
  icon,
  label,
  percent,
  detail,
}: {
  icon: React.ReactNode;
  label: string;
  percent: number;
  detail: string;
}) {
  const tone = usageTone(percent);
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="flex items-center gap-1.5 font-medium text-neutral-700 dark:text-neutral-300">
          {icon}
          {label}
        </span>
        <span className={`font-mono font-semibold ${tone.text}`}>{percent}%</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-neutral-200/70 dark:bg-neutral-800">
        <div
          className={`h-full rounded-full transition-[width] duration-700 ease-out ${tone.bar}`}
          style={{ width: `${Math.min(100, Math.max(2, percent))}%` }}
        />
      </div>
      <div className="text-[11px] text-neutral-500 dark:text-neutral-400 font-mono">{detail}</div>
    </div>
  );
}

export function SystemMonitor() {
  const [info, setInfo] = useState<SystemInfo | null>(null);
  const [failed, setFailed] = useState(false);
  const [range, setRange] = useState<RangeKey>("live");
  const [events, setEvents] = useState<Marker[]>([]);
  const [exporting, setExporting] = useState(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const chartsRef = useRef<HTMLDivElement | null>(null);
  const { resolvedTheme } = useTheme();
  const { toast } = useToast();

  const rangeOpt = RANGE_OPTIONS.find((r) => r.key === range) ?? RANGE_OPTIONS[0];

  const refresh = useCallback(
    async (r: RangeKey) => {
      try {
        const q = r === "live" ? "" : `?range=${r}`;
        const res = await fetch(`/api/dsh/system${q}`, { cache: "no-store" });
        if (res.ok) {
          setInfo(await res.json());
          setFailed(false);
        } else {
          setFailed(true);
        }
      } catch {
        setFailed(true);
      }
      // Lifecycle events for chart markers (only needed in history views).
      if (r !== "live") {
        try {
          const evRes = await fetch("/api/dsh/events?limit=100", { cache: "no-store" });
          if (evRes.ok) {
            const json = (await evRes.json()) as { events?: Array<{ ts: number; type: string }> };
            setEvents((json.events ?? []).map((e) => ({ t: e.ts, type: e.type })));
          }
        } catch {
          /* markers are decorative — ignore failures */
        }
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    const tick = () => {
      if (!cancelled && !document.hidden) void refresh(range);
    };
    tick();
    timerRef.current = setInterval(tick, rangeOpt.pollMs);
    return () => {
      cancelled = true;
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [refresh, range, rangeOpt.pollMs]);

  /**
   * Export all four trend charts as a single composed PNG snapshot.
   * SVGs are serialized from the live DOM (gradients/markers included) and
   * re-drawn onto a canvas grid with labels — theme-aware colors.
   */
  const exportPng = useCallback(async () => {
    const container = chartsRef.current;
    if (!container || exporting) return;
    setExporting(true);
    try {
      const nodes = Array.from(container.querySelectorAll<HTMLElement>("[data-chart]"));
      const dark = resolvedTheme === "dark";
      const bg = dark ? "#0a0a0a" : "#ffffff";
      const fg = dark ? "#e5e5e5" : "#171717";
      const sub = dark ? "#8f8f8f" : "#6b6b6b";
      const cardBg = dark ? "#141414" : "#fafafa";
      const border = dark ? "#2a2a2a" : "#e5e5e5";

      const COLS = 2;
      const CELL_W = 470;
      const CELL_H = 190;
      const PAD = 34;
      const HEAD_H = 108;
      const rows = Math.ceil(nodes.length / COLS) || 1;
      const width = COLS * (CELL_W + PAD) + PAD;
      const height = HEAD_H + rows * (CELL_H + 26 + PAD) + 46;

      const canvas = document.createElement("canvas");
      const scale = 2; // retina-sharp output
      canvas.width = width * scale;
      canvas.height = height * scale;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("canvas unavailable");
      ctx.scale(scale, scale);
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);

      // header
      ctx.fillStyle = fg;
      ctx.font = "700 24px ui-sans-serif, system-ui, sans-serif";
      ctx.fillText("DeepSeek Harness · 资源监控快照", PAD, 46);
      ctx.fillStyle = sub;
      ctx.font = "13px ui-monospace, monospace";
      const stamp = new Date();
      const pad2 = (n: number) => String(n).padStart(2, "0");
      const stampLabel = `${stamp.getFullYear()}-${pad2(stamp.getMonth() + 1)}-${pad2(stamp.getDate())} ${pad2(stamp.getHours())}:${pad2(stamp.getMinutes())}:${pad2(stamp.getSeconds())}`;
      ctx.fillText(
        `${stampLabel} · 范围 ${rangeOpt.label} · ${info?.cpu.cores ?? "?"} 核 · 负载 ${info?.load.l1 ?? "?"} / ${info?.load.l15 ?? "?"} · dsh PID ${info?.dsh.pid ?? "—"} ${info?.dsh.running ? "（运行中）" : "（停止）"}`,
        PAD,
        72,
      );
      ctx.fillStyle = border;
      ctx.fillRect(PAD, 88, width - PAD * 2, 1);

      // range stamp (top-right) — makes the snapshot's time window unmistakable
      {
        const useDbSnapshot = rangeOpt.key !== "live" && Array.isArray(info?.dbHistory);
        const chartHistory: Array<{ t: number }> = useDbSnapshot
          ? (info?.dbHistory ?? [])
          : (info?.history ?? []);
        const tsList = chartHistory.map((p) => p.t).filter((n) => Number.isFinite(n));
        const spanMs = tsList.length >= 2 ? Math.max(...tsList) - Math.min(...tsList) : 0;
        const spanLabel =
          spanMs >= 3_600_000
            ? `覆盖 ~${Math.round(spanMs / 3_600_000)} 小时`
            : spanMs >= 60_000
              ? `覆盖 ~${Math.round(spanMs / 60_000)} 分钟`
              : spanMs > 0
                ? `覆盖 ~${Math.round(spanMs / 1000)} 秒`
                : "样本不足";
        const stampText = `${rangeOpt.label}视图`;
        const subText = `${tsList.length} 点 · ${spanLabel}`;
        ctx.font = "700 15px ui-sans-serif, system-ui, sans-serif";
        const w1 = ctx.measureText(stampText).width;
        ctx.font = "11px ui-monospace, monospace";
        const w2 = ctx.measureText(subText).width;
        const stampW = Math.max(w1, w2) + 28;
        const stampH = 46;
        const stampX = width - PAD - stampW;
        const stampY = 24;
        ctx.beginPath();
        ctx.roundRect(stampX, stampY, stampW, stampH, 9);
        ctx.strokeStyle = border;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.fillStyle = fg;
        ctx.font = "700 15px ui-sans-serif, system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(stampText, stampX + stampW / 2, stampY + 16);
        ctx.fillStyle = sub;
        ctx.font = "11px ui-monospace, monospace";
        ctx.fillText(subText, stampX + stampW / 2, stampY + 33);
        ctx.textAlign = "left";
        ctx.textBaseline = "alphabetic";
      }

      // draw each chart cell
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        // the sparkline svg carries role="img" (lucide icons don't)
        const svg = node.querySelector<SVGSVGElement>('svg[role="img"]');
        const col = i % COLS;
        const row = Math.floor(i / COLS);
        const x = PAD + col * (CELL_W + PAD);
        const y = HEAD_H + row * (CELL_H + 26 + PAD);

        // cell card
        ctx.fillStyle = cardBg;
        ctx.strokeStyle = border;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(x, y, CELL_W, CELL_H + 26, 10);
        ctx.fill();
        ctx.stroke();

        // label + value
        const label = node.dataset.label ?? "";
        const value = node.dataset.value ?? "";
        ctx.fillStyle = sub;
        ctx.font = "600 13px ui-sans-serif, system-ui, sans-serif";
        ctx.fillText(label, x + 14, y + 24);
        ctx.fillStyle = fg;
        ctx.font = "12px ui-monospace, monospace";
        ctx.textAlign = "right";
        ctx.fillText(value, x + CELL_W - 14, y + 24);
        ctx.textAlign = "left";

        if (svg && node.dataset.empty !== "true") {
          const clone = svg.cloneNode(true) as SVGSVGElement;
          clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
          clone.setAttribute("style", `color:${sub}`); // resolve currentColor grid lines
          const xml = new XMLSerializer().serializeToString(clone);
          const img = new Image();
          img.decoding = "sync";
          await new Promise<void>((resolve, reject) => {
            img.onload = () => resolve();
            img.onerror = () => reject(new Error("svg decode failed"));
            img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
          });
          ctx.imageSmoothingEnabled = true;
          ctx.drawImage(img, x + 10, y + 36, CELL_W - 20, CELL_H - 52);
        } else {
          ctx.fillStyle = sub;
          ctx.font = "13px ui-sans-serif, system-ui, sans-serif";
          ctx.fillText("暂无数据", x + 14, y + CELL_H / 2);
        }
      }

      // footer
      ctx.fillStyle = sub;
      ctx.font = "11px ui-sans-serif, system-ui, sans-serif";
      ctx.fillText(
        "由 DeepSeek Harness 控制面板生成 · 遥测保留 48 小时 · 生命周期事件叠加于趋势图",
        PAD,
        height - 18,
      );

      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("toBlob failed");
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `dsh-monitor-${stamp.getFullYear()}${pad2(stamp.getMonth() + 1)}${pad2(stamp.getDate())}-${pad2(stamp.getHours())}${pad2(stamp.getMinutes())}${pad2(stamp.getSeconds())}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast({ title: "监控快照已导出", description: `PNG 已下载（${nodes.length} 张趋势图 · ${rangeOpt.label}视图）` });
    } catch {
      toast({ title: "导出失败", description: "无法生成监控快照，请重试", variant: "destructive" });
    } finally {
      setExporting(false);
    }
  }, [exporting, resolvedTheme, rangeOpt, info, toast]);

  if (!info && !failed) {
    return (
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Gauge className="h-4 w-4" /> 资源监控
          </CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 md:grid-cols-3">
          <Skeleton className="h-20" />
          <Skeleton className="h-20" />
          <Skeleton className="h-20" />
        </CardContent>
      </Card>
    );
  }

  if (failed) {
    return (
      <Card className="border-dashed">
        <CardContent className="flex items-center justify-center gap-2 py-8 text-sm text-neutral-500">
          <Gauge className="h-4 w-4" /> 资源监控暂不可用，稍后自动重试
        </CardContent>
      </Card>
    );
  }

  const useDb = range !== "live" && Array.isArray(info?.dbHistory);
  const chartHistory: HistoryPoint[] = useDb ? (info?.dbHistory ?? []) : (info?.history ?? []);
  const maxRss = Math.max(64, ...chartHistory.map((p) => p.rssMb)) * 1.15;
  const maxPanel = Math.max(64, ...chartHistory.map((p) => p.panelMb ?? 0)) * 1.15;
  const emptyHistory = useDb && chartHistory.length === 0;

  // Annotate each point with the value its chart should plot, so a single
  // Sparkline component can render cpu / mem / rss uniformly.
  const cpuPoints = chartHistory.map((p) => ({ ...p, _v: p.cpu }));
  const rssPoints = chartHistory.map((p) => ({ ...p, _v: p.rssMb }));
  const memPoints = chartHistory.map((p) => ({ ...p, _v: p.mem }));
  const panelPoints = chartHistory.map((p) => ({ ...p, _v: p.panelMb ?? 0 }));

  // Legend: only marker types actually present in the current chart domain.
  const domainT0 = chartHistory.length >= 2 ? chartHistory[0].t : 0;
  const domainT1 = chartHistory.length >= 2 ? chartHistory[chartHistory.length - 1].t : 0;
  const presentTypes = Array.from(
    new Set(events.filter((m) => m.t >= domainT0 && m.t <= domainT1).map((m) => m.type)),
  ).sort();

  return (
    <Card className="transition-shadow hover:shadow-md">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Gauge className="h-4 w-4" /> 资源监控
            {range === "live" && (
              <span className="relative flex h-2 w-2 ml-1" title="每 5 秒自动采样">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-60" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-600" />
              </span>
            )}
          </CardTitle>
            <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className="h-7 gap-1 px-2 text-[11px]"
              onClick={() => void exportPng()}
              disabled={exporting}
              title="将当前四张趋势图合成一张 PNG 快照下载"
            >
              {exporting ? <Loader2 className="h-3 w-3 animate-spin" /> : <ImageDown className="h-3 w-3" />}
              PNG
            </Button>
            <CardDescription className="hidden font-mono text-[11px] sm:inline">
              {info?.cpu.cores ?? "—"} 核 · 负载 {info?.load.l1 ?? "—"} / {info?.load.l5 ?? "—"} / {info?.load.l15 ?? "—"} · 主机运行 {info ? formatHostUptime(info.hostUptimeSec) : "—"}
            </CardDescription>
            <div
              className="flex rounded-lg border bg-neutral-100/70 p-0.5 dark:bg-neutral-900"
              role="tablist"
              aria-label="监控时间范围"
            >
              {RANGE_OPTIONS.map((r) => (
                <button
                  key={r.key}
                  role="tab"
                  aria-selected={range === r.key}
                  onClick={() => setRange(r.key)}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    range === r.key
                      ? "bg-white text-neutral-900 shadow-sm dark:bg-neutral-800 dark:text-neutral-100"
                      : "text-neutral-500 hover:text-neutral-800 dark:text-neutral-400 dark:hover:text-neutral-200"
                  }`}
                >
                  {r.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </CardHeader>
      <CardContent className="grid gap-6 lg:grid-cols-[1fr_1fr]">
        <div className="space-y-4">
          <MetricRow
            icon={<Cpu className="h-3.5 w-3.5" />}
            label="CPU"
            percent={info?.cpu.percent ?? 0}
            detail={(info?.cpu.model ?? "").slice(0, 42) || "—"}
          />
          <MetricRow
            icon={<MemoryStick className="h-3.5 w-3.5" />}
            label="内存"
            percent={info?.memory.percent ?? 0}
            detail={`${info?.memory.usedLabel ?? "—"} / ${info?.memory.totalLabel ?? "—"}`}
          />
          {info?.disk && (
            <MetricRow
              icon={<HardDrive className="h-3.5 w-3.5" />}
              label="磁盘（/）"
              percent={info.disk.percent}
              detail={`${info.disk.usedLabel} / ${info.disk.totalLabel}`}
            />
          )}
        </div>
        <div ref={chartsRef} className="grid gap-4 sm:grid-cols-2">
          <div
            data-chart="cpu"
            data-label="CPU 趋势"
            data-value={emptyHistory ? "暂无数据" : `${cpuPoints.length} 点`}
            data-empty={emptyHistory ? "true" : "false"}
            className="rounded-lg border bg-neutral-50/60 p-3 dark:bg-neutral-900/60"
          >
            <div className="mb-1 flex items-center justify-between text-[11px] text-neutral-500 dark:text-neutral-400">
              <span className="flex items-center gap-1">
                <Cpu className="h-3 w-3" /> CPU 趋势
              </span>
              <span className="font-mono">{emptyHistory ? "暂无数据" : `${cpuPoints.length} 点`}</span>
            </div>
            <Sparkline points={cpuPoints} color="#059669" markers={events} />
          </div>
          <div
            data-chart="rss"
            data-label="dsh 内存"
            data-value={info?.dsh.rssLabel ?? "—"}
            data-empty={emptyHistory ? "true" : "false"}
            className="rounded-lg border bg-neutral-50/60 p-3 dark:bg-neutral-900/60"
          >
            <div className="mb-1 flex items-center justify-between text-[11px] text-neutral-500 dark:text-neutral-400">
              <span className="flex items-center gap-1">
                <Server className="h-3 w-3" /> dsh 内存
              </span>
              <span className="font-mono">{info?.dsh.rssLabel ?? "—"}</span>
            </div>
            <Sparkline points={rssPoints} color="#d97706" max={maxRss} markers={events} formatValue={(v) => `${v} MB`} />
          </div>
          <div
            data-chart="panel"
            data-label="面板进程内存"
            data-value={info?.panel?.rssLabel ?? "—"}
            data-empty={emptyHistory ? "true" : "false"}
            className="rounded-lg border bg-neutral-50/60 p-3 dark:bg-neutral-900/60"
          >
            <div className="mb-1 flex items-center justify-between text-[11px] text-neutral-500 dark:text-neutral-400">
              <span className="flex items-center gap-1">
                <AppWindow className="h-3 w-3" /> 面板进程内存
              </span>
              <span className="font-mono">{info?.panel?.rssLabel ?? "—"}</span>
            </div>
            <Sparkline
              points={panelPoints}
              color="#0284c7"
              max={maxPanel}
              markers={events}
              formatValue={(v) => `${v} MB`}
              ariaLabel="面板进程内存趋势图"
            />
          </div>
          <div
            data-chart="mem"
            data-label="系统内存趋势"
            data-value={emptyHistory ? "暂无数据" : `峰值 ${Math.max(0, ...memPoints.map((p) => p._v))}%`}
            data-empty={emptyHistory ? "true" : "false"}
            className="rounded-lg border bg-neutral-50/60 p-3 dark:bg-neutral-900/60"
          >
            <div className="mb-1 flex items-center justify-between text-[11px] text-neutral-500 dark:text-neutral-400">
              <span className="flex items-center gap-1">
                <MemoryStick className="h-3 w-3" /> 系统内存趋势
              </span>
              <span className="font-mono">
                {emptyHistory ? "暂无数据" : `峰值 ${Math.max(0, ...memPoints.map((p) => p._v))}%`}
              </span>
            </div>
            <Sparkline points={memPoints} color="#7c3aed" markers={events} />
          </div>
          {range !== "live" && presentTypes.length > 0 && (
            <div className="sm:col-span-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-neutral-500 dark:text-neutral-400">
              <span className="font-medium">图例：</span>
              {presentTypes.map((t) => (
                <span key={t} className="flex items-center gap-1">
                  <span
                    className="inline-block h-2 w-2 rounded-full"
                    style={{ backgroundColor: MARKER_COLORS[t] ?? "#a3a3a3" }}
                    aria-hidden
                  />
                  {MARKER_LABELS[t] ?? t}
                </span>
              ))}
            </div>
          )}
          <div className="sm:col-span-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-neutral-500 dark:text-neutral-400">
            <span>
              dsh 进程
              <span className={`ml-1 font-mono ${info?.dsh.running ? "text-emerald-600 dark:text-emerald-400" : "text-red-500"}`}>
                {info?.dsh.running ? `PID ${info.dsh.pid}` : "未运行"}
              </span>
            </span>
            <span className="font-mono">端口 {info?.dsh.port ?? 3080}</span>
            <span>
              面板进程
              <span className="ml-1 font-mono text-sky-600 dark:text-sky-400" title={info?.panel?.nodeVersion ? `Node ${info.panel.nodeVersion}` : undefined}>
                PID {info?.panel?.pid ?? "—"} · {info?.panel?.rssLabel ?? "—"}
              </span>
            </span>
            <span className="ml-auto">
              {range === "live"
                ? "采样间隔 5s · 实时缓冲 90 点"
                : `历史区间 ${rangeOpt.label} · 数据库保留 48 小时`}
            </span>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
