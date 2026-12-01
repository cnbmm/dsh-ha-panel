import http from "http";
import { randomUUID } from "crypto";
import { DSH_HOST, DSH_PORT, ensureLoopbackSession } from "@/lib/dsh-proxy";

/**
 * Server-side bridge into the dsh HTTP RPC surface.
 *
 * dsh's web client talks to `POST /api/<namespace>/<method>` with a JSON
 * envelope `{ type: "client-request", rpcId, method, payload: { args } }`
 * and receives `{ type: "server-response", rpcId, result: { ok, value?|error? } }`.
 *
 * The panel reuses that surface for read-only introspection (providers, model
 * catalog, sessions, presets) so the dashboard reflects live dsh state instead
 * of scraping files.
 *
 * Auth: dsh fences unsafe methods — the presented `Host` must be loopback AND
 * the auth cookie's signed `authority` must match it. We therefore always call
 * dsh under the loopback identity using the proxy's shared loopback session
 * (`ensureLoopbackSession`), which survives dsh restarts via 401 re-handshake.
 */

export const DSH_RPC_ALLOWED_METHODS = [
  "session/list",
  "session/modelCatalog",
  "llm/listProviders",
  "llm/listConfigurableProviders",
  "agentPresets/list",
] as const;

export type DshRpcMethodName = (typeof DSH_RPC_ALLOWED_METHODS)[number];

const ALLOWED = new Set<string>(DSH_RPC_ALLOWED_METHODS);

export interface DshRpcError {
  code: string;
  message: string;
  details?: unknown;
}

export interface DshRpcResult<T = unknown> {
  ok: boolean;
  value?: T;
  error?: DshRpcError;
}

interface RawOutcome {
  status: number | undefined;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function rawRequest(
  method: string,
  targetPath: string,
  headers: Record<string, string>,
  body: Buffer | null,
  timeoutMs: number,
): Promise<RawOutcome> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: DSH_HOST,
        port: DSH_PORT,
        path: targetPath,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (timeoutMs > 0) req.setTimeout(timeoutMs, () => req.destroy(new Error("rpc_timeout")));
    if (body) req.write(body);
    req.end();
  });
}

export interface DshRpcCallOptions {
  method: string;
  args?: Record<string, unknown>;
}

/** Invoke a whitelisted dsh RPC method. Throws only on transport failure. */
export async function callDshRpc<T = unknown>({
  method,
  args,
}: DshRpcCallOptions): Promise<{ status: number; result: DshRpcResult<T> }> {
  if (!ALLOWED.has(method)) {
    return {
      status: 403,
      result: { ok: false, error: { code: "rpc/forbidden", message: `方法 ${method} 不在白名单内` } },
    };
  }

  const envelope = JSON.stringify({
    type: "client-request",
    rpcId: randomUUID(),
    method,
    payload: { args: args ?? {} },
  });
  const body = Buffer.from(envelope, "utf8");
  const loopback = await ensureLoopbackSession();
  if (!loopback) throw new Error("dsh_unauthorized");

  const attempt = (cookie: string): Promise<RawOutcome> =>
    rawRequest(
      "POST",
      `/api/${method}`,
      {
        host: `${DSH_HOST}:${DSH_PORT}`,
        "content-type": "application/json",
        accept: "application/json",
        "content-length": String(body.length),
        cookie,
      },
      body,
      15000,
    );

  let res: RawOutcome;
  try {
    res = await attempt(loopback);
  } catch {
    throw new Error("dsh_unreachable");
  }

  if (res.status === 401) {
    const fresh = await ensureLoopbackSession(true);
    if (!fresh) throw new Error("dsh_unauthorized");
    try {
      res = await attempt(fresh);
    } catch {
      throw new Error("dsh_unreachable");
    }
  }

  if (res.status === undefined || res.status >= 500) {
    throw new Error("dsh_unreachable");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body.toString("utf8"));
  } catch {
    return {
      status: res.status ?? 502,
      result: {
        ok: false,
        error: {
          code: "rpc/bad-response",
          message: `dsh 返回了无法解析的响应（HTTP ${res.status ?? "?"}）`,
        },
      },
    };
  }

  const envelopeOut = parsed as { result?: DshRpcResult<T> };
  const result = envelopeOut?.result;
  if (result && typeof result === "object" && typeof result.ok === "boolean") {
    return { status: res.status ?? 200, result };
  }
  return {
    status: res.status ?? 502,
    result: { ok: false, error: { code: "rpc/bad-response", message: "dsh 响应缺少 result 字段" } },
  };
}
