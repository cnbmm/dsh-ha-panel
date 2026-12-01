import http from "http";
import type { NextRequest } from "next/server";
import { currentToken, adoptRotatedToken, requestTrustRestart, awaitTrustRestart } from "@/lib/dsh-manager";

/**
 * Reverse proxy for the DeepSeek Harness web UI.
 *
 * The sandbox gateway (Caddy) exposes a single origin. Requests that carry a
 * `XTransformPort=<port>` query parameter are forwarded to that local port;
 * everything else reaches the Next.js app. The dsh UI, however, references
 * its assets with plain relative/absolute paths and opens SSE/WebSocket
 * connections without any query parameter.
 *
 * Strategy:
 *  1. `/dsh/**` route handler proxies HTTP to 127.0.0.1:3080 (node:http so we
 *     control the `Host` header exactly — dsh binds its auth cookie to the
 *     authority it sees, and it must match what Caddy forwards).
 *  2. The HTML entry document is rewritten: every resource reference is
 *     resolved against the dsh base path ("/") and gets `XTransformPort=3080`
 *     appended, so the BROWSER fetches assets straight from the gateway to
 *     dsh (Caddy handles SSE streaming natively).
 *  3. A small shim injected into the HTML patches `fetch`, `XMLHttpRequest`,
 *     `EventSource`, `WebSocket` and `navigator.sendBeacon` so every runtime
 *     request (including `ws://…/api/remote.mux` and `/plugins/events`)
 *     carries the XTransformPort query as well.
 */

export const DSH_PORT = 3080;
export const DSH_HOST = "127.0.0.1";
export const DSH_ORIGIN = `http://${DSH_HOST}:${DSH_PORT}`;
const PORT_PARAM = "XTransformPort";
const LOOPBACK_AUTHORITY = `${DSH_HOST}:${DSH_PORT}`;
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Loopback session for unsafe (state-changing) proxied requests.
 *
 * dsh fences unsafe methods twice:
 *  1. the presented `Host` must be loopback (any port) — a foreign/external
 *     authority gets `403 forbidden` even with a perfectly matching cookie;
 *  2. the auth cookie carries a signed `authority` field that must equal the
 *     presented `Host`.
 *
 * The browser's cookie is bound to the external gateway authority (issued via
 * the HTML handshake), so unsafe requests forwarded as-is always 403. Instead
 * the proxy performs its own `?token=` handshake presenting the loopback
 * authority and reuses the resulting cookie for POST/PUT/PATCH/DELETE.
 * Cached HMR-safely on globalThis; re-handshakes on 401 (no cookie) and 403
 * (dsh's answer for a stale/rotated loopback session).
 */
const proxyStore = globalThis as unknown as {
  __dshProxyLoopback?: { cookie: string; expiresAt: number };
  __dshProxyLoopbackHandshake?: Promise<string | null>;
};

function parseCookieExpiry(setCookie: string): number {
  const maxAge = /max-age=(\d+)/i.exec(setCookie);
  if (maxAge) return Date.now() + parseInt(maxAge[1], 10) * 1000;
  const expires = /expires=([^;]+)/i.exec(setCookie);
  if (expires) {
    const t = Date.parse(expires[1]);
    if (!Number.isNaN(t)) return t;
  }
  return Date.now() + 12 * 3600 * 1000;
}

export async function ensureLoopbackSession(force = false): Promise<string | null> {
  if (!force) {
    const hit = proxyStore.__dshProxyLoopback;
    if (hit && hit.expiresAt > Date.now()) return hit.cookie;
    if (hit) proxyStore.__dshProxyLoopback = undefined;
  } else {
    proxyStore.__dshProxyLoopback = undefined;
  }
  if (proxyStore.__dshProxyLoopbackHandshake) {
    return proxyStore.__dshProxyLoopbackHandshake;
  }
  const handshake = (async () => {
    try {
      let token = currentToken();
      const attempt = async (): Promise<http.IncomingMessage> =>
        rawRequest(
          "GET",
          `/?token=${encodeURIComponent(token ?? "")}`,
          { host: LOOPBACK_AUTHORITY, accept: "text/html,*/*" },
          null,
        );
      let res = await attempt();
      // Stale token (dsh restarted elsewhere and rotated it) → the handshake
      // 401s. Try to adopt the rotated token from known logs, then retry once.
      if (res.statusCode === 401 || res.statusCode === 403) {
        res.resume(); // drain
        const adopted = adoptRotatedToken();
        if (adopted && adopted !== token) {
          token = adopted;
          res = await attempt();
        } else {
          return null;
        }
      }
      const setCookies = (res.headers["set-cookie"] ?? []) as unknown as string[];
      const ok =
        res.statusCode !== undefined && res.statusCode >= 300 && res.statusCode < 400;
      res.resume(); // drain
      if (!ok) return null;
      const sc = setCookies.find((c) => c.startsWith("dsh-auth-"));
      if (!sc) return null;
      const pair = (sc.split(";")[0] ?? "").trim();
      if (!pair.includes("=")) return null;
      proxyStore.__dshProxyLoopback = {
        cookie: pair,
        expiresAt: Math.min(parseCookieExpiry(sc), Date.now() + 12 * 3600 * 1000),
      };
      return pair;
    } catch {
      return null;
    } finally {
      proxyStore.__dshProxyLoopbackHandshake = undefined;
    }
  })();
  proxyStore.__dshProxyLoopbackHandshake = handshake;
  return handshake;
}

const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
]);

