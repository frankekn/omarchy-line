/**
 * The web page: LINE from any browser on the tailnet, served by the daemon
 * itself so one process still holds the one session. docs/web.md is the user
 * guide.
 *
 * Off unless ENIL_WEB_ADDR names an address (host:port). Bind it to the
 * machine's Tailscale IP, never 0.0.0.0: the address is the only network
 * boundary. The web key (auth.ts) or a device of the Tailscale account that
 * owns this machine (tailscale.ts) identifies the browser; on the public origin
 * a Cloudflare Access token can too (cloudflare-access.ts), by its signature.
 * Other forwarded identity headers are never trusted.
 *
 * Routes:
 *   GET  /                 the page (public/index.html); /?key=… signs in
 *   GET  /app.css, /js/<name>.js
 *   GET  /api/session      {"signedIn": bool}; 503 while Tailscale or
 *                          Cloudflare Access is unsure
 *   GET  /api/bootstrap    {"state": <state.json>} pre-WS state snapshot
 *   GET  /api/history      read-only pre-WS message page (?chat=...&count=...)
 *   POST /api/signin       {"key": "…"} → 204 + cookie, 401, 429
 *   POST /api/signout      204, cookie cleared
 *   GET  /api/ws           the live channel (bridge.ts)
 *   GET  /api/notices      notification stream for the phone app and the
 *                          page's read clears (notices.ts)
 *   GET  /api/push/key     VAPID public key for browser Web Push (push.ts)
 *   POST /api/push/*       Web Push status / subscribe / unsubscribe / test
 *   GET  /api/agent        what an AI agent needs to sign in to /mcp, or null
 *   GET  /api/file         media cache and login QR (files.ts)
 *   GET  /api/open         download/open archived attachment inline or as attachment
 *   POST /api/upload       a file for sendFile (files.ts)
 *   DELETE /api/upload     drop an uploaded file that was never sent
 * Everything under /api except session and signin needs the cookie or one of
 * the keyless sign-ins above, and any POST or WebSocket from another origin is
 * refused. A request whose Host is neither ENIL_WEB_ADDR nor the public origin
 * below is refused before routing, so a rebound DNS name cannot reach the
 * page. Sign-ins marked as cross-site are refused before counting;
 * link and form attempts have separate caps when browsers omit that marking.
 *
 * ENIL_WEB_PUBLIC_ORIGIN (https://host[:port]) names one more origin, for a
 * tunnel that ends TLS and passes the public Host through to this listener.
 * That Host and Origin are then accepted beside ENIL_WEB_ADDR's, cookies set
 * through it are Secure, and keyless Tailscale sign-in is off, because the
 * source address is the tunnel's. Forwarded headers grant nothing: while the
 * setting is present they only refuse a proxied request that names
 * ENIL_WEB_ADDR itself, which is a tunnel that rewrote Host.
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
import {
  ASSET_RE,
  compressedJson,
  hashAssets,
  loadAssets,
  pickCoding,
  prewarmAssets,
  serveAsset,
  versionAssets,
  VERSIONED_ASSET_RE,
} from "./assets.ts";
import {
  cookieValue,
  formatSessionCookie,
  originAllowed,
  usableKey,
  WebAuth,
} from "./auth.ts";
import {
  bridge,
  type BridgeDeps,
  ingestLogs,
  type LocalBridgeBus,
  queryDownload,
  queryHistory,
  queryLogs,
  queryLogsConfig,
  StateFeed,
} from "./bridge.ts";
import {
  agentAccess,
  CloudflareAccess,
  parseAccessConfig,
  parseClientId,
} from "./cloudflare-access.ts";
import { readMedia, serveFile, Uploads } from "./files.ts";
import { json, securityHeaders, status } from "./http.ts";
import { BIND_RETRY_MS, startTailscaleHttps } from "./https.ts";
import {
  type McpEndpoint,
  type McpFiles,
  mcpRefusal,
  mcpReply,
} from "./mcp.ts";
import { type NoticeFeed, noticesResponse } from "./notices.ts";
import { WebPushManager } from "./push.ts";
import { makeSlot } from "./transcode.ts";
import { tailnetIp, TAILSCALE_LOGIN_OFF, TailscaleAuth } from "./tailscale.ts";
import { parseHttpsSetting, type TailscaleRunner } from "./tls.ts";

export { pickCoding, startTailscaleHttps };

const MAX_BRIDGES = 32;
const MAX_HISTORY_PENDING = 8;
const MAX_OPEN_PENDING = 8;
const MAX_LOGS_PENDING = 16;
const MAX_MCP_PENDING = 32;
const MAX_MCP_BODY = 262_144;
const MAX_MCP_FILE_PENDING = 4;
const MAX_MCP_FILE_BODY = 8 * 1024 * 1024;
const MCP_FILE_BODY_TIMEOUT_MS = 60_000;
const MAX_SIGNIN_BODY = 8192;
const MAX_LOG_INGEST_BODY = 32_768;
const MAX_SIGNIN_PENDING = 16;
const SIGNIN_BODY_TIMEOUT_MS = 10_000;
const PUSH_COOKIE = "enil_push";
/** What a proxy adds to the requests it passes on. */
const FORWARDING_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
];
const PROFILE_API_RE =
  /^\/p\/([a-z0-9][a-z0-9_-]{0,31})(\/api\/(?:ws|file|open|upload|bootstrap|history|logs(?:\/(?:config|export))?))$/;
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
  /**
   * ENIL_WEB_PUBLIC_ORIGIN: `https://host[:port]` a tunnel serves this page
   * under. Its Host and Origin are accepted beside `addr`'s, its cookies are
   * Secure, and keyless Tailscale sign-in is off while it is set, usable or
   * not.
   */
  publicOrigin?: string;
  /**
   * ENIL_WEB_ACCESS_TEAM and ENIL_WEB_ACCESS_AUD: the Cloudflare Access team
   * and the comma-separated applications whose signed-in users need no web key
   * on `publicOrigin`.
   */
  accessTeam?: string;
  accessAud?: string;
  mcpClientId?: string;
  /** Custom fetch for the Access signing keys in tests. */
  accessFetch?: typeof fetch;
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
  /**
   * MCP over HTTP at /mcp, for whoever may use the page. Without it /mcp is
   * 404. daemon.ts supplies it because web/ may not import enil-mcp.ts.
   */
  mcp?: McpEndpoint;
  /** Optional structured log sink supplied by daemon.ts. */
  onLog?: (
    level: "debug" | "info" | "warn" | "error",
    scope: string,
    msg: string,
    data?: Record<string, string | number | boolean | null>,
  ) => void;
  /** Optional in-memory state snapshot reader replacing disk polling. */
  readStateMemory?: () => { text: string; state: unknown } | null;
  /** Disable app-bundle.js serving and keep modulepreloaded ES modules. */
  unbundled?: boolean;
  /** Pre-compress startup-critical static assets in the background. */
  prewarm?: boolean;
  /** Optional callback receiving the created WebHandler on startWeb(). */
  onReady?: (web: WebHandler) => void;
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
  /** Close active connections served over the companion HTTPS listener. */
  closeHttpsConnections?(): void;
  /** Dispose runtime state, active sockets, and push watchers for a deleted profile. */
  removeProfile?(name: string): Promise<void>;
  close(): void;
}

