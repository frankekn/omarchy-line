/**
 * Remote thin proxy: turns a client machine into a pure client of a remote
 * enil Host Daemon (e.g. a Mac mini over Tailscale) while preserving the exact
 * local panel contract:
 *
 *   ~/.local/state/enil/state.json   mirrored atomically from remote /api/ws
 *   ~/.local/state/enil/events.json  mirrored atomically from remote /api/ws
 *   ~/.local/state/enil/sock         local Unix socket multiplexing commands
 *   ~/.local/state/enil/media/remote on-demand local cache of /api/file
 *
 * Panel.qml, DaemonSupervisor.qml, enil-ctl and enil-mcp work unmodified
 * without hosting a second LINE session on the client machine. Local-only
 * capabilities (Wayland clipboard staging, external HTTPS image previews,
 * local file uploads) run locally and stream uploads to /api/upload.
 */
import { TextLineStream } from "@std/streams/text-line-stream";
import type { Client } from "@evex/linejs";
import { createClipboardStages } from "./clipboard.ts";
import { ImageCache } from "./imagecache.ts";
import { errorLine } from "./modules/text.ts";
import {
  DEFAULT_PROFILE,
  parseProfileName,
  profileStateDir,
} from "./profiles.ts";

type Json = Record<string, unknown>;

const STATE_DELTA_PROTOCOL = "enil-state-delta-v1";
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_PENDING_UPSTREAM = 256;
const MAX_EVENTS_RING = 200;
const MAX_BG_DOWNLOADS = 6;
const STATE_REWRITE_DEBOUNCE_MS = 200;
const EVENTS_WRITE_DEBOUNCE_MS = 150;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 15_000;
const REMOTE_MEDIA_MAX_AGE_MS = 14 * 24 * 3600 * 1000;
const REMOTE_MEDIA_MAX_BYTES = 200 * 1024 * 1024;
const SWEEP_INTERVAL_MS = 3600 * 1000;
const MEDIA_FETCH_TIMEOUT_MS = 20_000;
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export interface RemoteProxyOptions {
  /** Base URL of the remote Host Daemon web gateway, e.g. http://100.x.y.z:3440. */
  remoteUrl: string;
  /** Optional ENIL_WEB_KEY when not using Tailscale owner auto-auth. */
  remoteKey?: string;
  /** Profile name to mirror (defaults to "default"). */
  profile?: string;
  /** Local state directory where state.json, events.json, sock, and media live. */
  stateDir: string;
  sockPath?: string;
  statePath?: string;
  eventsPath?: string;
  log?: (line: string) => void;
  /** Override media sweep interval (0 disables periodic sweep in tests). */
  sweepIntervalMs?: number;
  /** Override per-file remote media fetch timeout in ms (defaults to 20s). */
  mediaFetchTimeoutMs?: number;
}

export interface RemoteProxyHandle {
  close(): Promise<void>;
  waitConnected(timeoutMs?: number): Promise<boolean>;
}

function asObject(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Json
    : null;
}

function isChatMid(id: string): boolean {
  return /^[ucr][0-9a-f]{32}$/.test(id);
}

export const REMOTE_CONFIG_FILE = "remote.json";

export interface RemoteConfig {
  url: string;
  key: string;
  profile: string;
}

/**
 * Read optional `<stateDir>/remote.json` written by the QML panel UI.
 * Returns null when absent, empty, or invalid so local daemon startup never
 * crash-loops on a malformed edit.
 */
export async function readRemoteConfig(
  stateDir: string,
  log: (line: string) => void = (line) => console.error(line),
): Promise<RemoteConfig | null> {
  const path = `${stateDir}/${REMOTE_CONFIG_FILE}`;
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    log(`[proxy] failed to read ${REMOTE_CONFIG_FILE}: ${errorLine(e)}`);
    return null;
  }
  let parsed: Json | null = null;
  try {
    parsed = asObject(JSON.parse(text));
  } catch (e) {
    log(`[proxy] ignoring invalid ${REMOTE_CONFIG_FILE}: ${errorLine(e)}`);
    return null;
  }
  const url = typeof parsed?.url === "string" ? parsed.url.trim() : "";
  if (!url) return null;
  const key = typeof parsed?.key === "string" ? parsed.key.trim() : "";
  const rawProfile = typeof parsed?.profile === "string"
    ? parsed.profile.trim().toLowerCase()
    : "";
  try {
    const target = parseRemoteTarget(url, rawProfile || DEFAULT_PROFILE);
    return { url, key, profile: target.profile };
  } catch (e) {
    log(`[proxy] ignoring unusable remote.json url: ${errorLine(e)}`);
    return null;
  }
}

export async function resolveRemoteStartup(opts: {
  envUrl: string;
  envKey: string;
  profile: string;
  stateDir: string;
  log?: (line: string) => void;
}): Promise<RemoteConfig | null> {
  const envUrl = opts.envUrl.trim();
  const envKey = opts.envKey.trim();
  if (envUrl) {
    const target = parseRemoteTarget(envUrl, opts.profile);
    return { url: envUrl, key: envKey, profile: target.profile };
  }
  if (opts.profile !== DEFAULT_PROFILE) return null;
  const fileRemote = await readRemoteConfig(opts.stateDir, opts.log);
  if (!fileRemote) return null;
  return {
    url: fileRemote.url,
    key: envKey || fileRemote.key,
    profile: fileRemote.profile || opts.profile,
  };
}

/** Validate and normalize the remote gateway base URL. */
export function parseRemoteTarget(
  remoteUrl: string,
  profile = DEFAULT_PROFILE,
): {
  origin: string;
  profile: string;
  wsUrl: string;
  fileUrl: string;
  uploadUrl: string;
  signinUrl: string;
  profilesUrl: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(remoteUrl.trim());
  } catch {
    throw new Error(`Invalid ENIL_REMOTE_URL: ${remoteUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("ENIL_REMOTE_URL must use http:// or https://");
  }
  if (!parsed.host) {
    throw new Error("ENIL_REMOTE_URL must include a host");
  }
  const explicit = parseProfileName(profile);
  const rawQueryProfile = parsed.searchParams.get("profile");
  let queryProfile: string | null = null;
  if (rawQueryProfile !== null && rawQueryProfile.trim() !== "") {
    const cleaned = rawQueryProfile.trim().toLowerCase();
    if (!PROFILE_NAME_RE.test(cleaned)) {
      throw new Error(`Invalid profile in ENIL_REMOTE_URL: ${rawQueryProfile}`);
    }
    queryProfile = cleaned;
  }
  const cleanProfile = explicit !== DEFAULT_PROFILE
    ? explicit
    : (queryProfile ?? DEFAULT_PROFILE);
  const prefix = cleanProfile === DEFAULT_PROFILE ? "" : `/p/${cleanProfile}`;
  const wsProto = parsed.protocol === "https:" ? "wss:" : "ws:";
  return {
    origin: parsed.origin,
    profile: cleanProfile,
    wsUrl: `${wsProto}//${parsed.host}${prefix}/api/ws`,
    fileUrl: `${parsed.origin}${prefix}/api/file`,
    uploadUrl: `${parsed.origin}${prefix}/api/upload`,
    signinUrl: `${parsed.origin}/api/signin`,
    profilesUrl: `${parsed.origin}/api/profiles`,
  };
}