const FORWARDED_HEADERS = [
  "cookie",
  "accept",
  "accept-language",
  "user-agent",
  "referer",
  "origin",
  "content-type",
  "x-requested-with",
  "authorization",
];

/** Injected into the dsh HTML document before any other script. */
export const SHIM_JS = `(function(){
  var KEY = "${PORT_PARAM}", PORT = "${DSH_PORT}";
  // dsh's client computes "isLoopback" from the page hostname and, for
  // non-loopback pages, degrades settings to a memory-only mirror — the
  // Settings > Models page then fails with "settings are unavailable in
  // this browser" and no settings namespace can ever load. The connection
  // plugin honours a shell-declared transport override instead:
  //   isLoopback = transport?.ownsHost === true || isLoopbackHostname(location)
  // We proxy every privileged channel (unary POST, RPC bridge, WS mux)
  // through loopback-identity sessions server-side already, so declaring
  // ownsHost here merely aligns the client's flag with the actual
  // server-perceived identity. Must run before the app bundle reads it.
  try {
    if (globalThis.__DSH_TRANSPORT__ === void 0) {
      globalThis.__DSH_TRANSPORT__ = { ownsHost: true };
    }
  } catch (e) {}
  function patchUrl(u){
    try {
      if (u instanceof URL) u = u.href;
      if (typeof u !== "string" || u === "") return u;
      var origin = location.origin;
      var wsOrigin = origin.replace(/^http/, "ws");
      var head = u.slice(0, 8).toLowerCase();
      if (head.indexOf("data:") === 0 || head.indexOf("blob:") === 0 ||
          head.indexOf("about:") === 0 || head.indexOf("javascr") === 0 ||
          head.indexOf("mailto:") === 0) return u;
      var isWs = false;
      if (u.slice(0, 2) === "//") u = location.protocol + u;
      head = u.slice(0, 8).toLowerCase();
      if (head.indexOf("http") === 0) {
        if (u.indexOf(origin + "/") !== 0) return u;   // cross-origin http(s): leave
        u = u.slice(origin.length) || "/";
      } else if (head.indexOf("ws") === 0) {
        if (u.indexOf(wsOrigin + "/") !== 0) return u; // cross-origin ws(s): leave
        u = u.slice(wsOrigin.length) || "/";
        isWs = true; // WebSocket upgrades need the gateway (route handlers can't upgrade)
      }
      if (u === "/") return u;                          // app root -> Next.js panel
      // dsh builds DOCUMENT-RELATIVE app routes ("plugins/??list&rev=x",
      // "api/llm/listProviders", "open-in-app/apps" — comboReference() and the
      // api gateway strip the leading slash on purpose; the architecture note
      // is owned by dsh). Normalize EVERY relative reference to root-absolute
      // before the branch dispatch below — relative forms otherwise fall into
      // the generic branch which appends XTransformPort, and (a) dsh validates
      // the /plugins query STRICTLY (extra param = bare 404 → "Failed to load
      // plugins"), (b) XTP-suffixed /api requests bypass the proxy via the
      // gateway's direct-to-:3080 route and lose the session/authority binding
      // (HTTP 403 on listProviders). Static assets keep the fast gateway path.
      if (!isWs && u.charAt(0) !== "/") {
        var stripped = u.replace(/^(?:\\.\\.\\/|\\.\\/)+/, "");
        if (stripped === "plugins" || stripped.indexOf("plugins/") === 0 || stripped.indexOf("plugins?") === 0) {
          u = "/" + stripped; // → the /plugins branch below wraps ?? combos into the byte-safe bundle proxy
        } else if (/^(assets\\/|locales\\/|favicon|manifest\\.webmanifest)/.test(stripped)) {
          u = "/" + stripped; // static: falls through, generic branch appends XTP → gateway serves from :3080
        } else {
          // App routes (api, open-in-app, …): return IMMEDIATELY so the generic
          // branch below never appends XTransformPort (an XTP'd /dsh/... URL
          // makes the gateway dial :3080 directly, where /dsh/* does not exist
          // → 404/405). The proxy path needs no XTP: default gateway handle →
          // Next :3000 → /dsh route → loopback-authenticated forward.
          return "/dsh/" + stripped;
        }
      }
      // Everything under /plugins and /api must reach dsh with the browser's
      // original Host (the gateway strips the port, which breaks the cookie
      // authority binding and the Origin fence) — route them via the proxy.
      if (!isWs && u.indexOf("/plugins") === 0) {
        if (u.indexOf("?") !== -1) {
          // "??" bundle list syntax gets mangled by path normalizers — wrap
          // the whole URI in the bundle-proxy query param.
          return "/dsh/plugins-bundle?p=" + encodeURIComponent(u);
        }
        return "/dsh" + u;
      }
      if (!isWs && u.indexOf("/api") === 0) return "/dsh" + u;
      // WebSocket endpoints are fenced by dsh (loopback Host AND Origin) and
      // the gateway cannot synthesize those headers — relay them through the
      // ws-relay mini-service which dials dsh with a loopback authority.
      if (isWs && u.indexOf("/api") === 0) {
        return "/dsh-ws?t=" + encodeURIComponent(u) + "&" + KEY + "=3095";
      }
      var hash = "", q = u.indexOf("#");
      if (q !== -1) { hash = u.slice(q); u = u.slice(0, q); }
      var qm = u.indexOf("?");
      var query = qm === -1 ? "" : u.slice(qm + 1);
      var base = qm === -1 ? u : u.slice(0, qm);
      var pairs = query ? query.split("&") : [];
      for (var i = 0; i < pairs.length; i++) {
        if (pairs[i].split("=")[0] === KEY) return base + (query ? "?" + query : "") + hash;
      }
      pairs.push(KEY + "=" + PORT);
      return base + "?" + pairs.join("&") + hash;
    } catch (e) { return u; }
  }
  var of = window.fetch;
  if (of) {
    window.fetch = function(input, init){
      try {
        if (typeof input === "string" || input instanceof URL) {
          input = patchUrl(String(input));
        } else if (input && typeof input === "object" && input.url) {
          var pu = patchUrl(input.url);
          if (pu !== input.url) input = new Request(pu, input);
        }
      } catch (e) {}
      return of.call(this, input, init);
    };
  }
  var oo = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(){
    var args = Array.prototype.slice.call(arguments);
    if (args.length > 1) args[1] = patchUrl(args[1]);
    return oo.apply(this, args);
  };
  function wrapCtor(Native, isWs){
    if (!Native) return Native;
    function Patched(url, a, b){
      var u = patchUrl(url);
      if (arguments.length === 1) return new Native(u);
      if (arguments.length === 2) return new Native(u, a);
      return new Native(u, a, b);
    }
    Patched.prototype = Native.prototype;
    try {
      Object.getOwnPropertyNames(Native).forEach(function(k){
        try { Patched[k] = Native[k]; } catch (e) {}
      });
    } catch (e) {}
    if (isWs) {
      try {
        Patched.CONNECTING = 0; Patched.OPEN = 1; Patched.CLOSING = 2; Patched.CLOSED = 3;
      } catch (e) {}
    }
    return Patched;
  }
  try { window.EventSource = wrapCtor(window.EventSource, false); } catch (e) {}
  try { window.WebSocket = wrapCtor(window.WebSocket, true); } catch (e) {}
  try {
    if (navigator.sendBeacon) {
      var osb = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function(u, d){ return osb(patchUrl(u), d); };
    }
  } catch (e) {}
  // The plugin loader injects <script src="/plugins/??..."> elements directly,
  // bypassing fetch — intercept src assignments on script/link elements.
  function interceptSrc(proto, prop) {
    try {
      var desc = Object.getOwnPropertyDescriptor(proto, prop);
      if (!desc || !desc.set) return;
      Object.defineProperty(proto, prop, {
        get: desc.get,
        set: function(v){ desc.set.call(this, patchUrl(v)); },
        configurable: true,
        enumerable: desc.enumerable,
      });
    } catch (e) {}
  }
  try { interceptSrc(HTMLScriptElement.prototype, "src"); } catch (e) {}
  try { interceptSrc(HTMLLinkElement.prototype, "href"); } catch (e) {}
  try {
    var osa = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(name, value){
      try {
        if (this && typeof name === "string" && name.toLowerCase() === "src") {
          var tag = this.tagName;
          if (tag === "SCRIPT" || tag === "IMG" || tag === "SOURCE") {
            arguments[1] = patchUrl(value);
          }
        } else if (this && typeof name === "string" && name.toLowerCase() === "href" && this.tagName === "LINK") {
          arguments[1] = patchUrl(value);
        }
      } catch (e) {}
      return osa.apply(this, arguments);
    };
  } catch (e) {}
})();`;

