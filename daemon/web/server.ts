/**
 * The web page: LINE from any browser on the tailnet, served by the daemon
 * itself so one process still holds the one session. docs/web.md is the user
 * guide.
 *
 * Off unless ENIL_WEB_ADDR names an address (host:port). Bind it to the
 * machine's Tailscale IP, never 0.0.0.0: the address is the only network
 * boundary. The web key (auth.ts) or a device of the Tailscale account that
 * owns this machine (tailscale.ts) identifies the browser; forwarded identity
 * headers are never trusted.
 *
 * Routes:
 *   GET  /                 the page (public/index.html); /?key=… signs in
 *   GET  /app.css, /js/<name>.js
 *   GET  /api/session      {"signedIn": bool}; 503 while Tailscale is unsure
 *   POST /api/signin       {"key": "…"} → 204 + cookie, 401, 429
 *   POST /api/signout      204, cookie cleared
 *   GET  /api/ws           the live channel (bridge.ts)
 *   GET  /api/notices      the phone app's notification stream (notices.ts)
 *   GET  /api/push/key     VAPID public key for browser Web Push (push.ts)
 *   POST /api/push/*       Web Push status / subscribe / unsubscribe / test
 *   GET  /api/file         media cache and login QR (files.ts)
 *   POST /api/upload       a file for sendFile (files.ts)
 * Everything under /api except session and signin needs the cookie, and any
 * POST or WebSocket from another origin is refused. A request whose Host is
 * not ENIL_WEB_ADDR is refused before routing, so a rebound DNS name cannot
 * reach the page. Sign-ins marked as cross-site are refused before counting;
 * link and form attempts have separate caps when browsers omit that marking.
 *
 * Runs inside the daemon (daemon.ts calls startWeb) or alone against a
 * running daemon or stub.py: `deno run -A web/server.ts`.
 *
 * Dependency direction: imports ./auth.ts, ./bridge.ts, ./files.ts,
 * ./http.ts, ./notices.ts and ./push.ts.  The bridge imports only the
 * import-free neutral contract from the daemon root (shared types and
 * admission policy); no daemon implementation or LINE vendor code is
 * reachable, so it runs alone.
 */
import { originAllowed, usableKey, WebAuth } from "./auth.ts";
import {
  bridge,
  type BridgeDeps,
  type LocalBridgeBus,
  StateFeed,
} from "./bridge.ts";
import { serveFile, Uploads } from "./files.ts";
import { json, securityHeaders, status } from "./http.ts";
import { type NoticeFeed, noticesResponse } from "./notices.ts";
import { WebPushManager } from "./push.ts";
import { tailnetIp, TailscaleAuth } from "./tailscale.ts";
import {
  CERT_RENEW_INTERVAL_MS,
  discoverTailscaleCertDomain,
  ensureTailscaleCert,
  parseHttpsSetting,
  type TailscaleRunner,
} from "./tls.ts";

const BIND_RETRY_MS = 10_000;
const MAX_BRIDGES = 32;
const MAX_SIGNIN_BODY = 8192;
const MAX_SIGNIN_PENDING = 16;
const SIGNIN_BODY_TIMEOUT_MS = 10_000;
const PUSH_COOKIE = "enil_push";
const PUSH_COOKIE_MAX_AGE_S = 400 * 24 * 3600;
const ASSET_RE =
  /^\/(?:app\.css|geist\.woff2|sw\.js|manifest\.webmanifest|icon-(?:192|512|maskable)\.png|js\/[a-z][a-z0-9-]*\.js)$/;
const PROFILE_API_RE =
  /^\/p\/([a-z0-9][a-z0-9_-]{0,31})(\/api\/(?:ws|file|upload))$/;
const PROFILE_DELETE_RE = /^\/api\/profiles\/([a-z0-9][a-z0-9_-]{0,31})$/;
const PROFILE_ACTION_RE =
  /^\/api\/profiles\/([a-z0-9][a-z0-9_-]{0,31})\/(start|stop)$/;

export interface WebProfileManager {
  stateDirOf(name: string): string | null;
  list(): Promise<unknown[]>;
  add(name: string): Promise<unknown>;
  remove(name: string, purge?: boolean): Promise<void>;
  start?(name: string): Promise<void>;
  stop?(name: string): Promise<void>;
}

