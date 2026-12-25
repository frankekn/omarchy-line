/**
 * The page's live channel: one browser WebSocket bridged either to the
 * embedded daemon bus or to its own daemon Unix-socket connection. Both paths
 * use the same command/reply contract and admission policy; their event
 * catch-up paths remain explicit below.
 *
 * Frames to the browser: daemon lines verbatim, and
 *   {"web":"state",...,"state":<state.json>} on connect and full updates
 *   {"web":"state-delta",...}                 for smaller large-state updates
 *   {"web":"stream","streamId":...} before state for durable replay
 *   {"web":"events","events":...} on connect, from the durable log for v2
 *     reconnects or the compatibility ring (see eventsFrame)
 * Close code 4001 means the daemon is not there; the page reconnects.
 *
 * What the bridge refuses: any command the page does not send, the
 * clipboard commands (they read the daemon host's clipboard, not the
 * browser's), a sendFile whose path is not an upload this server stored,
 * and a second sendFile of the same upload.
 *
 * Dependency direction: imports ./event-replay.ts, ./files.ts (type-only),
 * ./shared.ts, ./state-feed.ts, the import-free neutral bridge contract
 * (shared types and admission policy), and ../wire-errors.ts. It does not
 * import daemon modules.
 */
import { TextLineStream } from "@std/streams/text-line-stream";
import {
  durableEventsFrame,
  durableReplay,
  eventsCursor,
  eventsFrame,
  REPLAY_LIMIT,
  REPLAY_TIMEOUT_MS,
  replayCurrent,
  streamFrame,
} from "./event-replay.ts";
import type { Uploads } from "./files.ts";
import { asObject, CHAT_ID_RE } from "./shared.ts";
import {
  diagnosticsOnly,
  notifyStateWritten,
  type Send,
  STATE_DELTA_PROTOCOL,
  StateFeed,
} from "./state-feed.ts";
import {
  BRIDGE_BACKGROUND_COMMANDS,
  BRIDGE_COMMAND_BUSY_TEXT,
  BRIDGE_LOOKUP_COMMANDS,
  BRIDGE_MEDIA_BUSY_TEXT,
  BRIDGE_MEDIA_QUEUE_MAX,
  BRIDGE_MEMBERS_QUEUE_MAX,
  BRIDGE_MESSAGE_COMMANDS,
  BRIDGE_ORDINARY_QUEUE_MAX,
  bridgeMustAdmitRequest,
  createOrdinaryQueue,
  type LocalBridgeBus as BridgeBusContract,
} from "../bridge-contract.ts";
import { classifyWireError, enrichWireError } from "../wire-errors.ts";

export type { EventsCursor, LocalBridgeBus } from "../bridge-contract.ts";
export {
  diagnosticsOnly,
  eventsCursor,
  eventsFrame,
  notifyStateWritten,
  StateFeed,
};

/** A browser this far behind is dropped; it reconnects and catches up. */
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_INBOUND_BYTES = 4 * 1024 * 1024;
const MAX_INBOUND_QUEUE = BRIDGE_ORDINARY_QUEUE_MAX +
  BRIDGE_MEDIA_QUEUE_MAX + BRIDGE_MEMBERS_QUEUE_MAX;
const MAX_PENDING_COMMANDS = MAX_INBOUND_QUEUE;
const MAX_LOCAL_LIVE_QUEUE = REPLAY_LIMIT;
const MAX_LOCAL_LIVE_BYTES = MAX_INBOUND_BYTES;
export const CLOSE_DAEMON_OFFLINE = 4001;
const CLOSE_TOO_SLOW = 4002;
const CLOSE_BAD_FRAME = 4003;
const CLOSE_INBOUND_OVERLOAD = 4004;
/**
 * The commands the page sends (public/js), and no others: a command the
 * daemon gains later, such as one that takes a path, stays closed to the
 * browser until it is added here.
 */
