import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Recent dsh lifecycle events (spawn / exit / restart / upgrade) for the
 * panel's audit timeline. Read-only; rows are written by dsh-manager and the
 * upgrade route, and pruned beyond 14 days by the metrics store.
 *
 * `?format=csv` streams the same rows as a spreadsheet-friendly attachment
 * (timestamped filename, RFC-4180 quoting for the detail column).
 */
export async function GET(req: NextRequest) {
  const limitParam = Number(req.nextUrl.searchParams.get("limit") ?? "20");
  const limit = Math.min(100, Math.max(1, Number.isFinite(limitParam) ? limitParam : 20));
  const format = req.nextUrl.searchParams.get("format");
  try {
    const rows = await db.lifecycleEvent.findMany({
      orderBy: [{ ts: "desc" }, { id: "desc" }],
      take: limit,
    });

    if (format === "csv") {
      const pad = (n: number) => String(n).padStart(2, "0");
      const cell = (v: string | number | null) => {
        const s = v === null ? "" : String(v);
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const lines = ["id,timestamp,type,detail"];
      for (const r of rows) {
        const d = r.ts;
        const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
        lines.push([r.id, stamp, r.type, r.detail].map(cell).join(","));
      }
      const d = new Date();
      const filename = `dsh-events-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.csv`;
      return new NextResponse(`\uFEFF${lines.join("\r\n")}\r\n`, {
        status: 200,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="${filename}"`,
          "cache-control": "no-store",
        },
      });
    }

    return NextResponse.json({
      events: rows.map((r) => ({
        id: r.id,
        ts: r.ts.getTime(),
        type: r.type,
        detail: r.detail,
      })),
    });
  } catch {
    return NextResponse.json({ events: [], error: "events_unavailable" }, { status: 200 });
  }
}