export interface WebOptions {
  addr: string;
  key: string | undefined;
  stateDir: string;
  /**
   * Tailscale LoginName permitted without a web key. Empty or missing means
   * the account that owns `addr`'s node; "off" disables keyless sign-in.
   */
  tailscaleLogin?: string;
  /** Local identity lookup; tests supply fixtures instead of the CLI. */
  tailscaleLookup?: (ip: string) => Promise<unknown>;
  /** Where the page's files are; tests point it elsewhere. */
  publicDir?: URL;
  log?: (line: string) => void;
  /** Override the body deadline in tests. */
  signinTimeoutMs?: number;
  /** The daemon's notification ring; without it /api/notices is 404. */
  notices?: NoticeFeed;
  /** Multi-profile supervisor; when set, /api/profiles and /p/<name>/api/* are enabled. */
  profiles?: WebProfileManager;
  /** Disable automatic companion Tailscale HTTPS listener (default: enabled on tailnet IPs). */
  https?: boolean;
  /** Override the companion Tailscale HTTPS port (default: HTTP port + 1). */
  httpsPort?: number;
  /** Custom Tailscale CLI runner for TLS tests. */
  tlsRunner?: TailscaleRunner;
  /** Custom fetch for Web Push delivery tests. */
  pushFetch?: typeof fetch;
  /** Optional in-process daemon bus bypassing per-tab Unix sockets. */
  localBus?: LocalBridgeBus;
  /** Optional in-memory state snapshot reader replacing disk polling. */
  readStateMemory?: () => { text: string; state: unknown } | null;
}

export interface WebHandler {
  handle(
    req: Request,
    remoteAddress?: string,
    expectedHost?: string,
  ): Promise<Response>;
  /** The key in force, minted when the option was missing or unusable. */
  key: string;
  /** Update the VAPID subject once the Tailscale HTTPS domain is known. */
  setPushSubject?(subjectOrDomain: string): void;
  close(): void;
}

/** "100.64.0.1:3440" or "[fd7a::1]:3440" into Deno.serve's hostname/port. */
export function parseAddr(
  addr: string,
): { hostname: string; port: number } | null {
  const m = /^\[([0-9A-Fa-f:.]+)\]:(\d+)$/.exec(addr) ??
    /^([^:\[\]]+):(\d+)$/.exec(addr);
  if (!m) return null;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { hostname: m[1], port };
}

/**
 * A Host value as a browser would send it for the same address, or null.
 * The URL parser settles case, the default port and numeric IPv4 forms; an
 * IPv4-mapped IPv6 literal is the same IPv4 listener, so it folds to IPv4.
 */
export function canonicalHost(
  host: string,
  scheme: "http" | "https" = "http",
): string | null {
  let url: URL;
  try {
    url = new URL(`${scheme}://${host}`);
  } catch {
    return null;
  }
  if (
    url.username || url.password || url.pathname !== "/" || url.search ||
    url.hash
  ) return null;
  const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(
    url.hostname,
  );
  if (!mapped) return url.host;
  const [high, low] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
  const ipv4 = [high >> 8, high & 255, low >> 8, low & 255].join(".");
  return url.port ? `${ipv4}:${url.port}` : ipv4;
}

/**
 * A browser marks a request another site started. Such a sign-in is not the
 * user's, and must not spend the wrong-key cap that locks the user out.
 */
function crossSite(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  return site === "cross-site" || site === "same-site";
}

type Coding = "br" | "gzip";

interface Variant {
  body: Uint8Array<ArrayBuffer>;
  etag: string;
}

interface Asset extends Variant {
  type: string;
  /** Compressed copies, made on first request and kept for the process. */
  coded: Map<Coding, Promise<Variant>>;
}

/**
 * The coding to send: br, then gzip, when the client accepts it. Media from
 * /api/file is already compressed and never goes through here.
 */
export function pickCoding(accept: string | null): Coding | null {
  if (!accept) return null;
  const q = new Map<string, number>();
  for (const part of accept.toLowerCase().split(",")) {
    const [name, ...params] = part.split(";").map((s) => s.trim());
    if (!name) continue;
    let weight = 1;
    for (const param of params) {
      const m = /^q=([0-9.]+)$/.exec(param);
      if (m) weight = Number(m[1]);
    }
    q.set(name, Number.isFinite(weight) ? weight : 0);
  }
  const weight = (name: Coding) => q.get(name) ?? q.get("*") ?? 0;
  if (weight("br") > 0) return "br";
  if (weight("gzip") > 0) return "gzip";
  return null;
}

