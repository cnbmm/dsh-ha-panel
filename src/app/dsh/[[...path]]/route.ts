import type { NextRequest } from "next/server";
import { proxyDshRequest } from "@/lib/dsh-proxy";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Ctx = { params: Promise<{ path?: string[] }> };

async function handler(req: NextRequest, ctx: Ctx): Promise<Response> {
  const { path } = await ctx.params;
  const rest = path && path.length > 0 ? "/" + path.join("/") : "/";
  return proxyDshRequest(req, rest);
}

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const PATCH = handler;
export const DELETE = handler;
export const HEAD = handler;
export const OPTIONS = handler;
