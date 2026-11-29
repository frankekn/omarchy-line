/**
 * Rebuildable SQLite + FTS5 query index over the persistent JSONL store.
 *
 * JSONL (`messages/<myMid>/<chatMid>.jsonl`) stays the durable append-only
 * archive. This module maintains `index.db` (WAL mode + FTS5 trigram) as a
 * fast query engine that syncs incrementally by `(size, mtime_ms)` and via
 * live write-observer hooks, and automatically rebuilds on corruption or schema
 * version change.
 *
 * Dependency direction: imports only search.ts, store.ts (sealedVersion), and
 * types.ts. Never imports env/state/session.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { pooledMap } from "../pool.ts";
import {
  idSortKey,
  isRecordUnsent,
  JSONL_FILE_RE,
  MEDIA_CONTENT_TYPES,
  mergeJsonlRecord,
  messageIdOf,
  parseJsonlLine,
  sealedVersion,
  SEGMENT_RE,
} from "./jsonl.ts";
import {
  foldedIndex,
  type SearchArgs,
  type SearchHit,
  type SearchResult,
  SNIPPET_MAX,
  snippetOf,
} from "./search.ts";
import {
  checkpointWalIfLarge,
  closeQuietly,
  isRecoverableDbCorruption,
  openVersionedDatabase,
  removeDbFiles,
  WAL_JOURNAL_SIZE_LIMIT,
} from "./sqlite.ts";
import type { MessageStoreObserver } from "./store.ts";
import type { Json } from "./types.ts";

const SCHEMA_VERSION = 2;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const CHECKPOINT_EVERY_WRITES = 50;
const INDEX_STAT_WIDTH = 16;
const MAX_TAIL_BYTES = 2 * 1024 * 1024;

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA journal_size_limit = ${WAL_JOURNAL_SIZE_LIMIT};

CREATE TABLE IF NOT EXISTS indexed_files (
  my_mid TEXT NOT NULL,
  chat_mid TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  ino INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (my_mid, chat_mid)
);

CREATE TABLE IF NOT EXISTS messages (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  my_mid TEXT NOT NULL,
  chat_mid TEXT NOT NULL,
  id TEXT NOT NULL,
  id_sort TEXT NOT NULL,
  sender_mid TEXT NOT NULL DEFAULT '',
  created_time INTEGER NOT NULL DEFAULT 0,
  content_type TEXT NOT NULL DEFAULT 'NONE',
  text TEXT NOT NULL DEFAULT '',
  file_name TEXT NOT NULL DEFAULT '',
  file_size INTEGER NOT NULL DEFAULT 0,
  unsent INTEGER NOT NULL DEFAULT 0,
  recalled_text TEXT NOT NULL DEFAULT '',
  edited INTEGER NOT NULL DEFAULT 0,
  has_media INTEGER NOT NULL DEFAULT 0,
  sealed_version TEXT NOT NULL DEFAULT '',
  UNIQUE (my_mid, chat_mid, id)
);

CREATE INDEX IF NOT EXISTS idx_messages_account_time
  ON messages (my_mid, unsent, created_time DESC, id_sort DESC);
CREATE INDEX IF NOT EXISTS idx_messages_chat_time
  ON messages (my_mid, chat_mid, unsent, created_time DESC, id_sort DESC);
CREATE INDEX IF NOT EXISTS idx_messages_sender
  ON messages (my_mid, sender_mid, unsent, created_time DESC, id_sort DESC);
CREATE INDEX IF NOT EXISTS idx_messages_type
  ON messages (my_mid, content_type, unsent, created_time DESC, id_sort DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text,
  file_name,
  content='messages',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_cjk_fts USING fts5(
  text,
  file_name,
  content='',
  contentless_delete=1,
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, text, file_name)
  VALUES (new.rowid, new.text, new.file_name);
END;

CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text, file_name)
  VALUES ('delete', old.rowid, old.text, old.file_name);
END;

CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF text, file_name ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, text, file_name)
  VALUES ('delete', old.rowid, old.text, old.file_name);
  INSERT INTO messages_fts(rowid, text, file_name)
  VALUES (new.rowid, new.text, new.file_name);
END;

PRAGMA user_version = ${SCHEMA_VERSION};
`;

interface IndexedFileRow {
  chat_mid: string;
  size: number;
  mtime_ms: number;
  ino: number;
}

interface MessageRow {
  chat_mid: string;
  id: string;
  id_sort: string;
  sender_mid: string;
  created_time: number;
  content_type: string;
  text: string;
  file_name: string;
  has_media: number;
}

interface IndexedRecord {
  id: string;
  idSort: string;
  senderMid: string;
  createdTime: number;
  contentType: string;
  text: string;
  fileName: string;
  fileSize: number;
  unsent: number;
  recalledText: string;
  edited: number;
  hasMedia: number;
  sealedVersion: string;
}

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function isCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x3040 && cp <= 0x309f) ||
    (cp >= 0x30a0 && cp <= 0x30ff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2ebef)
  );
}

/** Space-separated unique 2-character CJK bigrams for contentless FTS5. */
function cjkBigrams(text: string): string {
  if (!text || isAscii(text)) return "";
  let prevChar = "";
  let prevIsCjk = false;
  let seen: Set<string> | null = null;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (isCjkCodePoint(cp)) {
      if (prevIsCjk) {
        if (!seen) seen = new Set();
        seen.add(prevChar + ch);
      }
      prevChar = ch;
      prevIsCjk = true;
    } else {
      prevIsCjk = false;
    }
  }
  return seen ? Array.from(seen).join(" ") : "";
}

