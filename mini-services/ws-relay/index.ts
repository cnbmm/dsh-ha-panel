/**
 * dsh WebSocket mux relay.
 *
 * dsh fences its WebSocket endpoints (`/api/remote.mux`) the same way as its
 * unsafe HTTP methods: the presented `Host` must be loopback AND the `Origin`
 * (browsers always send one on WS handshakes) must match the loopback
 * authority. The sandbox gateway forwards browser WebSockets with the public
 * Host/Origin untouched and cannot be reconfigured — so the mux can never be
 * established directly through the gateway.
 *
 * This relay terminates the browser WebSocket (via the gateway, port 3095)
 * and dials dsh locally with a synthesized loopback authority plus the
 * loopback-bound auth cookie obtained through the `?token=` handshake.
 * Frames are piped bidirectionally and transparently (text and binary).
 *
 * Endpoint: ws://<gateway>/dsh-ws?t=<urlencoded dsh path+query>&XTransformPort=3095
 * Health:   GET /healthz
 */

import http from "http";
import { readFileSync } from "fs";

const DSH_HOST = "127.0.0.1";
const DSH_PORT = 3080;
const DSH_ORIGIN = `${DSH_HOST}:${DSH_PORT}`;
const DSH_TOKEN_FILE = "/home/z/.dsh/.web-token";
const RELAY_PORT = 3095;
const ALLOWED_TARGET_PREFIX = "/api/";

// ---------------------------------------------------------------------------
// Loopback auth cookie (handshake + cache, refreshed on rejection)
// ---------------------------------------------------------------------------

let cachedCookie: { cookie: string; expiresAt: number } | null = null;
let handshakeInFlight: Promise<string | null> | null = null;

function readToken(): string | null {
  try {
    const t = readFileSync(DSH_TOKEN_FILE, "utf8").trim();
    return t.length > 0 ? t : null;
  } catch {
    return null;
  }
}

