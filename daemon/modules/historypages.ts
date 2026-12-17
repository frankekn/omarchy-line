/** Rebuildable full-message pages. A source stamp is published in the same
 * SQLite transaction as its rows. A missing or stale stamp means use JSONL. */
import type { DatabaseSync } from "node:sqlite";
import {
  comparableLine,
  mergeJsonlRecord,
  MESSAGE_ID_RE,
  messageIdOf,
  parseJsonlLine,
} from "./jsonl.ts";
import type { Json } from "./types.ts";

export const PAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS history_sources (
  my_mid TEXT NOT NULL, chat_mid TEXT NOT NULL,
  size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL, ino INTEGER NOT NULL, usable INTEGER NOT NULL,
  PRIMARY KEY (my_mid, chat_mid)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS history_rows (
  my_mid TEXT NOT NULL, chat_mid TEXT NOT NULL, id TEXT NOT NULL,
  sort_id TEXT, payload TEXT NOT NULL,
  PRIMARY KEY (my_mid, chat_mid, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS history_page ON history_rows(my_mid, chat_mid, sort_id);
`;

// Matching schema versions skip DDL, but may still have lost their page rows.
export const INVALIDATE_EMPTY_PAGES = `
DELETE FROM history_sources WHERE usable = 1 AND size > 0 AND NOT EXISTS (
  SELECT 1 FROM history_rows r WHERE r.my_mid=history_sources.my_mid AND r.chat_mid=history_sources.chat_mid
);
`;

export interface FileStamp {
  size: number;
  mtimeMs: number;
  ino: number;
}

export function stamp(info: Deno.FileInfo): FileStamp {
  return {
    size: info.size,
    mtimeMs: Math.trunc(info.mtime?.getTime() ?? 0),
    ino: info.ino ?? 0,
  };
}

export type PageQuery = { id: string } | { count: number; before?: string };

function sortable(id: string): boolean {
  return MESSAGE_ID_RE.test(id) && (id === "0" || !id.startsWith("0"));
}

export function matchesSource(
  db: DatabaseSync,
  me: string,
  chat: string,
  file: FileStamp,
): boolean {
  return !!db.prepare(
    `SELECT 1 FROM history_sources WHERE my_mid=? AND chat_mid=?
    AND size=? AND mtime_ms=? AND ino=? AND usable=1`,
  ).get(me, chat, file.size, file.mtimeMs, file.ino);
}

export function forgetPages(db: DatabaseSync, me: string, chat: string): void {
  db.prepare("DELETE FROM history_sources WHERE my_mid=? AND chat_mid=?").run(
    me,
    chat,
  );
  db.prepare("DELETE FROM history_rows WHERE my_mid=? AND chat_mid=?").run(
    me,
    chat,
  );
}

/** Fold raw lines in arrival order. A delta reads only the ids it touches.
 * Keep stubs addressable but outside the ordered pages, as in the file store. */
export function pageBatch(
  prior?: (id: string) => { record: Json; ordered: boolean } | null,
) {
  const records = new Map<string, Json>();
  const ordered = new Set<string>();
  function add(line: Json) {
    const id = messageIdOf(line);
    if (!id) return;
    if (prior && !records.has(id)) {
      const old = prior(id);
      if (old) {
        records.set(id, old.record);
        if (old.ordered) ordered.add(id);
      }
    }
    const result = mergeJsonlRecord(records, line);
    if (result.deleted) ordered.delete(id);
    else if (result.full) ordered.add(id);
  }
  return { records, ordered, add };
}

function decode(row: Record<string, unknown>): Json {
  const rec = typeof row.payload === "string"
    ? parseJsonlLine(row.payload)
    : null;
  if (!rec || messageIdOf(rec) !== row.id) {
    throw new Error("Invalid history page row");
  }
  return rec;
}

/** Caller owns the transaction. Never bless a partial delta as a full chat. */
export function savePages(
  db: DatabaseSync,
  me: string,
  chat: string,
  file: FileStamp,
  batch: ReturnType<typeof pageBatch>,
  replace: boolean,
): void {
  if (replace) forgetPages(db, me, chat);
  const put = db.prepare(`INSERT OR REPLACE INTO history_rows
    (my_mid,chat_mid,id,sort_id,payload) VALUES (?,?,?,?,?)`);
  let usable = true;
  for (const [id, rec] of batch.records) {
    // Noncanonical ids need the file store's mixed lexical/numeric ordering.
    if (!sortable(id)) {
      forgetPages(db, me, chat);
      usable = false;
      break;
    }
    put.run(
      me,
      chat,
      id,
      batch.ordered.has(id) ? id.padStart(30, "0") : null,
      comparableLine(rec),
    );
  }
  db.prepare(`INSERT OR REPLACE INTO history_sources
    (my_mid,chat_mid,size,mtime_ms,ino,usable) VALUES (?,?,?,?,?,?)`).run(
    me,
    chat,
    file.size,
    file.mtimeMs,
    file.ino,
    Number(usable),
  );
}

export function appendPages(
  db: DatabaseSync,
  me: string,
  chat: string,
  file: FileStamp,
  lines: Iterable<Json>,
): Map<string, Json> {
  const get = db.prepare(
    "SELECT id,sort_id,payload FROM history_rows WHERE my_mid=? AND chat_mid=? AND id=?",
  );
  const batch = pageBatch((id) => {
    const row = get.get(me, chat, id);
    return row ? { record: decode(row), ordered: row.sort_id !== null } : null;
  });
  for (const line of lines) batch.add(line);
  savePages(db, me, chat, file, batch, false);
  return batch.records;
}

/** undefined means no trustworthy page. An empty array is a known boundary. */
export function readPage(
  db: DatabaseSync,
  me: string,
  chat: string,
  file: FileStamp,
  query: PageQuery,
  recent: Map<string, Json[]>,
): Json[] | undefined {
  // Keep only the last two small pages (head and preceding page). The store
  // checks the archive stamp on every read. Every index write clears recent.
  const key = JSON.stringify([
    me,
    chat,
    file.size,
    file.mtimeMs,
    file.ino,
    query,
  ]);
  const cached = recent.get(key);
  if (cached) return cached.slice();
  if (!matchesSource(db, me, chat, file)) return undefined;
  const id = "id" in query ? query.id : query.before;
  let deletedAnchor = false;
  if (id !== undefined) {
    const row = db.prepare(`SELECT id,sort_id,payload FROM history_rows
      WHERE my_mid=? AND chat_mid=? AND id=?`).get(me, chat, id);
    if (!row) return "id" in query ? [] : undefined;
    const rec = decode(row);
    if ("id" in query) return rec._deleted === true ? [] : [rec];
    deletedAnchor = rec._deleted === true;
    if (row.sort_id === null && !deletedAnchor) return undefined;
  }
  if ("id" in query || !Number.isSafeInteger(query.count) || query.count < 1) {
    return undefined;
  }
  const upper = id === undefined ? "9".repeat(31) : id.padStart(30, "0");
  const rows = db.prepare(`SELECT id,payload FROM history_rows
    WHERE my_mid=? AND chat_mid=? AND sort_id < ? ORDER BY sort_id DESC LIMIT ?`)
    .all(me, chat, upper, query.count);
  if (deletedAnchor && !rows.length) return undefined;
  const result = rows.reverse().map(decode);
  if (
    rows.length > 0 && rows.length <= 100 &&
    rows.reduce((n, row) => n + String(row.payload).length, 0) <= 128 * 1024
  ) {
    if (recent.size >= 2) recent.delete(recent.keys().next().value!);
    recent.set(key, result.slice());
  }
  return result;
}
