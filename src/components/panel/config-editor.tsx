"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useToast } from "@/hooks/use-toast";
import { BackupManager } from "@/components/panel/backup-manager";
import { computeLineDiff, diffStats, type DiffLine } from "@/lib/diff";
import { validatePatchYaml } from "@/lib/patch-yaml";
import {
  AlertTriangle,
  CheckCircle2,
  FileCode2,
  GitCompareArrows,
  ListTree,
  Loader2,
  Power,
  Radar,
  RotateCcw,
  Save,
  Trash2,
  Wand2,
  XCircle,
  FileClock,
} from "lucide-react";

interface BackupEntry {
  name: string;
  size: number;
  mtime: number;
}

interface ConfigData {
  path: string;
  content: string;
  backups: BackupEntry[];
  exists: boolean;
}

const TEMPLATE = `# dsh profile patch 层：顶层 YAML 数组，每个条目形如 - id: <plugin-id> / config: ...
# 详细字段见官方文档：https://deepseek-harness.github.io/deepseek-harness/

# ── 自定义模型 API（OpenAI 兼容网关 / 中转站 / 自建服务）─────────────────
# 取消注释并修改后保存即生效，无需重启服务。
#- id: llm-pi-ai
#  config:
#    providers:
#      my-gateway:                # 小写 provider id（永久，创建后不可改名）
#        apiKeyEnv: MY_API_KEY    # 从环境变量读取密钥；或在 Web UI 中直接粘贴
#        api: openai-completions  # openai-completions | openai-responses | anthropic-messages
#        baseURL: https://your-gateway.example.com/v1
#        # 多数 OpenAI 兼容中转网关需要以下兼容开关：
#        compat:
#          supportsDeveloperRole: false   # 系统提示词不使用 developer 角色
#          maxTokensField: max_tokens     # 输出上限字段名
#        models:
#          - id: my-model-id              # 网关侧的模型 ID
#          - id: my-vision-model
#            input: [text, image]         # 视觉模型声明图片输入
[]
`;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

/** 每行高度（text-[12px] leading-relaxed）用于大纲点击滚动定位 */
const LINE_HEIGHT_PX = 19.5;

interface OutlineEntry {
  line: number; // 0-based
  id: string;
}

/** 从 YAML 文本提取顶层 patch 条目（- id: xxx），用于大纲导航 */
function parseOutline(text: string): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^-\s+id:\s*(.+?)\s*$/.exec(lines[i]);
    if (m && m[1]) entries.push({ line: i, id: m[1] });
  }
  return entries;
}

function DiffSegments({ line }: { line: DiffLine }) {
  // No word-level info (unpaired block or oversized line) — render plain text
  if (!line.segments) return <>{line.text || " "}</>;
  return (
    <>
      {line.segments.map((s, i) =>
        s.changed ? (
          <span
            key={i}
            className={
              line.type === "add"
                ? "rounded-[3px] bg-emerald-500/30 px-0.5 font-semibold ring-1 ring-inset ring-emerald-500/40 dark:bg-emerald-400/25"
                : "rounded-[3px] bg-red-500/30 px-0.5 font-semibold line-through decoration-red-500/60 ring-1 ring-inset ring-red-500/40 dark:bg-red-400/25"
            }
            title={line.type === "add" ? "行内新增片段" : "行内删除片段"}
          >
            {s.value}
          </span>
        ) : (
          <span key={i} className="opacity-75">
            {s.value}
          </span>
        ),
      )}
    </>
  );
}

