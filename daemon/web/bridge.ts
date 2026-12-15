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
 * Dependency direction: imports ./files.ts for the upload check and the
 * import-free neutral bridge contract (shared types and admission policy).
 * It does not import daemon modules.
 */
import { TextLineStream } from "@std/streams/text-line-stream";
import type { Uploads } from "./files.ts";
import { asObject, CHAT_ID_RE, fileStatKey } from "./shared.ts";
import type {
  EventsCursor,
  LocalBridgeBus as BridgeBusContract,
} from "../bridge-contract.ts";
import {
  BRIDGE_BACKGROUND_COMMANDS,
  BRIDGE_COMMAND_BUSY_TEXT,
  BRIDGE_MEDIA_BUSY_TEXT,
  BRIDGE_MEDIA_QUEUE_MAX,
  BRIDGE_MEMBERS_QUEUE_MAX,
  BRIDGE_MESSAGE_COMMANDS,
  BRIDGE_ORDINARY_QUEUE_MAX,
  bridgeMustAdmitRequest,
} from "../bridge-contract.ts";
import { classifyWireError, enrichWireError } from "../wire-errors.ts";
export type { EventsCursor, LocalBridgeBus } from "../bridge-contract.ts";

const STATE_POLL_MS = 500;
const MIN_DELTA_STATE_BYTES = 20 * 1024;
const STATE_DELTA_PROTOCOL = "enil-state-delta-v1";
/**
 * The page's event position rides in an extra offered subprotocol, so the
 * /api/ws URL stays the same: `enil-events-v1.tail` for a page that has seen
 * no event yet, `enil-events-v1.<bootId>.<seq>` for one that has. The server
 * never selects it; it only reads it.
 */
const EVENTS_CURSOR_PREFIX = "enil-events-v1.";
const EVENTS_V2_PREFIX = "enil-events-v2.";
const REPLAY_LIMIT = 1_000;
const REPLAY_TIMEOUT_MS = 2_000;
/**
 * A write that changes only diagnostics still goes out once this much newer
 * than the last one sent, so the page's 180 s `updatedAt` check (the offline
 * notice in view-login.js) keeps seeing a live daemon.
 */
const HEARTBEAT_MS = 90_000;
/** A browser this far behind is dropped; it reconnects and catches up. */
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_INBOUND_BYTES = 4 * 1024 * 1024;
const MAX_INBOUND_QUEUE = BRIDGE_ORDINARY_QUEUE_MAX +
  BRIDGE_MEDIA_QUEUE_MAX + BRIDGE_MEMBERS_QUEUE_MAX;
const MAX_PENDING_COMMANDS = MAX_INBOUND_QUEUE;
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
  "hide",
  "history",
  "login",
  "logout",
  "markRead",
  "members",
  "preview",
  "react",
  "recalled",
  "reply",
  "search",
  "send",
  "sendFile",
  "sendSticker",
  "stickers",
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

type Send = (frame: string) => void;
type Subscriber = { delta: boolean; initialized: boolean };
type StateObject = Record<string, unknown>;
type ChatRow = StateObject & { mid: string };

// The embedded daemon can notify feeds after its atomic state replacement.
// Standalone web servers still discover changes through the polling fallback.
const stateFeeds = new Map<string, Set<StateFeed>>();

export function notifyStateWritten(path: string): void {
  for (const feed of stateFeeds.get(path) ?? []) feed.notify();
}

function object(value: unknown): StateObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as StateObject
    : null;
}

function chatRows(state: StateObject | null): ChatRow[] | null {
  if (!Array.isArray(state?.chats)) return null;
  const seen = new Set<string>(), rows: ChatRow[] = [];
  for (const value of state.chats) {
    const row = object(value), mid = row?.mid;
    if (typeof mid !== "string" || !mid || seen.has(mid)) return null;
    seen.add(mid);
    rows.push(row as ChatRow);
  }
  return rows;
}

/**
 * The state without the fields that move on every write but that the page
 * does not show: timings, stateBytes, updatedAt and refresh.at. The page
 * reads only refresh.failures, and `at` stands still while failures grow.
 */
