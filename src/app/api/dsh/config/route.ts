import { NextRequest, NextResponse } from "next/server";
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, unlinkSync, mkdirSync } from "fs";
import { DSH_PROFILE_CONFIG, DSH_PROFILE_DIR } from "@/lib/dsh-manager";
import { validatePatchYaml } from "@/lib/patch-yaml";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const BACKUP_DIR = `${DSH_PROFILE_DIR}/backups`;
const MAX_BACKUPS = 20;
const BACKUP_NAME_RE = /^cordis\.patch\.\d{4}-\d{2}-\d{2}_\d{6}\.yml$/;

function ensureBackupDir(): void {
  if (!existsSync(BACKUP_DIR)) mkdirSync(BACKUP_DIR, { recursive: true });
}

function listBackups(): { name: string; size: number; mtime: number }[] {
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

export async function GET() {
  try {
    const content = existsSync(DSH_PROFILE_CONFIG) ? readFileSync(DSH_PROFILE_CONFIG, "utf8") : "";
    return NextResponse.json({
      path: DSH_PROFILE_CONFIG,
      content,
      backups: listBackups(),
      exists: existsSync(DSH_PROFILE_CONFIG),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "unknown error" },
      { status: 500 },
    );
  }
}

function backupCurrent(): string | null {
  try {
    if (!existsSync(DSH_PROFILE_CONFIG)) return null;
    ensureBackupDir();
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const name = `cordis.patch.${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.yml`;
    const content = readFileSync(DSH_PROFILE_CONFIG, "utf8");
    writeFileSync(`${BACKUP_DIR}/${name}`, content, { mode: 0o644 });
    // rotate: keep only the newest MAX_BACKUPS
    const all = listBackups();
    for (const old of all.slice(MAX_BACKUPS)) {
      try {
        unlinkSync(`${BACKUP_DIR}/${old.name}`);
      } catch {
        /* ignore */
      }
    }
    return name;
  } catch {
    return null;
  }
}

export async function PUT(req: NextRequest) {
  try {
    const body = (await req.json()) as { content?: string };
    const content = typeof body.content === "string" ? body.content : null;
    if (content === null) {
      return NextResponse.json({ error: "缺少 content 字段" }, { status: 400 });
    }
    const check = validatePatchYaml(content);
    if (!check.ok) {
      return NextResponse.json({ error: check.error, invalid: true }, { status: 400 });
    }
    const backup = backupCurrent();
    writeFileSync(DSH_PROFILE_CONFIG, content, { mode: 0o664 });
    return NextResponse.json({
      ok: true,
      entries: check.entries,
      backup,
      message: "已保存。模型配置在下一次请求时生效，无需重启服务。",
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "unknown error" },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  // restore from a backup file
  try {
    const body = (await req.json()) as { backup?: string };
    const name = body.backup ?? "";
    if (!BACKUP_NAME_RE.test(name)) {
      return NextResponse.json({ error: "非法的备份文件名" }, { status: 400 });
    }
    const backupPath = `${BACKUP_DIR}/${name}`;
    if (!existsSync(backupPath)) {
      return NextResponse.json({ error: "备份不存在" }, { status: 404 });
    }
    const backup = backupCurrent();
    const content = readFileSync(backupPath, "utf8");
    writeFileSync(DSH_PROFILE_CONFIG, content, { mode: 0o664 });
    return NextResponse.json({ ok: true, restoredFrom: name, backupBefore: backup });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "unknown error" },
      { status: 500 },
    );
  }
}