function DiffRow({ line }: { line: DiffLine }) {
  const style =
    line.type === "add"
      ? "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-900 dark:text-emerald-200"
      : line.type === "del"
        ? "bg-red-50 dark:bg-red-950/40 text-red-900 dark:text-red-200"
        : "";
  const sign = line.type === "add" ? "+" : line.type === "del" ? "−" : " ";
  return (
    <div className={`flex ${style}`} role="row">
      <span className="w-10 shrink-0 select-none pr-1 text-right font-mono text-[10px] text-neutral-400 dark:text-neutral-600">
        {line.oldNo ?? ""}
      </span>
      <span className="w-10 shrink-0 select-none pr-1 text-right font-mono text-[10px] text-neutral-400 dark:text-neutral-600">
        {line.newNo ?? ""}
      </span>
      <span className="w-4 shrink-0 select-none font-mono text-[11px] opacity-70">{sign}</span>
      <span className="whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed pr-3">
        <DiffSegments line={line} />
      </span>
    </div>
  );
}

interface ProbeState {
  phase: "probing" | "done";
  changed: boolean;
  detail: string;
  failed?: boolean;
}

/** Live client-side YAML check state (debounced, mirrors the server rules). */
interface LiveCheck {
  phase: "ok" | "err" | "pending";
  error?: string;
  /** 0-based line reported by the parser */
  line?: number;
}

function cursorPos(text: string, index: number): { line: number; col: number } {
  const before = text.slice(0, index);
  const lines = before.split("\n");
  return { line: lines.length, col: (lines[lines.length - 1]?.length ?? 0) + 1 };
}

/** localStorage key for the unsaved-editor draft (crash / accidental-close guard). */
const DRAFT_KEY = "dsh-config-draft";

interface Draft {
  content: string;
  savedAt: number;
}

function readDraft(): Draft | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as Draft;
    if (typeof d?.content !== "string" || typeof d?.savedAt !== "number") return null;
    // Drafts older than 7 days are stale junk
    if (Date.now() - d.savedAt > 7 * 24 * 3600 * 1000) {
      localStorage.removeItem(DRAFT_KEY);
      return null;
    }
    return d;
  } catch {
    return null;
  }
}

function writeDraft(content: string): void {
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ content, savedAt: Date.now() } satisfies Draft));
  } catch {
    /* storage full / private mode — draft is best-effort */
  }
}

function clearDraft(): void {
  try {
    localStorage.removeItem(DRAFT_KEY);
  } catch {
    /* ignore */
  }
}

