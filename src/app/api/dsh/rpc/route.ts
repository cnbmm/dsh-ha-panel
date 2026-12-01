import type { NextRequest } from "next/server";
import { callDshRpc, DSH_RPC_ALLOWED_METHODS } from "@/lib/dsh-rpc";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET → expose the whitelisted method list (discovery / docs). */
export async function GET() {
  return Response.json({ methods: DSH_RPC_ALLOWED_METHODS });
}

interface RpcBody {
  method?: unknown;
  args?: unknown;
}

export async function POST(req: NextRequest) {
  let body: RpcBody;
  try {
    body = (await req.json()) as RpcBody;
  } catch {
    return Response.json({ ok: false, error: { code: "bad_request", message: "请求体必须是 JSON" } }, { status: 400 });
  }

  const method = typeof body.method === "string" ? body.method : "";
  if (!method) {
    return Response.json({ ok: false, error: { code: "bad_request", message: "缺少 method 字段" } }, { status: 400 });
  }
  const args =
    body.args && typeof body.args === "object" && !Array.isArray(body.args)
      ? (body.args as Record<string, unknown>)
      : {};

  try {
    const { status, result } = await callDshRpc({ method, args });
    return Response.json(result, { status: result.ok ? 200 : status });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === "dsh_unauthorized") {
      return Response.json(
        { ok: false, error: { code: "dsh_unauthorized", message: "无法通过 dsh 鉴权，请先在面板启动服务" } },
        { status: 401 },
      );
    }
    return Response.json(
      { ok: false, error: { code: "dsh_not_ready", message: "DeepSeek Harness 服务尚未就绪或请求超时" } },
      { status: 502 },
    );
  }
}