const ALLOWED_CMDS = new Set([
  "albumPhoto",
  "albumPhotos",
  "albumsList",
  "categories",
  "chatMedia",
  "deleteChat",
  "deleteMessage",
  "download",
  "draftApprove",
  "draftClear",
  "draftDismiss",
  "draftSet",
  "draftSuggest",
  "draftsList",
  "events",
  "forwardMedia",
  "hide",
  "history",
  "login",
  "logout",
  "markRead",
  "members",
  "preview",
  "react",
  "reactions",
  "recalled",
  "reply",
  "search",
  "send",
  "sendFile",
  "sendSticker",
  "stickers",
  "sticons",
  "sync",
  "unhide",
  "unsend",
  // Pin and mute: chat preferences kept by the daemon.
  "mute",
  "pin",
  "unmute",
  "unpin",
  // Chat categories: a daemon preference too (modules/categories.ts).
  "deleteCategory",
  "moveCategory",
  "renameCategory",
  "setCategory",
]);
const CLIPBOARD_CMDS = new Set([
  "probeClipboardImage",
  "sendClipboardImage",
  "discardClipboardImage",
]);

export interface BridgeDeps {
  sockPath: string;
  eventsPath: string;
  feed: StateFeed;
  uploads: Uploads;
  connections: Set<() => void>;
  extraConnections?: Array<Set<() => void>>;
  assetsVersion?: string;
  log?: (line: string) => void;
  /** Optional hook reporting the chat currently focused in the browser tab. */
  onFocus?: (chat: string, endpoint: string) => void;
  /** Optional in-process daemon bus bypassing per-tab Unix sockets. */
  localBus?: BridgeBusContract;
}

const HISTORY_HTTP_TIMEOUT_MS = 10_000;
const OPEN_HTTP_TIMEOUT_MS = 60_000;
const MESSAGE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const OPEN_NOT_FOUND_CODES = new Set([
  "MESSAGE_NOT_FOUND",
  "MESSAGE_ALREADY_UNSENT",
  "MESSAGE_NOT_IN_CACHE",
  "MESSAGE_NOT_IN_CHAT",
]);
const OPEN_GONE_CODES = new Set(["FILE_EXPIRED", "FILE_GONE"]);

