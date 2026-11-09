/**
 * The phone's notification stream (web/notices.ts serves it as /api/notices):
 * one entry per message the desktop would have toasted for, before the
 * desktop-only gates, and a `clear` whenever our own read cursor moves, so a
 * chat read anywhere drops its notification.
 *
 * Its own ring, apart from the panel's events.json: a notice would push
 * message events off that ring about half again as fast, and our own reads
 * are withheld from it on purpose (push.ts applyReadOp).
 *
 * Ids are `<bootId>.<seq>`, so a reconnect after a daemon restart replays
 * nothing stale; each notice also carries the LINE message id, which is what
 * the phone dedups on when a restarted daemon is handed old messages again.
 *
 * Dependency direction: a leaf; imports only env.
 */
import { BOOT_ID } from "./env.ts";

/** About ten minutes of the busiest burst seen in production (171/10 min). */
const NOTICES_MAX = 200;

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
const listeners = new Set<(notice: Notice) => void>();

/** daemon.ts turns the stream on with the web page; without it, no ring. */
function enableNotices(): void {
  enabled = true;
}

function noticesEnabled(): boolean {
  return enabled;
}

function publishNotice(input: NoticeInput): void {
  if (!enabled) return;
  const notice = { ...input, id: `${BOOT_ID}.${++seq}`, at: Date.now() };
  // The line the reconciliation script matches against the phone's log
  // (docs/android-shell-plan.zh-TW.md §5). Message ids only: a mid never
  // reaches the journal (logmask_test.ts).
  console.log(
    `[notices] ${notice.id} ${notice.kind} ${
      notice.kind === "notice" ? notice.msg : notice.upTo
    } ${notice.at}`,
  );
  ring.push(notice as Notice);
  if (ring.length > NOTICES_MAX) ring = ring.slice(-NOTICES_MAX);
  for (const listener of listeners) {
    try {
      listener(notice as Notice);
    } catch {
      // one stalled stream must not stop the others
    }
  }
}

/**
 * What a client that last saw `lastId` missed. Another boot's id, or none,
 * gets nothing: the phone refreshes on its own instead of replaying a ring
 * that no longer lines up.
 */
function noticesSince(lastId: string | null): Notice[] {
  if (!lastId) return [];
  const prefix = `${BOOT_ID}.`;
  if (!lastId.startsWith(prefix)) return [];
  const tail = lastId.slice(prefix.length);
  if (!/^\d{1,15}$/.test(tail)) return [];
  const after = Number(tail);
  return ring.filter((n) => Number(n.id.slice(prefix.length)) > after);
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
  listeners.clear();
}

export {
  enableNotices,
  noticesEnabled,
  noticesSince,
  publishNotice,
  resetNotices,
  subscribeNotices,
};
export type { Notice };
