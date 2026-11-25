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
  removeDbFiles,
  WAL_JOURNAL_SIZE_LIMIT,
} from "./sqlite.ts";
import { type MessageStoreObserver, sealedVersion } from "./store.ts";
import type { Json } from "./types.ts";

const SCHEMA_VERSION = 1;
const SEGMENT_RE = /^[A-Za-z0-9_-]{1,128}$/;
const FILE_RE = /^([A-Za-z0-9_-]{1,128})\.jsonl$/;
const MEDIA_TYPES = new Set(["IMAGE", "VIDEO", "AUDIO", "FILE"]);
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const CHECKPOINT_EVERY_WRITES = 50;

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

function idSortOf(id: string): string {
  return /^\d+$/.test(id) ? id.padStart(24, "0") : id;
}

function unsentFlag(val: unknown): boolean {
  return val !== undefined && String(val).toLowerCase() !== "false";
}

function unsentMeta(meta: Json): boolean {
  return ("UNSENT" in meta && unsentFlag(meta.UNSENT)) ||
    ("SILENTLY_UNSENT" in meta && unsentFlag(meta.SILENTLY_UNSENT));
}

function reviveJson(_k: string, v: unknown): unknown {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  const o = v as Record<string, unknown>;
  if (o.type === "Buffer" && Array.isArray(o.data)) {
    return Uint8Array.from(o.data as number[]);
  }
  const keys = Object.keys(o);
  if (keys.length && keys.every((k) => /^\d+$/.test(k))) {
    return Uint8Array.from(Object.values(o) as number[]);
  }
  return v;
}

function parseLine(line: string): Json | null {
  try {
    const value: unknown = JSON.parse(line, reviveJson);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return null;
    }
    return value as Json;
  } catch {
    return null;
  }
}

function mergeFileLines(text: string): Map<string, Json> {
  const recs = new Map<string, Json>();
  const unsentIds = new Set<string>();
  const deletedIds = new Set<string>();
  for (const raw of text.split("\n")) {
    const t = raw.trim();
    if (!t) continue;
    const line = parseLine(t);
    if (!line) continue;
    const idRaw = line.id;
    if (idRaw === undefined || idRaw === null) continue;
    const id = String(idRaw);
    if (!id) continue;
    if (line._deleted === true) {
      deletedIds.add(id);
      recs.delete(id);
      continue;
    }
    if (deletedIds.has(id)) continue;
    const lineMeta =
      line.contentMetadata && typeof line.contentMetadata === "object"
        ? line.contentMetadata as Json
        : {};
    if (line._unsent === true || unsentMeta(lineMeta)) {
      unsentIds.add(id);
      const base = recs.get(id) ?? { id };
      const meta = {
        ...((base.contentMetadata ?? {}) as Json),
        ...lineMeta,
        UNSENT: "true",
      };
      recs.set(id, { ...base, ...line, _unsent: true, contentMetadata: meta });
      continue;
    }
    if (Array.isArray(line._reactions)) continue;
    if (line._plain && typeof line._plain === "object") {
      const base = recs.get(id);
      if (
        base && typeof line._of === "string" && line._of &&
        line._of === sealedVersion(base)
      ) {
        recs.set(id, { ...base, _plain: line._plain, _of: line._of });
      }
      continue;
    }
    if (unsentIds.has(id)) {
      const meta = {
        ...lineMeta,
        UNSENT: "true",
      };
      recs.set(id, { ...line, _unsent: true, contentMetadata: meta });
      continue;
    }
    recs.set(id, line);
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

  const unsent = rec._unsent === true || unsentMeta(meta) ? 1 : 0;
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
    idSort: idSortOf(id),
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
    hasMedia: MEDIA_TYPES.has(contentType) ? 1 : 0,
    sealedVersion: sealedVersion(rec),
  };
}