async function compress(
  asset: Asset,
  coding: Coding,
): Promise<Variant> {
  const stream = new Blob([asset.body]).stream().pipeThrough(
    new CompressionStream(coding === "br" ? "brotli" : "gzip"),
  );
  const body = new Uint8Array(await new Response(stream).arrayBuffer());
  // Each coding has its own tag, so a cache never pairs one coding's tag
  // with another coding's bytes.
  return { body, etag: `${asset.etag.slice(0, -1)}-${coding}"` };
}

function variant(asset: Asset, coding: Coding): Promise<Variant> {
  let made = asset.coded.get(coding);
  if (!made) {
    made = compress(asset, coding);
    asset.coded.set(coding, made);
  }
  return made;
}

/** Snapshot public assets once. Compiled assets do not have reliable mtimes. */
async function loadAssets(publicDir: URL): Promise<Map<string, Asset>> {
  // The manifest and icons stay public like the page: an install fetches
  // the manifest without cookies.
  const paths = [
    "/index.html",
    "/app.css",
    "/geist.woff2",
    "/sw.js",
    "/manifest.webmanifest",
    "/icon-192.png",
    "/icon-512.png",
    "/icon-maskable.png",
  ];
  try {
    for await (const entry of Deno.readDir(new URL("js/", publicDir))) {
      const path = `/js/${entry.name}`;
      if (entry.isFile && ASSET_RE.test(path)) paths.push(path);
    }
  } catch { /* A missing directory leaves the JS routes unavailable. */ }
  const assets = new Map<string, Asset>();
  await Promise.all(paths.map(async (path) => {
    try {
      const body = await Deno.readFile(new URL(path.slice(1), publicDir));
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
      const etag = `"${
        Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("")
      }"`;
      const type = path.endsWith(".html")
        ? "text/html; charset=utf-8"
        : path.endsWith(".js")
        ? "text/javascript; charset=utf-8"
        : path.endsWith(".webmanifest")
        ? "application/manifest+json"
        : path.endsWith(".png")
        ? "image/png"
        : path.endsWith(".woff2")
        ? "font/woff2"
        : "text/css; charset=utf-8";
      assets.set(path, { body, etag, type, coded: new Map() });
    } catch { /* An unreadable asset keeps its existing 404 behavior. */ }
  }));
  return assets;
}

async function hashAssets(assets: Map<string, Asset>): Promise<string> {
  const summary = [...assets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, asset]) => `${path}:${asset.etag}`)
    .join("\n");
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(summary)),
  );
  return Array.from(
    digest.slice(0, 6),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

async function serveAsset(
  assets: Map<string, Asset>,
  path: string,
  req: Request,
  code = 200,
): Promise<Response> {
  const asset = assets.get(path);
  if (!asset) return status(404);
  // PNG and WOFF2 are compressed already.
  const coding = asset.type === "image/png" || asset.type === "font/woff2"
    ? null
    : pickCoding(req.headers.get("accept-encoding"));
  const sent: Variant = coding ? await variant(asset, coding) : asset;
  const headers = securityHeaders({
    "Content-Type": asset.type,
    "Cache-Control": code === 200 ? "no-cache" : "no-store",
    ETag: sent.etag,
    Vary: "Accept-Encoding",
  });
  if (coding) headers.set("Content-Encoding", coding);
  if (path === "/index.html") {
    headers.set("Link", "</api/session>; rel=preload; as=fetch; crossorigin");
  }
  const matches = req.headers.get("if-none-match")?.split(",").some((value) => {
    const tag = value.trim();
    return tag === "*" || tag.replace(/^W\//, "") === sent.etag;
  });
  if (code === 200 && matches) {
    headers.delete("Content-Encoding");
    return new Response(null, { status: 304, headers });
  }
  headers.set("Content-Length", String(sent.body.byteLength));
  return new Response(sent.body, { status: code, headers });
}

function signedInRedirect(auth: WebAuth, secure = false): Response {
  return new Response(null, {
    status: 303,
    headers: securityHeaders({
      Location: "/",
      "Set-Cookie": auth.signinCookie(secure),
    }),
  });
}

function withCookie(cookie: string): Response {
  return new Response(null, {
    status: 204,
    headers: securityHeaders({ "Set-Cookie": cookie }),
  });
}

function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function pushSubCookie(id: string, secure: boolean): string {
  return `${PUSH_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict${
    secure ? "; Secure" : ""
  }; Max-Age=${PUSH_COOKIE_MAX_AGE_S}`;
}

function clearPushSubCookie(secure: boolean): string {
  return `${PUSH_COOKIE}=; Path=/; HttpOnly; SameSite=Strict${
    secure ? "; Secure" : ""
  }; Max-Age=0`;
}

async function signinBody(
  req: Request,
  timeoutMs: number,
  readers: Set<ReadableStreamDefaultReader<Uint8Array>>,
): Promise<{ value?: unknown; error?: number }> {
  if (Number(req.headers.get("content-length")) > MAX_SIGNIN_BODY) {
    return { error: 413 };
  }
  if (!req.body) return {};
  const reader = req.body.getReader();
  readers.add(reader);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let complete = false;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new DOMException("sign-in timed out", "TimeoutError")),
        timeoutMs,
      );
    });
    const decoder = new TextDecoder();
    let text = "";
    let size = 0;
    for (;;) {
      const part = await Promise.race([reader.read(), deadline]);
      if (part.done) break;
      size += part.value.length;
      if (size > MAX_SIGNIN_BODY) return { error: 413 };
      text += decoder.decode(part.value, { stream: true });
    }
    complete = true;
    text += decoder.decode();
    try {
      return { value: JSON.parse(text) };
    } catch {
      return {};
    }
  } catch (error) {
    return error instanceof DOMException && error.name === "TimeoutError"
      ? { error: 408 }
      : {};
  } finally {
    clearTimeout(timer);
    if (!complete) void reader.cancel().catch(() => {});
    readers.delete(reader);
    reader.releaseLock();
  }
}