// Task 18 hardening: SHIM_JS lives in a template literal, so one unescaped
// backslash silently mangles the emitted regex/script and kills the ENTIRE
// shim in the browser (two real incidents: `\.` → `.`, `\/` → `/`). Compile
// the shim at module load — a syntax error now fails loudly at dev startup
// instead of silently disabling auth/transport fixes in production.
try {
  new Function(SHIM_JS);
} catch (shimError) {
  throw new Error(
    `[dsh-proxy] SHIM_JS has a syntax error — check template-literal escapes: ${
      shimError instanceof Error ? shimError.message : String(shimError)
    }`,
  );
}

/** Resolve a reference found in the dsh HTML against the dsh base path "/" and
 *  append the XTransformPort query so the browser request flows via Caddy. */
function patchHtmlRef(ref: string): string | null {
  if (!ref) return null;
  if (ref === "/" || ref.startsWith("#")) return null;
  if (/^(data|blob|about|javascript|mailto):/i.test(ref)) return null;
  if (/^https?:\/\//i.test(ref)) {
    // absolute URL — only rewrite if it points at the dsh origin itself
    try {
      const u = new URL(ref);
      if (u.host !== `${DSH_HOST}:${DSH_PORT}`) return null;
      return patchHtmlRef(u.pathname + u.search + u.hash);
    } catch {
      return null;
    }
  }
  // resolve against "/"
  let p = ref;
  const hashIdx = p.indexOf("#");
  let hash = "";
  if (hashIdx !== -1) {
    hash = p.slice(hashIdx);
    p = p.slice(0, hashIdx);
  }
  const qIdx = p.indexOf("?");
  let query = "";
  if (qIdx !== -1) {
    query = p.slice(qIdx + 1);
    p = p.slice(0, qIdx);
  }
  while (p.startsWith("./")) p = p.slice(2);
  if (!p.startsWith("/")) p = "/" + p;
  // collapse ../ (base is root, so ../ escapes — ignore edge cases)
  p = p.replace(/\/(\.\/)+/g, "/");

  // Plugin bundles use a "??" list syntax that gets mangled by path
  // normalizers — wrap the whole URI in the bundle-proxy query param.
  if (p === "/plugins" || p.startsWith("/plugins/") || p.startsWith("/plugins?")) {
    if (p !== "/plugins/events") {
      const original = p + (query ? "?" + query : "");
      return `/dsh/plugins-bundle?p=${encodeURIComponent(original)}${hash}`;
    }
  }

  // Task 18: keep the document <base> query-clean. dsh emits <base href=".">
  // and its runtime builds RELATIVE dynamic-import() specifiers ("plugins/??…").
  // Relative specifiers resolve against document.baseURI — if the base carried
  // ?XTransformPort=3080, every import()ed plugin bundle inherited that param
  // and dsh (which validates the /plugins query STRICTLY — any extra param is
  // a bare 404) rejected them all → "Failed to load plugins". The bare root
  // only ever appears as the <base> — leave it pristine.
  if (p === "/" && !query) {
    return `/${hash}`;
  }

  const pairs = query ? query.split("&").filter(Boolean) : [];
  if (!pairs.some((kv) => kv.split("=")[0] === PORT_PARAM)) {
    pairs.push(`${PORT_PARAM}=${DSH_PORT}`);
  }
  return `${p}?${pairs.join("&")}${hash}`;
}

