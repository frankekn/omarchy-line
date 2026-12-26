/**
 * Shared state.json feed for open browser pages: file polling, in-process
 * write notifications, diagnostics-only heartbeat suppression, full snapshots,
 * and state-delta patch frames.
 *
 * Dependency direction: imports ./shared.ts.
 */
import { asObject, fileStatKey } from "./shared.ts";

const STATE_POLL_MS = 500;
const MIN_DELTA_STATE_BYTES = 20 * 1024;
export const STATE_DELTA_PROTOCOL = "enil-state-delta-v1";
/**
 * A write that changes only diagnostics still goes out once this much newer
 * than the last one sent, so the page's 180 s state age check (the offline
 * notice in view-login.js) keeps seeing a live daemon.
 */
const HEARTBEAT_MS = 90_000;

export type Send = (frame: string) => void;
type Subscriber = { delta: boolean; initialized: boolean };
type StateObject = Record<string, unknown>;
type ChatRow = StateObject & { mid: string };

// The embedded daemon can notify feeds after its atomic state replacement.
// Standalone web servers still discover changes through the polling fallback.
const stateFeeds = new Map<string, Set<StateFeed>>();

export function notifyStateWritten(path: string): void {
  for (const feed of stateFeeds.get(path) ?? []) feed.notify();
}

function chatRows(state: StateObject | null): ChatRow[] | null {
  if (!Array.isArray(state?.chats)) return null;
  const seen = new Set<string>(), rows: ChatRow[] = [];
  for (const value of state.chats) {
    const row = asObject(value), mid = row?.mid;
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
  const refresh = asObject(rest.refresh);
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
  const before = asObject(previous), after = asObject(next);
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

/**
 * How old a state is by this host's clock, which also wrote `updatedAt`. The
 * page counts on from this, so its own clock need not agree with ours.
 */
function stateAge(state: unknown): number {
  const at = Number(asObject(state)?.updatedAt);
  return at > 0 && Number.isFinite(at) ? Math.max(0, Date.now() - at) : 0;
}

/** Produce a patch only when unchanged rows retain their relative order. */
function stateDelta(
  previous: unknown,
  next: unknown,
  generation: string,
  base: number,
  version: number,
): string | null {
  const before = asObject(previous), after = asObject(next);
  const oldRows = chatRows(before), newRows = chatRows(after);
  const oldAccount = asObject(before?.me)?.mid;
  const account = asObject(after?.me)?.mid;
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
    ageMs: stateAge(after),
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
    const current = () => this.#fileKey ? asObject(this.#state) : null;
    const state = current();
    const boot = typeof state?.bootId === "string" ? state.bootId : undefined;
    const account = asObject(state?.me)?.mid;
    const status = asObject(state?.login)?.status;
    return {
      boot,
      status,
      valid() {
        const next = current();
        return next?.bootId === boot && asObject(next?.me)?.mid === account &&
          asObject(next?.login)?.status === status;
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
      `"version":${this.#version},"ageMs":${stateAge(this.#state)},` +
      `"state":${this.#text}}`;
  }

  #legacyFrame(): string {
    return `{"web":"state","ageMs":${stateAge(this.#state)},` +
      `"state":${this.#text}}`;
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