function extractSingleCjkBigram(query: string): string | null {
  const chars = [...query];
  if (chars.length !== 2) return null;
  const cp0 = chars[0].codePointAt(0);
  const cp1 = chars[1].codePointAt(0);
  if (
    cp0 === undefined || cp1 === undefined ||
    !isCjkCodePoint(cp0) || !isCjkCodePoint(cp1)
  ) {
    return null;
  }
  return query;
}

/**
 * Read bytes appended strictly after a newline boundary (`prevSize - 1` == `\n`),
 * returning null on partial/corrupt slices so the caller falls back to full reindex.
 */
async function readTailDelta(
  path: string,
  prevSize: number,
  nextSize: number,
): Promise<string | null> {
  if (prevSize <= 0 || nextSize <= prevSize) return null;
  if (nextSize - prevSize > MAX_TAIL_BYTES) return null;
  try {
    const file = await Deno.open(path, { read: true });
    try {
      const buf = new Uint8Array(nextSize - prevSize + 1);
      await file.seek(prevSize - 1, Deno.SeekMode.Start);
      let offset = 0;
      while (offset < buf.length) {
        const n = await file.read(buf.subarray(offset));
        if (n === null) break;
        offset += n;
      }
      if (offset < 2 || buf[0] !== 0x0a || buf[offset - 1] !== 0x0a) {
        return null;
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(
        buf.subarray(1, offset),
      );
    } finally {
      file.close();
    }
  } catch {
    return null;
  }
}

function mergeFileLines(text: string): Map<string, Json> {
  const recs = new Map<string, Json>();
  for (const raw of text.split("\n")) {
    const t = raw.trim();
    if (!t) continue;
    const line = parseJsonlLine(t);
    if (!line) continue;
    mergeJsonlRecord(recs, line, { ignoreReactions: true });
  }
  for (const [id, rec] of recs) {
    if (rec._deleted === true) recs.delete(id);
  }
  return recs;
}

function toIndexedRecord(rec: Json): IndexedRecord | null {
  const idRaw = rec.id;
  if (idRaw === undefined || idRaw === null) return null;
  const id = String(idRaw);
  if (!id) return null;

  const meta = rec.contentMetadata && typeof rec.contentMetadata === "object"
    ? rec.contentMetadata as Json
    : {};
  const plain = rec._plain && typeof rec._plain === "object"
    ? rec._plain as Json
    : null;
  const plainMeta =
    plain?.contentMetadata && typeof plain.contentMetadata === "object"
      ? plain.contentMetadata as Json
      : null;

  const unsent = isRecordUnsent(rec) ? 1 : 0;
  const contentType = String(rec.contentType ?? "NONE");
  const rawText = typeof plain?.text === "string"
    ? plain.text
    : typeof rec.text === "string"
    ? rec.text
    : "";
  const rawFileName = typeof meta.FILE_NAME === "string"
    ? meta.FILE_NAME
    : typeof plainMeta?.FILE_NAME === "string"
    ? plainMeta.FILE_NAME
    : "";
  const text = unsent ? "" : rawText;
  const fileName = unsent ? "" : rawFileName;
  const recalledText = unsent ? (rawText || rawFileName) : "";

  const time = Number(rec.createdTime ?? 0);
  const fileSize = Number(meta.FILE_SIZE ?? 0);
  const edited =
    rec.updatedTime !== undefined || meta.UPDATED_TIME !== undefined ? 1 : 0;

  return {
    id,
    idSort: idSortKey(id),
    senderMid: typeof rec.from === "string" ? rec.from : "",
    createdTime: Number.isFinite(time) ? Math.trunc(time) : 0,
    contentType,
    text,
    fileName,
    fileSize: Number.isFinite(fileSize) && fileSize > 0
      ? Math.trunc(fileSize)
      : 0,
    unsent,
    recalledText,
    edited,
    hasMedia: MEDIA_CONTENT_TYPES.has(contentType) ? 1 : 0,
    sealedVersion: sealedVersion(rec),
  };
}

function openDatabase(dbPath: string, busyTimeoutMs: number): DatabaseSync {
  return openVersionedDatabase(dbPath, {
    schemaVersion: SCHEMA_VERSION,
    schemaSql: SCHEMA_SQL,
    busyTimeoutMs,
    validate: (db) => {
      db.prepare(
        "SELECT my_mid, chat_mid, id, recalled_text FROM messages LIMIT 1",
      ).get();
      db.prepare(
        "SELECT my_mid, chat_mid, size, mtime_ms, ino FROM indexed_files LIMIT 1",
      ).get();
      db.prepare(
        "SELECT rowid FROM messages_cjk_fts LIMIT 1",
      ).get();
    },
  });
}

export interface RecalledRecord {
  chat: string;
  id: string;
  from: string;
  time: number;
  contentType: string;
  recalledText: string;
}

export interface MessageIndex {
  readonly storeObserver: MessageStoreObserver;
  syncAccount(myMid: string, messagesRoot: string): Promise<void>;
  search(
    myMid: string,
    args: SearchArgs,
    isHidden: (chat: string) => boolean,
  ): SearchResult;
  /** Opt-in local inspection of archived pre-recall message contents. */
  listRecalled(
    myMid: string,
    opts?: { chat?: string; messageId?: string; limit?: number },
  ): RecalledRecord[];
  /** Test/inspection helper returning archived row details including recalled_text. */
  getMessageRow(
    myMid: string,
    chatMid: string,
    id: string,
  ): Record<string, unknown> | null;
  deleteMessage(myMid: string, chatMid: string, id: string): void;
  deleteChat(myMid: string, chatMid: string): void;
  close(): void;
}

export function createMessageIndex(
  dbPath: string,
  opts: { busyTimeoutMs?: number } = {},
): MessageIndex {
  const rawBusy = opts.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  const busyTimeoutMs = Number.isFinite(rawBusy)
    ? Math.max(0, Math.trunc(rawBusy))
    : DEFAULT_BUSY_TIMEOUT_MS;
  let db: DatabaseSync | null = null;
  let writesSinceCheckpoint = 0;

  function ensureDb(): DatabaseSync {
    if (!db) db = openDatabase(dbPath, busyTimeoutMs);
    return db;
  }

  function resetDbOnFailure(err: unknown): never {
    closeQuietly(db);
    db = null;
    if (isRecoverableDbCorruption(err)) {
      writesSinceCheckpoint = 0;
      removeDbFiles(dbPath);
    }
    throw err;
  }

  function noteWriteForCheckpoint(database: DatabaseSync): void {
    writesSinceCheckpoint++;
    if (writesSinceCheckpoint >= CHECKPOINT_EVERY_WRITES) {
      writesSinceCheckpoint = 0;
      checkpointWalIfLarge(database, dbPath);
    }
  }

  interface CjkFtsRow {
    rowid: number | bigint;
    text: string;
    file_name: string;
  }

  function deleteCjkFtsRowids(
    database: DatabaseSync,
    rowids: Array<number | bigint>,
  ): void {
    if (!rowids.length) return;
    const delStmt = database.prepare(
      "DELETE FROM messages_cjk_fts WHERE rowid = ?",
    );
    for (const rowid of rowids) delStmt.run(rowid);
  }

  function syncCjkFtsRows(
    database: DatabaseSync,
    rows: CjkFtsRow[],
    cleanExisting: boolean,
  ): void {
    if (!rows.length) return;
    const delStmt = cleanExisting
      ? database.prepare("DELETE FROM messages_cjk_fts WHERE rowid = ?")
      : null;
    const insStmt = database.prepare(
      "INSERT INTO messages_cjk_fts(rowid, text, file_name) VALUES (?, ?, ?)",
    );
    for (const row of rows) {
      if (delStmt) delStmt.run(row.rowid);
      const tb = cjkBigrams(row.text);
      const fb = cjkBigrams(row.file_name);
      if (tb || fb) insStmt.run(row.rowid, tb, fb);
    }
  }

  function applyPlainUpdate(
    database: DatabaseSync,
    myMid: string,
    chatMid: string,
    id: string,
    text: string,
    fileName: string,
    expectedSealedVersion?: string,
  ): void {
    const versionClause = expectedSealedVersion
      ? " AND sealed_version = ?"
      : "";
    const changed: CjkFtsRow[] = [];
    if (text) {
      const params: SQLInputValue[] = expectedSealedVersion
        ? [text, myMid, chatMid, id, expectedSealedVersion]
        : [text, myMid, chatMid, id];
      const rows = database.prepare(
        `UPDATE messages SET text = ?
         WHERE my_mid = ? AND chat_mid = ? AND id = ? AND unsent = 0${versionClause}
         RETURNING rowid, text, file_name`,
      ).all(...params) as unknown as CjkFtsRow[];
      changed.push(...rows);
    }
    if (fileName) {
      const params: SQLInputValue[] = expectedSealedVersion
        ? [fileName, myMid, chatMid, id, expectedSealedVersion]
        : [fileName, myMid, chatMid, id];
      const rows = database.prepare(
        `UPDATE messages SET file_name = ?
         WHERE my_mid = ? AND chat_mid = ? AND id = ? AND unsent = 0${versionClause}
         RETURNING rowid, text, file_name`,
      ).all(...params) as unknown as CjkFtsRow[];
      changed.push(...rows);
    }
    syncCjkFtsRows(database, changed, true);
  }

  function upsertRecords(
    database: DatabaseSync,
    myMid: string,
    chatMid: string,
    records: IndexedRecord[],
    cleanExisting = true,
  ): void {
    const stmt = database.prepare(`
      INSERT INTO messages (
        my_mid, chat_mid, id, id_sort, sender_mid, created_time,
        content_type, text, file_name, file_size, unsent, recalled_text,
        edited, has_media, sealed_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(my_mid, chat_mid, id) DO UPDATE SET
        id_sort = excluded.id_sort,
        sender_mid = CASE WHEN excluded.sender_mid != '' THEN excluded.sender_mid ELSE messages.sender_mid END,
        created_time = CASE WHEN excluded.created_time > 0 THEN excluded.created_time ELSE messages.created_time END,
        content_type = CASE WHEN excluded.unsent = 1 AND excluded.content_type = 'NONE' AND messages.content_type != 'NONE' THEN messages.content_type ELSE excluded.content_type END,
        unsent = MAX(messages.unsent, excluded.unsent),
        recalled_text = CASE
          WHEN MAX(messages.unsent, excluded.unsent) = 1 THEN
            CASE
              WHEN messages.recalled_text != '' THEN messages.recalled_text
              WHEN messages.text != '' THEN messages.text
              WHEN messages.file_name != '' THEN messages.file_name
              ELSE excluded.recalled_text
            END
          ELSE messages.recalled_text
        END,
        text = CASE
          WHEN MAX(messages.unsent, excluded.unsent) = 1 THEN ''
          WHEN excluded.text = '' AND excluded.sealed_version != '' AND excluded.sealed_version = messages.sealed_version THEN messages.text
          ELSE excluded.text
        END,
        file_name = CASE
          WHEN MAX(messages.unsent, excluded.unsent) = 1 THEN ''
          WHEN excluded.file_name = '' AND excluded.sealed_version != '' AND excluded.sealed_version = messages.sealed_version THEN messages.file_name
          ELSE excluded.file_name
        END,
        file_size = CASE WHEN excluded.file_size > 0 THEN excluded.file_size ELSE messages.file_size END,
        edited = MAX(messages.edited, excluded.edited),
        has_media = CASE WHEN excluded.unsent = 1 AND excluded.has_media = 0 THEN messages.has_media ELSE excluded.has_media END,
        sealed_version = CASE WHEN excluded.sealed_version != '' THEN excluded.sealed_version ELSE messages.sealed_version END
      RETURNING rowid, text, file_name
    `);

    const changedRows: CjkFtsRow[] = [];
    for (const r of records) {
      const row = stmt.get(
        myMid,
        chatMid,
        r.id,
        r.idSort,
        r.senderMid,
        r.createdTime,
        r.contentType,
        r.text,
        r.fileName,
        r.fileSize,
        r.unsent,
        r.recalledText,
        r.edited,
        r.hasMedia,
        r.sealedVersion,
      ) as unknown as CjkFtsRow | undefined;
      if (row) changedRows.push(row);
    }
    syncCjkFtsRows(database, changedRows, cleanExisting);
  }

  function runInTransaction(database: DatabaseSync, fn: () => void): void {
    database.exec("BEGIN");
    try {
      fn();
      database.exec("COMMIT");
    } catch (e) {
      try {
        database.exec("ROLLBACK");
      } catch { /* already rolled back */ }
      throw e;
    }
  }

  const storeObserver: MessageStoreObserver = {
    onAppend(myMid, chat, records) {
      if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chat)) return;
      const indexed = records
        .map(toIndexedRecord)
        .filter((r): r is IndexedRecord => r !== null);
      if (!indexed.length) return;
      const database = ensureDb();
      runInTransaction(database, () => {
        upsertRecords(database, myMid, chat, indexed);
      });
      noteWriteForCheckpoint(database);
    },
    onPlain(myMid, chat, id, fields) {
      if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chat) || !id) return;
      const text = typeof fields.text === "string" ? fields.text : "";
      const meta = fields.contentMetadata &&
          typeof fields.contentMetadata === "object"
        ? fields.contentMetadata as Json
        : null;
      const fileName = typeof meta?.FILE_NAME === "string"
        ? meta.FILE_NAME
        : "";
      if (!text && !fileName) return;
      const database = ensureDb();
      runInTransaction(database, () => {
        applyPlainUpdate(database, myMid, chat, id, text, fileName);
      });
      noteWriteForCheckpoint(database);
    },
    onTombstone(myMid, chat, id) {
      if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chat) || !id) return;
      const database = ensureDb();
      const stub: IndexedRecord = {
        id,
        idSort: idSortKey(id),
        senderMid: "",
        createdTime: 0,
        contentType: "NONE",
        text: "",
        fileName: "",
        fileSize: 0,
        unsent: 1,
        recalledText: "",
        edited: 0,
        hasMedia: 0,
        sealedVersion: "",
      };
      runInTransaction(database, () => {
        upsertRecords(database, myMid, chat, [stub]);
      });
      noteWriteForCheckpoint(database);
    },
    onDeleteMessage(myMid, chat, id) {
      deleteMessage(myMid, chat, id);
    },
    onDeleteChat(myMid, chat) {
      deleteChat(myMid, chat);
    },
    onFileSynced(myMid, chat, prevSize, stat) {
      if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chat)) return;
      if (stat.size <= prevSize) return;
      try {
        const database = ensureDb();
        if (prevSize === 0) {
          database.prepare(
            `INSERT INTO indexed_files (my_mid, chat_mid, size, mtime_ms, ino)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(my_mid, chat_mid) DO UPDATE SET
               size = excluded.size,
               mtime_ms = excluded.mtime_ms,
               ino = excluded.ino
             WHERE indexed_files.size = 0`,
          ).run(myMid, chat, stat.size, stat.mtimeMs, stat.ino);
        } else {
          database.prepare(
            `UPDATE indexed_files
             SET size = ?, mtime_ms = ?, ino = ?
             WHERE my_mid = ? AND chat_mid = ? AND size = ?`,
          ).run(stat.size, stat.mtimeMs, stat.ino, myMid, chat, prevSize);
        }
      } catch {
        // Non-fatal: syncAccount reconciles against disk on its next pass.
      }
    },
  };

  function deleteMessage(myMid: string, chatMid: string, id: string): void {
    if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chatMid) || !id) return;
    try {
      const database = ensureDb();
      runInTransaction(database, () => {
        const deleted = database.prepare(
          `DELETE FROM messages WHERE my_mid = ? AND chat_mid = ? AND id = ?
           RETURNING rowid`,
        ).all(myMid, chatMid, id) as unknown as {
          rowid: number | bigint;
        }[];
        deleteCjkFtsRowids(database, deleted.map((r) => r.rowid));
      });
      noteWriteForCheckpoint(database);
    } catch (err) {
      resetDbOnFailure(err);
    }
  }

  function deleteChat(myMid: string, chatMid: string): void {
    if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chatMid)) return;
    try {
      const database = ensureDb();
      runInTransaction(database, () => {
        const deleted = database.prepare(
          `DELETE FROM messages WHERE my_mid = ? AND chat_mid = ?
           RETURNING rowid`,
        ).all(myMid, chatMid) as unknown as {
          rowid: number | bigint;
        }[];
        deleteCjkFtsRowids(database, deleted.map((r) => r.rowid));
        database.prepare(
          "DELETE FROM indexed_files WHERE my_mid = ? AND chat_mid = ?",
        ).run(myMid, chatMid);
      });
      noteWriteForCheckpoint(database);
    } catch (err) {
      resetDbOnFailure(err);
    }
  }

  function applyTailIncremental(
    database: DatabaseSync,
    myMid: string,
    chatMid: string,
    info: { size: number; mtimeMs: number; ino: number },
    tailText: string,
  ): boolean {
    const merged = new Map<string, Json>();
    const deletedIds = new Set<string>();
    const plainUpdates: Array<{
      id: string;
      text: string;
      fileName: string;
      of: string;
    }> = [];

    for (const raw of tailText.split("\n")) {
      const t = raw.trim();
      if (!t) continue;
      const line = parseJsonlLine(t);
      if (!line) return false;
      if (line._deleted === true) {
        const id = messageIdOf(line);
        if (id) deletedIds.add(id);
        mergeJsonlRecord(merged, line, { ignoreReactions: true });
        continue;
      }
      if (Array.isArray(line._reactions)) continue;
      if (line._plain && typeof line._plain === "object") {
        const id = messageIdOf(line);
        if (!id) continue;
        if (merged.has(id)) {
          mergeJsonlRecord(merged, line, { ignoreReactions: true });
        } else if (
          !deletedIds.has(id) &&
          typeof line._of === "string" &&
          line._of.length > 0
        ) {
          const plain = line._plain as Json;
          const meta = plain.contentMetadata &&
              typeof plain.contentMetadata === "object"
            ? plain.contentMetadata as Json
            : null;
          plainUpdates.push({
            id,
            text: typeof plain.text === "string" ? plain.text : "",
            fileName: typeof meta?.FILE_NAME === "string" ? meta.FILE_NAME : "",
            of: line._of,
          });
        }
        continue;
      }
      mergeJsonlRecord(merged, line, { ignoreReactions: true });
    }

    const records: IndexedRecord[] = [];
    for (const rec of merged.values()) {
      if (rec._deleted === true) continue;
      const idx = toIndexedRecord(rec);
      if (idx) records.push(idx);
    }

    runInTransaction(database, () => {
      if (deletedIds.size) {
        const delStmt = database.prepare(
          `DELETE FROM messages WHERE my_mid = ? AND chat_mid = ? AND id = ?
           RETURNING rowid`,
        );
        const delRowids: Array<number | bigint> = [];
        for (const id of deletedIds) {
          const rows = delStmt.all(myMid, chatMid, id) as unknown as {
            rowid: number | bigint;
          }[];
          for (const row of rows) delRowids.push(row.rowid);
        }
        deleteCjkFtsRowids(database, delRowids);
      }
      if (records.length) {
        upsertRecords(database, myMid, chatMid, records, true);
      }
      for (const u of plainUpdates) {
        if (u.text || u.fileName) {
          applyPlainUpdate(
            database,
            myMid,
            chatMid,
            u.id,
            u.text,
            u.fileName,
            u.of,
          );
        }
      }
      database.prepare(
        `INSERT INTO indexed_files (my_mid, chat_mid, size, mtime_ms, ino)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(my_mid, chat_mid) DO UPDATE SET
           size = excluded.size,
           mtime_ms = excluded.mtime_ms,
           ino = excluded.ino`,
      ).run(myMid, chatMid, info.size, info.mtimeMs, info.ino);
    });
    return true;
  }

  async function syncAccount(
    myMid: string,
    messagesRoot: string,
  ): Promise<void> {
    if (!SEGMENT_RE.test(myMid)) return;
    const dir = `${messagesRoot}/${myMid}`;
    const diskFiles = new Map<
      string,
      { path: string; size: number; mtimeMs: number; ino: number }
    >();
    try {
      const entries: Array<[string, string]> = [];
      for await (const entry of Deno.readDir(dir)) {
        if (!entry.isFile || entry.isSymlink) continue;
        const m = JSONL_FILE_RE.exec(entry.name);
        if (!m) continue;
        entries.push([m[1], `${dir}/${entry.name}`]);
      }
      const stats = await pooledMap(
        entries,
        INDEX_STAT_WIDTH,
        async ([chatMid, path]) => {
          const st = await Deno.lstat(path).catch(() => null);
          if (!st?.isFile) return null;
          return {
            chatMid,
            path,
            size: st.size,
            mtimeMs: Math.trunc(st.mtime?.getTime() ?? 0),
            ino: st.ino ?? 0,
          };
        },
      );
      for (const item of stats ?? []) {
        if (!item) continue;
        diskFiles.set(item.chatMid, {
          path: item.path,
          size: item.size,
          mtimeMs: item.mtimeMs,
          ino: item.ino,
        });
      }
    } catch {
      return;
    }

    try {
      const database = ensureDb();
      const existingRows = database.prepare(
        "SELECT chat_mid, size, mtime_ms, ino FROM indexed_files WHERE my_mid = ?",
      ).all(myMid) as unknown as IndexedFileRow[];
      const indexedByChat = new Map(
        existingRows.map((r) => [
          r.chat_mid,
          { size: r.size, mtimeMs: r.mtime_ms, ino: r.ino },
        ]),
      );

      // Prune chats whose files were deleted from disk.
      const removedChats = existingRows
        .map((r) => r.chat_mid)
        .filter((chatMid) => !diskFiles.has(chatMid));
      if (removedChats.length) {
        runInTransaction(database, () => {
          const delMsg = database.prepare(
            "DELETE FROM messages WHERE my_mid = ? AND chat_mid = ? RETURNING rowid",
          );
          const delFile = database.prepare(
            "DELETE FROM indexed_files WHERE my_mid = ? AND chat_mid = ?",
          );
          const delRowids: Array<number | bigint> = [];
          for (const chatMid of removedChats) {
            const rows = delMsg.all(myMid, chatMid) as unknown as {
              rowid: number | bigint;
            }[];
            for (const row of rows) delRowids.push(row.rowid);
            delFile.run(myMid, chatMid);
          }
          deleteCjkFtsRowids(database, delRowids);
        });
      }

      for (const [chatMid, info] of diskFiles) {
        const prev = indexedByChat.get(chatMid);
        if (
          prev && prev.size === info.size &&
          prev.mtimeMs === info.mtimeMs && prev.ino === info.ino
        ) {
          continue;
        }
        if (
          prev && prev.ino > 0 && prev.ino === info.ino &&
          info.size > prev.size
        ) {
          const tail = await readTailDelta(info.path, prev.size, info.size);
          if (
            tail !== null &&
            applyTailIncremental(database, myMid, chatMid, info, tail)
          ) {
            continue;
          }
        }
        let text = "";
        try {
          text = await Deno.readTextFile(info.path);
        } catch {
          continue;
        }
        const merged = mergeFileLines(text);
        const records: IndexedRecord[] = [];
        for (const rec of merged.values()) {
          const idx = toIndexedRecord(rec);
          if (idx) records.push(idx);
        }
        runInTransaction(database, () => {
          const deleted = database.prepare(
            "DELETE FROM messages WHERE my_mid = ? AND chat_mid = ? RETURNING rowid",
          ).all(myMid, chatMid) as unknown as { rowid: number | bigint }[];
          deleteCjkFtsRowids(database, deleted.map((r) => r.rowid));
          if (records.length) {
            upsertRecords(database, myMid, chatMid, records, false);
          }
          database.prepare(
            `INSERT INTO indexed_files (my_mid, chat_mid, size, mtime_ms, ino)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(my_mid, chat_mid) DO UPDATE SET
               size = excluded.size,
               mtime_ms = excluded.mtime_ms,
               ino = excluded.ino`,
          ).run(myMid, chatMid, info.size, info.mtimeMs, info.ino);
        });
      }
      checkpointWalIfLarge(database, dbPath);
    } catch (err) {
      resetDbOnFailure(err);
    }
  }

  function search(
    myMid: string,
    args: SearchArgs,
    isHidden: (chat: string) => boolean,
  ): SearchResult {
    const empty: SearchResult = {
      hits: [],
      partial: false,
      more: false,
      scanned: 0,
    };
    if (!SEGMENT_RE.test(myMid)) return empty;
    try {
      const database = ensureDb();

      const scannedRow = args.chat
        ? database.prepare(
          "SELECT COUNT(*) AS n FROM indexed_files WHERE my_mid = ? AND chat_mid = ?",
        ).get(myMid, args.chat) as unknown as { n?: number } | undefined
        : database.prepare(
          "SELECT COUNT(*) AS n FROM indexed_files WHERE my_mid = ?",
        ).get(myMid) as unknown as { n?: number } | undefined;
      let scanned = Number(scannedRow?.n ?? 0);
      if (scanned === 0) {
        const msgChats = args.chat
          ? database.prepare(
            "SELECT COUNT(DISTINCT chat_mid) AS n FROM messages WHERE my_mid = ? AND chat_mid = ?",
          ).get(myMid, args.chat) as unknown as { n?: number } | undefined
          : database.prepare(
            "SELECT COUNT(DISTINCT chat_mid) AS n FROM messages WHERE my_mid = ?",
          ).get(myMid) as unknown as { n?: number } | undefined;
        scanned = Number(msgChats?.n ?? 0);
      }

      const conditions: string[] = ["m.my_mid = ?", "m.unsent = 0"];
      const baseParams: SQLInputValue[] = [myMid];

      if (args.chat) {
        conditions.push("m.chat_mid = ?");
        baseParams.push(args.chat);
      }
      if (args.from) {
        conditions.push("m.sender_mid = ?");
        baseParams.push(args.from);
      }
      if (args.since && args.since > 0) {
        conditions.push("m.created_time >= ?");
        baseParams.push(args.since);
      }
      if (args.before > 0) {
        conditions.push("m.created_time < ?");
        baseParams.push(args.before);
      }
      if (args.hasMedia) {
        conditions.push("m.has_media = 1");
      }
      if (!args.contentType) {
        if (!args.hasMedia) {
          conditions.push("m.content_type = 'NONE'");
        }
      } else if (args.contentType !== "ALL") {
        conditions.push("m.content_type = ?");
        baseParams.push(args.contentType);
      }

      const includeMeta = Boolean(args.contentType || args.hasMedia);
      const searchFileNames = Boolean(args.contentType || args.hasMedia);
      const q = args.q;
      const needle = q.toLowerCase();
      const cpLen = [...q].length;
      const ascii = isAscii(q);
      const hasNonAsciiCased = !ascii &&
        q.toLowerCase() !== q.toUpperCase();
      const useFts = cpLen >= 3 && !hasNonAsciiCased;
      const cjkBigram = !hasNonAsciiCased && cpLen === 2
        ? extractSingleCjkBigram(q)
        : null;

      let joinFts = "";
      if (q !== "") {
        if (useFts) {
          joinFts = "JOIN messages_fts ON messages_fts.rowid = m.rowid";
          const lit = `"${q.replaceAll('"', '""')}"`;
          const ftsExpr = searchFileNames ? lit : `text : ${lit}`;
          conditions.push("messages_fts MATCH ?");
          baseParams.push(ftsExpr);
        } else if (cjkBigram) {
          joinFts = "JOIN messages_cjk_fts ON messages_cjk_fts.rowid = m.rowid";
          const lit = `"${cjkBigram}"`;
          const ftsExpr = searchFileNames ? lit : `text : ${lit}`;
          conditions.push("messages_cjk_fts MATCH ?");
          baseParams.push(ftsExpr);
          if (searchFileNames) {
            conditions.push(
              "(INSTR(m.text, ?) > 0 OR INSTR(m.file_name, ?) > 0)",
            );
            baseParams.push(q, q);
          } else {
            conditions.push("INSTR(m.text, ?) > 0");
            baseParams.push(q);
          }
        } else if (ascii) {
          if (searchFileNames) {
            conditions.push(
              "(INSTR(LOWER(m.text), ?) > 0 OR INSTR(LOWER(m.file_name), ?) > 0)",
            );
            baseParams.push(needle, needle);
          } else {
            conditions.push("INSTR(LOWER(m.text), ?) > 0");
            baseParams.push(needle);
          }
        } else if (!hasNonAsciiCased) {
          if (searchFileNames) {
            conditions.push(
              "(INSTR(m.text, ?) > 0 OR INSTR(m.file_name, ?) > 0)",
            );
            baseParams.push(q, q);
          } else {
            conditions.push("INSTR(m.text, ?) > 0");
            baseParams.push(q);
          }
        }
      }

      const whereSql = conditions.join(" AND ");
      const batchSize = Math.max(args.limit * 4, 200);
      const hits: SearchHit[] = [];
      let cursorTime: number | null = null;
      let cursorIdSort: string | null = null;

      for (;;) {
        const pageCond = cursorTime !== null && cursorIdSort !== null
          ? " AND (m.created_time < ? OR (m.created_time = ? AND m.id_sort < ?))"
          : "";
        const sql = `
        SELECT m.chat_mid, m.id, m.id_sort, m.sender_mid, m.created_time,
               m.content_type, m.text, m.file_name, m.has_media
        FROM messages m
        ${joinFts}
        WHERE ${whereSql}${pageCond}
        ORDER BY m.created_time DESC, m.id_sort DESC
        LIMIT ?
      `;
        const params: SQLInputValue[] = cursorTime !== null &&
            cursorIdSort !== null
          ? [...baseParams, cursorTime, cursorTime, cursorIdSort, batchSize]
          : [...baseParams, batchSize];
        const rows = database.prepare(sql).all(
          ...params,
        ) as unknown as MessageRow[];
        if (!rows.length) break;

        for (const row of rows) {
          cursorTime = row.created_time;
          cursorIdSort = row.id_sort;

          if (!args.chat && isHidden(row.chat_mid)) continue;

          let snippet = "";
          let match: [number, number] = [0, 0];
          if (q === "") {
            const display = row.text || row.file_name || "";
            const clipped = display.length > SNIPPET_MAX
              ? display.slice(0, SNIPPET_MAX) + "…"
              : display;
            snippet = clipped.replace(/[\r\n\t]/g, " ");
          } else {
            let matchedText = row.text;
            let at = matchedText ? foldedIndex(matchedText, needle) : null;
            if (!at && searchFileNames && row.file_name) {
              matchedText = row.file_name;
              at = foldedIndex(matchedText, needle);
            }
            if (!at) continue;
            const s = snippetOf(matchedText, at[0], at[1]);
            snippet = s.snippet;
            match = s.match;
          }

          const hit: SearchHit = {
            chat: row.chat_mid,
            id: row.id,
            time: row.created_time,
            from: row.sender_mid,
            snippet,
            match,
          };
          if (includeMeta || row.content_type !== "NONE") {
            hit.contentType = row.content_type;
            if (row.file_name) hit.fileName = row.file_name;
            if (row.has_media) hit.hasMedia = true;
          }
          hits.push(hit);
          if (hits.length > args.limit) break;
        }

        if (hits.length > args.limit || rows.length < batchSize) break;
      }

      const more = hits.length > args.limit;
      return {
        hits: hits.slice(0, args.limit),
        partial: false,
        more,
        scanned,
      };
    } catch (err) {
      resetDbOnFailure(err);
    }
  }

  function listRecalled(
    myMid: string,
    opts: { chat?: string; messageId?: string; limit?: number } = {},
  ): RecalledRecord[] {
    if (!SEGMENT_RE.test(myMid)) return [];
    try {
      const database = ensureDb();
      const rawLimit = opts.limit ?? 30;
      const limit = Math.max(
        1,
        Math.min(100, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 30),
      );
      const conds: string[] = [
        "my_mid = ?",
        "unsent = 1",
        "recalled_text != ''",
      ];
      const params: SQLInputValue[] = [myMid];
      if (opts.chat && SEGMENT_RE.test(opts.chat)) {
        conds.push("chat_mid = ?");
        params.push(opts.chat);
      }
      if (opts.messageId && /^\d{1,30}$/.test(opts.messageId)) {
        conds.push("id = ?");
        params.push(opts.messageId);
      }
      params.push(limit);
      const rows = database.prepare(
        `SELECT chat_mid, id, sender_mid, created_time, content_type, recalled_text
         FROM messages
         WHERE ${conds.join(" AND ")}
         ORDER BY created_time DESC, id_sort DESC
         LIMIT ?`,
      ).all(...params) as unknown as {
        chat_mid: string;
        id: string;
        sender_mid: string;
        created_time: number;
        content_type: string;
        recalled_text: string;
      }[];
      return rows.map((row) => ({
        chat: row.chat_mid,
        id: row.id,
        from: row.sender_mid,
        time: row.created_time,
        contentType: row.content_type,
        recalledText: row.recalled_text,
      }));
    } catch (err) {
      resetDbOnFailure(err);
    }
  }

  function getMessageRow(
    myMid: string,
    chatMid: string,
    id: string,
  ): Record<string, unknown> | null {
    const database = ensureDb();
    const row = database.prepare(
      "SELECT * FROM messages WHERE my_mid = ? AND chat_mid = ? AND id = ?",
    ).get(myMid, chatMid, id) as unknown as Record<string, unknown> | undefined;
    return row ?? null;
  }

  function close(): void {
    if (db) {
      checkpointWalIfLarge(db, dbPath);
      closeQuietly(db);
      db = null;
    }
  }

  return {
    storeObserver,
    syncAccount,
    search,
    listRecalled,
    getMessageRow,
    deleteMessage,
    deleteChat,
    close,
  };
}