export async function createWeb(opts: WebOptions): Promise<WebHandler> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const publicDir = opts.publicDir ?? new URL("./public/", import.meta.url);
  const ownHost = canonicalHost(opts.addr);
  const assets = await loadAssets(publicDir);
  const assetsVersion = await hashAssets(assets);
  const auth = await WebAuth.create(opts.key);
  const tailscale = new TailscaleAuth(
    opts.tailscaleLogin ?? "",
    opts.tailscaleLookup,
    undefined,
    parseAddr(opts.addr)?.hostname,
    log,
  );
  // "unknown" means Tailscale did not answer: a retryable 503, never the 401
  // that makes the page show the key form and drop its cached chats.
  const access = async (
    req: Request,
    remoteAddress?: string,
  ): Promise<"in" | "out" | "unknown"> => {
    if (auth.signedIn(req)) return "in";
    const verdict = await tailscale.verdict(req, remoteAddress);
    return verdict === "owner" ? "in" : verdict === "other" ? "out" : "unknown";
  };
  const uploads = await Uploads.open(opts.stateDir);
  const push = await WebPushManager.open({
    stateDir: opts.stateDir,
    notices: opts.notices,
    profiles: opts.profiles,
    log,
    fetch: opts.pushFetch,
  });
  const feed = new StateFeed(
    `${opts.stateDir}/state.json`,
    opts.readStateMemory,
  );
  const connections = new Set<() => void>();
  const signinReaders = new Set<ReadableStreamDefaultReader<Uint8Array>>();
  let signinPending = 0;
  const bridgeDeps: BridgeDeps = {
    sockPath: `${opts.stateDir}/sock`,
    eventsPath: `${opts.stateDir}/events.json`,
    feed,
    uploads,
    connections,
    assetsVersion,
    log,
    ...(opts.localBus ? { localBus: opts.localBus } : {}),
  };
  interface ProfileRuntime {
    stateDir: string;
    feed: StateFeed;
    uploads: Uploads;
    bridgeDeps: BridgeDeps;
  }
  const profileRuntimes = new Map<string, Promise<ProfileRuntime>>();
  const disposeProfileRuntime = (name: string) => {
    const existing = profileRuntimes.get(name);
    if (!existing) return;
    profileRuntimes.delete(name);
    void existing.then((rt) => {
      rt.feed.close();
      rt.uploads.close();
    }).catch(() => {});
  };
  const runtimeFor = async (name: string): Promise<ProfileRuntime | null> => {
    if (name === "default") {
      return { stateDir: opts.stateDir, feed, uploads, bridgeDeps };
    }
    const dir = opts.profiles?.stateDirOf(name) ?? null;
    if (!dir) return null;
    let pending = profileRuntimes.get(name);
    if (!pending) {
      pending = (async () => {
        const pUploads = await Uploads.open(dir);
        const pFeed = new StateFeed(`${dir}/state.json`);
        return {
          stateDir: dir,
          feed: pFeed,
          uploads: pUploads,
          bridgeDeps: {
            sockPath: `${dir}/sock`,
            eventsPath: `${dir}/events.json`,
            feed: pFeed,
            uploads: pUploads,
            connections,
            assetsVersion,
            log,
          },
        };
      })();
      profileRuntimes.set(name, pending);
      pending.catch(() => {
        if (profileRuntimes.get(name) === pending) profileRuntimes.delete(name);
      });
    }
    return await pending;
  };

  async function handle(
    req: Request,
    remoteAddress?: string,
    expectedHost?: string,
  ): Promise<Response> {
    if (closed) return status(503);
    const url = new URL(req.url);
    const secure = url.protocol === "https:";
    const scheme = secure ? "https" : "http";
    const allowedHost = expectedHost
      ? canonicalHost(expectedHost, scheme)
      : ownHost;
    const host = req.headers.get("host") ?? url.host;
    if (allowedHost === null || canonicalHost(host, scheme) !== allowedHost) {
      return status(421);
    }
    const path = url.pathname;
    const get = req.method === "GET";
    if (!get && !originAllowed(req)) return status(403);

    if (get && path === "/") {
      const given = url.searchParams.get("key");
      if (given === null) return serveAsset(assets, "/index.html", req);
      if (crossSite(req)) return status(403, "open the sign-in link directly");
      const result = auth.signin(given, "link");
      if (result === "blocked") {
        return serveAsset(assets, "/index.html", req, 429);
      }
      return result === "ok"
        ? signedInRedirect(auth, secure)
        : status(401, "wrong key");
    }
    if (get && ASSET_RE.test(path)) return serveAsset(assets, path, req);
    if (get && path === "/api/session") {
      const result = await access(req, remoteAddress);
      if (closed || result === "unknown") return status(503);
      return json({ signedIn: result === "in" });
    }
    if (req.method === "POST" && path === "/api/signin") {
      if (crossSite(req)) return status(403);
      if (signinPending >= MAX_SIGNIN_PENDING) return status(503);
      signinPending++;
      let body: { value?: unknown; error?: number };
      try {
        body = await signinBody(
          req,
          opts.signinTimeoutMs ?? SIGNIN_BODY_TIMEOUT_MS,
          signinReaders,
        );
      } finally {
        signinPending--;
      }
      if (closed) return status(503);
      if (body.error) return status(body.error);
      const value = body.value;
      const key = value && typeof value === "object" && "key" in value
        ? value.key
        : undefined;
      const result = auth.signin(key, "form");
      if (result === "blocked") return status(429);
      return result === "ok"
        ? withCookie(auth.signinCookie(secure))
        : status(401);
    }

    const profileRoute = PROFILE_API_RE.exec(path);
    if (!path.startsWith("/api/") && !profileRoute) return status(404);
    const allowed = await access(req, remoteAddress);
    if (allowed === "unknown") return status(503);
    if (allowed === "out") return status(401);
    if (closed) return status(503);
    if (req.method === "POST" && path === "/api/signout") {
      const body = await signinBody(
        req,
        opts.signinTimeoutMs ?? SIGNIN_BODY_TIMEOUT_MS,
        signinReaders,
      );
      if (closed) return status(503);
      if (body.error) return status(body.error);
      const pushId = readCookie(req, PUSH_COOKIE);
      if (pushId) await push.unsubscribeById(pushId);
      const endpoint = body.value && typeof body.value === "object" &&
          "endpoint" in body.value && typeof body.value.endpoint === "string"
        ? body.value.endpoint
        : "";
      if (endpoint) await push.unsubscribe({ endpoint });
      const headers = securityHeaders({
        "Set-Cookie": auth.signoutCookie(secure),
      });
      if (pushId) headers.append("Set-Cookie", clearPushSubCookie(secure));
      return new Response(null, { status: 204, headers });
    }
    if (get && path === "/api/profiles") {
      const profiles = opts.profiles
        ? await opts.profiles.list()
        : [{ name: "default", isDefault: true, enabled: true, running: true }];
      return json({ profiles });
    }
    if (req.method === "POST" && path === "/api/profiles") {
      if (!opts.profiles) return status(404);
      const body = await signinBody(
        req,
        opts.signinTimeoutMs ?? SIGNIN_BODY_TIMEOUT_MS,
        signinReaders,
      );
      if (closed) return status(503);
      if (body.error) return status(body.error);
      const name = body.value && typeof body.value === "object" &&
          "name" in body.value && typeof body.value.name === "string"
        ? body.value.name.trim().toLowerCase()
        : "";
      try {
        const profile = await opts.profiles.add(name);
        return json({ profile }, 201);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "invalid profile";
        return status(msg.includes("已存在") ? 409 : 400, msg);
      }
    }
    const deleteProfile = req.method === "DELETE"
      ? PROFILE_DELETE_RE.exec(path)
      : null;
    if (deleteProfile) {
      if (!opts.profiles) return status(404);
      const name = deleteProfile[1];
      try {
        await opts.profiles.remove(name, url.searchParams.get("purge") === "1");
        disposeProfileRuntime(name);
        await push.removeProfile(name);
        return status(204);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "cannot remove profile";
        return status(msg.includes("找不到") ? 404 : 400, msg);
      }
    }
    const profileAction = req.method === "POST"
      ? PROFILE_ACTION_RE.exec(path)
      : null;
    if (profileAction) {
      if (!opts.profiles) return status(404);
      const [, name, action] = profileAction;
      const fn = action === "start" ? opts.profiles.start : opts.profiles.stop;
      if (!fn) return status(404);
      try {
        await fn.call(opts.profiles, name);
        return status(204);
      } catch (e) {
        const msg = e instanceof Error ? e.message : `cannot ${action} profile`;
        return status(msg.includes("找不到") ? 404 : 400, msg);
      }
    }
    if (get && path === "/api/push/key") {
      if (!originAllowed(req)) return status(403);
      return json({ publicKey: push.publicKey });
    }
    if (
      req.method === "POST" &&
      (path === "/api/push/status" || path === "/api/push/subscribe" ||
        path === "/api/push/unsubscribe" || path === "/api/push/rotate" ||
        path === "/api/push/test")
    ) {
      const body = await signinBody(
        req,
        opts.signinTimeoutMs ?? SIGNIN_BODY_TIMEOUT_MS,
        signinReaders,
      );
      if (closed) return status(503);
      if (body.error) return status(body.error);
      if (path === "/api/push/status") {
        const val = body.value && typeof body.value === "object"
          ? body.value as Record<string, unknown>
          : {};
        return json(push.statusFor(val.endpoint, val.profile));
      }
      if (path === "/api/push/subscribe") {
        const res = await push.subscribe(body.value);
        if (!res.ok) return status(400, res.error);
        const response = json({ ok: true });
        response.headers.append("Set-Cookie", pushSubCookie(res.id, secure));
        return response;
      }
      if (path === "/api/push/unsubscribe") {
        const res = await push.unsubscribe(body.value);
        if (!res.ok) return status(400, res.error);
        const response = json({ ok: true });
        if (res.removed && readCookie(req, PUSH_COOKIE)) {
          response.headers.append("Set-Cookie", clearPushSubCookie(secure));
        }
        return response;
      }
      if (path === "/api/push/rotate") {
        const res = await push.rotate(body.value, readCookie(req, PUSH_COOKIE));
        if (!res.ok) return status(res.status, res.error);
        const response = json({ ok: true });
        response.headers.append("Set-Cookie", pushSubCookie(res.id, secure));
        return response;
      }
      const res = await push.sendTest(body.value);
      if (res.ok) return json({ ok: true });
      const code = res.error === "not subscribed"
        ? 404
        : res.error === "subscription expired"
        ? 410
        : res.error.startsWith("invalid ")
        ? 400
        : 502;
      return status(code, res.error);
    }
    if (get && path === "/api/notices") {
      // The cookie is SameSite=Strict, but a Tailscale owner needs none, so
      // another page's request is refused here as it is for the socket.
      if (!opts.notices || !originAllowed(req)) {
        return status(opts.notices ? 403 : 404);
      }
      if (connections.size >= MAX_BRIDGES) return status(503);
      return noticesResponse(req, opts.notices, connections);
    }
    const targetProfile = profileRoute ? profileRoute[1] : "default";
    const apiPath = profileRoute ? profileRoute[2] : path;
    const rt = await runtimeFor(targetProfile);
    if (!rt) return status(404);
    if (get && apiPath === "/api/ws") {
      if (!originAllowed(req)) return status(403);
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return status(400);
      }
      if (connections.size >= MAX_BRIDGES) return status(503);
      const pushId = readCookie(req, PUSH_COOKIE);
      const connId = Symbol("ws");
      const deps = {
        ...rt.bridgeDeps,
        onFocus: (chat: string, endpoint: string) => {
          const subId = pushId || push.idForEndpoint(endpoint);
          if (subId && chat) {
            push.setFocusedChat(connId, subId, targetProfile, chat);
          } else {
            push.clearFocusedChat(connId);
          }
        },
      };
      return bridge(req, deps, remoteAddress);
    }
    // Media paths do not change content, so files.ts lets the browser keep
    // them privately for a day instead of fetching them again on a phone.
    if (get && apiPath === "/api/file") return serveFile(rt.stateDir, url);
    if (req.method === "POST" && apiPath === "/api/upload") {
      return rt.uploads.receive(req, url);
    }
    return status(404);
  }

  let closed = false;
  return {
    handle,
    key: auth.key,
    setPushSubject(subjectOrDomain: string) {
      push.setSubject(subjectOrDomain);
    },
    close() {
      if (closed) return;
      closed = true;
      push.close();
      for (const close of connections) close();
      for (const reader of signinReaders) void reader.cancel().catch(() => {});
      for (const name of [...profileRuntimes.keys()]) {
        disposeProfileRuntime(name);
      }
      feed.close();
      uploads.close();
      log("[web] stopped");
    },
  };
}

