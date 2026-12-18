/**
 * Browser event cursor parsing, durable replay validation, and event/stream
 * wire framing.
 *
 * Dependency direction: imports ./shared.ts and the import-free neutral
 * bridge contract.
 */
import { type EventsCursor, replayGap } from "../bridge-contract.ts";
import { asObject } from "./shared.ts";

/**
 * The page's event position rides in an extra offered subprotocol, so the
 * /api/ws URL stays the same: `enil-events-v1.tail` for a page that has seen
 * no event yet, `enil-events-v1.<bootId>.<seq>` for one that has. The server
 * never selects it; it only reads it.
 */
const EVENTS_CURSOR_PREFIX = "enil-events-v1.";
const EVENTS_V2_PREFIX = "enil-events-v2.";
export const REPLAY_LIMIT = 1_000;
export const REPLAY_TIMEOUT_MS = 2_000;

interface DurableReplay {
  bootId: string;
  streamId: string;
  events: unknown[];
  seq: number;
  truncated?: true;
  reason?: "gap" | "head-regressed";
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
  const file = asObject(parsed);
  const bootId = typeof file?.bootId === "string" ? file.bootId : "";
  const all = Array.isArray(file?.events) ? file.events : [];
  let last = 0;
  for (const event of all) {
    const seq = Number(asObject(event)?.seq);
    if (Number.isFinite(seq) && seq > last) last = seq;
  }
  let events: unknown[] = all;
  if (cursor === "tail") events = [];
  else if (bootId && cursor.boot === bootId) {
    events = all.filter((event) => Number(asObject(event)?.seq) > cursor.seq);
  }
  return JSON.stringify({
    web: "events",
    events: { ...file, bootId, events, seq: last },
  });
}

/** The API's lastSeq is the log head, not necessarily the last row returned.
 * Signal a history reload for pruning, missing rows, or a capped page. Never
 * apply a position from one stream to rows from another, even on the same boot. */
export function durableReplay(
  data: unknown,
  cursor: Exclude<EventsCursor, "tail">,
): DurableReplay | null {
  const page = asObject(data);
  if (!page) return null;
  const { bootId, streamId, events, lastSeq } = page;
  if (
    typeof bootId !== "string" || !bootId ||
    typeof streamId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(streamId) ||
    typeof lastSeq !== "number" || !Number.isSafeInteger(lastSeq) ||
    lastSeq < 0 ||
    (page.truncated !== undefined && typeof page.truncated !== "boolean") ||
    !Array.isArray(events) || events.length > REPLAY_LIMIT
  ) return null;
  const sameStream = streamId === cursor.streamId;
  let truncated = !sameStream || page.truncated === true;
  let previous = cursor.seq;
  const rows = sameStream ? events : [];
  for (const event of rows) {
    const seq = asObject(event)?.seq;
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
    ...(incomplete ? replayGap(cursor, bootId, streamId, lastSeq) : {}),
  };
}

export function replayCurrent(
  replay: DurableReplay,
  cursor: Exclude<EventsCursor, "tail">,
): boolean {
  return !replay.truncated &&
    replay.bootId === cursor.boot &&
    replay.streamId === cursor.streamId &&
    replay.seq === cursor.seq;
}

export function durableEventsFrame(
  replay: DurableReplay | null,
  bootId: string,
  cursorSeq: number,
): string {
  return JSON.stringify({
    web: "events",
    events: replay ?? {
      bootId,
      events: [],
      seq: cursorSeq,
      truncated: true,
      reason: "query-failed",
    },
  });
}

export function streamFrame(streamId: string, current?: boolean): string {
  return JSON.stringify({
    web: "stream",
    streamId,
    ...(current ? { current: true } : {}),
  });
}