/** HTML-unescape an attribute value pulled from raw HTML text. */
function unescapeHtmlAttr(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");
}

/** HTML-escape a value written back into a double-quoted attribute. */
function escapeHtmlAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

export function rewriteDshHtml(html: string): string {
  // Rewrite resource attributes
  html = html.replace(
    /\s(src|href|poster|action)="([^"]*)"/g,
    (match, attr: string, rawVal: string) => {
      const val = unescapeHtmlAttr(rawVal);
      const patched = patchHtmlRef(val);
      if (patched === null) return match;
      return ` ${attr}="${escapeHtmlAttr(patched)}"`;
    },
  );
  // Inject the shim as the very first element inside <head>
  const shim = `<script>${SHIM_JS}</script>`;
  const headIdx = html.indexOf("<head>");
  if (headIdx !== -1) {
    const insertAt = headIdx + "<head>".length;
    html = html.slice(0, insertAt) + shim + html.slice(insertAt);
  } else {
    html = shim + html;
  }
  return html;
}

interface ProxyResult {
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
}

function rawRequest(
  method: string,
  targetPath: string,
  headers: Record<string, string>,
  body: Buffer | null,
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: DSH_HOST,
        port: DSH_PORT,
        path: targetPath,
        method,
        headers,
      },
      (res) => resolve(res),
    );
    req.on("error", reject);
    req.setTimeout(0);
    if (body) req.write(body);
    req.end();
  });
}

