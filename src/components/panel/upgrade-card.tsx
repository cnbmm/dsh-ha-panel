"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import {
  ArrowUpCircle,
  CheckCircle2,
  Loader2,
  Package,
  RefreshCw,
  WifiOff,
} from "lucide-react";

interface UpgradeInfo {
  current: string | null;
  latest: string | null;
  updateAvailable: boolean;
  checkedAt: number | null;
  registryReachable: boolean;
}

type Phase = "idle" | "checking" | "upgrading";

export function UpgradeCard({ onUpdated }: { onUpdated?: () => void }) {
  const [info, setInfo] = useState<UpgradeInfo | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const { toast } = useToast();
  const mountedRef = useRef(true);

  const check = useCallback(async (silent = false) => {
    if (!silent) setPhase("checking");
    try {
      const res = await fetch("/api/dsh/upgrade", { cache: "no-store" });
      if (res.ok && mountedRef.current) setInfo(await res.json());
    } catch {
      /* keep previous */
    } finally {
      if (!silent && mountedRef.current) setPhase("idle");
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void check(true);
    return () => {
      mountedRef.current = false;
    };
  }, [check]);

  const upgrade = useCallback(async () => {
    setPhase("upgrading");
    try {
      const res = await fetch("/api/dsh/upgrade", { method: "POST" });
      const json = await res.json();
      if (res.ok && json.ok) {
        toast({
          title: "升级完成",
          description: `dsh 已更新到 v${json.version ?? "?"} 并完成服务重启`,
        });
      } else {
        toast({
          title: "升级未完成",
          description: json.error ?? "请查看服务日志",
          variant: "destructive",
        });
      }
    } catch {
      toast({ title: "升级失败", description: "网络错误，请重试", variant: "destructive" });
    } finally {
      if (mountedRef.current) {
        setPhase("idle");
        void check(true);
      }
      onUpdated?.();
    }
  }, [toast, check, onUpdated]);

  const checking = phase === "checking";
  const upgrading = phase === "upgrading";

  return (
    <Card className="transition-shadow hover:shadow-md">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm flex items-center gap-2">
          <Package className="h-3.5 w-3.5" /> 版本与升级
        </CardTitle>
        <CardDescription>检查 npm 上的最新发布版本。</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-xs text-neutral-600 dark:text-neutral-400">
        <div className="flex items-baseline gap-2">
          <span className="font-mono text-lg font-semibold text-neutral-900 dark:text-neutral-100">
            {info?.current ? `v${info.current}` : "—"}
          </span>
          {info?.updateAvailable && info.latest && (
            <span className="flex items-center gap-1 font-mono text-amber-600 dark:text-amber-400">
              <ArrowUpCircle className="h-3.5 w-3.5" /> v{info.latest} 可用
            </span>
          )}
        </div>

        <div className="min-h-5">
          {checking ? (
            <span className="flex items-center gap-1.5">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> 正在查询 npm registry…
            </span>
          ) : upgrading ? (
            <span className="flex items-center gap-1.5 text-amber-600 dark:text-amber-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              正在安装新版本并重启服务，约需 1–3 分钟…
            </span>
          ) : info === null ? (
            <span className="text-neutral-500">等待首次检查…</span>
          ) : !info.registryReachable ? (
            <span className="flex items-center gap-1.5">
              <WifiOff className="h-3.5 w-3.5" /> npm registry 不可达（离线沙箱），无法检查更新
            </span>
          ) : info.updateAvailable ? (
            <span className="flex items-center gap-1.5 text-amber-600 dark:text-amber-400">
              <ArrowUpCircle className="h-3.5 w-3.5" /> 有新版本可用，可一键升级
            </span>
          ) : (
            <span className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
              <CheckCircle2 className="h-3.5 w-3.5" /> 已是最新版本
            </span>
          )}
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            className="h-8 gap-1.5 text-xs"
            disabled={checking || upgrading}
            onClick={() => check()}
          >
            {checking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            检查更新
          </Button>
          <Button
            size="sm"
            className="h-8 gap-1.5 text-xs"
            disabled={!info?.updateAvailable || checking || upgrading}
            onClick={() => setConfirmOpen(true)}
          >
            {upgrading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowUpCircle className="h-3.5 w-3.5" />}
            一键升级
          </Button>
        </div>

        {/* 升级前二次确认：升级会重启 dsh 并中断进行中的会话 */}
        <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>确认升级到 v{info?.latest ?? "?"}？</AlertDialogTitle>
              <AlertDialogDescription>
                升级会安装新版本并自动重启 dsh 服务（约 1–3 分钟）。重启期间
                <b>进行中的会话会被中断</b>，Web UI 会短暂不可用；配置文件与凭据不受影响。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <AlertDialogAction onClick={upgrade}>开始升级</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {info?.checkedAt && (
          <p className="text-[11px] text-neutral-400">
            上次检查 {new Date(info.checkedAt).toLocaleTimeString("zh-CN")} · 结果缓存 10 分钟
          </p>
        )}
      </CardContent>
    </Card>
  );
}
