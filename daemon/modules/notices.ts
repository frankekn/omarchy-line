/**
 * The phone's notification stream (web/notices.ts serves it as /api/notices):
 * one entry per message the desktop would have toasted for, before the
 * desktop-only gates, and a `clear` whenever our own read cursor moves, so a
 * chat read anywhere drops its notification (on the phone app, and in the
 * browser, where the page follows the clears: web/public/js/notifications.js).
 *
 * Its own ring, apart from the panel's events.json: a notice would push
 * message events off that ring about half again as fast, and our own reads
 * are withheld from it on purpose (push.ts applyReadOp).
 *
 * Ids are `<bootId>.<seq>`. Each notice also carries the LINE message id,
 * which is what the phone dedups on: a reconnect from another boot gets the
 * whole ring (what LINE handed the restarted daemon), duplicates included.
 * A ringing call has no message, so its notice carries `call-<ms>` instead
 * (notify.ts notifyCall): never compared with a clear's upTo, and since the
 * phone keeps one notification per chat, the chat's next notice replaces it
 * and its next clear cancels it.
 * A client further behind than the ring is told so (`gap`), since the
 * stream is the phone's only source.
 *
 * Dependency direction: a leaf; imports only atomicfile and env.
 */
import { writeAtomic } from "../atomicfile.ts";
import { BOOT_ID } from "./env.ts";

/**
 * The busiest ten minutes seen in production (171 messages) with the page
 * open on that chat: a notice and the clear its markRead sends, ~340.
 */
const NOTICES_MAX = 500;
const NOTICES_WRITE_MIN_MS = 250;

type Notice =
  | {
    id: string;
    kind: "notice";
    at: number;
    chat: string;
    msg: string;
    title: string;
    body: string;
  }
  | { id: string; kind: "clear"; at: number; chat: string; upTo: string };

type NoticeInput =
  | Omit<Extract<Notice, { kind: "notice" }>, "id" | "at">
  | Omit<Extract<Notice, { kind: "clear" }>, "id" | "at">;

let enabled = false;
let seq = 0;
let ring: Notice[] = [];
/** Per chat, the newest message our own reads have cleared. */
const cleared = new Map<string, bigint>();
const listeners = new Set<(notice: Notice) => void>();
let persistPath: string | null = null;
let writing: Promise<void> = Promise.resolve();
let lastWriteAt = 0;
let writeTimer: ReturnType<typeof setTimeout> | null = null;
let writeEpoch = 0;

function writeNoticesFile(): void {
  const target = persistPath;
  if (!target) return;
  lastWriteAt = Date.now();
  const epoch = writeEpoch;
  const snapshot = JSON.stringify({
    bootId: BOOT_ID,
    notices: ring,
    updatedAt: Date.now(),
  });
  writing = writing.then(async () => {
    if (epoch !== writeEpoch || persistPath !== target) return;
    await writeAtomic(target, snapshot);
  }).catch((e) => console.error("[notices] write failed:", e));
}

function scheduleNoticesWrite(now: number = Date.now()): void {
  if (!persistPath || writeTimer !== null) return;
  const due = lastWriteAt + NOTICES_WRITE_MIN_MS;
  if (now >= due) {
    writeNoticesFile();
    return;
  }
  writeTimer = setTimeout(() => {
    writeTimer = null;
    writeNoticesFile();
  }, due - now);
}

/**
 * daemon.ts turns the stream on with the web page (in-memory) or on child
 * profiles (persisted to `<stateDir>/notices.json` so the parent web server
 * tails the exact same notice policy without re-implementing notify() gates).
 */
function enableNotices(filePath?: string): void {
  enabled = true;
  if (filePath) persistPath = filePath;
}

function flushNoticesFile(): Promise<void> {
  if (writeTimer !== null) {
    clearTimeout(writeTimer);
    writeTimer = null;
    writeNoticesFile();
  }
  return writing;
}

function noticesEnabled(): boolean {
  return enabled;
}

function messageId(id: string): bigint | null {
  return /^\d{1,20}$/.test(id) ? BigInt(id) : null;
}

function publishNotice(input: NoticeInput): void {
  if (!enabled) return;
  // A notice publishes after notify() awaits the names, a clear at once: a
  // slow name must not land a notice for a message already read behind it.
  const id = messageId(input.kind === "notice" ? input.msg : input.upTo);
  const seen = cleared.get(input.chat);
  if (input.kind === "notice") {
    if (id !== null && seen !== undefined && id <= seen) return;
  } else if (id !== null && (seen === undefined || seen < id)) {
    cleared.set(input.chat, id);
  }
  const notice = { ...input, id: `${BOOT_ID}.${++seq}`, at: Date.now() };
  // The line the reconciliation script matches against the phone's log
  // (frankekn/omarchy-line-android, docs/plan.zh-TW.md §5). Message ids only:
  // a mid never reaches the journal (logmask_test.ts).
  console.log(
    `[notices] ${notice.id} ${notice.kind} ${
      notice.kind === "notice" ? notice.msg : notice.upTo
    } ${notice.at}`,
  );
  ring.push(notice as Notice);
  if (ring.length > NOTICES_MAX) ring = ring.slice(-NOTICES_MAX);
  scheduleNoticesWrite();
  for (const listener of listeners) {
    try {
      listener(notice as Notice);
    } catch {
      // one stalled stream must not stop the others
    }
  }
}

/**
 * What a client that last saw `lastId` missed. No id is a first connect and
 * gets nothing. This boot's id gets what came after it; any other id (an
 * earlier boot, or one that does not parse) gets the whole ring. `gap` says
 * entries it should have had are no longer in the ring.
 */
function noticesSince(
  lastId: string | null,
): { entries: Notice[]; gap: boolean } {
  if (!lastId) return { entries: [], gap: false };
  const prefix = `${BOOT_ID}.`;
  const seqOf = (n: Notice) => Number(n.id.slice(prefix.length));
  const oldest = ring.length ? seqOf(ring[0]) : seq + 1;
  const tail = lastId.startsWith(prefix) ? lastId.slice(prefix.length) : "";
  if (!/^\d{1,15}$/.test(tail)) {
    return { entries: ring.slice(), gap: oldest > 1 };
  }
  const after = Number(tail);
  return {
    entries: ring.filter((n) => seqOf(n) > after),
    gap: after + 1 < oldest,
  };
}

/**
 * A LINE logout ends the account's history here as it does for the events
 * ring: the ring holds its chats' names and message text, and its read
 * cursors would drop the next account's notices in a group both are in.
 * `seq` goes on, so a client's Last-Event-ID still places it and, further
 * behind than what is left, gets `gap`.
 */
function forgetNoticeHistory(): void {
  // Written even when the ring is empty: a restart starts one, while the file
  // still holds the last boot's entries until the next notice.
  ring = [];
  cleared.clear();
  scheduleNoticesWrite();
}

function subscribeNotices(listener: (notice: Notice) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Tests only. */
function resetNotices(): void {
  enabled = false;
  seq = 0;
  ring = [];
  cleared.clear();
  listeners.clear();
  writeEpoch++;
  persistPath = null;
  lastWriteAt = 0;
  if (writeTimer !== null) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
}

export {
  enableNotices,
  flushNoticesFile,
  forgetNoticeHistory,
  noticesEnabled,
  noticesSince,
  publishNotice,
  resetNotices,
  subscribeNotices,
};
export type { Notice };