/**
 * Rebuild full state snapshots from `enil-state-delta-v1` bridge frames.
 * Mirrors daemon/web/public/js/state-wire.js with strict TypeScript types.
 */
export function makeStateDecoder(): (
  frame: Json,
) => { frame?: Json; resync?: boolean } {
  let generation = "";
  let version = 0;
  let state: Json | null = null;

  const rowsById = (rows: unknown): Set<string> | null => {
    if (!Array.isArray(rows)) return null;
    const ids = new Set<string>();
    for (const item of rows) {
      const row = asObject(item);
      if (!row || typeof row.mid !== "string" || !row.mid) return null;
      if (ids.has(row.mid)) return null;
      ids.add(row.mid);
    }
    return ids;
  };

  return (frame: Json) => {
    if (frame.web === "state") {
      if (frame.generation === undefined && frame.version === undefined) {
        generation = "";
        version = 0;
        state = null;
        return { frame };
      }
      if (
        typeof frame.generation !== "string" || !frame.generation ||
        typeof frame.version !== "number" ||
        !Number.isSafeInteger(frame.version) || frame.version < 1
      ) return { resync: true };
      if (generation && generation !== frame.generation) {
        return { resync: true };
      }
      if (generation && frame.version <= version) return {};
      generation = frame.generation;
      version = frame.version;
      state = asObject(frame.state);
      return { frame };
    }
    if (frame.web !== "state-delta") return { frame };
    if (
      !generation || frame.generation !== generation ||
      typeof frame.version !== "number" ||
      !Number.isSafeInteger(frame.version) || frame.version < 1
    ) return { resync: true };
    if (frame.version <= version) return {};
    if (frame.base !== version || frame.version !== version + 1) {
      return { resync: true };
    }
    const before = asObject(state);
    const metadata = asObject(frame.state);
    const ids = rowsById(before?.chats);
    if (
      !before || !metadata || !ids || Object.hasOwn(metadata, "chats") ||
      !Array.isArray(frame.remove) || !Array.isArray(frame.put) ||
      !before.bootId || before.bootId !== metadata.bootId ||
      !asObject(before.me)?.mid ||
      asObject(before.me)?.mid !== asObject(metadata.me)?.mid
    ) return { resync: true };

    const removed = new Set<string>();
    const changed = new Set<string>();
    for (const id of frame.remove) {
      if (typeof id !== "string" || !ids.has(id) || removed.has(id)) {
        return { resync: true };
      }
      removed.add(id);
    }
    let previousIndex = -1;
    const puts: Array<{ index: number; chat: Json }> = [];
    for (const rawEntry of frame.put) {
      const entry = asObject(rawEntry);
      const row = asObject(entry?.chat);
      const id = row?.mid;
      const index = entry?.index;
      if (
        typeof index !== "number" || !Number.isSafeInteger(index) ||
        index <= previousIndex || typeof id !== "string" || !id ||
        removed.has(id) || changed.has(id) || !row
      ) return { resync: true };
      previousIndex = index;
      changed.add(id);
      puts.push({ index, chat: row });
    }
    const beforeChats = before.chats as Json[];
    const chats = beforeChats.filter((row) => {
      const mid = String(row.mid);
      return !removed.has(mid) && !changed.has(mid);
    });
    for (const { index, chat } of puts) {
      if (index > chats.length) return { resync: true };
      chats.splice(index, 0, chat);
    }
    state = { ...metadata, chats };
    version = frame.version;
    return { frame: { web: "state", state } };
  };
}

let writeSeq = 0;

async function writeJsonAtomic(path: string, data: unknown): Promise<void> {
  const tmp = `${path}.tmp.${Deno.pid}.${++writeSeq}`;
  const text = JSON.stringify(data);
  try {
    await Deno.writeTextFile(tmp, text, { mode: 0o600 });
    await Deno.rename(tmp, path);
  } catch (e) {
    await Deno.remove(tmp).catch(() => {});
    throw e;
  }
}

function safeExtension(remotePath: string): string {
  const base = remotePath.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  const ext = base.slice(dot);
  return /^\.[A-Za-z0-9]{1,8}$/.test(ext) ? ext.toLowerCase() : "";
}

async function sha256Hex(input: string, bytes = 12): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)),
  );
  return Array.from(
    digest.slice(0, bytes),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

function parseSessionCookie(setCookie: string | null): string | null {
  if (!setCookie) return null;
  const first = setCookie.split(";")[0]?.trim() ?? "";
  return first.startsWith("enil_web=") && first.length > "enil_web=".length
    ? first
    : null;
}

class RemoteAuth {
  #cookie: string | null = null;
  #signingIn: Promise<string | null> | null = null;
  constructor(
    private readonly signinUrl: string,
    private readonly key: string,
  ) {}

  get hasKey(): boolean {
    return this.key.length > 0;
  }

  invalidate(): void {
    this.#cookie = null;
  }

  async cookieHeader(): Promise<string | null> {
    if (!this.hasKey) return null;
    if (this.#cookie) return this.#cookie;
    if (!this.#signingIn) {
      this.#signingIn = this.#signin().finally(() => {
        this.#signingIn = null;
      });
    }
    return await this.#signingIn;
  }

  async #signin(): Promise<string | null> {
    const res = await fetch(this.signinUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: this.key }),
    });
    await res.body?.cancel();
    if (!res.ok) return null;
    const cookie = parseSessionCookie(res.headers.get("set-cookie"));
    this.#cookie = cookie;
    return cookie;
  }

  async fetchAuthed(
    url: string,
    initFactory: () => RequestInit,
  ): Promise<Response> {
    const run = async (): Promise<Response> => {
      const init = initFactory();
      const headers = new Headers(init.headers);
      const cookie = await this.cookieHeader();
      if (cookie) headers.set("cookie", cookie);
      return await fetch(url, { ...init, headers });
    };
    let res = await run();
    if (res.status === 401 && this.hasKey) {
      await res.body?.cancel();
      this.invalidate();
      res = await run();
    }
    return res;
  }
}

