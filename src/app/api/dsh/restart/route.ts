import { NextRequest, NextResponse } from "next/server";
import { restartDsh, getDshStatus, saveTrustedHost } from "@/lib/dsh-manager";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  try {
    let trustedHost: string | null = null;
    try {
      const body = (await req.json()) as { trustedHost?: string | null };
      trustedHost = body?.trustedHost ?? null;
    } catch {
      /* no body */
    }
    if (trustedHost) {
      saveTrustedHost(trustedHost);
    }
    const ok = await restartDsh(60_000);
    const status = await getDshStatus();
    return NextResponse.json({ ok, status });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "unknown error" },
      { status: 500 },
    );
  }
}
