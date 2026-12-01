"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { CircleAlert, Download, Loader2, Search, ScrollText, SquareX, Trash2, X, ArrowDownToLine } from "lucide-react";

/**
 * Log viewer with severity coloring, full-text search highlight/filter,
 * level filtering and live error/warn counters. Lines keep their raw text;
 * classification is keyword-based (error/fail/critical → error, warn → warn).
 */

type LogLevel = "error" | "warn" | "manager" | "info";

interface LogLine {
  n: number; // 1-based line number
  text: string;
  level: LogLevel;
}

function classifyLine(text: string): LogLevel {
  if (/\[manager\]/i.test(text)) return "manager";
  if (/\b(error|fail(?:ed|ure)?|critical|fatal|exception|unhandled)\b/i.test(text)) return "error";
  if (/\b(warn(?:ing)?|deprecated)\b/i.test(text)) return "warn";
  return "info";
}

const LEVEL_ROW_CLASS: Record<LogLevel, string> = {
  error:
    "bg-red-950/40 text-red-200 border-l-2 border-red-500 hover:bg-red-950/60",
  warn: "bg-amber-950/25 text-amber-100 border-l-2 border-amber-500 hover:bg-amber-950/40",
  manager: "text-sky-300 border-l-2 border-transparent",
  info: "text-neutral-300 border-l-2 border-transparent",
};

const LEVEL_DOT: Record<LogLevel, string> = {
  error: "bg-red-500",
  warn: "bg-amber-500",
  manager: "bg-sky-400",
  info: "bg-neutral-600",
};

/** Escape user input for safe use inside a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Split text into [plain, match, plain, …] chunks for highlight rendering. */
function splitHighlight(text: string, query: string): string[] | null {
  try {
    const re = new RegExp(`(${escapeRegExp(query)})`, "gi");
    return text.split(re);
  } catch {
    return null;
  }
}