async function queryDaemon(
  deps: Pick<BridgeDeps, "sockPath" | "localBus">,
  req: Record<string, unknown>,
  label: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<
  | { ok: true; data: unknown }
  | { ok: false; error: string; errorCode?: string; status: number }
> {
  if (deps.localBus) {
    if (signal?.aborted) {
      return { ok: false, error: `${label} aborted`, status: 504 };
    }
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      timeout.abort();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timedOut = new Promise<
      { ok: false; error: string; status: number }
    >((resolve) => {
      const finish = () =>
        resolve({
          ok: false,
          error: signal?.aborted ? `${label} aborted` : `${label} timed out`,
          status: 504,
        });
      if (timeout.signal.aborted) finish();
      else timeout.signal.addEventListener("abort", finish, { once: true });
    });
    try {
      if (timeout.signal.aborted) return await timedOut;
      const dispatch = deps.localBus.dispatch(
        req,
        timeout.signal,
        deps.localBus.captureValidity?.(),
      ).then(
        (
          reply,
        ):
          | { ok: true; data: unknown }
          | { ok: false; error: string; errorCode?: string; status: number } =>
          reply.ok === true ? { ok: true, data: reply.data } : {
            ok: false,
            error: String(reply.error || `${label} unavailable`),
            errorCode: typeof reply.errorCode === "string"
              ? reply.errorCode
              : undefined,
            status: 502,
          },
        () => ({
          ok: false as const,
          error: `${label} unavailable`,
          status: 502,
        }),
      );
      return await Promise.race([dispatch, timedOut]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
  if (signal?.aborted) {
    return { ok: false, error: `${label} aborted`, status: 504 };
  }
  let conn: Deno.UnixConn | null = null;
  let reader: ReadableStreamDefaultReader<string> | null = null;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  const onAbort = () => {
    clearTimeout(timer);
    timeout.abort();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    conn = await Deno.connect({ transport: "unix", path: deps.sockPath });
    if (timeout.signal.aborted) {
      return { ok: false, error: `${label} aborted`, status: 504 };
    }
    const bytes = new TextEncoder().encode(JSON.stringify(req) + "\n");
    let off = 0;
    while (off < bytes.length) off += await conn.write(bytes.subarray(off));
    reader = conn.readable
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new TextLineStream())
      .getReader();
    const abortPromise = new Promise<{ done: true; value: undefined }>(
      (resolve) => {
        if (timeout.signal.aborted) resolve({ done: true, value: undefined });
        else {
          timeout.signal.addEventListener(
            "abort",
            () => resolve({ done: true, value: undefined }),
            { once: true },
          );
        }
      },
    );
    for (;;) {
      const next = await Promise.race([reader.read(), abortPromise]);
      if (timeout.signal.aborted) {
        return {
          ok: false,
          error: signal?.aborted ? `${label} aborted` : `${label} timed out`,
          status: 504,
        };
      }
      if (next.done) {
        return { ok: false, error: "daemon offline", status: 503 };
      }
      if (!next.value) continue;
      let reply: ReturnType<typeof asObject> = null;
      try {
        reply = asObject(JSON.parse(next.value));
      } catch { /* ignore non-JSON lines */ }
      // Every panel socket also receives live event/chat pushes.
      if (!reply || reply.id !== req.id || !("ok" in reply)) continue;
      if (reply.ok === true) return { ok: true, data: reply.data };
      return {
        ok: false,
        error: String(reply.error || `${label} unavailable`),
        errorCode: typeof reply.errorCode === "string"
          ? reply.errorCode
          : typeof reply.code === "string"
          ? reply.code
          : undefined,
        status: 502,
      };
    }
  } catch (error) {
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.ConnectionRefused
    ) {
      return { ok: false, error: "daemon offline", status: 503 };
    }
    return { ok: false, error: `${label} unavailable`, status: 502 };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    try {
      await reader?.cancel();
    } catch { /* closed */ }
    try {
      conn?.close();
    } catch { /* closed */ }
  }
}

/**
 * Read-only history query for HTTP pre-WS bootstrap (`GET /api/history`).
 * Always forces `markRead: false` so prefetching never mutates LINE read state.
 */
export async function queryHistory(
  deps: Pick<BridgeDeps, "sockPath" | "localBus">,
  chat: string,
  count = 50,
  signal?: AbortSignal,
  timeoutMs = HISTORY_HTTP_TIMEOUT_MS,
): Promise<
  { ok: true; data: unknown } | { ok: false; error: string; status: number }
> {
  if (!CHAT_ID_RE.test(chat)) {
    return { ok: false, error: "invalid chat", status: 400 };
  }
  const safeCount = Math.min(
    200,
    Math.max(1, Number.isFinite(count) ? Math.floor(count) : 50),
  );
  return await queryDaemon(
    deps,
    { id: 1, cmd: "history", chat, count: safeCount, markRead: false },
    "history",
    timeoutMs,
    signal,
  );
}

/** Resolve or fetch an archived attachment path for `GET /api/open`. */
export async function queryDownload(
  deps: Pick<BridgeDeps, "sockPath" | "localBus">,
  chat: string,
  messageId: string,
  signal?: AbortSignal,
): Promise<
  { ok: true; path: string } | { ok: false; error: string; status: number }
> {
  if (!CHAT_ID_RE.test(chat) || !MESSAGE_ID_RE.test(messageId)) {
    return { ok: false, error: "invalid request", status: 400 };
  }
  const res = await queryDaemon(
    deps,
    { id: 1, cmd: "download", chat, messageId },
    "download",
    OPEN_HTTP_TIMEOUT_MS,
    signal,
  );
  if (!res.ok) {
    if (res.status !== 502) return res;
    const code = res.errorCode ?? classifyWireError(res.error)?.code;
    if (code && OPEN_NOT_FOUND_CODES.has(code)) {
      return { ok: false, error: res.error, status: 404 };
    }
    if (code && OPEN_GONE_CODES.has(code)) {
      return { ok: false, error: res.error, status: 410 };
    }
    return res;
  }
  const data = asObject(res.data);
  const path = typeof data?.path === "string" ? data.path : "";
  if (!path.startsWith("/")) {
    return { ok: false, error: "download unavailable", status: 502 };
  }
  return { ok: true, path };
}

export interface LogQueryParams {
  level?: string;
  source?: string;
  scope?: string;
  query?: string;
  sinceSeq?: number;
  limit?: number;
}

/** Query recent redacted daemon and Web debug logs (`GET /api/logs`, `/api/logs/export`). */
export async function queryLogs(
  deps: Pick<BridgeDeps, "sockPath" | "localBus">,
  params: LogQueryParams = {},
  signal?: AbortSignal,
): Promise<
  { ok: true; data: unknown } | { ok: false; error: string; status: number }
> {
  const req: Record<string, unknown> = { id: 1, cmd: "logsQuery" };
  if (params.level) req.level = params.level;
  if (params.source) req.source = params.source;
  if (params.scope) req.scope = params.scope;
  if (params.query) req.query = params.query;
  if (
    typeof params.sinceSeq === "number" &&
    Number.isSafeInteger(params.sinceSeq) &&
    params.sinceSeq >= 0
  ) {
    req.sinceSeq = params.sinceSeq;
  }
  if (
    typeof params.limit === "number" &&
    Number.isInteger(params.limit) &&
    params.limit > 0
  ) {
    req.limit = Math.min(500, params.limit);
  }
  return await queryDaemon(deps, req, "logs", HISTORY_HTTP_TIMEOUT_MS, signal);
}

/** Read or update runtime debug logging level/TTL (`GET/POST /api/logs/config`). */
export async function queryLogsConfig(
  deps: Pick<BridgeDeps, "sockPath" | "localBus">,
  opts: { level?: string; ttlMs?: number; reset?: boolean } = {},
  signal?: AbortSignal,
): Promise<
  { ok: true; data: unknown } | { ok: false; error: string; status: number }
> {
  const req: Record<string, unknown> = { id: 1, cmd: "logsConfig" };
  if (opts.reset === true) req.reset = true;
  if (opts.level !== undefined) req.level = opts.level;
  if (opts.ttlMs !== undefined) req.ttlMs = opts.ttlMs;
  const res = await queryDaemon(
    deps,
    req,
    "logsConfig",
    HISTORY_HTTP_TIMEOUT_MS,
    signal,
  );
  if (
    !res.ok && res.status === 502 &&
    (res.error.includes("不支援") || res.error.includes("ttlMs"))
  ) {
    return { ok: false, error: res.error, status: 400 };
  }
  return res;
}

/** Forward sanitized Web/PWA client log batches to the daemon (`POST /api/logs`). */
export async function ingestLogs(
  deps: Pick<BridgeDeps, "sockPath" | "localBus">,
  entries: unknown[],
  signal?: AbortSignal,
  opts?: { source?: "web" | "daemon"; timeoutMs?: number },
): Promise<
  { ok: true; data: unknown } | { ok: false; error: string; status: number }
> {
  const req = opts?.source === "daemon"
    ? { id: 1, cmd: "logsIngest", entries, source: "daemon" as const }
    : { id: 1, cmd: "logsIngest", entries };
  return await queryDaemon(
    deps,
    req,
    "logsIngest",
    opts?.timeoutMs ?? HISTORY_HTTP_TIMEOUT_MS,
    signal,
  );
}

/** Upgrade `req` and bridge it; the caller has already checked who it is. */
export function bridge(
  req: Request,
  deps: BridgeDeps,
  remoteAddress?: string,
): Response {
  const offered = req.headers.get("sec-websocket-protocol");
  const delta = (offered ?? "").split(",")
    .some((protocol) => protocol.trim() === STATE_DELTA_PROTOCOL);
  const cursor = eventsCursor(offered);
  const { socket: ws, response } = Deno.upgradeWebSocket(req, {
    idleTimeout: 60,
    ...(delta ? { protocol: STATE_DELTA_PROTOCOL } : {}),
  });
  const encoder = new TextEncoder();
  let conn: Deno.UnixConn | null = null;
  let localUnsub: (() => void) | null = null;
  let localRelease: (() => void) | null = null;
  let bufferingLocal = false;
  let pendingLive: string[] = [];
  let pendingLiveBytes = 0;
  const localAbort = new AbortController();
  let closed = false;
  const close = () => shut(1001, "server stopped");
  /** request id → uploaded file to remove once the daemon has answered. */
  const sentUploads = new Map<unknown, string>();
  const pendingIds = new Set<unknown>();

  const send: Send = (frame) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      shut(CLOSE_TOO_SLOW, "too slow");
      return;
    }
    try {
      ws.send(frame);
    } catch {
      shut(1011, "send failed");
    }
  };
  const shut = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    bufferingLocal = false;
    pendingLive = [];
    pendingLiveBytes = 0;
    localAbort.abort();
    deps.onFocus?.("", "");
    ready();
    deps.connections.delete(close);
    for (const set of deps.extraConnections ?? []) set.delete(close);
    deps.feed.delete(send);
    try {
      localUnsub?.();
    } catch { /* closed */ }
    localUnsub = null;
    try {
      localRelease?.();
    } catch { /* closed */ }
    localRelease = null;
    try {
      conn?.close();
    } catch { /* already closed */ }
    conn = null;
    // An upload whose send may still be reading it stays; the sweep takes it.
    if (ws.readyState < WebSocket.CLOSING) {
      try {
        ws.close(code, reason);
      } catch { /* closed under us */ }
    }
  };
  const refuse = (id: unknown, error: string) =>
    send(JSON.stringify(enrichWireError({ id, ok: false, error })));

  const LOCAL_BACKGROUND_CMDS = BRIDGE_BACKGROUND_COMMANDS;

  // Commands wait for the daemon connection, then go one at a time in arrival
  // order: a sendFile resolving its path must not let a later command pass it.
  let ready!: () => void;
  let inbound = new Promise<void>((resolve) => ready = resolve);
  const localOrdinary = createOrdinaryQueue();
  let localOrdinaryDepth = 0;
  const localBackground = new Set<Promise<void>>();
  const localLookups = new Set<Promise<void>>();
  let queued = 0;
  let queuedBytes = 0;

  const toDaemon = async (line: string) => {
    const c = conn;
    if (!c) return;
    const bytes = encoder.encode(line + "\n");
    let off = 0;
    while (off < bytes.length) off += await c.write(bytes.subarray(off));
  };

  function pong(probe?: unknown) {
    send(
      typeof probe === "number" && Number.isSafeInteger(probe) && probe > 0
        ? JSON.stringify({ web: "pong", probe })
        : '{"web":"pong"}',
    );
  }
  const relay = async (
    data: unknown,
    requestValid?: () => boolean,
  ): Promise<void> => {
    if (closed || typeof data !== "string") return;
    let req: ReturnType<typeof asObject>;
    try {
      req = asObject(JSON.parse(data));
    } catch {
      return;
    }
    if (!req) return;
    if (req.web === "ping") return pong(req.probe);
    if (req.web === "focus") {
      const chat = typeof req.chat === "string" &&
          CHAT_ID_RE.test(req.chat)
        ? req.chat
        : "";
      const endpoint = typeof req.endpoint === "string" &&
          req.endpoint.length <= 2048
        ? req.endpoint
        : "";
      deps.onFocus?.(chat, endpoint);
      return;
    }
    const cmd = req.cmd;
    if (typeof cmd !== "string") return refuse(req.id, "bad request");
    if (
      !(typeof req.id === "string" && req.id.length <= 128) &&
      !(typeof req.id === "number" && Number.isSafeInteger(req.id))
    ) return refuse(req.id, "bad request id");
    if (pendingIds.has(req.id) || pendingIds.size >= MAX_PENDING_COMMANDS) {
      shut(CLOSE_INBOUND_OVERLOAD, "duplicate or too many requests");
      return;
    }
    if (CLIPBOARD_CMDS.has(cmd)) {
      return refuse(req.id, "網頁版不能使用這台主機的剪貼簿");
    }
    if (!ALLOWED_CMDS.has(cmd)) return refuse(req.id, "網頁版不支援這個指令");
    if (cmd === "sendFile") {
      const real = await deps.uploads.owned(req.path);
      if (!real) return refuse(req.id, "只能傳送從網頁上傳的檔案");
      // One send per upload, across all connections. A retry after a failed
      // send uploads the file again, so it gets a new path.
      if (!deps.uploads.claim(real)) {
        return refuse(req.id, "每個從網頁上傳的檔案只能傳送一次");
      }
      req.path = real;
      sentUploads.set(req.id, real);
    }
    if (cmd === "markRead" || (cmd === "history" && req.markRead === true)) {
      const peer = remoteAddress || "unknown";
      const tag = cmd === "history" ? "history(markRead)" : "markRead";
      deps.log?.(`[web] ${tag} from ${peer}`);
    }
    pendingIds.add(req.id);
    if (deps.localBus) {
      const dispatchLocal = async (
        signal?: AbortSignal,
        valid?: () => boolean,
        preset?: Record<string, unknown>,
      ) => {
        try {
          const reply = preset ??
            await deps.localBus!.dispatch(req, signal, valid);
          const line = JSON.stringify(reply);
          await releaseUpload(line);
          if (!closed) {
            if (
              BRIDGE_LOOKUP_COMMANDS.has(cmd) && reply.ok === true &&
              requestValid?.() === false
            ) {
              send(
                JSON.stringify(
                  enrichWireError({ id: req.id, ok: false, error: "尚未登入" }),
                ),
              );
            } else send(line);
          }
        } catch {
          const line = JSON.stringify(
            enrichWireError({
              id: req.id,
              ok: false,
              error: "指令處理失敗",
            }),
          );
          await releaseUpload(line);
          if (!closed) send(line);
        }
      };
      if (LOCAL_BACKGROUND_CMDS.has(cmd)) {
        const isLookup = BRIDGE_LOOKUP_COMMANDS.has(cmd);
        const background = isLookup ? localLookups : localBackground;
        const queueMax = isLookup
          ? BRIDGE_MEMBERS_QUEUE_MAX
          : BRIDGE_MEDIA_QUEUE_MAX;
        if (background.size >= queueMax) {
          const line = JSON.stringify(
            enrichWireError({
              id: req.id,
              ok: false,
              error: isLookup
                ? BRIDGE_COMMAND_BUSY_TEXT
                : BRIDGE_MEDIA_BUSY_TEXT,
            }),
          );
          await releaseUpload(line);
          pendingIds.delete(req.id);
          if (!closed) send(line);
          return;
        }
        const job = dispatchLocal(localAbort.signal, requestValid);
        background.add(job);
        void job.finally(() => background.delete(job)).catch(() => {});
      } else {
        if (localOrdinaryDepth >= BRIDGE_ORDINARY_QUEUE_MAX) {
          const refusal = enrichWireError({
            id: req.id,
            ok: false,
            error: BRIDGE_COMMAND_BUSY_TEXT,
          });
          if (
            BRIDGE_MESSAGE_COMMANDS.has(cmd) ||
            bridgeMustAdmitRequest(req)
          ) {
            await dispatchLocal(undefined, undefined, refusal);
          } else {
            void localOrdinary.run(
              req,
              () => dispatchLocal(undefined, undefined, refusal),
            );
          }
          return;
        }
        localOrdinaryDepth++;
        void localOrdinary.run(
          req,
          () => dispatchLocal(localAbort.signal, requestValid),
        ).finally(() => {
          localOrdinaryDepth--;
        });
      }
      return;
    }
    await toDaemon(JSON.stringify(req));
  };

  const fromDaemon = async (c: Deno.UnixConn) => {
    const lines = c.readable.pipeThrough(new TextDecoderStream())
      .pipeThrough(new TextLineStream());
    for await (const line of lines) {
      await releaseUpload(line);
      send(line);
    }
  };

  const releaseUpload = async (line: string) => {
    let reply: { id?: unknown; ok?: unknown } | null = null;
    try {
      reply = JSON.parse(line);
    } catch { /* not a reply */ }
    if (!reply || !("ok" in reply)) return;
    pendingIds.delete(reply.id);
    const path = sentUploads.get(reply.id);
    if (path === undefined) return;
    sentUploads.delete(reply.id);
    await deps.uploads.discard(path);
  };

  const announceVersion = () => {
    if (deps.assetsVersion) {
      send(
        JSON.stringify({
          web: "version",
          version: deps.assetsVersion,
          probeIds: true,
        }),
      );
    }
  };
  ws.onopen = async () => {
    if (deps.localBus) {
      const bus = deps.localBus;
      if (closed) return;
      try {
        const release = bus.onConnect?.() ?? null;
        if (closed) {
          try {
            release?.();
          } catch { /* closed */ }
          return;
        }
        localRelease = release;
        announceVersion();
        if (closed) return;
        const initialValid = bus.captureValidity?.();
        const feedSession = initialValid
          ? null
          : await deps.feed.captureReplaySession();
        if (closed) return;
        const initialStreamId = bus.streamId?.() ?? "";
        bufferingLocal = true;
        const onLocalLine = (line: string) => {
          if (closed) return;
          if (!bufferingLocal) {
            send(line);
            return;
          }
          if (initialValid && !initialValid()) {
            shut(CLOSE_DAEMON_OFFLINE, "daemon session changed");
            return;
          }
          const bytes = line.length > MAX_LOCAL_LIVE_BYTES
            ? MAX_LOCAL_LIVE_BYTES + 1
            : encoder.encode(line).length;
          if (
            pendingLive.length >= MAX_LOCAL_LIVE_QUEUE ||
            pendingLiveBytes + bytes > MAX_LOCAL_LIVE_BYTES
          ) {
            shut(CLOSE_TOO_SLOW, "too slow");
            return;
          }
          pendingLive.push(line);
          pendingLiveBytes += bytes;
        };
        const unsub = bus.subscribe(onLocalLine);
        if (closed) {
          try {
            unsub();
          } catch { /* closed */ }
          return;
        }
        localUnsub = unsub;
        const localSessionChanged = (sid: string): boolean => {
          if (initialValid && !initialValid()) return true;
          if (
            feedSession !== null &&
            (feedSession.boot !== undefined ||
              feedSession.status !== undefined ||
              pendingLive.length > 0) &&
            !feedSession.valid()
          ) return true;
          return (initialStreamId !== "" || pendingLive.length > 0) &&
            sid !== initialStreamId;
        };
        let replayEvents: string | null = null;
        let seeded = false;
        await deps.feed.add(send, delta, () => {
          if (closed) return false;
          const sid = bus.streamId?.() ?? "";
          if (localSessionChanged(sid)) {
            shut(CLOSE_DAEMON_OFFLINE, "daemon session changed");
            return false;
          }
          let confirmed = false;
          replayEvents = bus.eventsFrame(cursor, () => {
            confirmed = true;
          });
          if (sid) {
            send(
              streamFrame(
                sid,
                replayEvents !== null &&
                  pendingLive.length === 0 &&
                  confirmed,
              ),
            );
          }
          seeded = true;
          return !closed;
        });
        if (closed) return;
        const sidAfter = bus.streamId?.() ?? "";
        if (localSessionChanged(sidAfter)) {
          shut(CLOSE_DAEMON_OFFLINE, "daemon session changed");
          return;
        }
        if (!seeded) {
          replayEvents = bus.eventsFrame(cursor);
        }
        if (replayEvents) send(replayEvents);
        while (!closed && pendingLive.length > 0) {
          if (localSessionChanged(bus.streamId?.() ?? "")) {
            shut(CLOSE_DAEMON_OFFLINE, "daemon session changed");
            return;
          }
          const batch = pendingLive;
          pendingLive = [];
          pendingLiveBytes = 0;
          for (const line of batch) {
            if (closed) return;
            send(line);
          }
        }
        if (closed) return;
        bufferingLocal = false;
        ready();
      } catch (error) {
        // Error messages can include account data or the failed frame.
        const kind = error instanceof TypeError
          ? "TypeError"
          : error instanceof RangeError
          ? "RangeError"
          : "error";
        console.error("[bridge] local replay failed:", kind);
        shut(CLOSE_DAEMON_OFFLINE, "daemon offline");
      }
      return;
    }
    try {
      const connected = await Deno.connect({
        transport: "unix",
        path: deps.sockPath,
      });
      if (closed) {
        connected.close();
        return;
      }
      conn = connected;
    } catch {
      shut(CLOSE_DAEMON_OFFLINE, "daemon offline");
      return;
    }
    announceVersion();
    try {
      // The live connection is already subscribed. Leave pushes queued there
      // until replay is sent. A short-lived query socket keeps its reply (even
      // a late one) out of the page's command id space and push stream.
      let events: string | null = null;
      if (cursor && cursor !== "tail" && cursor.streamId) {
        const session = await deps.feed.captureReplaySession();
        if (closed) return;
        const result = await queryDaemon(
          deps,
          { id: 1, cmd: "events", sinceSeq: cursor.seq, limit: REPLAY_LIMIT },
          "events",
          REPLAY_TIMEOUT_MS,
          localAbort.signal,
        );
        if (closed) return;
        const replay = result.ok ? durableReplay(result.data, cursor) : null;
        const refused = !result.ok && (result.errorCode === "NOT_LOGGED_IN" ||
          classifyWireError(result.error)?.code === "NOT_LOGGED_IN");
        // The compatibility file has no account identity. A v2 client must
        // reload on query failure instead of applying an unverified old ring.
        if (!session.boot || session.status === "starting") {
          shut(CLOSE_DAEMON_OFFLINE, "daemon starting");
          return;
        }
        if (!refused && session.status === "ok") {
          events = durableEventsFrame(replay, session.boot, cursor.seq);
        }
        await deps.feed.add(send, delta, () => {
          if (closed) return false;
          if (
            !session.valid() ||
            (replay && session.boot && replay.bootId !== session.boot)
          ) {
            shut(CLOSE_DAEMON_OFFLINE, "daemon session changed");
            return false;
          }
          if (replay && events) {
            send(streamFrame(replay.streamId, replayCurrent(replay, cursor)));
          }
          return !closed;
        });
      } else {
        await deps.feed.add(send, delta);
        events = eventsFrame(
          await Deno.readTextFile(deps.eventsPath).catch(() => ""),
          cursor,
        );
      }
      if (closed) return;
      if (events) send(events);
      ready();
      await fromDaemon(conn);
    } catch { /* closed under us */ }
    shut(CLOSE_DAEMON_OFFLINE, "daemon offline");
  };
  ws.onmessage = (ev) => {
    if (closed || typeof ev.data !== "string") return;
    // Only small canonical probes bypass the queue. Keep the byte and
    // pending limits ahead of JSON parsing for all other messages.
    if (ev.data.length <= 48) {
      const ping = /^\{"web":"ping"(?:,"probe":([1-9]\d{0,15}))?\}$/.exec(
        ev.data,
      );
      if (ping) return pong(Number(ping[1]));
    }
    const bytes = ev.data.length > MAX_FRAME_BYTES
      ? MAX_FRAME_BYTES + 1
      : encoder.encode(ev.data).length;
    if (bytes > MAX_FRAME_BYTES) {
      shut(CLOSE_BAD_FRAME, "frame too large");
      return;
    }
    if (
      queued >= MAX_INBOUND_QUEUE || queuedBytes + bytes > MAX_INBOUND_BYTES
    ) {
      shut(CLOSE_INBOUND_OVERLOAD, "too many requests");
      return;
    }
    queued++;
    queuedBytes += bytes;
    const requestValid = deps.localBus?.captureValidity?.();
    inbound = inbound.then(() => relay(ev.data, requestValid)).catch(() =>
      shut(CLOSE_DAEMON_OFFLINE, "daemon offline")
    ).finally(() => {
      queued--;
      queuedBytes -= bytes;
    });
  };
  ws.onclose = () => shut(1000, "");
  ws.onerror = () => shut(1011, "");
  deps.connections.add(close);
  for (const set of deps.extraConnections ?? []) set.add(close);
  return response;
}