export function ConfigEditor() {
  const [data, setData] = useState<ConfigData | null>(null);
  const [content, setContent] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSaved, setLastSaved] = useState<string | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);
  const [probe, setProbe] = useState<ProbeState | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [liveCheck, setLiveCheck] = useState<LiveCheck>({ phase: "ok" });
  const [caret, setCaret] = useState({ line: 1, col: 1 });
  const [draft, setDraft] = useState<Draft | null>(null);
  /** True once the user actually edits in this session — guards the draft
   *  effect from running during initial load (content starts empty). */
  const userEditedRef = useRef(false);
  const { toast } = useToast();
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const probeTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/dsh/config", { cache: "no-store" });
      const json = await res.json();
      setData(json);
      setContent(json.content ?? "");
      setError(null);
    } catch {
      /* keep current */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    // Restore-detection runs once after the first disk load (client only —
    // localStorage is unavailable during SSR).
    setDraft(readDraft());
  }, [load]);

  const discardDraft = useCallback(() => {
    clearDraft();
    setDraft(null);
    userEditedRef.current = false;
  }, []);

  const restoreDraft = useCallback(() => {
    if (!draft) return;
    userEditedRef.current = true;
    setContent(draft.content);
    toast({ title: "已恢复草稿", description: `草稿保存于 ${new Date(draft.savedAt).toLocaleTimeString("zh-CN", { hour12: false })}，尚未写入磁盘` });
  }, [draft, toast]);

  // 清理热加载探测轮询器
  useEffect(() => {
    return () => {
      if (probeTimerRef.current) clearInterval(probeTimerRef.current);
    };
  }, []);

  // 实时 YAML 校验（防抖 450ms，规则与后端保存校验完全一致）
  useEffect(() => {
    setLiveCheck((prev) => ({ phase: "pending", error: prev.error, line: prev.line }));
    const timer = setTimeout(() => {
      const result = validatePatchYaml(content);
      if (result.ok) setLiveCheck({ phase: "ok" });
      else setLiveCheck({ phase: "err", error: result.error, line: result.line });
    }, 450);
    return () => clearTimeout(timer);
  }, [content]);

  // 草稿自动保存（防抖 800ms）：用户编辑且 dirty 时写入；编辑后回到与磁盘一致则清除。
  // 启动/加载/恢复磁盘内容时绝不触碰草稿（否则初始 content="" 会误清）。
  const diskContent = data?.content ?? "";
  const dirty = loading ? false : content !== diskContent;
  useEffect(() => {
    if (!userEditedRef.current) return;
    if (!dirty) {
      clearDraft();
      setDraft(null);
      return;
    }
    const timer = setTimeout(() => {
      writeDraft(content);
      setDraft({ content, savedAt: Date.now() });
    }, 800);
    return () => clearTimeout(timer);
  }, [content, dirty]);

  const onEditorChange = useCallback((value: string) => {
    userEditedRef.current = true;
    setContent(value);
  }, []);

  const updateCaret = useCallback(() => {
    const area = areaRef.current;
    if (!area) return;
    setCaret(cursorPos(area.value, area.selectionStart ?? 0));
  }, []);

  /** 当前已配置的 provider id 集合（dsh 热加载探测信号） */
  const fetchProviderIds = useCallback(async (): Promise<Set<string> | null> => {
    try {
      const res = await fetch("/api/dsh/rpc", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method: "llm/listProviders" }),
        cache: "no-store",
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { ok?: boolean; value?: Array<{ id?: string }> };
      if (!json.ok || !Array.isArray(json.value)) return null;
      return new Set(json.value.map((p) => String(p.id ?? "")));
    } catch {
      return null;
    }
  }, []);

  /** 保存后轮询 provider 集合变化，探测 dsh 的 patch 热加载是否生效 */
  const runReloadProbe = useCallback(
    (before: Set<string> | null) => {
      if (probeTimerRef.current) clearInterval(probeTimerRef.current);
      setProbe({ phase: "probing", changed: false, detail: "" });
      let attempts = 0;
      const maxAttempts = 5; // 5 × 2s ≈ 10s
      probeTimerRef.current = setInterval(async () => {
        attempts++;
        const after = await fetchProviderIds();
        if (after === null) {
          // RPC 失败：可能 dsh 正在重载，继续探；超过上限则报失败
          if (attempts >= maxAttempts) {
            if (probeTimerRef.current) clearInterval(probeTimerRef.current);
            setProbe({
              phase: "done",
              changed: false,
              failed: true,
              detail: "无法连接 dsh RPC——若服务仍在运行，请稍后在「日志」页确认重载结果",
            });
          }
          return;
        }
        const added = [...after].filter((id) => !before?.has(id));
        const removed = [...(before ?? [])].filter((id) => !after.has(id));
        if ((added.length > 0 || removed.length > 0) && before !== null) {
          if (probeTimerRef.current) clearInterval(probeTimerRef.current);
          const parts: string[] = [];
          if (added.length > 0) parts.push(`新增 ${added.join("、")}`);
          if (removed.length > 0) parts.push(`移除 ${removed.join("、")}`);
          setProbe({ phase: "done", changed: true, detail: `热加载生效：${parts.join("；")}` });
          toast({ title: "热加载生效", description: parts.join("；") });
        } else if (attempts >= maxAttempts) {
          if (probeTimerRef.current) clearInterval(probeTimerRef.current);
          setProbe({
            phase: "done",
            changed: false,
            detail:
              "未检测到 Provider 集合变化——dsh 的 patch 热加载可能有延迟。可点击右侧「重启服务生效」立即应用。",
          });
        }
      }, 2000);
    },
    [fetchProviderIds, toast],
  );

  /** 一键重启 dsh（热加载未生效时的快提操作），重启后重新探测 provider 集合 */
  const restartDshNow = useCallback(async () => {
    if (restarting) return;
    setRestarting(true);
    const before = await fetchProviderIds();
    try {
      const res = await fetch("/api/dsh/restart", { method: "POST" });
      const json = (await res.json()) as { ok?: boolean; error?: string };
      if (res.ok && json.ok !== false) {
        toast({ title: "dsh 已重启", description: "正在重新探测 Provider 集合…" });
        // 重启后等 3 秒再探测，给 dsh 一点加载时间
        setTimeout(() => runReloadProbe(before ?? null), 3000);
        // 探测最多 ~13s，之后无论如何解除重启态
        setTimeout(() => setRestarting(false), 16_000);
      } else {
        toast({
          title: "重启失败",
          description: json.error ?? "请到「日志」页查看详情",
          variant: "destructive",
        });
        setRestarting(false);
      }
    } catch {
      toast({ title: "重启失败", description: "网络错误，请稍后重试", variant: "destructive" });
      setRestarting(false);
    }
  }, [restarting, fetchProviderIds, runReloadProbe, toast]);

  const lineCount = content.split("\n").length;
  const activeEntries = content
    .split("\n")
    .filter((l) => /^\s*-\s+id:/.test(l) && !l.trim().startsWith("#")).length;

  const diffLines = useMemo(
    () => (dirty && data ? computeLineDiff(data.content, content) : []),
    [dirty, data, content],
  );
  const stats = useMemo(() => diffStats(diffLines), [diffLines]);

  const outline = useMemo(() => parseOutline(content), [content]);

  const jumpToEntry = useCallback((entry: OutlineEntry) => {
    const area = areaRef.current;
    if (!area) return;
    const lines = content.split("\n");
    let offset = 0;
    for (let i = 0; i < entry.line; i++) offset += lines[i].length + 1;
    const lineLen = lines[entry.line]?.length ?? 0;
    area.focus();
    area.setSelectionRange(offset, offset + lineLen);
    area.scrollTop = Math.max(0, entry.line * LINE_HEIGHT_PX - area.clientHeight / 3);
    setCaret({ line: entry.line + 1, col: 1 });
  }, [content]);

  /** 跳到错误行并选中该行（实时校验错误 / 服务端校验错误共用） */
  const jumpToLine = useCallback(
    (line0: number) => {
      const area = areaRef.current;
      if (!area) return;
      const lines = content.split("\n");
      let offset = 0;
      for (let i = 0; i < line0 && i < lines.length; i++) offset += lines[i].length + 1;
      const lineLen = lines[line0]?.length ?? 0;
      area.focus();
      area.setSelectionRange(offset, offset + lineLen);
      area.scrollTop = Math.max(0, line0 * LINE_HEIGHT_PX - area.clientHeight / 3);
      setCaret({ line: line0 + 1, col: 1 });
    },
    [content],
  );

  const save = useCallback(async () => {
    setSaving(true);
    setError(null);
    const before = await fetchProviderIds();
    try {
      const res = await fetch("/api/dsh/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content }),
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json.error ?? "保存失败");
        toast({
          title: "校验未通过",
          description: (json.error ?? "").slice(0, 120),
          variant: "destructive",
        });
        return;
      }
      setLastSaved(json.backup);
      setDiffOpen(false);
      discardDraft();
      toast({
        title: "配置已保存",
        description: json.backup ? `已自动备份为 ${json.backup}` : "模型配置在下一次请求时生效",
      });
      load();
      // dsh 对用户 patch 层有原生热加载（watchUserPatches + HMR），探测其结果
      runReloadProbe(before);
    } catch {
      toast({ title: "保存失败", description: "网络错误，请重试", variant: "destructive" });
    } finally {
      setSaving(false);
    }
  }, [content, toast, load, fetchProviderIds, runReloadProbe, discardDraft]);

  const insertTemplate = useCallback(() => {
    userEditedRef.current = true;
    setContent((prev) => {
      // Drop a trailing bare "[]" (the empty root array marker) so appending
      // the template doesn't produce two YAML documents (which fails validation).
      const base = prev.replace(/\n*\[\]\s*$/, "\n").trimEnd();
      return base === "" ? TEMPLATE : `${base}\n\n${TEMPLATE}`;
    });
    requestAnimationFrame(() => areaRef.current?.scrollTo({ top: areaRef.current.scrollHeight }));
  }, []);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16 text-neutral-500">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> 加载配置文件…
      </div>
    );
  }

  const showDraftBanner = draft !== null && draft.content !== content && draft.content !== (data?.content ?? "");

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <FileCode2 className="h-4 w-4 text-neutral-500" />
        <code className="text-xs text-neutral-600 dark:text-neutral-400 break-all flex-1 min-w-0">
          {data?.path ?? ""}
        </code>
        {dirty ? (
          <Badge variant="outline" className="text-amber-600 border-amber-300 dark:border-amber-800">
            未保存修改
          </Badge>
        ) : (
          <Badge variant="outline" className="text-emerald-600 border-emerald-300 dark:border-emerald-800">
            <CheckCircle2 className="h-3 w-3" /> 与磁盘一致
          </Badge>
        )}
      </div>

      {/* 大纲导航：点击跳转到对应 patch 条目 */}
      {outline.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="flex items-center gap-1 text-[11px] font-medium text-neutral-400">
            <ListTree className="h-3.5 w-3.5" /> 大纲
          </span>
          {outline.map((e, i) => (
            <button
              key={`${e.id}-${e.line}-${i}`}
              type="button"
              onClick={() => jumpToEntry(e)}
              title={`第 ${e.line + 1} 行 · 点击定位`}
              className="group inline-flex max-w-[240px] items-center gap-1 rounded-md border border-neutral-200 bg-white px-2 py-0.5 font-mono text-[11px] text-neutral-600 transition-colors hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-800 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400 dark:hover:border-emerald-800 dark:hover:bg-emerald-950/40 dark:hover:text-emerald-300"
            >
              <span className="truncate">{e.id}</span>
              <span className="text-[9px] text-neutral-300 group-hover:text-emerald-500 dark:text-neutral-600">
                L{e.line + 1}
              </span>
            </button>
          ))}
        </div>
      )}

      {/* 草稿恢复横幅：localStorage 中存在与当前内容/磁盘内容都不同的草稿 */}
      {showDraftBanner && draft && (
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300"
          role="status"
        >
          <FileClock className="h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1">
            检测到未保存的编辑草稿（自动保存于{" "}
            <span className="font-mono">
              {new Date(draft.savedAt).toLocaleTimeString("zh-CN", { hour12: false })}
            </span>{" "}
            · {draft.content.split("\n").length} 行）。可能是上次编辑未保存就离开了页面。
          </span>
          <Button
            size="sm"
            className="h-7 gap-1 px-2.5 text-[11px]"
            onClick={restoreDraft}
          >
            恢复草稿
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="h-7 gap-1 px-2.5 text-[11px]"
            onClick={discardDraft}
          >
            <Trash2 className="h-3 w-3" /> 丢弃
          </Button>
        </div>
      )}

      <div className="rounded-lg border overflow-hidden">
        <Textarea
          ref={areaRef}
          value={content}
          onChange={(e) => {
            onEditorChange(e.target.value);
            updateCaret();
          }}
          onKeyUp={updateCaret}
          onClick={updateCaret}
          onSelect={updateCaret}
          spellCheck={false}
          className="font-mono text-[12px] leading-relaxed min-h-[420px] max-h-[560px] resize-y rounded-none border-0 focus-visible:ring-0 bg-neutral-950 text-neutral-100 placeholder:text-neutral-600"
          placeholder={"顶层 YAML 数组，例如：\n- id: llm-pi-ai\n  config:\n    providers:\n      my-gateway: ..."}
        />
        <div className="flex items-center justify-between gap-2 border-t bg-neutral-50 dark:bg-neutral-900 px-3 py-1.5 text-[11px] text-neutral-500">
          <span className="min-w-0 truncate">
            {lineCount} 行 · {formatBytes(content.length)} · 启用的 patch 条目 {activeEntries} 个
          </span>
          <span className="flex shrink-0 items-center gap-2.5">
            <span className="font-mono text-neutral-400 dark:text-neutral-500" title="光标位置">
              行 {caret.line}, 列 {caret.col}
            </span>
            {liveCheck.phase === "pending" ? (
              <span className="flex items-center gap-1 text-neutral-400" role="status">
                <Loader2 className="h-3 w-3 animate-spin" /> 校验中…
              </span>
            ) : liveCheck.phase === "ok" ? (
              <button
                type="button"
                className="flex cursor-default items-center gap-1 rounded px-1.5 py-0.5 font-medium text-emerald-600 dark:text-emerald-400"
                title="YAML 语法与 patch 结构校验通过"
              >
                <CheckCircle2 className="h-3 w-3" /> YAML 有效
              </button>
            ) : (
              <button
                type="button"
                onClick={() => liveCheck.line !== undefined && jumpToLine(liveCheck.line)}
                className="flex items-center gap-1 rounded px-1.5 py-0.5 font-medium text-red-600 transition-colors hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
                title={liveCheck.line !== undefined ? `点击跳到第 ${liveCheck.line + 1} 行` : "查看错误详情"}
              >
                <XCircle className="h-3 w-3" />
                YAML 无效{liveCheck.line !== undefined ? ` · L${liveCheck.line + 1}` : ""}
              </button>
            )}
          </span>
        </div>
      </div>

      {/* 实时校验错误（输入即反馈，无需点保存） */}
      {liveCheck.phase === "err" && liveCheck.error && (
        <button
          type="button"
          onClick={() => liveCheck.line !== undefined && jumpToLine(liveCheck.line)}
          className="flex w-full items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-left text-xs text-red-700 transition-colors hover:border-red-300 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <span className="min-w-0">
            <span className="font-medium">实时校验未通过{liveCheck.line !== undefined ? `（第 ${liveCheck.line + 1} 行附近）` : ""}，点击可定位：</span>
            <pre className="mt-0.5 whitespace-pre-wrap font-mono break-all opacity-90">{liveCheck.error}</pre>
          </span>
        </button>
      )}

      {probe && (
        <div
          className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${
            probe.phase === "probing"
              ? "border-sky-200 bg-sky-50 text-sky-800 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-300"
              : probe.failed
                ? "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300"
                : probe.changed
                  ? "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300"
                  : "border-neutral-200 bg-neutral-50 text-neutral-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400"
          }`}
          role="status"
        >
          {probe.phase === "probing" ? (
            <Loader2 className="h-4 w-4 shrink-0 mt-0.5 animate-spin" />
          ) : probe.changed ? (
            <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
          ) : (
            <Radar className="h-4 w-4 shrink-0 mt-0.5" />
          )}
          <span>
            {restarting
              ? "正在重启 dsh 服务（约 10–40 秒），完成后自动重新探测…"
              : probe.phase === "probing"
                ? "正在探测 dsh 热加载（最多 10 秒）…"
                : probe.detail}
          </span>
          {!probe.changed && probe.phase === "done" && !restarting && (
            <Button
              size="sm"
              variant="outline"
              className="ml-auto h-7 shrink-0 gap-1 px-2 text-[11px]"
              onClick={() => void restartDshNow()}
            >
              <Power className="h-3 w-3" />
              重启服务生效
            </Button>
          )}
        </div>
      )}

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <pre className="whitespace-pre-wrap font-mono break-all">{error}</pre>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={save} disabled={saving || !dirty || liveCheck.phase === "err"} title={liveCheck.phase === "err" ? "YAML 校验未通过，无法保存" : undefined}>
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          保存配置
        </Button>
        <Button variant="outline" onClick={() => setDiffOpen(true)} disabled={!dirty}>
          <GitCompareArrows className="h-4 w-4" />
          查看改动
          {dirty && (stats.added > 0 || stats.removed > 0) && (
            <span className="ml-1 font-mono text-[10px]">
              <span className="text-emerald-600 dark:text-emerald-400">+{stats.added}</span>{" "}
              <span className="text-red-600 dark:text-red-400">−{stats.removed}</span>
            </span>
          )}
        </Button>
        <Button variant="outline" onClick={() => setContent(data?.content ?? "")} disabled={!dirty}>
          <RotateCcw className="h-4 w-4" /> 放弃修改
        </Button>
        <Button variant="outline" onClick={insertTemplate}>
          <Wand2 className="h-4 w-4" /> 插入示例模板
        </Button>
        <div className="ml-auto">
          <BackupManager
            backups={data?.backups ?? []}
            onChanged={load}
            onRestored={load}
            disabled={saving}
          />
        </div>
      </div>

      <p className="text-xs text-neutral-500 dark:text-neutral-400">
        输入时实时校验 YAML 语法与 patch 条目结构；保存时会再次校验并自动备份到
        <code className="font-mono mx-1">~/.dsh/profiles/web/backups/</code>
        （保留最近 20 份）。保存后模型配置在下一次请求时生效，无需重启服务。
        {lastSaved && <span className="ml-1 text-emerald-600">最近备份：{lastSaved}</span>}
      </p>

      {/* Save-before diff review */}
      <Dialog open={diffOpen} onOpenChange={setDiffOpen}>
        <DialogContent className="sm:max-w-3xl max-h-[85vh] flex flex-col">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <GitCompareArrows className="h-4 w-4" /> 保存前改动预览
            </DialogTitle>
            <DialogDescription>
              左列为磁盘当前版本行号，右列为编辑器版本行号。
              <span className="ml-2 font-mono text-xs">
                <span className="text-emerald-600 dark:text-emerald-400">+{stats.added} 新增</span>
                {" · "}
                <span className="text-red-600 dark:text-red-400">−{stats.removed} 删除</span>
                {" · "}
                <span className="text-neutral-500">{stats.unchanged} 不变</span>
              </span>
            </DialogDescription>
          </DialogHeader>
          <ScrollArea className="h-[52vh] rounded-lg border bg-white dark:bg-neutral-950">
            <div className="py-1">
              {diffLines.length === 0 ? (
                <div className="py-10 text-center text-sm text-neutral-500">没有差异</div>
              ) : (
                diffLines.map((l, idx) => <DiffRow key={idx} line={l} />)
              )}
            </div>
          </ScrollArea>
          {diffLines.some((l) => l.segments?.some((s) => s.changed)) && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[10px] text-neutral-500 dark:text-neutral-400">
              <span className="flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-4 rounded-[3px] bg-emerald-500/30 ring-1 ring-inset ring-emerald-500/40 dark:bg-emerald-400/25" aria-hidden />
                行内新增片段
              </span>
              <span className="flex items-center gap-1.5">
                <span className="inline-block h-2.5 w-4 rounded-[3px] bg-red-500/30 ring-1 ring-inset ring-red-500/40 dark:bg-red-400/25" aria-hidden />
                行内删除片段
              </span>
              <span className="hidden sm:inline">未标记的其余部分为两行共同内容</span>
            </div>
          )}
          {error && (
            <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <pre className="whitespace-pre-wrap font-mono break-all">{error}</pre>
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setDiffOpen(false)}>
              继续编辑
            </Button>
            <Button onClick={save} disabled={saving}>
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
              确认保存
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