class RemoteMediaCache {
  #known = new Map<string, string>();
  #inFlight = new Map<string, Promise<string | null>>();
  #bgQueue: Array<{ remotePath: string; cacheKey: string }> = [];
  #bgQueued = new Set<string>();
  #bgActive = 0;
  #controllers = new Set<AbortController>();
  #closed = false;

  constructor(
    private readonly dir: string,
    private readonly fileUrl: string,
    private readonly auth: RemoteAuth,
    private readonly onBackgroundHit: () => void,
    private readonly log: (line: string) => void,
    private readonly fetchTimeoutMs: number = MEDIA_FETCH_TIMEOUT_MS,
  ) {}

  close(): void {
    this.#closed = true;
    this.#bgQueue = [];
    this.#bgQueued.clear();
    for (const ctrl of [...this.#controllers]) ctrl.abort();
    this.#controllers.clear();
  }

  /** Synchronously return local path if already verified, else queue background fetch. */
  cachedOrQueue(remotePath: unknown): string {
    if (typeof remotePath !== "string" || !remotePath.startsWith("/")) {
      return "";
    }
    const existing = this.#known.get(remotePath);
    if (existing) return existing;
    if (!this.#closed && !this.#bgQueued.has(remotePath)) {
      this.#bgQueued.add(remotePath);
      this.#bgQueue.push({ remotePath, cacheKey: remotePath });
      this.#drainBg();
    }
    return "";
  }

  /** Download remote file on demand and wait until it is atomically on disk. */
  async fetchLocal(
    remotePath: unknown,
    cacheKey?: string,
  ): Promise<string | null> {
    if (typeof remotePath !== "string" || !remotePath.startsWith("/")) {
      return null;
    }
    const key = cacheKey ?? remotePath;
    const hit = this.#known.get(key);
    if (hit) {
      const stat = await Deno.stat(hit).catch(() => null);
      if (stat && stat.isFile && stat.size > 0) return hit;
      this.#known.delete(key);
    }
    let job = this.#inFlight.get(key);
    if (!job) {
      job = this.#download(remotePath, key).finally(() => {
        this.#inFlight.delete(key);
      });
      this.#inFlight.set(key, job);
    }
    return await job;
  }

  #drainBg(): void {
    while (!this.#closed && this.#bgActive < MAX_BG_DOWNLOADS) {
      const item = this.#bgQueue.shift();
      if (!item) return;
      this.#bgActive++;
      void this.fetchLocal(item.remotePath, item.cacheKey)
        .then((local) => {
          if (local && !this.#closed) this.onBackgroundHit();
        })
        .catch(() => {})
        .finally(() => {
          this.#bgActive--;
          this.#bgQueued.delete(item.cacheKey);
          this.#drainBg();
        });
    }
  }

  async #download(
    remotePath: string,
    cacheKey: string,
  ): Promise<string | null> {
    if (this.#closed) return null;
    const hex = await sha256Hex(cacheKey, 12);
    const localPath = `${this.dir}/${hex}${safeExtension(remotePath)}`;
    const existing = await Deno.stat(localPath).catch(() => null);
    if (existing && existing.isFile && existing.size > 0) {
      this.#known.set(cacheKey, localPath);
      return localPath;
    }
    const url = `${this.fileUrl}?path=${encodeURIComponent(remotePath)}`;
    const controller = new AbortController();
    this.#controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs);
    let res: Response;
    try {
      res = await this.auth.fetchAuthed(url, () => ({
        method: "GET",
        signal: controller.signal,
      }));
    } catch (e) {
      clearTimeout(timer);
      this.#controllers.delete(controller);
      if (!this.#closed) {
        this.log(`[proxy] media fetch failed: ${errorLine(e)}`);
      }
      return null;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      clearTimeout(timer);
      this.#controllers.delete(controller);
      return null;
    }
    const tmp = `${localPath}.tmp.${Deno.pid}.${++writeSeq}`;
    try {
      const file = await Deno.open(tmp, {
        write: true,
        createNew: true,
        mode: 0o600,
      });
      try {
        await res.body.pipeTo(file.writable, { signal: controller.signal });
      } catch (e) {
        try {
          file.close();
        } catch { /* already closed by pipeTo */ }
        throw e;
      }
      const stat = await Deno.stat(tmp).catch(() => null);
      if (!stat || stat.size === 0) {
        await Deno.remove(tmp).catch(() => {});
        return null;
      }
      await Deno.rename(tmp, localPath);
      this.#known.set(cacheKey, localPath);
      return localPath;
    } catch (e) {
      await Deno.remove(tmp).catch(() => {});
      if (!this.#closed) this.log(`[proxy] media save failed: ${errorLine(e)}`);
      return null;
    } finally {
      clearTimeout(timer);
      this.#controllers.delete(controller);
    }
  }

  async sweep(): Promise<void> {
    const entries: Array<{ path: string; size: number; mtime: number }> = [];
    let total = 0;
    const cutoff = Date.now() - REMOTE_MEDIA_MAX_AGE_MS;
    try {
      for await (const entry of Deno.readDir(this.dir)) {
        if (!entry.isFile) continue;
        const path = `${this.dir}/${entry.name}`;
        const stat = await Deno.stat(path).catch(() => null);
        if (!stat) continue;
        const mtime = stat.mtime?.getTime() ?? 0;
        if (entry.name.includes(".tmp.") && Date.now() - mtime > 300_000) {
          await Deno.remove(path).catch(() => {});
          continue;
        }
        if (mtime < cutoff) {
          await Deno.remove(path).catch(() => {});
          this.#forgetLocal(path);
          continue;
        }
        total += stat.size;
        entries.push({ path, size: stat.size, mtime });
      }
    } catch {
      return;
    }
    if (total <= REMOTE_MEDIA_MAX_BYTES) return;
    entries.sort((a, b) => a.mtime - b.mtime);
    for (const item of entries) {
      if (total <= REMOTE_MEDIA_MAX_BYTES) break;
      await Deno.remove(item.path).catch(() => {});
      this.#forgetLocal(item.path);
      total -= item.size;
    }
  }

  #forgetLocal(localPath: string): void {
    for (const [key, value] of this.#known) {
      if (value === localPath) this.#known.delete(key);
    }
  }
}

interface LocalClient {
  conn: Deno.UnixConn;
  closed: boolean;
  sendLine(line: string): void;
  close(): void;
}

interface PendingUpstream {
  client: LocalClient;
  localId: unknown;
  cmd: string;
}

/**
 * Start the local thin proxy that mirrors a remote enil Host Daemon into
 * `opts.stateDir`.
 */
