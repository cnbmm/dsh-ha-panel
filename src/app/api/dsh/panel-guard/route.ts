import { NextResponse } from "next/server";

/**
 * Proxy for the panel-guard mini-service (mini-services/panel-watchdog, :3090).
 *
 * The guard is an independent bun process that heartbeats the panel and
 * double-fork-restarts the dev server if it stays unresponsive (OOM safety
 * net). Surfaced here so the overview page can show whether the guardian is
 * itself alive. Degrades gracefully to `available: false`.
 */
export const dynamic = "force-dynamic";

const GUARD_URL = "http://127.0.0.1:3090/";

export async function GET() {
  try {
    const res = await fetch(GUARD_URL, {
      signal: AbortSignal.timeout(2500),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`guard responded ${res.status}`);
    const data = await res.json();
    return NextResponse.json({ available: true, ...data });
  } catch {
    return NextResponse.json(
      { available: false, error: "panel-watchdog 未响应（端口 3090）" },
      { headers: { "cache-control": "no-store" } },
    );
  }
}