function shown(state: StateObject): string {
  const { timings: _t, stateBytes: _s, updatedAt: _u, ...rest } = state;
  const refresh = object(rest.refresh);
  if (refresh) {
    const { at: _a, ...health } = refresh;
    rest.refresh = health;
  }
  return JSON.stringify(rest);
}

/**
 * Whether `next` differs from `previous` only in diagnostics, and the
 * heartbeat is not yet due. Such a write is not sent to any page.
 */
export function diagnosticsOnly(previous: unknown, next: unknown): boolean {
  const before = object(previous), after = object(next);
  // Always forward the scheduled pulse. A chat change just before it can
  // otherwise defer the next frame beyond the client's 105s socket timeout.
  if (!before || !after || before.heartbeatSeq !== after.heartbeatSeq) {
    return false;
  }
  const sent = Number(before.updatedAt), now = Number(after.updatedAt);
  if (!Number.isFinite(sent) || !Number.isFinite(now)) return false;
  if (now - sent >= HEARTBEAT_MS || now < sent) return false;
  return shown(before) === shown(after);
}

/** Produce a patch only when unchanged rows retain their relative order. */
function stateDelta(
  previous: unknown,
  next: unknown,
  generation: string,
  base: number,
  version: number,
): string | null {
  const before = object(previous), after = object(next);
  const oldRows = chatRows(before), newRows = chatRows(after);
  const oldAccount = object(before?.me)?.mid, account = object(after?.me)?.mid;
  if (
    !before || !after || !oldRows || !newRows ||
    typeof before.bootId !== "string" || !before.bootId ||
    before.bootId !== after.bootId || typeof account !== "string" || !account ||
    oldAccount !== account
  ) return null;
  const old = new Map(oldRows.map((row) => [row.mid, row]));
  const nextIds = new Set(newRows.map((row) => row.mid));
  const remove = oldRows.filter((row) => !nextIds.has(row.mid))
    .map((row) => row.mid);
  const put: { index: number; chat: ChatRow }[] = [];
  const changed = new Set<string>();
  for (const [index, chat] of newRows.entries()) {
    const prior = old.get(chat.mid);
    if (!prior || JSON.stringify(prior) !== JSON.stringify(chat)) {
      changed.add(chat.mid);
      put.push({ index, chat });
    }
  }
  const kept = oldRows.filter((row) =>
    nextIds.has(row.mid) && !changed.has(row.mid)
  );
  const ordered = newRows.filter((row) => !changed.has(row.mid));
  if (kept.some((row, i) => row.mid !== ordered[i]?.mid)) return null;
  const state = { ...after };
  delete state.chats;
  return JSON.stringify({
    web: "state-delta",
    generation,
    base,
    version,
    state,
    remove,
    put,
  });
}

/**
 * state.json for every open page, read once per change rather than once per
 * page. Atomic replacement also changes the file identity, even when two
 * writes have the same millisecond mtime.
 */
export class StateFeed {
  readonly #path: string;
  readonly #readMemory: (() => { text: string; state: unknown } | null) | null;
  readonly #subscribers = new Map<Send, Subscriber>();
  readonly #generation = crypto.randomUUID();
  readonly #encoder = new TextEncoder();
  #text = "";
  #state: unknown = null;
  #version = 0;
  #fileKey = "";
  #polling: Promise<void> | null = null;
  #noticePending = false;
  #noticeScheduled = false;
  readonly #timer: ReturnType<typeof setInterval> | null;