export function startTailscaleHttps(
  where: { hostname: string; port: number },
  web: WebHandler,
  opts: WebOptions,
  minted: boolean,
  log: (line: string) => void,
  timing?: { initDelayMs?: number; renewIntervalMs?: number },
): () => void {
  const httpsPort = opts.httpsPort ??
    (where.port < 65535 ? where.port + 1 : 3441);
  const renewIntervalMs = timing?.renewIntervalMs ?? CERT_RENEW_INTERVAL_MS;
  let stopped = false;
  let activeServer: Deno.HttpServer<Deno.NetAddr> | null = null;
  let renewTimer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeRetry: (() => void) | null = null;
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      wakeRetry = resolve;
      retryTimer = setTimeout(() => {
        wakeRetry = null;
        resolve();
      }, ms);
    });

  void (async () => {
    const tlsDir = `${opts.stateDir}/tls`;
    let domain: string | null = null;
    let tls: { domain: string; cert: string; key: string } | null = null;
    let initDelayMs = timing?.initDelayMs ?? 15_000;
    let lastWaitReason = "";
    while (!stopped && !tls) {
      let reason = "";
      const found = await discoverTailscaleCertDomain(opts.tlsRunner);
      if (stopped) return;
      if (found.ok) {
        domain = found.value;
        const issued = await ensureTailscaleCert(
          domain,
          tlsDir,
          opts.tlsRunner,
        );
        if (stopped) return;
        if (issued.ok) tls = issued.value;
        else reason = issued.reason;
      } else {
        reason = found.reason;
      }
      if (!tls) {
        if (reason !== lastWaitReason) {
          lastWaitReason = reason;
          log(`[web] https waiting: ${reason} (will retry)`);
        }
        await sleep(initDelayMs);
        initDelayMs = Math.min(initDelayMs * 2, 60 * 60 * 1000);
      }
    }
    if (stopped || !domain || !tls) return;
    web.setPushSubject?.(domain);
    let boundPort = httpsPort;
    let pendingTls: typeof tls | null = null;
    let lastRenewReason = "";
    renewTimer = setInterval(async () => {
      if (stopped || !domain) return;
      const next = await ensureTailscaleCert(domain, tlsDir, opts.tlsRunner);
      if (stopped) return;
      if (!next.ok) {
        if (next.reason !== lastRenewReason) {
          lastRenewReason = next.reason;
          log(`[web] https renewal failed: ${next.reason}`);
        }
        return;
      }
      lastRenewReason = "";
      if (tls && (next.value.cert !== tls.cert || next.value.key !== tls.key)) {
        pendingTls = next.value;
        log(`[web] https certificate rotated for ${next.value.domain}`);
        try {
          await activeServer?.shutdown();
        } catch { /* server may already be restarting */ }
      }
    }, renewIntervalMs);

    while (!stopped) {
      if (pendingTls) {
        tls = pendingTls;
        pendingTls = null;
      }
      try {
        let httpsHost = boundPort === 443
          ? tls.domain
          : `${tls.domain}:${boundPort}`;
        const server = Deno.serve({
          hostname: where.hostname,
          port: boundPort,
          cert: tls.cert,
          key: tls.key,
          onListen: ({ port }) => {
            boundPort = port;
            httpsHost = port === 443 ? tls!.domain : `${tls!.domain}:${port}`;
            const httpsUrl = `https://${httpsHost}/` +
              (minted ? `?key=${web.key}` : "");
            log(`[web] https: ${httpsUrl}`);
          },
          onError: (e) => {
            console.error(
              `[web] https: ${e instanceof Error ? e.message : String(e)}`,
            );
            return status(500);
          },
        }, (req, info) => web.handle(req, info.remoteAddr.hostname, httpsHost));
        activeServer = server;
        await server.finished;
        activeServer = null;
        if (stopped || !pendingTls) return;
      } catch (e) {
        activeServer = null;
        if (stopped) return;
        console.error(
          `[web] cannot serve https ${where.hostname}:${boundPort} (${
            e instanceof Error ? e.message : String(e)
          }); retrying in ${BIND_RETRY_MS / 1000}s`,
        );
        await sleep(BIND_RETRY_MS);
      }
    }
  })().catch((e) => {
    console.error(
      `[web] https failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  });

  return () => {
    stopped = true;
    clearInterval(renewTimer);
    clearTimeout(retryTimer);
    wakeRetry?.();
    wakeRetry = null;
    void activeServer?.shutdown().catch(() => {});
  };
}

/**
 * Serve the page on `addr`, retrying the bind until it succeeds: at login the
 * Tailscale address may not exist yet, and the daemon must not die for it.
 */
export async function startWeb(opts: WebOptions): Promise<void> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const where = parseAddr(opts.addr);
  if (!where) {
    console.error(`[web] ENIL_WEB_ADDR is not host:port: ${opts.addr}`);
    return;
  }
  const web = await createWeb(opts);
  // A key from the environment stays out of the log: the log can go to the
  // journal, which other accounts may read. Only a minted key is printed,
  // because the log is the only place to find it.
  const minted = !usableKey(opts.key);
  if (minted) {
    log(
      "[web] no usable ENIL_WEB_KEY (16+ of A-Z a-z 0-9 - . _ ~); " +
        "this run's key is in the sign-in link",
    );
  }
  const host = where.hostname.includes(":")
    ? `[${where.hostname}]`
    : where.hostname;
  const signIn = `http://${host}:${where.port}/` +
    (minted ? `?key=${web.key}` : "");
  const httpsConflict = opts.httpsPort !== undefined &&
    opts.httpsPort === where.port;
  if (httpsConflict) {
    log(
      `[web] https skipped: ENIL_WEB_HTTPS port ${opts.httpsPort} matches HTTP port`,
    );
  }
  const stopHttps = opts.https !== false && !httpsConflict &&
      tailnetIp(where.hostname) !== null
    ? startTailscaleHttps(where, web, opts, minted, log)
    : () => {};
  // A failed accept, such as EMFILE when descriptors run out, ends the
  // listener and rejects `finished`. Unhandled, that rejection would end the
  // daemon; handled without a new serve, the page would stay down.
  try {
    for (;;) {
      try {
        const server = Deno.serve({
          hostname: where.hostname,
          port: where.port,
          onListen: () => log(`[web] sign in: ${signIn}`),
          onError: (e) => {
            console.error(
              `[web] ${e instanceof Error ? e.message : String(e)}`,
            );
            return status(500);
          },
        }, (req, info) => web.handle(req, info.remoteAddr.hostname));
        await server.finished;
        return;
      } catch (e) {
        console.error(
          `[web] cannot serve ${opts.addr} (${
            e instanceof Error ? e.message : String(e)
          }); retrying in ${BIND_RETRY_MS / 1000}s`,
        );
        await new Promise((r) => setTimeout(r, BIND_RETRY_MS));
      }
    }
  } finally {
    stopHttps();
  }
}

if (import.meta.main) {
  const home = Deno.env.get("HOME") ?? "";
  const stateDir = `${
    Deno.env.get("XDG_STATE_HOME") || `${home}/.local/state`
  }/enil`;
  const httpsRaw = Deno.env.get("ENIL_WEB_HTTPS");
  const httpsCfg = parseHttpsSetting(httpsRaw);
  if (httpsCfg.invalid) {
    console.error(`[web] invalid ENIL_WEB_HTTPS=${httpsRaw}; disabling HTTPS`);
  }
  await startWeb({
    addr: Deno.env.get("ENIL_WEB_ADDR") ?? "127.0.0.1:3440",
    key: Deno.env.get("ENIL_WEB_KEY"),
    tailscaleLogin: Deno.env.get("ENIL_WEB_TAILSCALE_LOGIN"),
    https: httpsCfg.enabled,
    httpsPort: httpsCfg.port,
    stateDir,
  });
}
