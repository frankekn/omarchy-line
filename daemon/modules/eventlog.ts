/**
 * Durable SQLite-backed event log with persistent monotonic sequence numbers.
 *
 * Survives daemon restarts and bursts past the 200-entry `events.json` ring so
 * QML, Web, mobile PWA, and long-lived Agents can catch up cleanly by `seq`.
 *
 * Dependency direction: leaf module importing only `node:sqlite` and `./types.ts`.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { PluginEvent } from "./types.ts";

const SCHEMA_VERSION = 1;
export const EVENT_LOG_MAX = 10_000;
const PRUNE_SLOP = 500;
const DEFAULT_SINCE_LIMIT = 200;
const MAX_SINCE_LIMIT = 1_000;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

const RECOVERABLE_SQLITE_CODES = new Set([11, 17, 26]);
const CORRUPT_OR_SCHEMA_MSG_RE =
  /database disk image is malformed|file is not a database|malformed database schema|no such table:|no such column:|has no column named|\bSQLITE_(?:CORRUPT|NOTADB|SCHEMA)\b/i;

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;

CREATE TABLE IF NOT EXISTS event_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  chat TEXT NOT NULL,
  payload TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_chat_seq ON events (chat, seq);

PRAGMA user_version = ${SCHEMA_VERSION};
`;

export interface EventLogSinceOptions {
  limit?: number;
  chat?: string;
  kinds?: readonly string[];
}

export interface EventLogPage {
  streamId: string;
  lastSeq: number;
  oldestSeq: number;
  truncated: boolean;
  events: PluginEvent[];
}

export interface EventLog {
  streamId(): string;
  lastSeq(): number;
  oldestSeq(): number;
  record(ev: PluginEvent): void;
  since(afterSeq: number, opts?: EventLogSinceOptions): EventLogPage;
  clear(): void;
  close(): void;
}

function removeDbFiles(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      Deno.removeSync(`${dbPath}${suffix}`);
    } catch { /* absent */ }
  }
}

export function isRecoverableDbCorruption(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const record = err as {
    errcode?: unknown;
    errstr?: unknown;
    message?: unknown;
  };
  const rawCode = record.errcode;
  if (typeof rawCode === "number" && Number.isInteger(rawCode) && rawCode > 0) {
    const primary = rawCode & 0xff;
    if (RECOVERABLE_SQLITE_CODES.has(primary)) return true;
    if (primary !== 1) return false;
  }
  const text = `${typeof record.errstr === "string" ? record.errstr : ""} ${
    typeof record.message === "string" ? record.message : ""
  }`;
  return CORRUPT_OR_SCHEMA_MSG_RE.test(text);
}

function closeQuietly(db: DatabaseSync | null): void {
  if (!db) return;
  try {
    db.close();
  } catch { /* already closed */ }
}

function openEventDb(dbPath: string, busyTimeoutMs: number): DatabaseSync {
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
    db.prepare("SELECT key, value FROM event_meta LIMIT 1").get();
    db.prepare("SELECT seq, at, kind, chat, payload FROM events LIMIT 1").get();
    try {
      Deno.chmodSync(dbPath, 0o600);
    } catch { /* best-effort */ }
    return db;
  } catch (err) {
    closeQuietly(db);
    db = null;
    if (!isRecoverableDbCorruption(err)) throw err;
    removeDbFiles(dbPath);
    return initFresh();
  }
}

