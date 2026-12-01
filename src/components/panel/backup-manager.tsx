"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useToast } from "@/hooks/use-toast";
import {
  Download,
  Eye,
  History,
  Loader2,
  RotateCcw,
  Trash2,
} from "lucide-react";

interface BackupEntry {
  name: string;
  size: number;
  mtime: number;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function BackupManager({
  backups,
  onChanged,
  onRestored,
  disabled,
}: {
  backups: BackupEntry[];
  onChanged: () => void;
  onRestored: () => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ name: string; content: string } | null>(null);
  const { toast } = useToast();

  const restore = useCallback(
    async (name: string) => {
      setBusy(`restore:${name}`);
      try {
        const res = await fetch("/api/dsh/config", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ backup: name }),
        });
        const json = await res.json();
        if (!res.ok) {
          toast({ title: "恢复失败", description: json.error, variant: "destructive" });
          return;
        }
        toast({ title: "已恢复", description: `从 ${name} 恢复成功（恢复前已再备份）` });
        setOpen(false);
        onRestored();
      } catch {
        toast({ title: "恢复失败", description: "网络错误", variant: "destructive" });
      } finally {
        setBusy(null);
      }
    },
    [toast, onRestored],
  );

  const remove = useCallback(
    async (name: string) => {
      setBusy(`del:${name}`);
      try {
        const res = await fetch(`/api/dsh/backups?name=${encodeURIComponent(name)}`, {
          method: "DELETE",
        });
        const json = await res.json();
        if (!res.ok) {
          toast({ title: "删除失败", description: json.error, variant: "destructive" });
          return;
        }
        toast({ title: "备份已删除", description: name });
        onChanged();
      } finally {
        setBusy(null);
      }
    },
    [toast, onChanged],
  );

  const doPreview = useCallback(async (name: string) => {
    setBusy(`prev:${name}`);
    try {
      const res = await fetch(
        `/api/dsh/backups?name=${encodeURIComponent(name)}&preview=1`,
        { cache: "no-store" },
      );
      const json = await res.json();
      if (res.ok) setPreview({ name, content: json.content ?? "" });
    } finally {
      setBusy(null);
    }
  }, []);

  // close the preview when the manager dialog closes
  useEffect(() => {
    if (!open) setPreview(null);
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" disabled={disabled} className="gap-2">
          <History className="h-4 w-4" />
          备份管理
          <Badge variant="secondary" className="ml-0.5 px-1.5 font-mono">
            {backups.length}
          </Badge>
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-2xl max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <History className="h-4 w-4" /> 配置备份管理
          </DialogTitle>
          <DialogDescription>
            保存或恢复配置时自动创建时间戳备份（保留最近 20 份），可预览、下载、恢复或删除。
          </DialogDescription>
        </DialogHeader>

        {preview ? (
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <div className="flex items-center justify-between">
              <code className="text-xs font-mono text-neutral-600 dark:text-neutral-400 truncate">
                {preview.name}
              </code>
              <Button variant="ghost" size="sm" onClick={() => setPreview(null)}>
                返回列表
              </Button>
            </div>
            <ScrollArea className="h-[46vh] rounded-lg border bg-neutral-950">
              <pre className="p-3 text-[11px] leading-relaxed font-mono text-neutral-100 whitespace-pre-wrap break-all">
                {preview.content}
              </pre>
            </ScrollArea>
          </div>
        ) : (
          <ScrollArea className="max-h-[52vh] -mx-1 px-1">
            {backups.length === 0 ? (
              <div className="py-10 text-center text-sm text-neutral-500">
                暂无备份。首次保存配置后会自动创建。
              </div>
            ) : (
              <ul className="space-y-1.5 py-1">
                {backups.map((b) => {
                  const restoring = busy === `restore:${b.name}`;
                  const deleting = busy === `del:${b.name}`;
                  const previewing = busy === `prev:${b.name}`;
                  return (
                    <li
                      key={b.name}
                      className="group flex items-center gap-2 rounded-lg border bg-white dark:bg-neutral-900 px-3 py-2 transition-colors hover:border-neutral-300 dark:hover:border-neutral-700"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-mono truncate">
                          {b.name.replace("cordis.patch.", "").replace(".yml", "")}
                        </div>
                        <div className="text-[11px] text-neutral-500 font-mono">
                          {formatTime(b.mtime)} · {formatBytes(b.size)}
                        </div>
                      </div>
                      <div className="flex items-center gap-0.5 opacity-70 transition-opacity group-hover:opacity-100">
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-8 gap-1 px-2 text-xs"
                          disabled={busy !== null}
                          onClick={() => restore(b.name)}
                        >
                          {restoring ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <RotateCcw className="h-3.5 w-3.5" />
                          )}
                          恢复
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-8 w-8 p-0"
                          title="预览内容"
                          disabled={busy !== null}
                          onClick={() => doPreview(b.name)}
                        >
                          {previewing ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-8 w-8 p-0"
                          title="下载"
                          asChild
                        >
                          <a href={`/api/dsh/backups?name=${encodeURIComponent(b.name)}&download=1`}>
                            <Download className="h-3.5 w-3.5" />
                          </a>
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-8 w-8 p-0 text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/40"
                          title="删除此备份"
                          disabled={busy !== null}
                          onClick={() => remove(b.name)}
                        >
                          {deleting ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" />
                          )}
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </ScrollArea>
        )}
      </DialogContent>
    </Dialog>
  );
}