/**
 * The HTTP status for a ProfileManager error. Its message text is the only
 * signal (web/ may not import profiles.ts); profiles_test.ts drives these
 * routes with the real manager so a reworded message fails there.
 */
function profileErrorStatus(message: string): number {
  // close() ran: the daemon is shutting down.
  if (message.includes("Profile manager is stopped")) return 503;
  if (message.includes("找不到")) return 404;
  // The profile list could not be saved, or the removal took effect in
  // memory but its data could not be deleted, or the name cannot come back
  // yet. The server's failure, not a bad request.
  if (
    message.includes("已移除，但") || message.includes("已停止，但") ||
    message.includes("已啟動，但") || message.includes("沒有建立") ||
    message.includes("清單也存不進磁碟") || message.includes("無法重新建立")
  ) {
    return 500;
  }
  // The name is taken, or an old daemon of it has not exited yet.
  if (message.includes("已存在") || message.includes("請稍後再試")) return 409;
  return 400;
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

function sameOriginFetch(req: Request, pageOrigin?: string): boolean {
  const site = req.headers.get("sec-fetch-site");
  return originAllowed(req, pageOrigin) &&
    (site === null || site === "same-origin" || site === "none");
}

/**
 * ENIL_WEB_PUBLIC_ORIGIN: the one https origin a tunnel serves this page
 * under, as `https://host[:port]` with nothing after it, or null. Only https,
 * because the sign-in cookie on that origin is marked Secure.
 */
export function parsePublicOrigin(
  raw: string | undefined,
): { origin: string; host: string } | null {
  const text = (raw ?? "").trim();
  // Checked as written: the URL parser would fold "/a/..", "\\" and an empty
  // userinfo away and accept them.
  if (!/^https:\/\/[^\s/?#@\\]+\/?$/i.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !url.hostname || url.port === "0") {
    return null;
  }
  // The same folding handle() applies to an incoming Host.
  const host = canonicalHost(url.host, "https");
  return host ? { origin: `https://${host}`, host } : null;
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

function pushSubCookie(id: string, secure: boolean): string {
  return formatSessionCookie(PUSH_COOKIE, id, secure);
}

function clearPushSubCookie(secure: boolean): string {
  return formatSessionCookie(PUSH_COOKIE, "", secure, 0);
}

async function signinBody(
  req: Request,
  timeoutMs: number,
  readers: Set<ReadableStreamDefaultReader<Uint8Array>>,
  maxBytes = MAX_SIGNIN_BODY,
): Promise<{ value?: unknown; error?: number }> {
  if (Number(req.headers.get("content-length")) > maxBytes) {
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
      if (size > maxBytes) return { error: 413 };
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
  await versionAssets(assets, assetsVersion, { bundle: !opts.unbundled, log });
  if (opts.prewarm) void prewarmAssets(assets);
  const auth = await WebAuth.create(opts.key);
  const publicOriginSet = Boolean(opts.publicOrigin?.trim());
  let publicOrigin = parsePublicOrigin(opts.publicOrigin);
  if (publicOriginSet && !publicOrigin) {
    log("[web] ENIL_WEB_PUBLIC_ORIGIN ignored: use https://host[:port]");
  } else if (
    publicOrigin &&
    (publicOrigin.host === ownHost ||
      publicOrigin.host === canonicalHost(opts.addr, "https"))
  ) {
    log("[web] ENIL_WEB_PUBLIC_ORIGIN ignored: it names ENIL_WEB_ADDR itself");
    publicOrigin = null;
  }
  if (publicOrigin) log(`[web] public origin: ${publicOrigin.origin}`);
  // HSTS binds every port of the host, so the page sends it only when the
  // public origin is the host's default HTTPS port.
  const publicHsts = publicOrigin !== null &&
    new URL(publicOrigin.origin).port === "";
  if (publicOriginSet) {
    // Behind a tunnel the source address is the tunnel's, not the browser's,
    // and a tunnel that forwards the client's Host can name this listener
    // itself. The key is then the only way in. A value that could not be
    // used still says a tunnel is intended, so it turns keyless off too.
    log("[web] tailscale keyless sign-in: off (ENIL_WEB_PUBLIC_ORIGIN is set)");
  }
  let rewrittenHostLogged = false;
  const tailscale = new TailscaleAuth(
    publicOriginSet ? TAILSCALE_LOGIN_OFF : opts.tailscaleLogin ?? "",
    opts.tailscaleLookup,
    undefined,
    parseAddr(opts.addr)?.hostname,
    log,
  );
  const accessConfig = parseAccessConfig(opts.accessTeam, opts.accessAud);
  const cloudflare = accessConfig && publicOrigin
    ? new CloudflareAccess(accessConfig, log, opts.accessFetch)
    : null;
  if (cloudflare) {
    log("[web] cloudflare access sign-in: on");
  } else if (opts.accessTeam?.trim() || opts.accessAud?.trim()) {
    log(
      "[web] cloudflare access sign-in: off (needs ENIL_WEB_PUBLIC_ORIGIN, " +
        "ENIL_WEB_ACCESS_TEAM and the 64-digit ENIL_WEB_ACCESS_AUD)",
    );
  }
  const clientId = parseClientId(opts.mcpClientId);
  const agent =
    cloudflare && accessConfig && publicOrigin && opts.mcp && clientId
      ? agentAccess(accessConfig, publicOrigin.origin, clientId)
      : null;
  if (!agent && opts.mcpClientId?.trim()) {
    const unmet = [
      !publicOrigin && "ENIL_WEB_PUBLIC_ORIGIN",
      !accessConfig && "ENIL_WEB_ACCESS_TEAM with ENIL_WEB_ACCESS_AUD",
      !opts.mcp && "/mcp",
      !clientId && "ENIL_WEB_MCP_CLIENT_ID",
    ].filter((item) => item !== false);
    log(
      `[web] connect an AI: off (missing or invalid: ${unmet.join(", ")})`,
    );
  }
  // "unknown" means Tailscale or Cloudflare did not answer: a retryable 503,
  // never the 401 that makes the page show the key form and drop its cached
  // chats.
  const access = async (
    req: Request,
    viaPublic: boolean,
    remoteAddress?: string,
  ): Promise<"in" | "out" | "unknown"> => {
    if (auth.signedIn(req)) return "in";
    if (viaPublic && cloudflare) return cloudflare.verdict(req);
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
  // The public page is a secure context, so Web Push works there without the
  // Tailscale HTTPS listener that otherwise supplies the VAPID subject.
  if (publicOrigin) push.setSubject(publicOrigin.origin);
  const feed = new StateFeed(
    `${opts.stateDir}/state.json`,
    opts.readStateMemory,
  );
  const connections = new Set<() => void>();
  const httpsConnections = new Set<() => void>();
  const profileConnections = new Map<string, Set<() => void>>();
  const removingProfiles = new Set<string>();
  const serverAbort = new AbortController();
  const profileConnSet = (name: string): Set<() => void> => {
    let set = profileConnections.get(name);
    if (!set) {
      set = new Set<() => void>();
      profileConnections.set(name, set);
    }
    return set;
  };
  const signinReaders = new Set<ReadableStreamDefaultReader<Uint8Array>>();
  let signinPending = 0;
  let historyPending = 0;
  let openPending = 0;
  let logsPending = 0;
  let mcpPending = 0;
  let mcpFilePending = 0;
  const withMcpReadSlot = makeSlot(MAX_MCP_FILE_PENDING);
  const MAX_PROFILE_LOG_PENDING = 8;
  let profileLogPending = 0;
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
    const conns = profileConnections.get(name);
    if (conns) {
      profileConnections.delete(name);
      for (const close of [...conns]) close();
    }
    const existing = profileRuntimes.get(name);
    if (!existing) return;
    profileRuntimes.delete(name);
    void existing.then((rt) => {
      rt.feed.close();
      rt.uploads.close();
    }).catch(() => {});
  };
  const emitProfileLog = (
    rt: ProfileRuntime,
    profile: string,
    level: "debug" | "info" | "warn" | "error",
    scope: string,
    msg: string,
    data?: Record<string, string | number | boolean | null>,
  ): void => {
    const taggedData = { ...data, profile };
    if (profile === "default") {
      opts.onLog?.(level, scope, msg, taggedData);
      return;
    }
    if (closed || serverAbort.signal.aborted) return;
    if (profileLogPending >= MAX_PROFILE_LOG_PENDING) return;
    profileLogPending++;
    void ingestLogs(
      rt.bridgeDeps,
      [{ ts: Date.now(), level, scope, msg, data: taggedData }],
      serverAbort.signal,
      { source: "daemon", timeoutMs: 250 },
    ).catch(() => {
      // Child daemon may be stopped; drop best-effort diagnostic without touching default logs.
    }).finally(() => {
      profileLogPending = Math.max(0, profileLogPending - 1);
    });
  };
  const runtimeFor = async (name: string): Promise<ProfileRuntime | null> => {
    if (name === "default") {
      return { stateDir: opts.stateDir, feed, uploads, bridgeDeps };
    }
    if (removingProfiles.has(name)) return null;
    const dir = opts.profiles?.stateDirOf(name) ?? null;
    if (!dir) return null;
    let pending = profileRuntimes.get(name);
    if (!pending) {
      pending = (async () => {
        const pUploads = await Uploads.open(dir);
        if (
          closed || removingProfiles.has(name) ||
          opts.profiles?.stateDirOf(name) !== dir
        ) {
          pUploads.close();
          throw new Error("profile removed");
        }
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
    try {
      const rt = await pending;
      if (removingProfiles.has(name)) return null;
      return rt;
    } catch {
      return null;
    }
  };

  const mcpRuntime = async (profile: string): Promise<ProfileRuntime> => {
    const rt = await runtimeFor(profile);
    if (!rt) throw new Error(`Profile "${profile}" is not available`);
    return rt;
  };
  const readMcpFile = async (
    profile: string,
    path: string,
    signal: AbortSignal,
  ) => {
    const { stateDir } = await mcpRuntime(profile);
    return await readMedia(stateDir, path, undefined, signal);
  };
  const mcpFiles: Pick<McpFiles, "send"> = {
    async send(profile, name, bytes, send) {
      const { uploads } = await mcpRuntime(profile);
      const url = new URL("http://localhost/api/upload");
      url.searchParams.set("name", name);
      const stored = await uploads.receive(
        new Request(url, { method: "POST", body: bytes }),
        url,
      );
      if (!stored.ok) {
        throw new Error(
          `The daemon did not store the file (${stored.status}): ${await stored
            .text()}`,
        );
      }
      const { path } = await stored.json() as { path: string };
      uploads.claim(path);
      try {
        const reply = await send(path);
        await uploads.discard(path);
        return reply;
      } catch (error) {
        const neverSent = error instanceof Deno.errors.NotFound ||
          error instanceof Deno.errors.ConnectionRefused;
        if (neverSent) await uploads.discard(path);
        throw error;
      }
    },
  };

  async function handle(
    req: Request,
    remoteAddress?: string,
    expectedHost?: string,
  ): Promise<Response> {
    if (closed) return status(503);
    const url = new URL(req.url);
    // The companion Tailscale HTTPS listener; its connections close with it.
    // Only that listener passes `expectedHost`. The request URL does not
    // decide: an absolute-form request line lets a client pick its scheme.
    const viaHttps = expectedHost !== undefined;
    const scheme = viaHttps ? "https" : "http";
    if (url.protocol !== `${scheme}:`) return status(421);
    const allowedHost = viaHttps
      ? canonicalHost(expectedHost, scheme)
      : ownHost;
    const host = req.headers.get("host") ?? url.host;
    const own = allowedHost !== null &&
      canonicalHost(host, scheme) === allowedHost;
    // A tunnel ends TLS and hands the plain listener the public Host. The
    // scheme comes from the setting, never from the request or its headers.
    const viaPublic = !own && !viaHttps && publicOrigin !== null &&
      canonicalHost(host, "https") === publicOrigin.host;
    if (!own && !viaPublic) return status(421);
    // A proxied request that names this listener itself is a tunnel that
    // rewrote Host. Served, it would sign in as a local request: no Secure
    // cookie, no public Origin rule. The headers only ever refuse a request.
    if (
      own && !viaHttps && publicOriginSet &&
      FORWARDING_HEADERS.some((name) => req.headers.has(name))
    ) {
      if (!rewrittenHostLogged) {
        rewrittenHostLogged = true;
        log(
          "[web] ENIL_WEB_PUBLIC_ORIGIN: refused a proxied request for " +
            "ENIL_WEB_ADDR; the tunnel must pass the public Host unchanged",
        );
      }
      return status(421);
    }
    const pageOrigin = viaPublic ? publicOrigin?.origin : undefined;
    const secure = viaHttps || viaPublic;
    const path = url.pathname;
    const get = req.method === "GET";
    if (!get && !originAllowed(req, pageOrigin)) return status(403);

    if (get && path === "/") {
      const given = url.searchParams.get("key");
      if (given === null) {
        const preloadBootstrap = auth.signedIn(req) &&
          !url.searchParams.has("profile");
        const page = await serveAsset(
          assets,
          "/index.html",
          req,
          200,
          false,
          preloadBootstrap,
        );
        if (viaPublic && publicHsts) {
          page.headers.set("Strict-Transport-Security", "max-age=31536000");
        }
        return page;
      }
      if (crossSite(req)) return status(403, "open the sign-in link directly");
      const result = auth.signin(given, "link");
      if (result === "blocked") {
        return serveAsset(assets, "/index.html", req, 429);
      }
      return result === "ok"
        ? signedInRedirect(auth, secure)
        : status(401, "wrong key");
    }
    if (get) {
      const versioned = VERSIONED_ASSET_RE.exec(path);
      if (versioned) {
        if (versioned[1] !== assetsVersion) return status(404);
        return serveAsset(assets, versioned[2], req, 200, true);
      }
      if (ASSET_RE.test(path)) return serveAsset(assets, path, req);
    }
    if (get && path === "/api/session") {
      const result = await access(req, viaPublic, remoteAddress);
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
    const mcp = path === "/mcp" ? opts.mcp : undefined;
    if (!path.startsWith("/api/") && !profileRoute && !mcp) return status(404);
    const allowed = await access(req, viaPublic, remoteAddress);
    if (allowed === "unknown") return status(503);
    if (allowed === "out") return status(401);
    if (closed) return status(503);
    if (mcp) {
      const refused = mcpRefusal(req, mcp);
      if (refused) return refused;
      const carriesFile =
        Number(req.headers.get("content-length")) > MAX_MCP_BODY;
      if (
        mcpPending >= MAX_MCP_PENDING ||
        (carriesFile && mcpFilePending >= MAX_MCP_FILE_PENDING)
      ) return status(503);
      mcpPending++;
      if (carriesFile) mcpFilePending++;
      const replied = Promise.withResolvers<void>();
      let slot: Promise<void> | undefined;
      const files: McpFiles = {
        send: mcpFiles.send,
        async read(profile, path) {
          slot ??= new Promise<void>((enter, refuse) => {
            withMcpReadSlot(() => {
              enter();
              return replied.promise;
            }, req.signal).catch(refuse);
          });
          await slot;
          return await readMcpFile(profile, path, req.signal);
        },
      };
      try {
        const body = await signinBody(
          req,
          carriesFile
            ? MCP_FILE_BODY_TIMEOUT_MS
            : opts.signinTimeoutMs ?? SIGNIN_BODY_TIMEOUT_MS,
          signinReaders,
          carriesFile ? MAX_MCP_FILE_BODY : MAX_MCP_BODY,
        );
        if (closed) return status(503);
        if (body.error) return status(body.error);
        return await mcpReply(body.value, mcp, files);
      } finally {
        replied.resolve();
        mcpPending--;
        if (carriesFile) mcpFilePending--;
      }
    }
    if (req.method === "POST" && path === "/api/signout") {
      const body = await signinBody(
        req,
        opts.signinTimeoutMs ?? SIGNIN_BODY_TIMEOUT_MS,
        signinReaders,
      );
      if (closed) return status(503);
      if (body.error) return status(body.error);
      const pushId = cookieValue(req, PUSH_COOKIE);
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
    if (get && path === "/api/agent") {
      if (!sameOriginFetch(req, pageOrigin)) return status(403);
      return json({ agent });
    }
    if (get && path === "/api/profiles") {
      if (!sameOriginFetch(req, pageOrigin)) return status(403);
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
        return status(profileErrorStatus(msg), msg);
      }
    }
    const deleteProfile = req.method === "DELETE"
      ? PROFILE_DELETE_RE.exec(path)
      : null;
    if (deleteProfile) {
      if (!opts.profiles) return status(404);
      const name = deleteProfile[1];
      removingProfiles.add(name);
      try {
        if (name !== "default") disposeProfileRuntime(name);
        await opts.profiles.remove(name, url.searchParams.get("purge") === "1");
        return status(204);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "cannot remove profile";
        return status(profileErrorStatus(msg), msg);
      } finally {
        removingProfiles.delete(name);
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
        return status(profileErrorStatus(msg), msg);
      }
    }
    if (get && path === "/api/push/key") {
      if (!sameOriginFetch(req, pageOrigin)) return status(403);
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
        if (res.removed && cookieValue(req, PUSH_COOKIE)) {
          response.headers.append("Set-Cookie", clearPushSubCookie(secure));
        }
        return response;
      }
      if (path === "/api/push/rotate") {
        const res = await push.rotate(
          body.value,
          cookieValue(req, PUSH_COOKIE),
        );
        if (!res.ok) {
          if (res.status >= 500) {
            opts.onLog?.("warn", "web-push", "push rotate failed", {
              status: res.status,
            });
          }
          return status(res.status, res.error);
        }
        const response = json({ ok: true });
        response.headers.append("Set-Cookie", pushSubCookie(res.id, secure));
        return response;
      }
      const res = await push.sendTest(body.value);
      if (res.ok) return json({ ok: true });
      opts.onLog?.("warn", "web-push", "push test failed", {
        reason: res.error === "not subscribed" ||
            res.error === "subscription expired"
          ? res.error
          : "push_failed",
      });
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
      if (!opts.notices || !sameOriginFetch(req, pageOrigin)) {
        return status(opts.notices ? 403 : 404);
      }
      if (connections.size >= MAX_BRIDGES) return status(503);
      return noticesResponse(
        req,
        opts.notices,
        connections,
        viaHttps ? httpsConnections : undefined,
      );
    }
    const targetProfile = profileRoute ? profileRoute[1] : "default";
    const apiPath = profileRoute ? profileRoute[2] : path;
    const rt = await runtimeFor(targetProfile);
    if (!rt) return status(404);
    if (get && apiPath === "/api/bootstrap") {
      if (!sameOriginFetch(req, pageOrigin)) return status(403);
      const stateText = await rt.feed.snapshot();
      return compressedJson(req, stateText ? `{"state":${stateText}}` : "{}");
    }
    if (get && apiPath === "/api/history") {
      if (!sameOriginFetch(req, pageOrigin)) return status(403);
      if (historyPending >= MAX_HISTORY_PENDING) return status(503);
      historyPending++;
      try {
        const chat = url.searchParams.get("chat") ?? "";
        const rawCount = url.searchParams.get("count");
        const count = rawCount === null ? 50 : Number(rawCount);
        const res = await queryHistory(
          rt.bridgeDeps,
          chat,
          count,
          req.signal,
        );
        if (!res.ok) {
          if (res.status >= 500) {
            emitProfileLog(
              rt,
              targetProfile,
              "warn",
              "web",
              "history query failed",
              { status: res.status },
            );
          }
          return status(res.status, res.error);
        }
        return compressedJson(
          req,
          JSON.stringify({ ok: true, data: res.data }),
        );
      } finally {
        historyPending--;
      }
    }
    if (get && apiPath === "/api/ws") {
      if (!originAllowed(req, pageOrigin)) return status(403);
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return status(400);
      }
      if (connections.size >= MAX_BRIDGES) return status(503);
      const pushId = cookieValue(req, PUSH_COOKIE);
      const connId = Symbol("ws");
      const extraConnections: Array<Set<() => void>> = [];
      if (viaHttps) extraConnections.push(httpsConnections);
      if (targetProfile !== "default") {
        extraConnections.push(profileConnSet(targetProfile));
      }
      const deps: BridgeDeps = {
        ...rt.bridgeDeps,
        ...(extraConnections.length ? { extraConnections } : {}),
        onFocus: (chat: string, endpoint: string) => {
          const subId = push.idForEndpoint(endpoint) || pushId;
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
    // them privately for up to a week instead of fetching them again on a
    // phone.
    if (get && apiPath === "/api/file") {
      if (!sameOriginFetch(req, pageOrigin)) return status(403);
      return serveFile(
        rt.stateDir,
        url,
        undefined,
        undefined,
        req,
        viaHttps ? httpsConnections : undefined,
      );
    }
    if (get && apiPath === "/api/open") {
      if (!sameOriginFetch(req, pageOrigin)) {
        return status(403);
      }
      if (openPending >= MAX_OPEN_PENDING) return status(503);
      openPending++;
      try {
        const chat = url.searchParams.get("chat") ?? "";
        const messageId = url.searchParams.get("messageId") ?? "";
        const res = await queryDownload(
          rt.bridgeDeps,
          chat,
          messageId,
          req.signal,
        );
        if (closed) return status(503);
        if (!res.ok) {
          if (res.status >= 500) {
            emitProfileLog(
              rt,
              targetProfile,
              "warn",
              "web-media",
              "media open failed",
              { status: res.status },
            );
          }
          return status(res.status, res.error);
        }
        const fileUrl = new URL("/api/file", url);
        fileUrl.searchParams.set("path", res.path);
        const askedName = url.searchParams.get("name");
        if (askedName) fileUrl.searchParams.set("name", askedName);
        if (url.searchParams.get("download") === "1") {
          fileUrl.searchParams.set("download", "1");
        } else {
          fileUrl.searchParams.set("open", "1");
        }
        return serveFile(
          rt.stateDir,
          fileUrl,
          undefined,
          undefined,
          req,
          viaHttps ? httpsConnections : undefined,
        );
      } finally {
        openPending--;
      }
    }
    if (req.method === "DELETE" && apiPath === "/api/upload") {
      return await rt.uploads.release(url);
    }
    if (req.method === "POST" && apiPath === "/api/upload") {
      const response = await rt.uploads.receive(req, url);
      if (response.status >= 400) {
        emitProfileLog(
          rt,
          targetProfile,
          response.status >= 500 ? "error" : "warn",
          "web-upload",
          "upload staging failed",
          { status: response.status },
        );
      }
      return response;
    }
    if (
      apiPath === "/api/logs" ||
      apiPath === "/api/logs/config" ||
      apiPath === "/api/logs/export"
    ) {
      if (logsPending >= MAX_LOGS_PENDING) return status(503);
      logsPending++;
      try {
        if (apiPath === "/api/logs") {
          if (get) {
            if (!sameOriginFetch(req, pageOrigin)) return status(403);
            const sinceRaw = url.searchParams.get("sinceSeq");
            const limitRaw = url.searchParams.get("limit");
            const res = await queryLogs(
              rt.bridgeDeps,
              {
                level: url.searchParams.get("level") ?? undefined,
                source: url.searchParams.get("source") ?? undefined,
                scope: url.searchParams.get("scope") ?? undefined,
                query: url.searchParams.get("q") ?? undefined,
                sinceSeq: sinceRaw !== null ? Number(sinceRaw) : undefined,
                limit: limitRaw !== null ? Number(limitRaw) : undefined,
              },
              req.signal,
            );
            if (!res.ok) return status(res.status, res.error);
            return json({ ok: true, data: res.data });
          }
          if (req.method === "POST") {
            const body = await signinBody(
              req,
              opts.signinTimeoutMs ?? SIGNIN_BODY_TIMEOUT_MS,
              signinReaders,
              MAX_LOG_INGEST_BODY,
            );
            if (closed) return status(503);
            if (body.error) return status(body.error);
            const value = body.value && typeof body.value === "object"
              ? body.value as Record<string, unknown>
              : null;
            if (!value || !Array.isArray(value.entries)) {
              return status(400, "invalid log batch");
            }
            const res = await ingestLogs(
              rt.bridgeDeps,
              value.entries,
              req.signal,
            );
            if (!res.ok) return status(res.status, res.error);
            return json({ ok: true, data: res.data });
          }
        }
        if (apiPath === "/api/logs/config") {
          if (get) {
            if (!sameOriginFetch(req, pageOrigin)) return status(403);
            const res = await queryLogsConfig(rt.bridgeDeps, {}, req.signal);
            if (!res.ok) return status(res.status, res.error);
            return json({ ok: true, data: res.data });
          }
          if (req.method === "POST") {
            const body = await signinBody(
              req,
              opts.signinTimeoutMs ?? SIGNIN_BODY_TIMEOUT_MS,
              signinReaders,
            );
            if (closed) return status(503);
            if (body.error) return status(body.error);
            const value = body.value && typeof body.value === "object"
              ? body.value as Record<string, unknown>
              : {};
            if (
              "level" in value && value.level !== undefined &&
              typeof value.level !== "string"
            ) {
              return status(400, "invalid log level");
            }
            let ttlMs: number | undefined;
            if ("ttlMs" in value && value.ttlMs !== undefined) {
              if (
                typeof value.ttlMs !== "number" ||
                !Number.isSafeInteger(value.ttlMs) ||
                value.ttlMs <= 0 ||
                value.ttlMs > 86_400_000
              ) {
                return status(400, "invalid ttlMs");
              }
              ttlMs = value.ttlMs;
            }
            const res = await queryLogsConfig(
              rt.bridgeDeps,
              {
                ...(typeof value.level === "string"
                  ? { level: value.level }
                  : {}),
                ...(ttlMs !== undefined ? { ttlMs } : {}),
                ...(value.reset === true ? { reset: true } : {}),
              },
              req.signal,
            );
            if (!res.ok) return status(res.status, res.error);
            return json({ ok: true, data: res.data });
          }
        }
        if (get && apiPath === "/api/logs/export") {
          if (!sameOriginFetch(req, pageOrigin)) return status(403);
          const limitRaw = url.searchParams.get("limit");
          const res = await queryLogs(
            rt.bridgeDeps,
            {
              level: url.searchParams.get("level") ?? undefined,
              source: url.searchParams.get("source") ?? undefined,
              scope: url.searchParams.get("scope") ?? undefined,
              query: url.searchParams.get("q") ?? undefined,
              limit: limitRaw !== null ? Number(limitRaw) : 500,
            },
            req.signal,
          );
          if (!res.ok) return status(res.status, res.error);
          const data = res.data && typeof res.data === "object"
            ? res.data as Record<string, unknown>
            : {};
          const entries = Array.isArray(data.entries) ? data.entries : [];
          const payload = JSON.stringify(
            {
              format: "enil-debug-v1",
              exportedAt: new Date().toISOString(),
              profile: targetProfile,
              ...data,
              count: entries.length,
            },
            null,
            2,
          );
          const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(
            0,
            19,
          );
          return new Response(payload, {
            status: 200,
            headers: securityHeaders({
              "Content-Type": "application/json; charset=utf-8",
              "Content-Disposition":
                `attachment; filename="enil-debug-${targetProfile}-${stamp}.json"`,
            }),
          });
        }
      } finally {
        logsPending--;
      }
    }
    return status(404);
  }

  let closed = false;
  return {
    handle,
    key: auth.key,
    setPushSubject(subjectOrDomain: string) {
      // A public origin, when set, stays the subject over the tailnet name.
      if (!publicOrigin) push.setSubject(subjectOrDomain);
    },
    closeHttpsConnections() {
      for (const close of [...httpsConnections]) close();
    },
    async removeProfile(name: string) {
      if (name === "default") return;
      removingProfiles.add(name);
      try {
        disposeProfileRuntime(name);
        await push.removeProfile(name);
      } finally {
        removingProfiles.delete(name);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      serverAbort.abort();
      push.close();
      for (const close of [...connections]) close();
      httpsConnections.clear();
      profileConnections.clear();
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
  const web = await createWeb({ prewarm: true, ...opts });
  opts.onReady?.(web);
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
            const errorClass = e instanceof Error ? e.name : "Error";
            console.error(`[web] ${errorClass}`);
            opts.onLog?.("error", "web", "request handler error", {
              errorClass,
            });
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
    publicOrigin: Deno.env.get("ENIL_WEB_PUBLIC_ORIGIN"),
    accessTeam: Deno.env.get("ENIL_WEB_ACCESS_TEAM"),
    accessAud: Deno.env.get("ENIL_WEB_ACCESS_AUD"),
    https: httpsCfg.enabled,
    httpsPort: httpsCfg.port,
    stateDir,
    unbundled: Deno.args.includes("--unbundled"),
  });
}