export async function startRemoteProxy(
  opts: RemoteProxyOptions,
): Promise<RemoteProxyHandle> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const target = parseRemoteTarget(opts.remoteUrl, opts.profile);
  const profile = target.profile;
  const stateDir = opts.stateDir;
  const sockPath = opts.sockPath ?? `${stateDir}/sock`;
  const statePath = opts.statePath ?? `${stateDir}/state.json`;
  const eventsPath = opts.eventsPath ?? `${stateDir}/events.json`;
  const mediaDir = `${stateDir}/media`;
  const remoteMediaDir = `${mediaDir}/remote`;
  const imageDir = `${mediaDir}/public-images`;

  await Deno.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await Deno.mkdir(remoteMediaDir, { recursive: true, mode: 0o700 });
  await Deno.mkdir(imageDir, { recursive: true, mode: 0o700 });
  await Deno.chmod(stateDir, 0o700).catch(() => {});

  const auth = new RemoteAuth(target.signinUrl, (opts.remoteKey ?? "").trim());
  const imageCache = new ImageCache(imageDir);
  const clipboard = createClipboardStages({ errorLine, mediaDir });
  await clipboard.recoverClipboardStages().catch((e) =>
    log(`[proxy] clipboard recovery failed: ${errorLine(e)}`)
  );
  // Proxy session sentinel for clipboard stage bindings; retires on account change.
  let proxySessionGen = 1;
  const proxyOwner = {} as Client;
  let lastAccountMid = "";

  let closed = false;
  let upstreamWs: WebSocket | null = null;
  let upstreamConnected = false;
  let retryDelay = RETRY_BASE_MS;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let stateRewriteTimer: ReturnType<typeof setTimeout> | null = null;
  let eventsWriteTimer: ReturnType<typeof setTimeout> | null = null;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;

  let latestRawState: Json | null = null;
  let remoteChatBoot = "";
  let lastRemoteChatRevision = -1;
  let localChatRevision = 0;
  let eventsBoot = "";
  let eventsSeq = 0;
  let eventsSeen = false;
  let eventsRing: Json[] = [];

  let nextUpstreamId = 0;
  const pending = new Map<number, PendingUpstream>();
  const clients = new Set<LocalClient>();
  const connectedWaiters = new Set<(ok: boolean) => void>();

  const resolveConnected = (ok: boolean) => {
    for (const fn of [...connectedWaiters]) {
      connectedWaiters.delete(fn);
      fn(ok);
    }
  };

  let stateWriteChain: Promise<void> = Promise.resolve();
  const queueStateWrite = (fn: () => Promise<void>) => {
    stateWriteChain = stateWriteChain.then(fn).catch((e) => {
      if (!closed) log(`[proxy] state write failed: ${errorLine(e)}`);
    });
  };

  const advanceChatRevision = (
    boot: string,
    remoteRev: unknown,
    bumpLocal: boolean,
  ): number | null => {
    const rev = typeof remoteRev === "number" && Number.isFinite(remoteRev)
      ? remoteRev
      : null;
    if (boot !== remoteChatBoot) {
      remoteChatBoot = boot;
      lastRemoteChatRevision = -1;
      localChatRevision = 0;
    }
    if (rev !== null && rev > lastRemoteChatRevision) {
      lastRemoteChatRevision = rev;
      localChatRevision = Math.max(localChatRevision + 1, rev);
    } else if (bumpLocal && rev !== null) {
      localChatRevision++;
    }
    return rev !== null ? localChatRevision : null;
  };

  const scheduleStateRewrite = () => {
    if (closed || !latestRawState || stateRewriteTimer !== null) return;
    stateRewriteTimer = setTimeout(() => {
      stateRewriteTimer = null;
      if (!closed && latestRawState) {
        const snapshot = latestRawState;
        queueStateWrite(() => writeMirroredState(snapshot, true));
      }
    }, STATE_REWRITE_DEBOUNCE_MS);
  };

  const mediaCache = new RemoteMediaCache(
    remoteMediaDir,
    target.fileUrl,
    auth,
    scheduleStateRewrite,
    log,
    opts.mediaFetchTimeoutMs ?? MEDIA_FETCH_TIMEOUT_MS,
  );

  const scheduleEventsWrite = () => {
    if (closed || eventsWriteTimer !== null) return;
    eventsWriteTimer = setTimeout(() => {
      eventsWriteTimer = null;
      if (closed) return;
      void writeJsonAtomic(eventsPath, {
        bootId: eventsBoot,
        events: eventsRing,
      }).catch((e) => {
        if (!closed) log(`[proxy] events write failed: ${errorLine(e)}`);
      });
    }, EVENTS_WRITE_DEBOUNCE_MS);
  };

  const rewriteChatRow = (row: Json): Json => {
    const avatar = row.avatarPath;
    if (typeof avatar !== "string" || !avatar) return row;
    const local = mediaCache.cachedOrQueue(avatar);
    return local ? { ...row, avatarPath: local } : { ...row, avatarPath: "" };
  };

  // A message carries two host paths: its media and the sender's avatar. Each
  // is fetched into the local cache or dropped, so the panel never gets a path
  // that only exists on the host.
  const rewriteMessageRow = async (msg: Json): Promise<Json> => {
    const copy = { ...msg };
    for (const field of ["mediaPath", "fromAvatar"] as const) {
      const remote = msg[field];
      if (typeof remote !== "string" || !remote) continue;
      const local = await mediaCache.fetchLocal(remote);
      if (local) copy[field] = local;
      else delete copy[field];
    }
    return copy;
  };

  const rewriteMessageRows = async (rows: unknown[]): Promise<unknown[]> => {
    const out = new Array<unknown>(rows.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < rows.length) {
        const i = cursor++;
        const row = asObject(rows[i]);
        out[i] = row ? await rewriteMessageRow(row) : rows[i];
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(MAX_BG_DOWNLOADS, rows.length) }, worker),
    );
    return out;
  };

  const rewriteEvent = async (ev: Json): Promise<Json> => {
    let next = ev;
    const msg = asObject(ev.message);
    if (msg) {
      next = { ...next, message: await rewriteMessageRow(msg) };
    }
    if (Array.isArray(ev.messages)) {
      next = { ...next, messages: await rewriteMessageRows(ev.messages) };
    }
    return next;
  };

  const syncAccountFromState = (rawState: Json): void => {
    const me = asObject(rawState.me);
    const nextMid = typeof me?.mid === "string" ? me.mid : "";
    if (nextMid !== lastAccountMid) {
      lastAccountMid = nextMid;
      proxySessionGen++;
      clipboard.retireClipboardStages(proxyOwner, proxySessionGen - 1);
    }
  };

  const writeMirroredState = async (
    rawState: Json,
    bumpRevision = false,
  ): Promise<void> => {
    if (closed) return;
    const next: Json = { ...rawState };
    const me = asObject(rawState.me);
    syncAccountFromState(rawState);
    const boot = typeof rawState.bootId === "string" ? rawState.bootId : "";
    const stampedRev = advanceChatRevision(
      boot,
      rawState.chatsRevision,
      bumpRevision,
    );
    if (stampedRev !== null) next.chatsRevision = stampedRev;
    if (me && typeof me.avatarPath === "string" && me.avatarPath) {
      const local = mediaCache.cachedOrQueue(me.avatarPath);
      next.me = { ...me, avatarPath: local };
    }
    const login = asObject(rawState.login);
    if (login && typeof login.qrPng === "string" && login.qrPng) {
      const qrKey = `${login.qrPng}#${String(login.qrUrl ?? "")}`;
      const localQr = await mediaCache.fetchLocal(login.qrPng, qrKey);
      next.login = { ...login, qrPng: localQr ?? "" };
    }
    if (Array.isArray(rawState.chats)) {
      next.chats = rawState.chats.map((item) => {
        const row = asObject(item);
        return row ? rewriteChatRow(row) : item;
      });
    }
    await writeJsonAtomic(statePath, next);
  };

  const rewriteReplyData = async (
    cmd: string,
    data: unknown,
  ): Promise<unknown> => {
    if (cmd === "preview" || cmd === "download") {
      const obj = asObject(data);
      if (obj && typeof obj.path === "string" && obj.path) {
        const local = await mediaCache.fetchLocal(obj.path);
        if (!local) return null;
        return { ...obj, path: local };
      }
      return data;
    }
    if (cmd === "history" && Array.isArray(data)) {
      return await rewriteMessageRows(data);
    }
    if (cmd === "members" && Array.isArray(data)) {
      return data.map((item) => {
        const row = asObject(item);
        if (!row || typeof row.avatarPath !== "string" || !row.avatarPath) {
          return item;
        }
        return { ...row, avatarPath: mediaCache.cachedOrQueue(row.avatarPath) };
      });
    }
    if (
      cmd === "send" || cmd === "reply" || cmd === "sendFile" ||
      cmd === "sendSticker"
    ) {
      const row = asObject(data);
      if (row) return await rewriteMessageRow(row);
    }
    return data;
  };

  const broadcastToClients = (frame: Json) => {
    const line = JSON.stringify(frame);
    for (const client of clients) client.sendLine(line);
  };

  const failPendingUpstream = (error: string) => {
    for (const [id, item] of pending) {
      pending.delete(id);
      if (!item.client.closed) {
        item.client.sendLine(JSON.stringify({
          id: item.localId,
          ok: false,
          error,
        }));
      }
    }
  };

  const sendUpstream = (
    client: LocalClient,
    localId: unknown,
    cmd: string,
    payload: Json,
  ): void => {
    const ws = upstreamWs;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      client.sendLine(JSON.stringify({
        id: localId,
        ok: false,
        error: "遠端 daemon 尚未連線",
      }));
      return;
    }
    if (pending.size >= MAX_PENDING_UPSTREAM) {
      client.sendLine(JSON.stringify({
        id: localId,
        ok: false,
        error: "遠端佇列已滿，請稍後再試",
      }));
      return;
    }
    const upstreamId = ++nextUpstreamId;
    pending.set(upstreamId, { client, localId, cmd });
    try {
      ws.send(JSON.stringify({ ...payload, id: upstreamId }));
    } catch {
      pending.delete(upstreamId);
      client.sendLine(JSON.stringify({
        id: localId,
        ok: false,
        error: "遠端 daemon 連線中斷",
      }));
    }
  };

  /** Stream a local file up to remote /api/upload and return the remote upload path. */
  const uploadLocalFile = async (
    localPath: string,
    overrideName?: string,
  ): Promise<
    { ok: true; remotePath: string } | { ok: false; error: string }
  > => {
    if (!localPath) return { ok: false, error: "找不到要傳送的檔案" };
    const stat = await Deno.stat(localPath).catch(() => null);
    if (!stat || !stat.isFile) {
      return { ok: false, error: "找不到要傳送的檔案" };
    }
    if (stat.size === 0) {
      return { ok: false, error: "無法傳送空檔案" };
    }
    const rawName = overrideName || localPath.split(/[\\/]/).pop() || "file";
    const url = `${target.uploadUrl}?name=${encodeURIComponent(rawName)}`;

    const attempt = async (): Promise<Response> => {
      const file = await Deno.open(localPath, { read: true });
      const headers = new Headers({
        "content-type": "application/octet-stream",
        "content-length": String(stat.size),
      });
      const cookie = await auth.cookieHeader();
      if (cookie) headers.set("cookie", cookie);
      try {
        return await fetch(url, {
          method: "POST",
          headers,
          body: file.readable,
        });
      } catch (e) {
        try {
          file.close();
        } catch { /* closed by stream */ }
        throw e;
      }
    };

    try {
      let res = await attempt();
      if (res.status === 401 && auth.hasKey) {
        await res.body?.cancel();
        auth.invalidate();
        res = await attempt();
      }
      if (!res.ok) {
        const text = (await res.text().catch(() => "")).trim();
        return {
          ok: false,
          error: text || `遠端上傳失敗 (${res.status})`,
        };
      }
      const body = asObject(await res.json().catch(() => null));
      const remotePath = typeof body?.path === "string" ? body.path : "";
      if (!remotePath) return { ok: false, error: "遠端上傳回傳異常" };
      return { ok: true, remotePath };
    } catch (e) {
      log(`[proxy] upload failed: ${errorLine(e)}`);
      return { ok: false, error: "遠端上傳連線失敗" };
    }
  };

  /** Handle one local NDJSON command from QML / enil-ctl / enil-mcp. */
  const handleLocalCommand = async (
    client: LocalClient,
    req: Json,
  ): Promise<void> => {
    const localId = req.id;
    const cmd = typeof req.cmd === "string" ? req.cmd : "";
    const reply = (body: Json) => {
      if (!client.closed) {
        client.sendLine(JSON.stringify({ id: localId, ...body }));
      }
    };

    if (!cmd) {
      reply({ ok: false, error: "bad request" });
      return;
    }
    if (cmd === "ping") {
      reply({ ok: true });
      return;
    }
    if (cmd === "discardClipboardImage") {
      await clipboard.discardClipboardStage(mediaDir, String(req.stage ?? ""));
      reply({ ok: true });
      return;
    }
    if (cmd === "image") {
      try {
        const url = String(req.url ?? "");
        const path = await imageCache.get(url, req.invalidate === true);
        reply({ ok: true, data: { path } });
      } catch {
        reply({ ok: false, error: "圖片下載失敗" });
      }
      return;
    }
    if (
      cmd === "profilesList" || cmd === "profilesAdd" ||
      cmd === "profilesRemove" || cmd === "profilesStart" ||
      cmd === "profilesStop"
    ) {
      if (profile !== DEFAULT_PROFILE) {
        reply({ ok: false, error: "只有 default daemon 支援 profile 管理" });
        return;
      }
      try {
        if (cmd === "profilesList") {
          const res = await auth.fetchAuthed(
            target.profilesUrl,
            () => ({ method: "GET" }),
          );
          if (!res.ok) {
            await res.body?.cancel();
            reply({
              ok: false,
              error: `遠端取得帳號列表失敗 (${res.status})`,
            });
            return;
          }
          const data = asObject(await res.json().catch(() => null));
          reply({
            ok: true,
            data: {
              profiles: Array.isArray(data?.profiles) ? data.profiles : [],
            },
          });
          return;
        }
        const name = String(req.name ?? "").trim().toLowerCase();
        if (!PROFILE_NAME_RE.test(name)) {
          reply({ ok: false, error: "profile 名稱格式錯誤" });
          return;
        }
        if (cmd === "profilesAdd") {
          const res = await auth.fetchAuthed(target.profilesUrl, () => ({
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name }),
          }));
          if (!res.ok) {
            const text = (await res.text().catch(() => "")).trim();
            reply({
              ok: false,
              error: text || `遠端新增帳號失敗 (${res.status})`,
            });
            return;
          }
          const data = asObject(await res.json().catch(() => null));
          reply({ ok: true, data: { profile: data?.profile ?? null } });
          return;
        }
        if (cmd === "profilesRemove") {
          const purge = req.purge === true ? "?purge=1" : "";
          const res = await auth.fetchAuthed(
            `${target.profilesUrl}/${encodeURIComponent(name)}${purge}`,
            () => ({ method: "DELETE" }),
          );
          if (!res.ok) {
            const text = (await res.text().catch(() => "")).trim();
            reply({
              ok: false,
              error: text || `遠端移除帳號失敗 (${res.status})`,
            });
            return;
          }
          await res.body?.cancel();
          reply({ ok: true });
          return;
        }
        const action = cmd === "profilesStart" ? "start" : "stop";
        const res = await auth.fetchAuthed(
          `${target.profilesUrl}/${encodeURIComponent(name)}/${action}`,
          () => ({ method: "POST" }),
        );
        if (!res.ok) {
          const text = (await res.text().catch(() => "")).trim();
          reply({
            ok: false,
            error: text || `遠端${action}帳號失敗 (${res.status})`,
          });
          return;
        }
        await res.body?.cancel();
        reply({ ok: true });
      } catch (e) {
        log(`[proxy] ${cmd} failed: ${errorLine(e)}`);
        reply({ ok: false, error: "遠端 daemon 無法連線" });
      }
      return;
    }
    if (cmd === "probeClipboardImage") {
      const to = String(req.chat ?? "");
      if (!isChatMid(to)) {
        reply({ ok: false, error: "不支援的聊天室" });
        return;
      }
      const gen = proxySessionGen;
      const result = await clipboard.clipboardStage(
        mediaDir,
        crypto.randomUUID(),
        clipboard.wlPaste,
      );
      const stage = String(asObject(result.data)?.stage ?? "");
      if (result.ok === true && stage) {
        if (gen !== proxySessionGen) {
          await clipboard.discardClipboardStage(mediaDir, stage);
          reply({ ok: false, error: "尚未登入" });
          return;
        }
        clipboard.clipboardStageSessions.set(stage, {
          owner: proxyOwner,
          generation: gen,
          chat: to,
        });
        clipboard.expireClipboardStage(
          mediaDir,
          stage,
          clipboard.CLIPBOARD_STAGE_TTL_MS,
          setTimeout,
          async (_dir, expiredStage) =>
            await clipboard.discardBoundClipboardStage(expiredStage),
        );
      }
      reply(result);
      return;
    }
    if (cmd === "sendClipboardImage") {
      const to = String(req.chat ?? "");
      const stage = String(req.stage ?? "");
      if (!stage) {
        if (!isChatMid(to)) {
          reply({ ok: false, error: "不支援的聊天室" });
          return;
        }
      } else {
        const claim = clipboard.claimClipboardStageBinding(
          clipboard.clipboardStageSessions,
          stage,
          proxyOwner,
          proxySessionGen,
          to,
        );
        if (claim !== "claimed") {
          if (claim === "mismatch") {
            await clipboard.discardClipboardStage(mediaDir, stage);
          }
          reply({ ok: false, error: "剪貼簿暫存已失效" });
          return;
        }
      }
      try {
        const startGen = proxySessionGen;
        const startMid = lastAccountMid;
        if (!startMid) {
          reply({ ok: false, error: "尚未登入" });
          return;
        }
        const result = await clipboard.sendClipboardImageRequest(
          mediaDir,
          stage,
          crypto.randomUUID(),
          clipboard.wlPaste,
          async (stagedPath, filename) => {
            const uploaded = await uploadLocalFile(stagedPath, filename);
            if (!uploaded.ok) return { ok: false, error: uploaded.error };
            if (proxySessionGen !== startGen || lastAccountMid !== startMid) {
              return { ok: false, error: "帳號已變更，請重新傳送" };
            }
            return await sendUpstreamAndWait("sendFile", {
              cmd: "sendFile",
              chat: to,
              path: uploaded.remotePath,
              ...(req.requestId !== undefined
                ? { requestId: req.requestId }
                : {}),
              ...(req.replyTo !== undefined ? { replyTo: req.replyTo } : {}),
            });
          },
        );
        reply(result);
      } finally {
        if (stage) clipboard.clipboardStageSessions.delete(stage);
      }
      return;
    }
    if (cmd === "sendFile") {
      const startGen = proxySessionGen;
      const startMid = lastAccountMid;
      if (!startMid) {
        reply({ ok: false, error: "尚未登入" });
        return;
      }
      const uploaded = await uploadLocalFile(String(req.path ?? ""));
      if (!uploaded.ok) {
        reply({ ok: false, error: uploaded.error });
        return;
      }
      if (proxySessionGen !== startGen || lastAccountMid !== startMid) {
        reply({ ok: false, error: "帳號已變更，請重新傳送" });
        return;
      }
      sendUpstream(client, localId, "sendFile", {
        ...req,
        path: uploaded.remotePath,
      });
      return;
    }

    sendUpstream(client, localId, cmd, req);
  };

  /** Internal helper to send an upstream command and await its reply directly. */
  const sendUpstreamAndWait = (cmd: string, payload: Json): Promise<Json> => {
    return new Promise((resolve) => {
      const fakeClient: LocalClient = {
        conn: null as unknown as Deno.UnixConn,
        closed: false,
        sendLine(line: string) {
          try {
            const parsed = asObject(JSON.parse(line));
            if (parsed) {
              delete parsed.id;
              resolve(parsed);
              return;
            }
          } catch { /* fall through */ }
          resolve({ ok: false, error: "遠端回應格式錯誤" });
        },
        close() {},
      };
      sendUpstream(fakeClient, "internal", cmd, payload);
    });
  };

  const handleReplyFrame = async (
    item: PendingUpstream,
    frame: Json,
  ): Promise<void> => {
    if (item.client.closed) return;
    if (frame.ok === true && "data" in frame) {
      const rewritten = await rewriteReplyData(item.cmd, frame.data);
      if (item.client.closed) return;
      if (
        rewritten === null &&
        (item.cmd === "preview" || item.cmd === "download")
      ) {
        item.client.sendLine(JSON.stringify({
          id: item.localId,
          ok: false,
          error: "遠端媒體下載失敗",
        }));
        return;
      }
      item.client.sendLine(JSON.stringify({
        ...frame,
        id: item.localId,
        data: rewritten,
      }));
    } else {
      item.client.sendLine(JSON.stringify({
        ...frame,
        id: item.localId,
      }));
    }
  };

  const handleOrderedStreamFrame = async (frame: Json): Promise<void> => {
    if (frame.web === "events") {
      const payload = asObject(frame.events);
      if (!payload) return;
      const wasReconnect = eventsSeen;
      const boot = typeof payload.bootId === "string" ? payload.bootId : "";
      if (boot && boot !== eventsBoot) {
        eventsBoot = boot;
        eventsSeq = 0;
        eventsRing = [];
      }
      const list = Array.isArray(payload.events) ? payload.events : [];
      const caughtUp: Json[] = [];
      for (const rawEv of list) {
        const ev = asObject(rawEv);
        if (!ev) continue;
        const seq = Number(ev.seq);
        if (Number.isSafeInteger(seq) && seq > eventsSeq) {
          eventsSeq = seq;
          const rewritten = await rewriteEvent(ev);
          eventsRing.push(rewritten);
          if (wasReconnect) caughtUp.push(rewritten);
        }
      }
      const lastSeq = Number(payload.seq);
      if (Number.isSafeInteger(lastSeq) && lastSeq > eventsSeq) {
        eventsSeq = lastSeq;
      }
      if (eventsRing.length > MAX_EVENTS_RING) {
        eventsRing = eventsRing.slice(-MAX_EVENTS_RING);
      }
      eventsSeen = true;
      await writeJsonAtomic(eventsPath, {
        bootId: eventsBoot,
        events: eventsRing,
      }).catch((e) => {
        if (!closed) log(`[proxy] events write failed: ${errorLine(e)}`);
      });
      // Re-deliver events missed while upstream WS was disconnected to any
      // local panel/client that stayed connected to the local socket.
      for (const ev of caughtUp) {
        broadcastToClients({ boot: eventsBoot, event: ev });
      }
      return;
    }

    // Live push event from daemon.
    if (frame.event) {
      const ev = asObject(frame.event);
      if (!ev) return;
      const boot = typeof frame.boot === "string" ? frame.boot : eventsBoot;
      if (boot && boot !== eventsBoot) {
        eventsBoot = boot;
        eventsSeq = 0;
        eventsRing = [];
      }
      const rewrittenEv = await rewriteEvent(ev);
      const seq = Number(rewrittenEv.seq);
      if (Number.isSafeInteger(seq) && seq > eventsSeq) {
        eventsSeq = seq;
        eventsRing.push(rewrittenEv);
        if (eventsRing.length > MAX_EVENTS_RING) {
          eventsRing = eventsRing.slice(-MAX_EVENTS_RING);
        }
        eventsSeen = true;
        scheduleEventsWrite();
      }
      broadcastToClients({ ...frame, event: rewrittenEv });
    }
  };

  const scheduleReconnect = () => {
    if (closed || retryTimer !== null) return;
    const delay = retryDelay;
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!closed) void connectUpstream();
    }, delay);
  };

  const connectUpstream = async (resyncing = false): Promise<void> => {
    if (closed) return;
    let cookie: string | null = null;
    if (auth.hasKey) {
      try {
        cookie = await auth.cookieHeader();
      } catch (e) {
        log(`[proxy] sign-in failed: ${errorLine(e)}`);
        scheduleReconnect();
        return;
      }
      if (!cookie) {
        log("[proxy] remote sign-in refused (check ENIL_REMOTE_KEY)");
        scheduleReconnect();
        return;
      }
    }
    if (closed) return;

    const protocols = [STATE_DELTA_PROTOCOL];
    if (
      eventsSeen && /^[A-Za-z0-9_-]{1,128}$/.test(eventsBoot) &&
      Number.isSafeInteger(eventsSeq) && eventsSeq >= 0
    ) {
      protocols.push(`enil-events-v1.${eventsBoot}.${eventsSeq}`);
    }
    const headers: Record<string, string> = {};
    if (cookie) headers.cookie = cookie;

    let ws: WebSocket;
    try {
      ws = new WebSocket(target.wsUrl, { protocols, headers });
    } catch (e) {
      log(`[proxy] websocket connect error: ${errorLine(e)}`);
      scheduleReconnect();
      return;
    }
    upstreamWs = ws;
    const decodeState = makeStateDecoder();
    let gotFrame = false;
    let eventChain: Promise<void> = Promise.resolve();

    ws.onmessage = (ev) => {
      if (closed || upstreamWs !== ws || typeof ev.data !== "string") return;
      let parsed: Json | null = null;
      try {
        parsed = asObject(JSON.parse(ev.data));
      } catch {
        return;
      }
      if (!parsed) return;
      const decoded = decodeState(parsed);
      if (decoded.resync) {
        if (resyncing) {
          ws.close();
          return;
        }
        upstreamWs = null;
        upstreamConnected = false;
        failPendingUpstream("遠端狀態重新同步中");
        try {
          ws.close();
        } catch { /* ignore */ }
        void connectUpstream(true);
        return;
      }
      if (!decoded.frame) return;
      const frame = decoded.frame;
      if (!gotFrame && frame.web !== "version") {
        gotFrame = true;
        upstreamConnected = true;
        retryDelay = RETRY_BASE_MS;
        resolveConnected(true);
      }
      if (frame.web === "version") return;
      // State frames update account session immediately so in-flight uploads
      // observe an account switch before forwarding sendFile.
      if (frame.web === "state") {
        const stateObj = asObject(frame.state);
        if (stateObj) {
          syncAccountFromState(stateObj);
          latestRawState = stateObj;
          queueStateWrite(() => writeMirroredState(stateObj));
        }
        return;
      }
      // Live chat patches do not await media I/O: broadcast immediately.
      if (frame.chat) {
        const row = asObject(frame.chat);
        if (row) {
          const boot = typeof frame.boot === "string"
            ? frame.boot
            : remoteChatBoot;
          const stampedRev = advanceChatRevision(
            boot,
            frame.chatsRevision,
            false,
          );
          broadcastToClients({
            ...frame,
            chat: rewriteChatRow(row),
            ...(stampedRev !== null ? { chatsRevision: stampedRev } : {}),
          });
        }
        return;
      }
      // Command replies run independently so a slow preview/download fetch
      // never stalls unrelated commands (sync, send, markRead, etc.).
      if (typeof frame.id === "number" && pending.has(frame.id)) {
        const item = pending.get(frame.id)!;
        pending.delete(frame.id);
        void handleReplyFrame(item, frame).catch((e) => {
          if (!closed) log(`[proxy] reply handling error: ${errorLine(e)}`);
        });
        return;
      }
      if (frame.web === "events" || frame.event) {
        eventChain = eventChain
          .then(() => handleOrderedStreamFrame(frame))
          .catch((e) => {
            if (!closed) log(`[proxy] event handling error: ${errorLine(e)}`);
          });
      }
    };

    ws.onerror = () => {
      // onclose handles teardown & retry.
    };

    ws.onclose = () => {
      if (upstreamWs !== ws) return;
      upstreamWs = null;
      upstreamConnected = false;
      failPendingUpstream("遠端 daemon 連線中斷");
      if (!gotFrame && auth.hasKey) auth.invalidate();
      if (!closed) scheduleReconnect();
    };
  };

  // Write initial connecting state before opening the socket so QML does not
  // mistake startup for a logged-out state.
  await writeJsonAtomic(statePath, {
    version: 1,
    updatedAt: Date.now(),
    login: { status: "starting", attempt: "resume" },
    chats: [],
  });

  await Deno.remove(sockPath).catch(() => {});
  const listener = Deno.listen({ transport: "unix", path: sockPath });
  const encoder = new TextEncoder();

  const serveLocalClient = async (conn: Deno.UnixConn): Promise<void> => {
    let writeChain: Promise<void> = Promise.resolve();
    const client: LocalClient = {
      conn,
      closed: false,
      sendLine(line: string) {
        if (this.closed) return;
        const bytes = encoder.encode(line + "\n");
        writeChain = writeChain.then(async () => {
          if (this.closed) return;
          let off = 0;
          while (off < bytes.length) {
            off += await conn.write(bytes.subarray(off));
          }
        }).catch(() => {
          this.close();
        });
      },
      close() {
        if (this.closed) return;
        this.closed = true;
        clients.delete(this);
        try {
          conn.close();
        } catch { /* already closed */ }
      },
    };
    clients.add(client);
    try {
      const lines = conn.readable
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(new TextLineStream());
      for await (const line of lines) {
        if (closed || client.closed) break;
        if (!line.trim()) continue;
        if (line.length > MAX_LINE_BYTES) {
          client.close();
          break;
        }
        let req: Json | null = null;
        try {
          req = asObject(JSON.parse(line));
        } catch {
          continue;
        }
        if (!req) continue;
        void handleLocalCommand(client, req).catch((e) => {
          log(`[proxy] command failed: ${errorLine(e)}`);
        });
      }
    } catch {
      // client disconnected
    } finally {
      client.close();
    }
  };

  const acceptLoop = (async () => {
    while (!closed) {
      try {
        for await (const conn of listener) {
          if (closed) {
            try {
              conn.close();
            } catch { /* ignore */ }
            break;
          }
          void serveLocalClient(conn);
        }
        return;
      } catch (e) {
        if (closed) return;
        log(`[proxy] accept failed: ${errorLine(e)}`);
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
  })();

  void mediaCache.sweep().catch(() => {});
  const sweepMs = opts.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
  if (sweepMs > 0) {
    sweepTimer = setInterval(() => {
      void mediaCache.sweep().catch(() => {});
    }, sweepMs);
  }

  log(`enil-proxy: ${statePath} + ${sockPath} -> ${target.wsUrl}`);
  void connectUpstream();

  const close = async () => {
    if (closed) return;
    closed = true;
    resolveConnected(false);
    mediaCache.close();
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (stateRewriteTimer !== null) {
      clearTimeout(stateRewriteTimer);
      stateRewriteTimer = null;
    }
    if (eventsWriteTimer !== null) {
      clearTimeout(eventsWriteTimer);
      eventsWriteTimer = null;
    }
    if (sweepTimer !== null) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    failPendingUpstream("proxy stopped");
    const ws = upstreamWs;
    upstreamWs = null;
    if (ws && ws.readyState < WebSocket.CLOSING) {
      try {
        ws.close(1000, "proxy stopped");
      } catch { /* ignore */ }
    }
    for (const client of [...clients]) client.close();
    try {
      listener.close();
    } catch { /* already closed */ }
    await acceptLoop.catch(() => {});
    await stateWriteChain.catch(() => {});
    await Deno.remove(sockPath).catch(() => {});
  };

  const waitConnected = (timeoutMs = 5_000): Promise<boolean> => {
    if (upstreamConnected) return Promise.resolve(true);
    if (closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => {
        connectedWaiters.delete(done);
        resolve(false);
      }, timeoutMs);
      connectedWaiters.add(done);
    });
  };

  return { close, waitConnected };
}