function toWebStream(res: http.IncomingMessage): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      res.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
      res.on("end", () => controller.close());
      res.on("error", (err) => controller.error(err));
    },
    cancel() {
      res.destroy();
    },
  });
}

function buildForwardHeaders(req: NextRequest, externalHost: string): Record<string, string> {
  const headers: Record<string, string> = {
    host: externalHost,
    "accept-encoding": "identity",
  };
  for (const h of FORWARDED_HEADERS) {
    const v = req.headers.get(h);
    if (v) headers[h] = v;
  }
  return headers;
}

function copyCookies(res: http.IncomingMessage, out: Headers): void {
  const cookies = res.headers["set-cookie"];
  if (!cookies) return;
  for (const c of cookies as unknown as string[]) {
    out.append("set-cookie", c);
  }
}

function mapRedirectLocation(location: string): string {
  let loc = location;
  try {
    if (/^https?:\/\//i.test(loc)) {
      const u = new URL(loc);
      if (u.host !== `${DSH_HOST}:${DSH_PORT}`) return "/"; // foreign → panel home
      loc = u.pathname + u.search;
    }
  } catch {
    /* keep raw */
  }
  if (loc.startsWith("/dsh") && (loc === "/dsh" || loc.startsWith("/dsh/"))) return loc;
  const path = loc.startsWith("/") ? loc : "/" + loc;
  // Next.js normalizes "/dsh/" back to "/dsh" (trailing-slash redirect) — use /dsh
  return path === "/" ? "/dsh" : "/dsh" + path;
}

