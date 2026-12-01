import { NextRequest, NextResponse } from "next/server";
import { getDshStatus, currentToken } from "@/lib/dsh-manager";
import { getWatchdogInfo } from "@/lib/dsh-watchdog";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(_req: NextRequest) {
  try {
    const status = await getDshStatus();
    const token = currentToken();
    return NextResponse.json({
      ...status,
      tokenUrl: token ? `/dsh?token=${encodeURIComponent(token)}` : null,
      logTail: status.logTail.slice(-4000),
      watchdog: getWatchdogInfo(),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "unknown error" },
      { status: 500 },
    );
  }
}
