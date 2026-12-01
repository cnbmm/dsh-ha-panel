import http from "node:http";
import type { NextRequest } from "next/server";
import { DSH_HOST, DSH_PORT, ensureLoopbackSession } from "@/lib/dsh-proxy";

/**
 * /plugins fidelity forwarder (Task 18).
 *
 * dsh's `/plugins/??a.js,b.js&rev=x` bundle endpoint validates the query
 * STRICTLY — any extra query parameter (even `&foo=bar`) yields a bare 404.
 * The public gateway routes requests via the `XTransformPort` query param,
 * and URLs built inside dsh's own ES-module chunks inherit that param from
 * `import.meta.url` (dynamic `import()` cannot be intercepted by the fetch/
 * XHR shim in dsh-proxy.ts). Result: every individually imported plugin
 * chunk 404s → "web boot: N entries did not activate" → the HARNESS error
 * screen "Failed to load plugins".
 *
 * This route strips the gateway param byte-preservingly and forwards the
 * request to dsh under the loopback authority (no cookie required for
 * static plugin bundles), then streams the bundle back.
 */

export const dynamic = "force-dynamic";

const LOOPBACK_AUTHORITY = `${DSH_HOST}:${DSH_PORT}`;

/** Remove the XTransformPort param without re-encoding the rest of the query. */
function stripTransformParam(search: string): string {
  if (!search) return search;
  const stripped = search.replace(/[&?]XTransformPort=[^&]*/g, "");
  // A leading separator may dangle when the param was the first one: "?&rest"
  return stripped.replace(/^[?]&/, "?");
}

/**
 * Undo Next.js query re-serialization (Task 18).
 *
 * Next parses the incoming URL and re-serializes the query before route
 * handlers see it. dsh's combo syntax `??@scope/x/client.js&rev=abc` carries a
 * literal `?` as the first query char, so Next turns it into a key:
 *   ??@scope/x/client.js&rev=abc
 *   → `?%3F%40scope%2Fx%2Fclient.js=&rev=abc`
 * The transform is lossless — decode each pair back to raw text and drop the
 * synthesized `=` of the empty-value head — which restores the exact bytes dsh
 * generated and its byte-exact combo lookup requires.
 */
function restoreRawSearch(search: string): string {
  if (!search || search === "?") return search;
  const body = search.replace(/^\?/, "");
  const pairs = body.split("&").filter((p) => p !== "");
  const rebuilt = pairs.map((pair) => {
    const eq = pair.indexOf("=");
    const rawKey = eq === -1 ? pair : pair.slice(0, eq);
    const rawVal = eq === -1 ? undefined : pair.slice(eq + 1);
    let key = rawKey;
    try {
      key = decodeURIComponent(rawKey);
    } catch {
      /* keep raw */
    }
    if (rawVal === undefined || rawVal === "") return key; // Next synthesizes "=" for empty values — dsh never emits those
    let val = rawVal;
    try {
      val = decodeURIComponent(rawVal);
    } catch {
      /* keep raw */
    }
    return `${key}=${val}`;
  });
  return `?${rebuilt.join("&")}`;
}

/** Full normalization: strip the gateway param, then undo Next's mangling. */
function normalizeSearch(search: string): string {
  return restoreRawSearch(stripTransformParam(search));
}

function rawRequest(
  method: string,
  targetPath: string,
  headers: Record<string, string>,
): Promise<{ statusCode: number | undefined; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: DSH_HOST, port: DSH_PORT, path: targetPath, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.setTimeout(15000, () => req.destroy(new Error("dsh plugins timeout")));
    req.end();
  });
}

async function handle(req: NextRequest): Promise<Response> {
  // Raw URL (byte fidelity matters — dsh compares the query strictly).
  const raw = new URL(req.url);
  const cleanSearch = normalizeSearch(raw.search);
  // Reconstruct the upstream path from the pathname segments so optional
  // catch-all normalization (trailing-slash 308s) never mangles the bundle
  // syntax: "/plugins" + "/" + rest.
  const segments = raw.pathname.replace(/^\/plugins\/?/, "").split("/").filter(Boolean);
  const upstreamPath = "/plugins/" + segments.join("/") + cleanSearch;

  const method = req.method.toUpperCase();
  const headers: Record<string, string> = {
    host: LOOPBACK_AUTHORITY, // loopback identity: dsh serves bundles without a browser session
    accept: req.headers.get("accept") ?? "*/*",
    "user-agent": req.headers.get("user-agent") ?? "dsh-plugins-relay/1",
  };
  if (req.headers.get("accept-language")) headers["accept-language"] = req.headers.get("accept-language") as string;

  // Privileged loopback cookie when cheaply available (cached on globalThis);
  // harmless for static bundles, required if dsh ever fences a subpath.
  try {
    const cookie = await ensureLoopbackSession();
    if (cookie) headers.cookie = cookie;
  } catch {
    /* proceed without */
  }

  try {
    const res = await rawRequest(method, upstreamPath, headers);
    const out = new Headers();
    const contentType = res.headers["content-type"];
    if (contentType) out.set("content-type", Array.isArray(contentType) ? contentType[0] : contentType);
    out.set("cache-control", "no-store");
    out.set("x-dsh-plugins-relay", "1");
    out.set("x-dsh-relay-received", `${raw.pathname}${raw.search}`.slice(0, 300)); // diagnostics
    out.set("x-dsh-relay-forwarded", upstreamPath.slice(0, 300));
    return new Response(new Uint8Array(res.body), { status: res.statusCode ?? 502, headers: out });
  } catch {
    return Response.json(
      {
        error: "dsh_not_ready",
        message: "DeepSeek Harness 服务尚未就绪，请在面板中启动后重试。",
      },
      { status: 502 },
    );
  }
}

export async function GET(req: NextRequest): Promise<Response> {
  return handle(req);
}

export async function HEAD(req: NextRequest): Promise<Response> {
  return handle(req);
}
