import { NextRequest, NextResponse } from "next/server";
import { ensureDshRunning, getDshStatus } from "@/lib/dsh-manager";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(_req: NextRequest) {
  try {
    const ok = await ensureDshRunning(60_000);
    const status = await getDshStatus();
    return NextResponse.json({ ok, status });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "unknown error" },
      { status: 500 },
    );
  }
}