/** Run the remote thin proxy until SIGINT/SIGTERM (used by daemon.ts & CLI). */
export async function runRemoteProxy(opts: RemoteProxyOptions): Promise<void> {
  const handle = await startRemoteProxy(opts);
  await new Promise<void>((resolve) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      Deno.removeSignalListener("SIGINT", stop);
      Deno.removeSignalListener("SIGTERM", stop);
      void handle.close().finally(resolve);
    };
    Deno.addSignalListener("SIGINT", stop);
    Deno.addSignalListener("SIGTERM", stop);
  });
}

if (import.meta.main) {
  const remoteUrl = Deno.env.get("ENIL_REMOTE_URL")?.trim() ?? "";
  if (!remoteUrl) {
    console.error("enil-proxy: set ENIL_REMOTE_URL=http://<host>:3440");
    Deno.exit(2);
  }
  const home = Deno.env.get("HOME") ?? "";
  const baseStateDir = `${
    Deno.env.get("XDG_STATE_HOME") || `${home}/.local/state`
  }/enil`;
  const profile = parseProfileName(Deno.env.get("ENIL_PROFILE"));
  const stateDir = profileStateDir(baseStateDir, profile);
  await runRemoteProxy({
    remoteUrl,
    remoteKey: Deno.env.get("ENIL_REMOTE_KEY")?.trim() ?? "",
    profile,
    stateDir,
  });
}