/** Render one line with the search query highlighted. */
function Highlighted({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const parts = splitHighlight(text, query);
  if (!parts) return <>{text}</>;
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="rounded-sm bg-amber-300/90 px-0.5 text-neutral-950">
            {part}
          </mark>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

type LevelFilter = "all" | "issues" | "errors";

export function LogViewer({ logPath }: { logPath: string }) {
  const [logs, setLogs] = useState("");
  const [loading, setLoading] = useState(true);
  const [autoScroll, setAutoScroll] = useState(true);
  const [lines, setLines] = useState("2000");
  const [clearing, setClearing] = useState(false);
  const [query, setQuery] = useState("");
  const [levelFilter, setLevelFilter] = useState<LevelFilter>("all");
  const [showLineNumbers, setShowLineNumbers] = useState(true);
  const [atBottom, setAtBottom] = useState(true);
  const preRef = useRef<HTMLPreElement>(null);
  const toast = useToast();

  const fetchLogs = useCallback(async () => {
    try {
      const q = lines === "all" ? "" : `?lines=${lines}`;
      const res = await fetch(`/api/dsh/logs${q}`, { cache: "no-store" });
      if (res.ok) {
        setLogs(await res.text());
      }
    } catch {
      /* keep last */
    } finally {
      setLoading(false);
    }
  }, [lines]);

  useEffect(() => {
    setLoading(true);
    fetchLogs();
    const t = setInterval(fetchLogs, 3000);
    return () => clearInterval(t);
  }, [fetchLogs]);

  const allLines = useMemo<LogLine[]>(
    () =>
      logs
        .split("\n")
        .map((text, i) => ({ n: i + 1, text, level: classifyLine(text) })),
    [logs],
  );

  const counts = useMemo(() => {
    let errors = 0;
    let warns = 0;
    for (const l of allLines) {
      if (l.level === "error") errors++;
      else if (l.level === "warn") warns++;
    }
    return { errors, warns };
  }, [allLines]);

  /** Filtering pauses auto-scroll: the user is inspecting specific content. */
  const filtering = query.trim() !== "" || levelFilter !== "all";

  const visibleLines = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allLines.filter((l) => {
      if (levelFilter === "issues" && l.level !== "error" && l.level !== "warn") return false;
      if (levelFilter === "errors" && l.level !== "error") return false;
      if (q && !l.text.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [allLines, query, levelFilter]);

  useEffect(() => {
    if (autoScroll && !filtering && preRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
  }, [logs, autoScroll, filtering]);

  /** Track whether the viewport sits at the bottom (drives the jump button). */
  const handleScroll = useCallback(() => {
    const el = preRef.current;
    if (!el) return;
    setAtBottom(el.scrollTop + el.clientHeight >= el.scrollHeight - 28);
  }, []);

  const clearLogs = useCallback(async () => {
    setClearing(true);
    try {
      const res = await fetch("/api/dsh/logs", { method: "DELETE" });
      if (res.ok) {
        setLogs("");
        toast({ title: "日志已清空" });
      }
    } finally {
      setClearing(false);
    }
  }, [toast]);

  const levelLabel =
    levelFilter === "all"
      ? "全部级别"
      : levelFilter === "issues"
        ? "警告+错误"
        : "仅错误";

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-neutral-400" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索日志…"
            className="h-8 w-40 pl-8 pr-7 text-xs sm:w-56"
            aria-label="搜索日志"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-neutral-400 transition-colors hover:text-neutral-600 dark:hover:text-neutral-300"
              aria-label="清除搜索"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <Select value={levelFilter} onValueChange={(v) => setLevelFilter(v as LevelFilter)}>
          <SelectTrigger className="h-8 w-[118px] text-xs" aria-label="日志级别过滤">
            <SelectValue>{levelLabel}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">全部级别</SelectItem>
            <SelectItem value="issues">警告+错误</SelectItem>
            <SelectItem value="errors">仅错误</SelectItem>
          </SelectContent>
        </Select>
        <div className="flex items-center gap-2">
          <Switch id="autoscroll" checked={autoScroll} onCheckedChange={setAutoScroll} disabled={filtering} />
          <label
            htmlFor="autoscroll"
            className={`cursor-pointer text-xs ${filtering ? "text-neutral-300 dark:text-neutral-600" : "text-neutral-600 dark:text-neutral-400"}`}
            title={filtering ? "过滤期间自动滚动暂停" : undefined}
          >
            自动滚动
          </label>
        </div>
        <div className="flex items-center gap-2">
          <Switch id="linenos" checked={showLineNumbers} onCheckedChange={setShowLineNumbers} />
          <label htmlFor="linenos" className="cursor-pointer text-xs text-neutral-600 dark:text-neutral-400">
            行号
          </label>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-neutral-500">显示行数</span>
          <Select value={lines} onValueChange={setLines}>
            <SelectTrigger className="w-[110px] h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="500">最近 500 行</SelectItem>
              <SelectItem value="2000">最近 2000 行</SelectItem>
              <SelectItem value="all">全部</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Badge
            variant="outline"
            className="gap-1.5 font-mono text-[11px] text-red-600 dark:text-red-400"
            title={`错误行 ${counts.errors}`}
          >
            <CircleAlert className="h-3 w-3" /> {counts.errors}
          </Badge>
          <Badge
            variant="outline"
            className="gap-1.5 font-mono text-[11px] text-amber-600 dark:text-amber-400"
            title={`警告行 ${counts.warns}`}
          >
            <SquareX className="h-3 w-3" /> {counts.warns}
          </Badge>
          <Badge variant="outline" className="font-mono text-[11px]">
            {filtering ? `${visibleLines.length}/${allLines.length} 行` : `${allLines.length} 行`}
          </Badge>
          <Button variant="outline" size="sm" onClick={() => window.open("/api/dsh/logs?download=1")}>
            <Download className="h-3.5 w-3.5" /> 下载
          </Button>
          <Button variant="outline" size="sm" onClick={clearLogs} disabled={clearing}>
            {clearing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
            清空
          </Button>
        </div>
      </div>
      <div className="relative">
        <pre
          ref={preRef}
          onScroll={handleScroll}
          className="max-h-[480px] overflow-y-auto rounded-lg bg-neutral-950 p-0 text-[11px] leading-relaxed font-mono whitespace-pre-wrap break-all border scroll-smooth"
          role="log"
          aria-label="dsh 日志输出"
          aria-live="off"
        >
          {loading && !logs ? (
            <span className="block p-3 text-neutral-400">加载日志…</span>
          ) : allLines.length === 0 ? (
            <span className="block p-3 text-neutral-400">
              暂无日志。服务启动后这里会显示 dsh web 的输出。
            </span>
          ) : visibleLines.length === 0 ? (
            <span className="block p-3 text-neutral-400">
              没有匹配当前过滤条件的日志行。
            </span>
          ) : (
            <div className="py-1">
              {visibleLines.map((l) => (
                <div
                  key={l.n}
                  className={`flex gap-2 px-2 py-px transition-colors ${LEVEL_ROW_CLASS[l.level]}`}
                  title={`第 ${l.n} 行 · ${l.level}`}
                >
                  {showLineNumbers && (
                    <span className="w-9 shrink-0 select-none text-right text-[10px] text-neutral-600 dark:text-neutral-500">
                      {l.n}
                    </span>
                  )}
                  <span className={`mt-[5px] inline-block h-1.5 w-1.5 shrink-0 rounded-full ${LEVEL_DOT[l.level]}`} aria-hidden />
                  <span className="min-w-0 flex-1">
                    <Highlighted text={l.text || " "} query={query.trim()} />
                  </span>
                </div>
              ))}
            </div>
          )}
        </pre>
        {loading && logs && (
          <div className="absolute top-2 right-2">
            <Loader2 className="h-3 w-3 animate-spin text-neutral-500" />
          </div>
        )}
        {!atBottom && visibleLines.length > 0 && (
          <button
            type="button"
            onClick={() => {
              const el = preRef.current;
              if (el) el.scrollTop = el.scrollHeight;
              setAtBottom(true);
            }}
            className="absolute bottom-3 right-3 flex h-8 w-8 items-center justify-center rounded-full border bg-white/95 text-neutral-600 shadow-md transition-colors hover:bg-neutral-100 dark:bg-neutral-900/95 dark:text-neutral-300 dark:hover:bg-neutral-800"
            aria-label="回到最新日志"
            title="回到最新日志"
          >
            <ArrowDownToLine className="h-4 w-4" />
          </button>
        )}
      </div>
      <p className="text-xs text-neutral-500 dark:text-neutral-400 flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="flex items-center gap-1.5">
          <ScrollText className="h-3.5 w-3.5" />
          日志文件：<code className="font-mono">{logPath}</code>，每 3 秒自动刷新
        </span>
        <span className="flex items-center gap-2 text-[10px]">
          <span className="flex items-center gap-1"><span className={`inline-block h-1.5 w-1.5 rounded-full ${LEVEL_DOT.error}`} />错误</span>
          <span className="flex items-center gap-1"><span className={`inline-block h-1.5 w-1.5 rounded-full ${LEVEL_DOT.warn}`} />警告</span>
          <span className="flex items-center gap-1"><span className={`inline-block h-1.5 w-1.5 rounded-full ${LEVEL_DOT.manager}`} />manager</span>
        </span>
      </p>
    </div>
  );
}
