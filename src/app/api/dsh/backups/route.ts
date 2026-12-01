import { NextRequest, NextResponse } from "next/server";
import { existsSync, readdirSync, statSync, unlinkSync, readFileSync } from "fs";
import { DSH_PROFILE_DIR } from "@/lib/dsh-manager";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const BACKUP_DIR = `${DSH_PROFILE_DIR}/backups`;
const BACKUP_NAME_RE = /^cordis\.patch\.\d{4}-\d{2}-\d{2}_\d{6}\.yml$/;

interface BackupEntry {
  name: string;
  size: number;
  mtime: number;
}

function listBackups(): BackupEntry[] {
  try {
    if (!existsSync(BACKUP_DIR)) return [];
    return readdirSync(BACKUP_DIR)
      .filter((f) => BACKUP_NAME_RE.test(f))
      .map((f) => {
        const st = statSync(`${BACKUP_DIR}/${f}`);
        return { name: f, size: st.size, mtime: st.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch {
    return [];
  }
}

function safeBackupPath(name: string): string | null {
  if (!BACKUP_NAME_RE.test(name)) return null;
  return `${BACKUP_DIR}/${name}`;
}

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const name = sp.get("name") ?? "";
  const download = sp.get("download") === "1";
  const preview = sp.get("preview") === "1";

  if (name) {
    const p = safeBackupPath(name);
    if (!p) {
      return NextResponse.json({ error: "非法的备份文件名" }, { status: 400 });
    }
    if (!existsSync(p)) {
      return NextResponse.json({ error: "备份不存在" }, { status: 404 });
    }
    const content = readFileSync(p, "utf8");
    if (preview) {
      return NextResponse.json({ name, content, size: content.length });
    }
    if (download) {
      return new NextResponse(content, {
        headers: {
          "content-type": "application/x-yaml; charset=utf-8",
          "content-disposition": `attachment; filename="${name}"`,
          "cache-control": "no-store",
        },
      });
    }
    return NextResponse.json({ name, size: statSync(p).size, mtime: statSync(p).mtimeMs });
  }

  return NextResponse.json({ backups: listBackups(), dir: BACKUP_DIR });
}

export async function DELETE(req: NextRequest) {
  const name = req.nextUrl.searchParams.get("name") ?? "";
  const p = safeBackupPath(name);
  if (!p) {
    return NextResponse.json({ error: "非法的备份文件名" }, { status: 400 });
  }
  if (!existsSync(p)) {
    return NextResponse.json({ error: "备份不存在" }, { status: 404 });
  }
  try {
    unlinkSync(p);
    return NextResponse.json({ ok: true, deleted: name });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "删除失败" },
      { status: 500 },
    );
  }
}
