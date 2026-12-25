/**
 * Rebuildable SQLite + FTS5 query index over the persistent JSONL store.
 *
 * JSONL (`messages/<myMid>/<chatMid>.jsonl`) stays the durable append-only
 * archive. This module maintains `index.db` (WAL mode + FTS5 trigram) as a
 * fast query engine that syncs incrementally by `(size, mtime_ms)` and via
 * live write-observer hooks, and automatically rebuilds on corruption or schema
 * version change.
 *
 * The file store and the page index share JSONL replay and version checks.
 * This module never imports env/state/session.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { pooledMap } from "../pool.ts";
import {
  idSortKey,
  isRecordUnsent,
  JSONL_FILE_RE,
  MEDIA_CONTENT_TYPES,
  messageIdOf,
  parseJsonlLine,
  sealedVersion,
  SEGMENT_RE,
} from "./jsonl.ts";
import {
  createIndexLifecycle,
  type SpeculativeBaseline,
} from "./index-lifecycle.ts";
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
import { type MessageStoreObserver, scanJsonl } from "./store.ts";
import {
  appendPages,
  forgetPages,
  INVALIDATE_EMPTY_PAGES,
  matchesSource,
  PAGE_SCHEMA,
  pageBatch,
  readPage,
  savePages,
  stamp,
} from "./historypages.ts";
import type { Json } from "./types.ts";

const SCHEMA_VERSION = 3;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const CHECKPOINT_EVERY_WRITES = 50;
const INDEX_STAT_WIDTH = 16;

const PRAGMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16384;
PRAGMA journal_size_limit = ${WAL_JOURNAL_SIZE_LIMIT};
`;

// Old compactors could erase both the ciphertext and its overlay. Keep
// unverifiable copies outside search, history and the recalled query. Their
// lifetime follows the message even when an older binary deletes it.
const UNVERIFIED_RECALLS = `
CREATE TABLE IF NOT EXISTS unverified_recalls (
  my_mid TEXT NOT NULL, chat_mid TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (my_mid, chat_mid, id)
);
CREATE TRIGGER IF NOT EXISTS remove_unverified_recall AFTER DELETE ON messages BEGIN
  DELETE FROM unverified_recalls WHERE my_mid=old.my_mid AND chat_mid=old.chat_mid AND id=old.id;
END;`;

const SCHEMA_SQL = `
PRAGMA auto_vacuum = INCREMENTAL;

${PAGE_SCHEMA}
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

${UNVERIFIED_RECALLS}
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
  pages_ready: number;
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

function lineAffectsSearch(line: Json): boolean {
  if (!messageIdOf(line)) return false;
  if (Array.isArray(line._reactions)) return false;
  if (line._plain && typeof line._plain === "object") {
    const fields = line._plain as Json;
    if (typeof fields.text === "string" && fields.text) return true;
    const meta = fields.contentMetadata &&
        typeof fields.contentMetadata === "object"
      ? fields.contentMetadata as Json
      : null;
    return typeof meta?.FILE_NAME === "string" && Boolean(meta.FILE_NAME);
  }
  return true;
}

// Keep v3 readable by older releases, which rebuild unknown schemas. The
// marker and stamp removal commit together. Failed replays stay unstamped.
const REPAIR_RECALLS = `
${UNVERIFIED_RECALLS}
CREATE TABLE IF NOT EXISTS index_repairs (name TEXT PRIMARY KEY);
-- A speculative append may replace recalled_text before the first scan.
-- Stage legacy copies atomically with stamp invalidation. Reconciliation
-- retires them when the archive or a matching sealed row supplies the body.
INSERT OR IGNORE INTO unverified_recalls(my_mid,chat_mid,id,body)
  SELECT my_mid,chat_mid,id,recalled_text FROM messages
  WHERE unsent=1 AND recalled_text!='';
INSERT OR IGNORE INTO index_repairs(name) VALUES ('recall-bodies');
DELETE FROM indexed_files WHERE (my_mid, chat_mid) IN (
  SELECT my_mid, chat_mid FROM messages WHERE unsent = 1 OR recalled_text != ''
);`;

function openDatabase(dbPath: string, busyTimeoutMs: number): DatabaseSync {
  return openVersionedDatabase(dbPath, {
    schemaVersion: SCHEMA_VERSION,
    schemaSql: SCHEMA_SQL,
    compatibleVersion: 2,
    pragmaSql: PRAGMA_SQL,
    busyTimeoutMs,
    validate: (db) => {
      db.prepare(
        "SELECT my_mid, chat_mid, id, recalled_text, sealed_version FROM messages LIMIT 1",
      ).get();
      db.prepare(
        "SELECT my_mid, chat_mid, size, mtime_ms, ino FROM indexed_files LIMIT 1",
      ).get();
      db.prepare(
        "SELECT my_mid, chat_mid, size, mtime_ms, ino, usable FROM history_sources LIMIT 1",
      ).get();
      db.prepare(
        "SELECT my_mid, chat_mid, id, sort_id, payload FROM history_rows LIMIT 1",
      ).get();
      db.prepare(
        "SELECT rowid FROM messages_fts LIMIT 1",
      ).get();
      db.prepare(
        "SELECT rowid FROM messages_cjk_fts LIMIT 1",
      ).get();
    },
    repair: (db, version) => {
      // Previous v3 releases repaired only empty recalled_text. A nonempty
      // value can also be stale after a late edit or ciphertext replacement.
      if (
        version === 2 || !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='index_repairs'",
        ).get() ||
        !db.prepare("SELECT 1 FROM index_repairs WHERE name='recall-bodies'")
          .get()
      ) {
        db.exec(REPAIR_RECALLS);
      }
      // A speculative replacement can erase the sole copy of a compacted
      // recall. Remember its verified version until JSONL settles the write.
      if (
        !db.prepare(
          "SELECT 1 FROM pragma_table_info('unverified_recalls') WHERE name='verified_version'",
        ).get()
      ) {
        db.exec(
          "ALTER TABLE unverified_recalls ADD COLUMN verified_version TEXT NOT NULL DEFAULT ''",
        );
      }
      db.exec(`CREATE TEMP TRIGGER stage_replaced_recall
        BEFORE UPDATE OF recalled_text ON main.messages
        WHEN old.unsent=1 AND old.recalled_text!='' AND old.sealed_version!=''
          AND old.sealed_version!=new.sealed_version
          AND NOT EXISTS (SELECT 1 FROM unverified_recalls u WHERE
            u.my_mid=old.my_mid AND u.chat_mid=old.chat_mid AND u.id=old.id)
        BEGIN
          INSERT OR IGNORE INTO unverified_recalls(my_mid,chat_mid,id,body,verified_version)
            VALUES(old.my_mid,old.chat_mid,old.id,old.recalled_text,old.sealed_version);
        END;`);
      db.exec(INVALIDATE_EMPTY_PAGES);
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

/** One IMAGE or VIDEO row; `time` and `id` also place it in the order. */
export interface MediaRow {
  id: string;
  from: string;
  time: number;
}
export interface MessageIndex {
  readonly storeObserver: MessageStoreObserver;
  syncAccount(myMid: string, messagesRoot: string): Promise<void>;
  syncAccountIfNeeded(myMid: string, messagesRoot: string): Promise<boolean>;
  markAccountDirty(myMid?: string): void;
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
  /** A chat's IMAGE and VIDEO messages, newest first, older than `before`. */
  listMedia(
    myMid: string,
    chat: string,
    before: { time: number; id: string } | null,
    limit: number,
  ): { rows: MediaRow[]; more: boolean };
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
  opts: {
    busyTimeoutMs?: number;
    isMessageHidden?: (
      me: string,
      chat: string,
      id: string,
      time: number,
    ) => boolean;
  } = {},
): MessageIndex {
  const { isMessageHidden } = opts;
  const rawBusy = opts.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  const busyTimeoutMs = Number.isFinite(rawBusy)
    ? Math.max(0, Math.trunc(rawBusy))
    : DEFAULT_BUSY_TIMEOUT_MS;
  let db: DatabaseSync | null = null;
  let writesSinceCheckpoint = 0;
  const recentPages = new Map<string, Json[]>();
  const syncInFlight = new Map<string, Promise<void>>();
  const lifecycle = createIndexLifecycle(() => recentPages.clear());

  function markAccountDirty(myMid?: string): void {
    lifecycle.markAccountDirty(myMid);
  }

  function reclaimFreelist(database: DatabaseSync): void {
    try {
      database.exec("PRAGMA incremental_vacuum(64);");
    } catch { /* best-effort */ }
  }

  function ensureDb(): DatabaseSync {
    if (!db) db = openDatabase(dbPath, busyTimeoutMs);
    return db;
  }

  function resetDbOnFailure(err: unknown): never {
    lifecycle.onDatabaseReset();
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
    // Recalled overlays become visible only when onFileSynced verifies the
    // matching ciphertext against the durable batch.
    syncCjkFtsRows(database, changed, true);
  }

  function upsertRecords(
    database: DatabaseSync,
    myMid: string,
    chatMid: string,
    records: IndexedRecord[],
    speculative = true,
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
        content_type = CASE
          WHEN excluded.sealed_version = '' AND (
            (excluded.unsent = 1 AND (messages.sealed_version != '' OR (excluded.content_type = 'NONE' AND messages.content_type != 'NONE')))
            OR (messages.unsent = 1 AND messages.sealed_version != '' AND excluded.text = '' AND excluded.file_name = '')
          ) THEN messages.content_type
          ELSE excluded.content_type
        END,
        unsent = MAX(messages.unsent, excluded.unsent),
        -- Only the durable fold can promote text into the recall archive.
        -- A speculative tombstone must suppress search immediately without
        -- certifying an earlier plaintext overlay in the same pending batch.
        recalled_text = CASE
          WHEN excluded.sealed_version != '' AND excluded.sealed_version != messages.sealed_version THEN ''
          WHEN excluded.unsent = 0 AND excluded.sealed_version = '' AND (excluded.text != '' OR excluded.file_name != '') THEN ''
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
        has_media = CASE
          WHEN excluded.sealed_version = '' AND (
            (excluded.unsent = 1 AND (messages.sealed_version != '' OR excluded.has_media = 0))
            OR (messages.unsent = 1 AND messages.sealed_version != '' AND excluded.text = '' AND excluded.file_name = '')
          ) THEN messages.has_media
          ELSE excluded.has_media
        END,
        sealed_version = CASE WHEN excluded.sealed_version = '' AND (excluded.unsent = 1 OR
            (messages.unsent = 1 AND excluded.text = '' AND excluded.file_name = ''))
          THEN messages.sealed_version ELSE excluded.sealed_version END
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
        speculative ? "" : r.recalledText,
        r.edited,
        r.hasMedia,
        r.sealedVersion,
      ) as unknown as CjkFtsRow | undefined;
      if (row) changedRows.push(row);
    }
    syncCjkFtsRows(database, changedRows, speculative);
  }

  function runInTransaction(database: DatabaseSync, fn: () => void): void {
    recentPages.clear();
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

  function stripChatStampsInTx(
    database: DatabaseSync,
    myMid: string,
    chatMid: string,
  ): void {
    forgetPages(database, myMid, chatMid);
    database.prepare(
      "DELETE FROM indexed_files WHERE my_mid = ? AND chat_mid = ?",
    ).run(myMid, chatMid);
  }

  function stripChatStampsBestEffort(myMid: string, chatMid: string): void {
    try {
      const database = ensureDb();
      runInTransaction(database, () => {
        stripChatStampsInTx(database, myMid, chatMid);
      });
      lifecycle.noteDurableInvalidation(myMid, chatMid);
    } catch {
      // Keep needsDurableInvalidation set; in-memory dirty still blocks stamps.
    }
  }

  // Withdraw durable search stamps atomically with the first speculative
  // update and commit in-memory baseline state only after SQLite commits.
  function runSpeculativeChatWrite(
    myMid: string,
    chatMid: string,
    mutate: (database: DatabaseSync) => void,
  ): void {
    const plan = lifecycle.planSpeculativeWrite(myMid, chatMid);
    let database: DatabaseSync;
    let observed: SpeculativeBaseline | null = null;
    try {
      database = ensureDb();
      runInTransaction(database, () => {
        if (plan.dirty) {
          if (plan.needsDurableInvalidation) {
            forgetPages(database, myMid, chatMid);
          }
          database.prepare(
            "DELETE FROM indexed_files WHERE my_mid = ? AND chat_mid = ?",
          ).run(myMid, chatMid);
        } else if (plan.needsBaseline) {
          const row = database.prepare(
            "DELETE FROM indexed_files WHERE my_mid = ? AND chat_mid = ? RETURNING size",
          ).get(myMid, chatMid);
          const size = Number(row?.size ?? 0);
          if (row !== undefined && size > 0) {
            observed = { kind: "baseline", size };
          } else {
            // Missing stamps can hide orphaned rows from a failed first write.
            const hasMessages = Boolean(
              database.prepare(
                "SELECT 1 FROM messages WHERE my_mid = ? AND chat_mid = ? LIMIT 1",
              ).get(myMid, chatMid),
            );
            if (hasMessages) {
              forgetPages(database, myMid, chatMid);
              observed = { kind: "orphan" };
            } else {
              observed = { kind: "baseline", size: 0 };
            }
          }
        }
        mutate(database);
      });
    } catch (err) {
      lifecycle.markChatDirty(myMid, chatMid);
      throw err;
    }
    lifecycle.commitSpeculativeWrite(myMid, chatMid, plan, observed);
    noteWriteForCheckpoint(database);
  }

  const storeObserver: MessageStoreObserver = {
    setPending(key, pending) {
      lifecycle.setPending(key, pending);
    },
    pageCount(me, chat) {
      if (!db) return 0;
      const row = db.prepare(
        "SELECT count(*) AS n FROM history_rows WHERE my_mid=? AND chat_mid=?",
      ).get(me, chat);
      return Number(row?.n ?? 0);
    },
    readPage(me, chat, file, query) {
      if (!db || !lifecycle.canReadPage(me, chat)) return undefined;
      return readPage(db, me, chat, file, query, recentPages);
    },
    onAppend(myMid, chat, records) {
      if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chat)) return;
      const indexed = records
        .map(toIndexedRecord)
        .filter((r): r is IndexedRecord => r !== null);
      if (!indexed.length) return;
      runSpeculativeChatWrite(myMid, chat, (database) => {
        upsertRecords(database, myMid, chat, indexed);
      });
    },
    onPlain(myMid, chat, id, fields, of) {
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
      runSpeculativeChatWrite(myMid, chat, (database) => {
        applyPlainUpdate(database, myMid, chat, id, text, fileName, of);
      });
    },
    onTombstone(myMid, chat, id) {
      if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chat) || !id) return;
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
      runSpeculativeChatWrite(myMid, chat, (database) => {
        upsertRecords(database, myMid, chat, [stub]);
      });
    },
    onDeleteMessage(myMid, chat, id) {
      if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chat) || !id) return;
      runSpeculativeChatWrite(myMid, chat, (database) => {
        removeSearchRow(database, myMid, chat, id);
      });
    },
    onDeleteChat(myMid, chat) {
      deleteChat(myMid, chat);
    },
    onFileSynced(myMid, chat, prevSize, stat, batch) {
      if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chat)) return;
      const decision = lifecycle.evaluateFileSynced(
        myMid,
        chat,
        prevSize,
        stat.size,
      );
      if (decision.action === "reject") {
        if (decision.stripDurableStamps) {
          stripChatStampsBestEffort(myMid, chat);
        }
        return;
      }
      const pendingSize = decision.pendingSize;
      try {
        const parsedLines = batch
          ? batch.lines.map((line) => {
            const parsed = parseJsonlLine(line);
            if (!parsed) throw new Error("Invalid appended history row");
            return parsed;
          })
          : null;
        if (
          parsedLines && pendingSize === undefined &&
          parsedLines.some(lineAffectsSearch)
        ) {
          lifecycle.markChatDirty(myMid, chat, false);
          stripChatStampsBestEffort(myMid, chat);
          return;
        }
        const database = ensureDb();
        let syncedCleanly = false;
        let durableStripped = false;
        // FTS is visible synchronously. Fold each durable JSONL batch and
        // advance its page and search watermarks in one transaction.
        runInTransaction(database, () => {
          if (prevSize === 0 && pendingSize === undefined) {
            if (
              database.prepare(
                "SELECT 1 FROM messages WHERE my_mid = ? AND chat_mid = ? LIMIT 1",
              ).get(myMid, chat)
            ) {
              stripChatStampsInTx(database, myMid, chat);
              durableStripped = true;
              return;
            }
          }
          if (parsedLines && prevSize > 0) {
            const before = batch?.before;
            if (
              !before || before.size !== prevSize || before.ino !== stat.ino ||
              !matchesSource(database, myMid, chat, before)
            ) {
              stripChatStampsInTx(database, myMid, chat);
              durableStripped = true;
              return;
            }
          }
          if (pendingSize !== undefined && batch?.hasPending) {
            // The next batch is already visible to search. Keep its stamp private.
            syncedCleanly = true;
          } else if (prevSize === 0 || pendingSize !== undefined) {
            const res = database.prepare(
              `INSERT INTO indexed_files (my_mid, chat_mid, size, mtime_ms, ino)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(my_mid, chat_mid) DO UPDATE SET
                 size = excluded.size,
                 mtime_ms = excluded.mtime_ms,
                 ino = excluded.ino
               WHERE indexed_files.size = 0`,
            ).run(myMid, chat, stat.size, stat.mtimeMs, stat.ino);
            syncedCleanly = Number(res.changes ?? 0) > 0;
          } else if (batch?.before) {
            const res = database.prepare(
              `UPDATE indexed_files
               SET size = ?, mtime_ms = ?, ino = ?
               WHERE my_mid = ? AND chat_mid = ? AND size = ?
                 AND mtime_ms = ? AND ino = ?`,
            ).run(
              stat.size,
              stat.mtimeMs,
              stat.ino,
              myMid,
              chat,
              batch.before.size,
              batch.before.mtimeMs,
              batch.before.ino,
            );
            syncedCleanly = Number(res.changes ?? 0) > 0;
          } else {
            const res = database.prepare(
              `UPDATE indexed_files
               SET size = ?, mtime_ms = ?, ino = ?
               WHERE my_mid = ? AND chat_mid = ? AND size = ?`,
            ).run(stat.size, stat.mtimeMs, stat.ino, myMid, chat, prevSize);
            syncedCleanly = Number(res.changes ?? 0) > 0;
          }
          if (!syncedCleanly) {
            stripChatStampsInTx(database, myMid, chat);
            durableStripped = true;
            return;
          }
          if (prevSize === 0) forgetPages(database, myMid, chat);
          if (parsedLines) {
            const merged = appendPages(
              database,
              myMid,
              chat,
              stat,
              parsedLines,
            );
            for (const [id, rec] of merged) {
              // A cold re-fetch may have reached FTS before its deletion marker was loaded.
              if (rec._deleted === true) {
                removeSearchRow(database, myMid, chat, id);
                continue;
              }
              // Only a durable fold can distinguish matching plaintext from
              // a speculative overlay that never reached the archive.
              if (!isRecordUnsent(rec)) continue;
              const idx = toIndexedRecord(rec);
              if (!idx?.recalledText) continue;
              const verified = database.prepare(
                `UPDATE messages SET recalled_text = ?
                 WHERE my_mid=? AND chat_mid=? AND id=? AND unsent=1 AND sealed_version=?`,
              ).run(idx.recalledText, myMid, chat, id, idx.sealedVersion);
              if (verified.changes) {
                database.prepare(
                  "DELETE FROM unverified_recalls WHERE my_mid=? AND chat_mid=? AND id=?",
                ).run(myMid, chat, id);
              }
            }
          }
        });
        if (syncedCleanly) {
          lifecycle.commitFileSynced(
            myMid,
            chat,
            stat.size,
            Boolean(batch?.hasPending && pendingSize !== undefined),
          );
        } else {
          lifecycle.markChatDirty(myMid, chat, durableStripped);
        }
      } catch {
        lifecycle.markChatDirty(myMid, chat, false);
        // Non-fatal: syncAccount reconciles against disk on its next pass.
      }
    },
    onFileCompacted(myMid, chat, before, after) {
      if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chat)) return;
      const decision = lifecycle.evaluateFileCompacted(myMid, chat);
      if (decision.action === "reject") {
        if (decision.stripDurableStamps) {
          stripChatStampsBestEffort(myMid, chat);
        }
        return;
      }
      try {
        const database = ensureDb();
        let updatedIndex = false;
        runInTransaction(database, () => {
          const idxRes = database.prepare(
            `UPDATE indexed_files
             SET size = ?, mtime_ms = ?, ino = ?
             WHERE my_mid = ? AND chat_mid = ? AND size = ? AND mtime_ms = ? AND ino = ?`,
          ).run(
            after.size,
            after.mtimeMs,
            after.ino,
            myMid,
            chat,
            before.size,
            before.mtimeMs,
            before.ino,
          );
          updatedIndex = Number(idxRes.changes ?? 0) > 0;
          if (updatedIndex) {
            database.prepare(
              `UPDATE history_sources
               SET size = ?, mtime_ms = ?, ino = ?
               WHERE my_mid = ? AND chat_mid = ? AND size = ? AND mtime_ms = ? AND ino = ? AND usable = 1`,
            ).run(
              after.size,
              after.mtimeMs,
              after.ino,
              myMid,
              chat,
              before.size,
              before.mtimeMs,
              before.ino,
            );
          } else {
            stripChatStampsInTx(database, myMid, chat);
          }
        });
        if (!updatedIndex) lifecycle.markChatDirty(myMid, chat, true);
      } catch {
        lifecycle.markChatDirty(myMid, chat, false);
      }
    },
    onFileDirty(myMid, chat, failedIds) {
      if (!SEGMENT_RE.test(myMid)) return;
      if (!SEGMENT_RE.test(chat)) {
        lifecycle.markAccountDirty(myMid);
        return;
      }
      lifecycle.markChatDirty(myMid, chat, false);
      if (failedIds?.size) lifecycle.failedBatch(myMid, chat, failedIds);
      stripChatStampsBestEffort(myMid, chat);
    },
  };

  function removeSearchRow(
    database: DatabaseSync,
    myMid: string,
    chatMid: string,
    id: string,
  ) {
    const deleted = database.prepare(
      `DELETE FROM messages WHERE my_mid = ? AND chat_mid = ? AND id = ? RETURNING rowid`,
    ).all(myMid, chatMid, id) as unknown as { rowid: number | bigint }[];
    deleteCjkFtsRowids(database, deleted.map((r) => r.rowid));
  }

  function deleteMessage(myMid: string, chatMid: string, id: string): void {
    if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chatMid) || !id) return;
    try {
      const database = ensureDb();
      runInTransaction(database, () => {
        removeSearchRow(database, myMid, chatMid, id);
        stripChatStampsInTx(database, myMid, chatMid);
      });
      lifecycle.markChatDirty(myMid, chatMid, true);
      noteWriteForCheckpoint(database);
    } catch (err) {
      lifecycle.markChatDirty(myMid, chatMid);
      resetDbOnFailure(err);
    }
  }

  function deleteChat(myMid: string, chatMid: string): void {
    if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chatMid)) return;
    try {
      const database = ensureDb();
      let changed = false;
      runInTransaction(database, () => {
        forgetPages(database, myMid, chatMid);
        const deleted = database.prepare(
          `DELETE FROM messages WHERE my_mid = ? AND chat_mid = ?
           RETURNING rowid`,
        ).all(myMid, chatMid) as unknown as {
          rowid: number | bigint;
        }[];
        deleteCjkFtsRowids(database, deleted.map((r) => r.rowid));
        const idxRes = database.prepare(
          "DELETE FROM indexed_files WHERE my_mid = ? AND chat_mid = ?",
        ).run(myMid, chatMid);
        changed = deleted.length > 0 || Number(idxRes.changes ?? 0) > 0;
      });
      lifecycle.onChatDeleted(myMid, chatMid);
      if (changed) reclaimFreelist(database);
      noteWriteForCheckpoint(database);
    } catch (err) {
      lifecycle.markChatDirty(myMid, chatMid);
      resetDbOnFailure(err);
    }
  }

  async function syncAccount(
    myMid: string,
    messagesRoot: string,
  ): Promise<void> {
    if (!SEGMENT_RE.test(myMid)) return;
    const syncSession = lifecycle.beginAccountSync(myMid);
    let incomplete = false;
    const dir = `${messagesRoot}/${myMid}`;
    const diskFiles = new Map<
      string,
      { path: string; size: number; mtimeMs: number; ino: number }
    >();
    let dirMissing = false;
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
          const st = await Deno.lstat(path).catch(() => {
            incomplete = true;
            return null;
          });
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
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) return;
      dirMissing = true;
    }
    if (dirMissing && !db) {
      try {
        Deno.lstatSync(dbPath);
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) return;
      }
    }

    try {
      const database = ensureDb();
      const existingRows = database.prepare(
        `SELECT i.chat_mid, i.size, i.mtime_ms, i.ino, COALESCE(h.usable, -1) AS pages_ready
         FROM indexed_files i LEFT JOIN history_sources h
         USING (my_mid,chat_mid,size,mtime_ms,ino) WHERE i.my_mid = ?`,
      ).all(myMid) as unknown as IndexedFileRow[];
      const indexedByChat = new Map(
        existingRows.map((r) => [
          r.chat_mid,
          {
            size: r.size,
            mtimeMs: r.mtime_ms,
            ino: r.ino,
            pages: r.pages_ready,
          },
        ]),
      );

      const knownChats = new Set<string>(existingRows.map((r) => r.chat_mid));
      for (
        const r of database.prepare(
          `SELECT DISTINCT chat_mid FROM messages WHERE my_mid = ?
           UNION
           SELECT chat_mid FROM history_sources WHERE my_mid = ?
           UNION
           SELECT DISTINCT chat_mid FROM history_rows WHERE my_mid = ?`,
        ).all(myMid, myMid, myMid) as unknown as Array<{ chat_mid: string }>
      ) {
        knownChats.add(r.chat_mid);
      }

      for (const chatMid of lifecycle.trackedChatsForAccount(myMid)) {
        knownChats.add(chatMid);
      }

      // Prune chats whose files are absent on disk.
      const removedChats = [...knownChats]
        .filter((chatMid) => {
          if (lifecycle.isPending(myMid, chatMid)) {
            incomplete = true;
            return false;
          }
          if (diskFiles.has(chatMid)) return false;
          // A new file may have landed while the directory was being scanned.
          try {
            if (!Deno.lstatSync(`${dir}/${chatMid}.jsonl`).isFile) return true;
          } catch (error) {
            if (error instanceof Deno.errors.NotFound) return true;
          }
          incomplete = true;
          return false;
        });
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
            forgetPages(database, myMid, chatMid);
            const rows = delMsg.all(myMid, chatMid) as unknown as {
              rowid: number | bigint;
            }[];
            for (const row of rows) delRowids.push(row.rowid);
            delFile.run(myMid, chatMid);
          }
          deleteCjkFtsRowids(database, delRowids);
        });
        for (const chat of removedChats) {
          lifecycle.onChatDeleted(myMid, chat);
        }
        reclaimFreelist(database);
      }

      for (const [chatMid, info] of diskFiles) {
        if (lifecycle.isPending(myMid, chatMid)) {
          incomplete = true;
          continue;
        }
        const prev = indexedByChat.get(chatMid);
        if (
          lifecycle.canReadPage(myMid, chatMid) && prev &&
          prev.pages >= 0 && prev.size === info.size &&
          prev.mtimeMs === info.mtimeMs && prev.ino === info.ino
        ) {
          continue;
        }
        // Only our own successful flush can vouch for an append. Outside
        // changes can rewrite the prefix without replacing the inode.
        const token = lifecycle.beginChatReconcile(myMid, chatMid);
        const batch = pageBatch();
        // An old index could keep the previous body's text but stamp it
        // with the replacement ciphertext. Don't import such a mixed row.
        const replaced = new Set<string>();
        try {
          await scanJsonl(info.path, (line) => {
            const id = messageIdOf(line);
            const prior = batch.records.get(id);
            batch.add(line);
            if (!prior || !Array.isArray(line.chunks) || !line.chunks.length) {
              return;
            }
            const previous = sealedVersion(prior);
            if ((previous || prior.text) && previous !== sealedVersion(line)) {
              replaced.add(id);
            }
          });
          // No await between the final checks and the transaction. A pending
          // recall is already in FTS but may still be waiting for JSONL flush.
          if (!lifecycle.canCommitChatReconcile(myMid, chatMid, token)) {
            incomplete = true;
            continue;
          }
          const current = Deno.lstatSync(info.path);
          const after = stamp(current);
          if (
            !current.isFile || info.size !== after.size ||
            info.ino !== after.ino ||
            info.mtimeMs !== after.mtimeMs
          ) {
            incomplete = true;
            continue;
          }
        } catch {
          incomplete = true;
          continue;
        }
        const records: IndexedRecord[] = [];
        for (const rec of batch.records.values()) {
          if (rec._deleted === true) continue;
          const idx = toIndexedRecord(rec);
          if (idx) records.push(idx);
        }
        runInTransaction(database, () => {
          // v2 compaction could drop the plaintext overlay on a duplicate
          // sealed recall. Preserve its last copy only if JSONL still names
          // the same recalled ciphertext. Never put it in pages or FTS.
          const unverified = new Map<string, string>();
          const priorBody = database.prepare(
            `SELECT recalled_text, sealed_version, body, verified_version
            FROM messages LEFT JOIN unverified_recalls USING(my_mid,chat_mid,id)
            WHERE my_mid=? AND chat_mid=? AND id=? AND unsent=1`,
          );
          for (const record of records) {
            if (!record.unsent || record.recalledText) continue;
            const saved = priorBody.get(myMid, chatMid, record.id);
            if (!saved) continue;
            if (
              record.sealedVersion && !replaced.has(record.id) &&
              record.sealedVersion === saved.verified_version &&
              typeof saved.body === "string" && saved.body
            ) {
              record.recalledText = saved.body;
              continue;
            }
            if (
              record.sealedVersion &&
              saved.sealed_version === record.sealedVersion &&
              !replaced.has(record.id) &&
              typeof saved.recalled_text === "string" && saved.recalled_text &&
              (!saved.body || saved.body === saved.recalled_text)
            ) {
              record.recalledText = saved.recalled_text;
              continue;
            }
            // Deleting the old message below also removes its private copy.
            // Restore only unresolved bodies, never expose them as verified.
            const body = saved.body || saved.recalled_text;
            if (typeof body === "string" && body) {
              unverified.set(record.id, body);
            }
          }
          savePages(database, myMid, chatMid, info, batch, true);
          const deleted = database.prepare(
            "DELETE FROM messages WHERE my_mid = ? AND chat_mid = ? RETURNING rowid",
          ).all(myMid, chatMid) as unknown as { rowid: number | bigint }[];
          deleteCjkFtsRowids(database, deleted.map((r) => r.rowid));
          if (records.length) {
            upsertRecords(database, myMid, chatMid, records, false);
          }
          if (unverified.size) {
            const keep = database.prepare(
              "INSERT INTO unverified_recalls(my_mid,chat_mid,id,body) VALUES(?,?,?,?)",
            );
            for (const [id, body] of unverified) {
              keep.run(myMid, chatMid, id, body);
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
        lifecycle.commitChatReconcile(myMid, chatMid, token);
      }
      lifecycle.finishAccountSync(myMid, syncSession, incomplete);
      checkpointWalIfLarge(database, dbPath);
    } catch (err) {
      resetDbOnFailure(err);
    }
  }

  async function syncAccountIfNeeded(
    myMid: string,
    messagesRoot: string,
  ): Promise<boolean> {
    if (!SEGMENT_RE.test(myMid)) return false;
    while (!lifecycle.isAccountSynced(myMid)) {
      const inflight = syncInFlight.get(myMid);
      if (inflight) {
        await inflight;
        continue;
      }
      const run = syncAccount(myMid, messagesRoot).finally(() => {
        if (syncInFlight.get(myMid) === run) syncInFlight.delete(myMid);
      });
      syncInFlight.set(myMid, run);
      await run;
      return true;
    }
    return false;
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
          if (lifecycle.isUncommitted(myMid, row.chat_mid, row.id)) continue;
          if (
            isMessageHidden?.(myMid, row.chat_mid, row.id, row.created_time)
          ) continue;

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
      // Walk the time index lazily. A failed JSONL append can leave rows
      // visible to SQLite that must not consume the caller's result limit.
      const rows = database.prepare(
        `SELECT chat_mid AS chat, id, sender_mid AS "from", created_time AS time,
                content_type AS contentType, recalled_text AS recalledText
         FROM messages
         WHERE ${conds.join(" AND ")}
         ORDER BY created_time DESC, id_sort DESC, rowid ASC`,
      ).iterate(...params);
      const result: RecalledRecord[] = [];
      for (const raw of rows) {
        const row = raw as unknown as RecalledRecord;
        if (lifecycle.isUncommitted(myMid, row.chat, row.id)) continue;
        if (isMessageHidden?.(myMid, row.chat, row.id, row.time)) continue;
        result.push({ ...row });
        if (result.length === limit) break;
      }
      return result;
    } catch (err) {
      resetDbOnFailure(err);
    }
  }

  function listMedia(
    myMid: string,
    chat: string,
    before: { time: number; id: string } | null,
    limit: number,
  ): { rows: MediaRow[]; more: boolean } {
    const result: MediaRow[] = [];
    if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chat)) {
      return { rows: result, more: false };
    }
    try {
      // The unary plus keeps the planner on the chat's own time index. The
      // type index would walk the pictures of every chat.
      const rows = ensureDb().prepare(
        `SELECT id, sender_mid AS "from", created_time AS time
         FROM messages
         WHERE my_mid = ? AND chat_mid = ? AND unsent = 0
           AND +content_type IN ('IMAGE', 'VIDEO')
           ${before ? "AND (created_time, id_sort) < (?, ?)" : ""}
         ORDER BY created_time DESC, id_sort DESC`,
      ).iterate(
        myMid,
        chat,
        ...(before ? [before.time, idSortKey(before.id)] : []),
      );
      for (const raw of rows) {
        const row = raw as unknown as MediaRow;
        if (lifecycle.isUncommitted(myMid, chat, row.id)) continue;
        if (isMessageHidden?.(myMid, chat, row.id, row.time)) continue;
        if (result.length === limit) return { rows: result, more: true };
        result.push({ ...row });
      }
      return { rows: result, more: false };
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
    lifecycle.onDatabaseReset();
    if (db) {
      checkpointWalIfLarge(db, dbPath);
      closeQuietly(db);
      db = null;
    }
  }

  return {
    storeObserver,
    syncAccount,
    syncAccountIfNeeded,
    markAccountDirty,
    search,
    listRecalled,
    listMedia,
    getMessageRow,
    deleteMessage,
    deleteChat,
    close,
  };
}