export function createEventLog(
  dbPath: string,
  opts: { maxEvents?: number; busyTimeoutMs?: number } = {},
): EventLog {
  const maxEvents = Math.max(
    1,
    Math.trunc(opts.maxEvents ?? EVENT_LOG_MAX),
  );
  const rawBusy = opts.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  const busyTimeoutMs = Number.isFinite(rawBusy)
    ? Math.max(0, Math.trunc(rawBusy))
    : DEFAULT_BUSY_TIMEOUT_MS;
  const pruneThreshold = maxEvents < PRUNE_SLOP ? 1 : PRUNE_SLOP;
  let db: DatabaseSync | null = null;
  let cachedStreamId = "";
  let cachedLastSeq = 0;
  let insertsSincePrune = 0;

  function ensureDb(): DatabaseSync {
    if (db) return db;
    const opened = openEventDb(dbPath, busyTimeoutMs);
    try {
      opened.prepare(
        "INSERT OR IGNORE INTO event_meta (key, value) VALUES ('stream_id', ?)",
      ).run(crypto.randomUUID());
      opened.prepare(
        "INSERT OR IGNORE INTO event_meta (key, value) VALUES ('last_seq', '0')",
      ).run();

      const streamRow = opened.prepare(
        "SELECT value FROM event_meta WHERE key = 'stream_id'",
      ).get() as unknown as { value?: string } | undefined;
      cachedStreamId = typeof streamRow?.value === "string" && streamRow.value
        ? streamRow.value
        : crypto.randomUUID();

      const seqRow = opened.prepare(
        "SELECT value FROM event_meta WHERE key = 'last_seq'",
      ).get() as unknown as { value?: string } | undefined;
      const parsedSeq = Number(seqRow?.value ?? "0");
      cachedLastSeq = Number.isSafeInteger(parsedSeq) && parsedSeq >= 0
        ? parsedSeq
        : 0;

      const maxRow = opened.prepare(
        "SELECT MAX(seq) AS m FROM events",
      ).get() as unknown as { m?: number | null } | undefined;
      const maxSeq = Number(maxRow?.m ?? 0);
      if (Number.isSafeInteger(maxSeq) && maxSeq > cachedLastSeq) {
        cachedLastSeq = maxSeq;
        opened.prepare(
          "UPDATE event_meta SET value = ? WHERE key = 'last_seq'",
        ).run(String(cachedLastSeq));
      }

      db = opened;
      return opened;
    } catch (err) {
      closeQuietly(opened);
      throw err;
    }
  }

  function oldestSeqOf(database: DatabaseSync): number {
    const row = database.prepare("SELECT MIN(seq) AS s FROM events").get() as
      | { s?: number | null }
      | undefined;
    const val = Number(row?.s ?? 0);
    return Number.isSafeInteger(val) && val > 0 ? val : 0;
  }

  function pruneIfNeeded(database: DatabaseSync): void {
    insertsSincePrune++;
    if (insertsSincePrune < pruneThreshold) return;
    insertsSincePrune = 0;
    database.prepare(
      `DELETE FROM events WHERE seq <= (
         SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?
       )`,
    ).run(maxEvents);
  }

  return {
    streamId(): string {
      ensureDb();
      return cachedStreamId;
    },
    lastSeq(): number {
      ensureDb();
      return cachedLastSeq;
    },
    oldestSeq(): number {
      return oldestSeqOf(ensureDb());
    },
    record(ev: PluginEvent): void {
      if (!Number.isSafeInteger(ev.seq) || ev.seq <= 0) return;
      const payload = JSON.stringify(ev);
      const writeOnce = (database: DatabaseSync) => {
        database.exec("BEGIN");
        try {
          database.prepare(
            `INSERT OR REPLACE INTO events (seq, at, kind, chat, payload)
             VALUES (?, ?, ?, ?, ?)`,
          ).run(ev.seq, ev.at, ev.kind, ev.chat, payload);
          const nextLastSeq = Math.max(cachedLastSeq, ev.seq);
          if (nextLastSeq > cachedLastSeq) {
            database.prepare(
              `INSERT INTO event_meta (key, value) VALUES ('last_seq', ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
            ).run(String(nextLastSeq));
          }
          pruneIfNeeded(database);
          database.exec("COMMIT");
          cachedLastSeq = nextLastSeq;
        } catch (e) {
          try {
            database.exec("ROLLBACK");
          } catch { /* rolled back */ }
          throw e;
        }
      };
      try {
        writeOnce(ensureDb());
      } catch (err) {
        if (!isRecoverableDbCorruption(err)) throw err;
        closeQuietly(db);
        db = null;
        insertsSincePrune = 0;
        removeDbFiles(dbPath);
        writeOnce(ensureDb());
      }
    },
    since(
      afterSeq: number,
      sinceOpts: EventLogSinceOptions = {},
    ): EventLogPage {
      const database = ensureDb();
      const cursor = Number.isSafeInteger(afterSeq) && afterSeq >= 0
        ? afterSeq
        : 0;
      const rawLimit = sinceOpts.limit ?? DEFAULT_SINCE_LIMIT;
      const limit = Math.max(
        1,
        Math.min(MAX_SINCE_LIMIT, Math.trunc(rawLimit)),
      );
      const oldest = oldestSeqOf(database);

      const conds: string[] = ["seq > ?"];
      const params: SQLInputValue[] = [cursor];
      if (sinceOpts.chat) {
        conds.push("chat = ?");
        params.push(sinceOpts.chat);
      }
      if (sinceOpts.kinds?.length) {
        conds.push(
          `kind IN (${sinceOpts.kinds.map(() => "?").join(", ")})`,
        );
        for (const k of sinceOpts.kinds) params.push(k);
      }
      params.push(limit);

      const rows = database.prepare(
        `SELECT payload FROM events WHERE ${
          conds.join(" AND ")
        } ORDER BY seq ASC LIMIT ?`,
      ).all(...params) as unknown as { payload: string }[];

      const events: PluginEvent[] = [];
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.payload) as PluginEvent;
          if (parsed && typeof parsed === "object") events.push(parsed);
        } catch { /* skip malformed payload */ }
      }

      const truncated = cursor > 0 && oldest > 0 && oldest > cursor + 1;
      return {
        streamId: cachedStreamId,
        lastSeq: cachedLastSeq,
        oldestSeq: oldest,
        truncated,
        events,
      };
    },
    clear(): void {
      const database = ensureDb();
      database.exec("DELETE FROM events");
      insertsSincePrune = 0;
    },
    close(): void {
      if (db) {
        try {
          db.close();
        } catch { /* closed */ }
        db = null;
      }
    },
  };
}