function openDatabase(dbPath: string, busyTimeoutMs: number): DatabaseSync {
  const dirEnd = dbPath.lastIndexOf("/");
  if (dirEnd > 0) {
    Deno.mkdirSync(dbPath.slice(0, dirEnd), {
      recursive: true,
      mode: 0o700,
    });
  }
  const initFresh = (): DatabaseSync => {
    const fresh = new DatabaseSync(dbPath);
    try {
      try {
        Deno.chmodSync(dbPath, 0o600);
      } catch { /* best-effort */ }
      fresh.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      fresh.exec(SCHEMA_SQL);
      return fresh;
    } catch (err) {
      closeQuietly(fresh);
      throw err;
    }
  };
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    const verRow = db.prepare("PRAGMA user_version").get() as
      | { user_version?: number }
      | undefined;
    const version = Number(verRow?.user_version ?? 0);
    if (version !== 0 && version !== SCHEMA_VERSION) {
      db.close();
      db = null;
      removeDbFiles(dbPath);
      return initFresh();
    }
    db.exec(SCHEMA_SQL);
    db.prepare(
      "SELECT my_mid, chat_mid, id, recalled_text FROM messages LIMIT 1",
    )
      .get();
    db.prepare(
      "SELECT my_mid, chat_mid, size, mtime_ms FROM indexed_files LIMIT 1",
    )
      .get();
    try {
      Deno.chmodSync(dbPath, 0o600);
    } catch { /* best-effort */ }
    checkpointWalIfLarge(db, dbPath);
    return db;
  } catch (err) {
    closeQuietly(db);
    db = null;
    if (!isRecoverableDbCorruption(err)) throw err;
    removeDbFiles(dbPath);
    return initFresh();
  }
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

  function upsertRecords(
    database: DatabaseSync,
    myMid: string,
    chatMid: string,
    records: IndexedRecord[],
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
    `);

    for (const r of records) {
      stmt.run(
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
      );
    }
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
      const database = ensureDb();
      let changed = false;
      if (typeof fields.text === "string" && fields.text.length > 0) {
        database.prepare(
          `UPDATE messages SET text = ?
           WHERE my_mid = ? AND chat_mid = ? AND id = ? AND unsent = 0`,
        ).run(fields.text, myMid, chat, id);
        changed = true;
      }
      const meta = fields.contentMetadata &&
          typeof fields.contentMetadata === "object"
        ? fields.contentMetadata as Json
        : null;
      if (typeof meta?.FILE_NAME === "string" && meta.FILE_NAME.length > 0) {
        database.prepare(
          `UPDATE messages SET file_name = ?
           WHERE my_mid = ? AND chat_mid = ? AND id = ? AND unsent = 0`,
        ).run(meta.FILE_NAME, myMid, chat, id);
        changed = true;
      }
      if (changed) noteWriteForCheckpoint(database);
    },
    onTombstone(myMid, chat, id) {
      if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chat) || !id) return;
      const database = ensureDb();
      const stub: IndexedRecord = {
        id,
        idSort: idSortOf(id),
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
  };

  function deleteMessage(myMid: string, chatMid: string, id: string): void {
    if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chatMid) || !id) return;
    try {
      const database = ensureDb();
      runInTransaction(database, () => {
        database.prepare(
          "DELETE FROM messages WHERE my_mid = ? AND chat_mid = ? AND id = ?",
        ).run(myMid, chatMid, id);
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
        database.prepare(
          "DELETE FROM messages WHERE my_mid = ? AND chat_mid = ?",
        ).run(myMid, chatMid);
        database.prepare(
          "DELETE FROM indexed_files WHERE my_mid = ? AND chat_mid = ?",
        ).run(myMid, chatMid);
      });
      noteWriteForCheckpoint(database);
    } catch (err) {
      resetDbOnFailure(err);
    }
  }

  async function syncAccount(
    myMid: string,
    messagesRoot: string,
  ): Promise<void> {
    if (!SEGMENT_RE.test(myMid)) return;
    const dir = `${messagesRoot}/${myMid}`;
    const diskFiles = new Map<
      string,
      { path: string; size: number; mtimeMs: number }
    >();
    try {
      for await (const entry of Deno.readDir(dir)) {
        if (!entry.isFile || entry.isSymlink) continue;
        const m = FILE_RE.exec(entry.name);
        if (!m) continue;
        const chatMid = m[1];
        const path = `${dir}/${entry.name}`;
        const st = await Deno.lstat(path).catch(() => null);
        if (!st?.isFile) continue;
        diskFiles.set(chatMid, {
          path,
          size: st.size,
          mtimeMs: Math.trunc(st.mtime?.getTime() ?? 0),
        });
      }
    } catch {
      return;
    }

    try {
      const database = ensureDb();
      const existingRows = database.prepare(
        "SELECT chat_mid, size, mtime_ms FROM indexed_files WHERE my_mid = ?",
      ).all(myMid) as unknown as IndexedFileRow[];
      const indexedByChat = new Map(
        existingRows.map((
          r,
        ) => [r.chat_mid, { size: r.size, mtimeMs: r.mtime_ms }]),
      );

      // Prune chats whose files were deleted from disk.
      const removedChats = existingRows
        .map((r) => r.chat_mid)
        .filter((chatMid) => !diskFiles.has(chatMid));
      if (removedChats.length) {
        runInTransaction(database, () => {
          const delMsg = database.prepare(
            "DELETE FROM messages WHERE my_mid = ? AND chat_mid = ?",
          );
          const delFile = database.prepare(
            "DELETE FROM indexed_files WHERE my_mid = ? AND chat_mid = ?",
          );
          for (const chatMid of removedChats) {
            delMsg.run(myMid, chatMid);
            delFile.run(myMid, chatMid);
          }
        });
      }

      for (const [chatMid, info] of diskFiles) {
        const prev = indexedByChat.get(chatMid);
        if (prev && prev.size === info.size && prev.mtimeMs === info.mtimeMs) {
          continue;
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
          database.prepare(
            "DELETE FROM messages WHERE my_mid = ? AND chat_mid = ?",
          ).run(myMid, chatMid);
          if (records.length) {
            upsertRecords(database, myMid, chatMid, records);
          }
          database.prepare(
            `INSERT INTO indexed_files (my_mid, chat_mid, size, mtime_ms)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(my_mid, chat_mid) DO UPDATE SET
               size = excluded.size,
               mtime_ms = excluded.mtime_ms`,
          ).run(myMid, chatMid, info.size, info.mtimeMs);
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

      let joinFts = "";
      if (q !== "") {
        if (useFts) {
          joinFts = "JOIN messages_fts ON messages_fts.rowid = m.rowid";
          const lit = `"${q.replaceAll('"', '""')}"`;
          const ftsExpr = searchFileNames ? lit : `text : ${lit}`;
          conditions.push("messages_fts MATCH ?");
          baseParams.push(ftsExpr);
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
