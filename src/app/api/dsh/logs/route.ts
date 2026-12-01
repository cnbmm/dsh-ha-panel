import { NextRequest, NextResponse } from "next/server";
import { readFileSync, existsSync, writeFileSync, truncateSync } from "fs";
import { DSH_LOG_FILE } from "@/lib/dsh-manager";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  try {
    if (!existsSync(DSH_LOG_FILE)) {
      return new NextResponse("", { status: 200 });
    }
    const raw = readFileSync(DSH_LOG_FILE, "utf8");
    const download = req.nextUrl.searchParams.get("download") === "1";
    if (download) {
      const d = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
      return new NextResponse(raw, {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "content-disposition": `attachment; filename="dsh-web-${stamp}.log"`,
          "cache-control": "no-store",
        },
      });
    }
    const lines = Number(req.nextUrl.searchParams.get("lines") ?? "0");
    const body = lines > 0 ? raw.split("\n").slice(-lines).join("\n") : raw;
    return new NextResponse(body, {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "unknown error" },
      { status: 500 },
    );
  }
}

export async function DELETE() {
  try {
    if (existsSync(DSH_LOG_FILE)) {
      truncateSync(DSH_LOG_FILE, 0);
      writeFileSync(DSH_LOG_FILE, `[面板] 日志已于 ${new Date().toISOString()} 清空\n`);
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "unknown error" },
      { status: 500 },
    );
  }
}