/** Merge new Set-Cookie name=value pairs into an existing Cookie header. */
function mergeCookies(origHeader: string | undefined, setCookies: string[]): string {
  const map = new Map<string, string>();
  if (origHeader) {
    for (const pair of origHeader.split(";")) {
      const idx = pair.indexOf("=");
      if (idx > 0) map.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
  }
  for (const sc of setCookies) {
    const first = sc.split(";")[0] ?? "";
    const idx = first.indexOf("=");
    if (idx > 0) map.set(first.slice(0, idx).trim(), first.slice(idx + 1).trim());
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

/**
 * Transparent re-authentication: if dsh answers 401 (expired cookie, host
 * change, fresh restart) but we hold a valid launch token, run the token
 * handshake server-side, hand the fresh cookie to the browser, and return the
 * HTML document directly — the user never sees the auth wall.
 */
async function tryAutoAuth(
  method: string,
  headers: Record<string, string>,
  browserCookie: string | undefined,
): Promise<{ status: number; contentType: string; body: string; setCookies: string[] } | null> {
  const token = currentToken();
  if (!token) return null;
  try {
    const authRes = await rawRequest(method, `/?token=${encodeURIComponent(token)}`, headers, null);
    const setCookies = (authRes.headers["set-cookie"] ?? []) as unknown as string[];
    const ok = authRes.statusCode !== undefined && authRes.statusCode >= 300 && authRes.statusCode < 400;
    authRes.resume(); // drain
    if (!ok || setCookies.length === 0) return null;

    const retryHeaders = {
      ...headers,
      cookie: mergeCookies(browserCookie, setCookies),
    };
    const retryRes = await rawRequest(method, "/", retryHeaders, null);
    const chunks: Buffer[] = [];
    for await (const chunk of retryRes) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const contentType = retryRes.headers["content-type"] ?? "";
    const retryCookies = (retryRes.headers["set-cookie"] ?? []) as unknown as string[];
    if (retryRes.statusCode !== 200 || !contentType.includes("text/html")) {
      return null;
    }
    return { status: 200, contentType, body, setCookies: [...setCookies, ...retryCookies] };
  } catch {
    return null;
  }
}

export async function proxyDshRequest(req: NextRequest, subPath: string): Promise<Response> {
  // Derive the upstream path from the raw request URL so dsh-specific syntax
  // like `/plugins/??a.js,b.js&rev=x` is forwarded byte-for-byte (the parsed
  // catch-all params would split/re-encode it).
  const raw = new URL(req.url);
  const rawPathname = raw.pathname;
  const prefix = "/dsh";
  let rest: string;
  if (rawPathname === prefix) rest = "/";
  else if (rawPathname.startsWith(prefix + "/")) rest = rawPathname.slice(prefix.length);
  else rest = subPath.startsWith("/") ? subPath : "/" + subPath;
  const targetPathRaw = rest + raw.search;
  // Bundle-proxy endpoint: the original dsh URI travels in the `p` query
  // parameter (safe from path normalizers). Restrict it to plugin routes.
  let targetPath = targetPathRaw;
  if (rest === "/plugins-bundle") {
    const wrapped = raw.searchParams.get("p");
    if (!wrapped || !wrapped.startsWith("/plugins")) {
      return Response.json({ error: "invalid_plugins_bundle_ref" }, { status: 400 });
    }
    targetPath = wrapped;
  }
  // Present the authority the browser actually talks to. The gateway strips
  // the port from `Host` (`header_up Host {host}`) but forwards the original
  // authority in `X-Forwarded-Host` — dsh binds its auth cookie to and fences
  // `Origin` against the authority it sees, so it must be the browser's view,
  // port included, not the stripped one.
  const forwardedHost = (req.headers.get("x-forwarded-host") ?? "").split(",")[0]?.trim();
  const rawHost = req.headers.get("host") ?? `${DSH_HOST}:${DSH_PORT}`;
  const externalHost = forwardedHost || rawHost;
  // Trust-learning: a never-seen preview hostname is appended to .trusted-host
  // and dsh restarts once so the browser-trust fence accepts it. No-op (cached
  // fast path) for every already-known authority.
  requestTrustRestart(externalHost);

  let method = req.method.toUpperCase();
  // First document hit from a never-seen authority: hold the response until
  // the trust-learning restart settles (usually <1s) so the user's very first
  // visit renders dsh directly instead of a transient 502 JSON page.
  if (method === "GET" && (rest === "/" || rest === "")) {
    await awaitTrustRestart(externalHost);
  }
  let body: Buffer | null = null;
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    body = Buffer.from(await req.arrayBuffer());
  }

  const headers = buildForwardHeaders(req, externalHost);
  if (body && !headers["content-type"]) {
    headers["content-type"] = "application/octet-stream";
  }

  // Unsafe methods: re-authenticate under the loopback identity (see
  // ensureLoopbackSession). GET/HEAD keep the external-authority + browser
  // cookie path, which works and preserves the HTML/SSE behavior.
  const isUnsafe = UNSAFE_METHODS.has(method);
  let loopbackAuth = false;
  if (isUnsafe) {
    const loopback = await ensureLoopbackSession();
    if (loopback) {
      headers.host = LOOPBACK_AUTHORITY;
      headers.cookie = loopback;
      delete headers.referer;
      if (headers.origin) headers.origin = `http://${LOOPBACK_AUTHORITY}`;
      // body was buffered into a fixed-length Buffer — state it explicitly
      // (node would otherwise switch to chunked encoding for manual writes).
      headers["content-length"] = String(body?.length ?? 0);
      loopbackAuth = true;
    }
  }

  let res: http.IncomingMessage;
  try {
    res = await rawRequest(method, targetPath, headers, body);
  } catch {
    // dsh may be inside a brief restart window (manual restart API, guardian
    // revival, token rotation). One short grace retry before giving up — the
    // restart typically settles within a second.
    await new Promise((r) => setTimeout(r, 600));
    try {
      res = await rawRequest(method, targetPath, headers, body);
    } catch {
      return Response.json(
        { error: "dsh_not_ready", message: "DeepSeek Harness 服务尚未就绪，请在面板中启动后重试。" },
        { status: 502 },
      );
    }
  }

  // Loopback session invalidated (dsh restart / token rotation) — re-handshake
  // once and retry the exact same request. dsh answers 401 for missing and
  // 403 for stale credentials; both mean the loopback session must be renewed.
  if (loopbackAuth && (res.statusCode === 401 || res.statusCode === 403)) {
    res.resume(); // drain the 401
    const fresh = await ensureLoopbackSession(true);
    if (fresh) {
      headers.cookie = fresh;
      try {
        res = await rawRequest(method, targetPath, headers, body);
      } catch {
        return Response.json(
          { error: "dsh_not_ready", message: "DeepSeek Harness 服务尚未就绪，请在面板中启动后重试。" },
          { status: 502 },
        );
      }
    }
  }

  // Auth wall on the document → transparent token handshake
  if (res.statusCode === 401 && method === "GET" && (rest === "/" || rest === "")) {
    const auth = await tryAutoAuth(method, headers, req.headers.get("cookie") ?? undefined);
    if (auth) {
      res.resume(); // drain the 401 response
      const out401 = new Headers({
        "content-type": auth.contentType.includes("charset")
          ? auth.contentType
          : "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-dsh-proxied": "1",
      });
      for (const c of auth.setCookies) out401.append("set-cookie", c);
      return new Response(rewriteDshHtml(auth.body), { status: 200, headers: out401 });
    }
  }

  // Redirects: keep the browser inside /dsh (cookie is forwarded). Loopback-
  // bound cookies are useless to the browser — never forward them.
  if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400) {
    const location = res.headers.location ?? "/";
    const out = new Headers();
    if (!loopbackAuth) copyCookies(res, out);
    out.set("location", mapRedirectLocation(location));
    out.set("cache-control", "no-store");
    res.resume(); // drain
    return new Response(null, { status: res.statusCode, headers: out });
  }

  const contentType = res.headers["content-type"] ?? "";
  const out = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    const key = k.toLowerCase();
    if (
      HOP_HEADERS.has(key) ||
      key === "set-cookie" ||
      key === "content-length" ||
      key === "location"
    )
      continue;
    if (v === undefined) continue;
    out.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  if (!loopbackAuth) copyCookies(res, out);
  out.set("x-dsh-proxied", "1");

  if (contentType.includes("text/html")) {
    const chunks: Buffer[] = [];
    for await (const chunk of res) {
      chunks.push(chunk as Buffer);
    }
    const html = Buffer.concat(chunks).toString("utf8");
    const rewritten = rewriteDshHtml(html);
    out.set("content-type", contentType.includes("charset") ? contentType : "text/html; charset=utf-8");
    out.set("cache-control", "no-store");
    return new Response(rewritten, { status: res.statusCode ?? 200, headers: out });
  }

  out.delete("content-length");
  return new Response(toWebStream(res), { status: res.statusCode ?? 200, headers: out });
}