  constructor(
    path: string,
    readMemory?: () => { text: string; state: unknown } | null,
  ) {
    this.#path = path;
    this.#readMemory = readMemory ?? null;
    const feeds = stateFeeds.get(path) ?? new Set<StateFeed>();
    feeds.add(this);
    stateFeeds.set(path, feeds);
    this.#timer = this.#readMemory ? null : setInterval(() => {
      if (this.#subscribers.size === 0) return;
      void this.#poll();
    }, STATE_POLL_MS);
  }

  /** Check the file before seeding a new subscriber with a full snapshot. */
  async add(
    send: Send,
    delta = false,
    beforeSeed?: () => boolean,
  ): Promise<void> {
    // A socket replay must validate the refreshed session and send its stream
    // id before this subscriber can receive the first state frame.
    if (beforeSeed) {
      await this.#poll();
      if (!beforeSeed()) return;
    }
    this.#subscribers.set(send, { delta, initialized: false });
    if (!beforeSeed) await this.#poll();
    // The shared poll may have passed its send loop before this add. A
    // missing or invalid file clears the key, so stale text is not sent.
    if (this.#text && this.#fileKey) this.#sendInitial();
  }

  /** Latest raw state.json text, refreshing once if not yet read or changed. */
  async snapshot(): Promise<string> {
    await this.#poll();
    return this.#text && this.#fileKey ? this.#text : "";
  }

  /** Logout clears the log but keeps its stream id and sequence. */
  async captureReplaySession() {
    await this.#poll();
    const current = () => this.#fileKey ? object(this.#state) : null;
    const state = current();
    const boot = typeof state?.bootId === "string" ? state.bootId : undefined;
    const account = object(state?.me)?.mid;
    const status = object(state?.login)?.status;
    return {
      boot,
      status,
      valid() {
        const next = current();
        return next?.bootId === boot && object(next?.me)?.mid === account &&
          object(next?.login)?.status === status;
      },
    };
  }

  delete(send: Send): void {
    this.#subscribers.delete(send);
  }

  /** Coalesce commits in this turn, then read the latest atomic file. */
  notify(): void {
    if (this.#subscribers.size === 0) return;
    this.#noticePending = true;
    if (this.#noticeScheduled) return;
    this.#noticeScheduled = true;
    queueMicrotask(() => {
      void this.#flushNotices();
    });
  }

  close(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#subscribers.clear();
    const feeds = stateFeeds.get(this.#path);
    feeds?.delete(this);
    if (feeds?.size === 0) stateFeeds.delete(this.#path);
  }

  async #flushNotices(): Promise<void> {
    try {
      do {
        this.#noticePending = false;
        // An earlier poll may have read the old file before the commit.
        // Always check again after it settles.
        if (this.#polling) await this.#polling;
        if (this.#subscribers.size) await this.#poll();
      } while (this.#noticePending && this.#subscribers.size);
    } catch (error) {
      console.error("[web] state notification failed:", error);
    } finally {
      this.#noticeScheduled = false;
      if (this.#subscribers.size === 0) this.#noticePending = false;
      else if (this.#noticePending) this.notify();
    }
  }

  #poll(): Promise<void> {
    if (this.#polling) return this.#polling;
    this.#polling = this.#read().finally(() => this.#polling = null);
    return this.#polling;
  }

  #fullFrame(): string {
    return `{"web":"state","generation":${JSON.stringify(this.#generation)},` +
      `"version":${this.#version},"state":${this.#text}}`;
  }

  #legacyFrame(): string {
    return `{"web":"state","state":${this.#text}}`;
  }

  #sendInitial(): void {
    for (const [send, subscriber] of [...this.#subscribers]) {
      if (subscriber.initialized) continue;
      subscriber.initialized = true;
      try {
        send(subscriber.delta ? this.#fullFrame() : this.#legacyFrame());
      } catch {
        this.#subscribers.delete(send);
      }
    }
  }

  async #read(): Promise<void> {
    let key = "";
    let text = "";
    let state: unknown = null;
    const mem = this.#readMemory?.() ?? null;
    if (mem) {
      key = "mem";
      text = mem.text;
      state = mem.state;
    } else {
      const info = await Deno.stat(this.#path).catch(() => null);
      if (!info) {
        this.#fileKey = "";
        return;
      }
      key = fileStatKey(info);
      if (key === this.#fileKey && this.#text) {
        this.#sendInitial();
        return;
      }
      text = await Deno.readTextFile(this.#path).catch(() => "");
      try {
        state = JSON.parse(text);
      } catch {
        this.#fileKey = "";
        return; // gone or mid-write: the next poll sees it
      }
    }
    this.#fileKey = key;
    // A diagnostics-only write keeps the last sent text as the base: the
    // next real change is a delta from what every page already has, and a
    // new page gets that text, at most HEARTBEAT_MS old.
    if (text === this.#text || diagnosticsOnly(this.#state, state)) {
      this.#sendInitial();
      return;
    }
    const previous = this.#state, base = this.#version;
    this.#text = text;
    this.#state = state;
    this.#version++;
    const full = this.#fullFrame();
    const fullBytes = this.#encoder.encode(full).length;
    const delta =
      [...this.#subscribers.values()].some((subscriber) =>
          subscriber.delta && subscriber.initialized
        ) &&
        fullBytes >= MIN_DELTA_STATE_BYTES
        ? stateDelta(previous, state, this.#generation, base, this.#version)
        : null;
    const frame = delta && this.#encoder.encode(delta).length < fullBytes
      ? delta
      : full;
    const legacy = this.#legacyFrame();
    for (const [send, subscriber] of [...this.#subscribers]) {
      const next = subscriber.delta
        ? subscriber.initialized ? frame : full
        : legacy;
      subscriber.initialized = true;
      try {
        send(next);
      } catch {
        this.#subscribers.delete(send);
      }
    }
  }
}

/** The cursor from offered subprotocols; null keeps the legacy full ring. */
export function eventsCursor(header: string | null): EventsCursor | null {
  let v1: EventsCursor | null = null;
  let v2: { streamId: string; seq: number } | null = null;
  for (const offered of (header ?? "").split(",")) {
    const protocol = offered.trim();
    if (protocol.startsWith(EVENTS_CURSOR_PREFIX)) {
      const value = protocol.slice(EVENTS_CURSOR_PREFIX.length);
      if (value === "tail") {
        v1 = "tail";
        continue;
      }
      const match = /^([A-Za-z0-9_-]{1,128})\.(0|[1-9]\d{0,14})$/.exec(value);
      if (match) v1 = { boot: match[1], seq: Number(match[2]) };
      continue;
    }
    if (protocol.startsWith(EVENTS_V2_PREFIX)) {
      const value = protocol.slice(EVENTS_V2_PREFIX.length);
      const match = /^([A-Za-z0-9_-]{1,128})\.(0|[1-9]\d{0,14})$/.exec(value);
      if (match) v2 = { streamId: match[1], seq: Number(match[2]) };
    }
  }
  if (v2) {
    return {
      boot: v1 && v1 !== "tail" ? v1.boot : "",
      seq: v2.seq,
      streamId: v2.streamId,
    };
  }
  return v1;
}

/**
 * The events frame for one connection, or null when events.json is not
 * JSON. Without a cursor it is the file verbatim (pages that predate the
 * cursor). With one, `events.seq` is the ring's last seq, and:
 * - `tail`: no events. A first page loads history when it opens a chat, so
 *   it needs only the watermark, not 200 old events.
 * - same boot: only events after the page's seq. A page ahead of the file
 *   (a live push that the 250 ms coalesced write has not flushed) gets none
 *   and keeps its own watermark.
 * - another boot (the daemon restarted, and its seqs started again at 1):
 *   the whole ring, as before.
 */
export function eventsFrame(
  text: string,
  cursor: EventsCursor | null,
): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!cursor) return `{"web":"events","events":${text}}`;
  const file = object(parsed);
  const bootId = typeof file?.bootId === "string" ? file.bootId : "";
  const all = Array.isArray(file?.events) ? file.events : [];
  let last = 0;
  for (const event of all) {
    const seq = Number(object(event)?.seq);
    if (Number.isFinite(seq) && seq > last) last = seq;
  }
  let events: unknown[] = all;
  if (cursor === "tail") events = [];
  else if (bootId && cursor.boot === bootId) {
    events = all.filter((event) => Number(object(event)?.seq) > cursor.seq);
  }
  return JSON.stringify({
    web: "events",
    events: { ...file, bootId, events, seq: last },
  });
}

/** The API's lastSeq is the log head, not necessarily the last row returned.
 * Signal a history reload for pruning, missing rows, or a capped page. Never
 * apply a position from one stream to rows from another, even on the same boot. */
function durableReplay(data: unknown, cursor: Exclude<EventsCursor, "tail">) {
  const page = object(data);
  if (!page) return null;
  const { bootId, streamId, events, lastSeq } = page;
  if (
    typeof bootId !== "string" || !bootId ||
    typeof streamId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(streamId) ||
    typeof lastSeq !== "number" || !Number.isSafeInteger(lastSeq) ||
    lastSeq < 0 ||
    !Array.isArray(events) || events.length > REPLAY_LIMIT
  ) return null;
  const sameStream = streamId === cursor.streamId;
  let truncated = !sameStream || page.truncated === true;
  let previous = cursor.seq;
  const rows = sameStream ? events : [];
  for (const event of rows) {
    const seq = object(event)?.seq;
    if (
      typeof seq !== "number" || !Number.isSafeInteger(seq) ||
      seq <= previous || seq > lastSeq
    ) return null;
    if (seq !== previous + 1) truncated = true;
    previous = seq;
  }
  // Never publish a partial prefix with the head's watermark. A later
  // deletion in the missing suffix must not be hidden by that watermark.
  const incomplete = truncated || previous !== lastSeq;
  return {
    bootId,
    streamId,
    events: incomplete ? [] : rows,
    seq: lastSeq,
    ...(incomplete ? { truncated: true } : {}),
  };
}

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
    const timeout = new AbortController();
    const onAbort = () => timeout.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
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
  let conn: Deno.UnixConn | null = null;
  let reader: ReadableStreamDefaultReader<string> | null = null;
  const timeout = new AbortController();
  const onAbort = () => timeout.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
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
        return { ok: false, error: `${label} timed out`, status: 504 };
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
  let localOrdinary: Promise<void> = Promise.resolve();
  let localOrdinaryDepth = 0;
  const localBackground = new Set<Promise<void>>();
  const localMembers = new Set<Promise<void>>();
  let queued = 0;
  let queuedBytes = 0;

  const toDaemon = async (line: string) => {
    const c = conn;
    if (!c) return;
    const bytes = encoder.encode(line + "\n");
    let off = 0;
    while (off < bytes.length) off += await c.write(bytes.subarray(off));
  };

  const relay = async (
    data: unknown,
    requestValid?: () => boolean,
  ): Promise<void> => {
    if (closed || typeof data !== "string") return;
    const obj = (() => {
      try {
        return asObject(JSON.parse(data));
      } catch {
        return null;
      }
    })();
    if (!obj) return;
    const req = obj;
    if (req.web === "ping") {
      send(JSON.stringify({ web: "pong" }));
      return;
    }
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
              cmd === "members" && reply.ok === true &&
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
        const isMembers = cmd === "members";
        const background = isMembers ? localMembers : localBackground;
        const queueMax = isMembers
          ? BRIDGE_MEMBERS_QUEUE_MAX
          : BRIDGE_MEDIA_QUEUE_MAX;
        if (background.size >= queueMax) {
          const line = JSON.stringify(
            enrichWireError({
              id: req.id,
              ok: false,
              error: isMembers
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
            localOrdinary = localOrdinary.then(() =>
              dispatchLocal(undefined, undefined, refusal)
            );
          }
          return;
        }
        localOrdinaryDepth++;
        localOrdinary = localOrdinary.then(() =>
          dispatchLocal(localAbort.signal, requestValid)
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

  ws.onopen = async () => {
    if (deps.localBus) {
      if (closed) return;
      localRelease = deps.localBus.onConnect?.() ?? null;
      localUnsub = deps.localBus.subscribe(send);
      if (deps.assetsVersion) {
        send(JSON.stringify({ web: "version", version: deps.assetsVersion }));
      }
      const sid = deps.localBus.streamId?.();
      if (sid) send(JSON.stringify({ web: "stream", streamId: sid }));
      await deps.feed.add(send, delta);
      if (closed) {
        ready();
        return;
      }
      const events = deps.localBus.eventsFrame(cursor);
      if (events) send(events);
      ready();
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
    if (deps.assetsVersion) {
      send(JSON.stringify({ web: "version", version: deps.assetsVersion }));
    }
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
          events = JSON.stringify({
            web: "events",
            events: replay ?? {
              bootId: session.boot,
              events: [],
              seq: cursor.seq,
              truncated: true,
            },
          });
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
            send(JSON.stringify({ web: "stream", streamId: replay.streamId }));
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
    if (ev.data === '{"web":"ping"}') {
      send('{"web":"pong"}');
      return;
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