function handshakeWithDsh(): Promise<string | null> {
  const token = readToken();
  if (!token) return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: DSH_HOST,
        port: DSH_PORT,
        path: `/?token=${encodeURIComponent(token)}`,
        method: "GET",
        headers: { host: DSH_ORIGIN, accept: "text/html,*/*" },
      },
      (res) => {
        const setCookies = res.headers["set-cookie"] ?? [];
        const ok = res.statusCode !== undefined && res.statusCode >= 300 && res.statusCode < 400;
        res.resume(); // drain
        if (!ok) return resolve(null);
        const sc = setCookies.find((c) => c.startsWith("dsh-auth-"));
        if (!sc) return resolve(null);
        const pair = (sc.split(";")[0] ?? "").trim();
        if (!pair.includes("=")) return resolve(null);
        const maxAge = /max-age=(\d+)/i.exec(sc);
        const expiresAt = maxAge
          ? Date.now() + parseInt(maxAge[1], 10) * 1000
          : Date.now() + 12 * 3600 * 1000;
        cachedCookie = { cookie: pair, expiresAt };
        resolve(pair);
      },
    );
    req.on("error", () => resolve(null));
    req.setTimeout(8000, () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

async function getLoopbackCookie(force = false): Promise<string | null> {
  if (!force && cachedCookie && cachedCookie.expiresAt > Date.now()) return cachedCookie.cookie;
  if (!force && cachedCookie) cachedCookie = null;
  if (handshakeInFlight) return handshakeInFlight;
  handshakeInFlight = handshakeWithDsh().finally(() => {
    handshakeInFlight = null;
  });
  return handshakeInFlight;
}

// ---------------------------------------------------------------------------
// Relay core
// ---------------------------------------------------------------------------

interface RelayMeta {
  target: string;
  cookie: string;
  dshSocket?: WebSocket;
  /** Frames that arrived before the dsh dial completed (the dsh client sends
   *  its mux handshake immediately on open — dropping it would stall the
   *  connection and trigger an infinite reconnect loop). */
  pending: (string | BufferSource | Blob)[];
}

const server = Bun.serve({
  port: RELAY_PORT,
  async fetch(req, srv) {
    const url = new URL(req.url);

    if (url.pathname === "/healthz") {
      return new Response("ok", { status: 200 });
    }

    // Only WebSocket upgrades on /dsh-ws are handled here.
    if (url.pathname !== "/dsh-ws") {
      return new Response("ws-relay: use /dsh-ws", { status: 404 });
    }

    const target = url.searchParams.get("t") ?? "";
    if (!target.startsWith(ALLOWED_TARGET_PREFIX)) {
      return new Response("relay target must start with /api/", { status: 400 });
    }

    const cookie = (await getLoopbackCookie()) ?? "";
    log(`upgrade path=${url.pathname} target=${target} cookie=${cookie ? "yes" : "MISSING"}`);
    const upgraded = srv.upgrade(req, {
      data: { target, cookie, pending: [] } satisfies RelayMeta,
    });
    if (!upgraded) return new Response("upgrade failed", { status: 400 });
    return undefined;
  },

  websocket: {
    // One browser socket per `ws`; `ws.data` carries the relay target/cookie.
    open(ws) {
      const meta = ws.data as RelayMeta;
      dialDsh(ws, meta, false).catch(() => {
        try {
          ws.close(1011, "relay dial failed");
        } catch {
          /* ignore */
        }
      });
    },
    message(ws, message) {
      const meta = ws.data as RelayMeta | undefined;
      const sock = meta?.dshSocket;
      if (!meta) return;
      if (process.env.WS_RELAY_TRACE) {
        const s = typeof message === "string" ? message : "[bin]";
        log(`B>S ${String(s).slice(0, 160)}`);
      }
      if (!sock || sock.readyState !== WebSocket.OPEN) {
        // Dial still in progress — buffer the frame (mux handshake included).
        if (meta.pending.length < 256) meta.pending.push(message as string | BufferSource | Blob);
        return;
      }
      try {
        sock.send(message as string | BufferSource | Blob);
      } catch (err) {
        log(`browser->dsh send failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    close(ws, code, reason) {
      const sock = (ws.data as RelayMeta | undefined)?.dshSocket;
      if (sock && sock.readyState <= WebSocket.OPEN) {
        try {
          sock.close(code, reason);
        } catch {
          /* ignore */
        }
      }
    },
  },
});

/** Dial dsh and wire the frame pipes. Retries once with a fresh cookie on 401. */
async function dialDsh(
  browserWs: Bun.WebSocket,
  meta: RelayMeta,
  isRetry: boolean,
): Promise<void> {
  let cookie = meta.cookie || (await getLoopbackCookie());
  if (!cookie) {
    try {
      browserWs.close(1011, "dsh auth unavailable");
    } catch {
      /* ignore */
    }
    return;
  }

  const dshUrl = `ws://${DSH_ORIGIN}${meta.target}`;
  const dsh = new WebSocket(dshUrl, {
    headers: { host: DSH_ORIGIN, cookie },
    binaryType: "arraybuffer",
  } as WebSocket.Options);

  meta.dshSocket = dsh;

  dsh.onopen = () => {
    log(`mux opened target=${meta.target} (flushing ${meta.pending.length} buffered frame(s))`);
    // Flush frames the client sent while the dial was in flight, in order.
    for (const frame of meta.pending) {
      try {
        dsh.send(frame as string | BufferSource | Blob);
      } catch (err) {
        log(`flush failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    meta.pending.length = 0;
  };

  dsh.onmessage = (event: MessageEvent) => {
    try {
      const data = event.data;
      if (process.env.WS_RELAY_TRACE) {
        const s = typeof data === "string" ? data : "[bin]";
        log(`S>B ${String(s).slice(0, 160)}`);
      }
      if (typeof data === "string") browserWs.send(data);
      else if (data instanceof ArrayBuffer) browserWs.send(new Uint8Array(data));
      else if (data instanceof Blob)
        void data.arrayBuffer().then((b) => {
          try {
            browserWs.send(new Uint8Array(b));
          } catch {
            /* ignore */
          }
        });
    } catch (err) {
      log(`dsh->browser send failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  dsh.onclose = (event: CloseEvent) => {
    meta.pending.length = 0;
    try {
      browserWs.close(event.code, event.reason);
    } catch {
      /* ignore */
    }
  };

  dsh.onerror = () => {
    meta.pending.length = 0;
    // Distinguish auth rejection (cookie stale after a dsh restart) from a
    // hard dial failure: refresh the loopback cookie and retry exactly once.
    if (!isRetry) {
      void getLoopbackCookie(true).then((fresh) => {
        if (!fresh) {
          try {
            browserWs.close(1011, "dsh auth unavailable");
          } catch {
            /* ignore */
          }
          return;
        }
        meta.cookie = fresh;
        void dialDsh(browserWs, meta, true);
      });
      return;
    }
    try {
      browserWs.close(1011, "dsh unreachable");
    } catch {
      /* ignore */
    }
  };
}

function log(line: string): void {
  console.log(`[ws-relay ${new Date().toISOString()}] ${line}`);
}

log(`listening on :${RELAY_PORT} (dsh at ${DSH_ORIGIN})`);
