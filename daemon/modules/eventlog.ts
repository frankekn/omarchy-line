/**
 * Durable SQLite-backed event log with persistent monotonic sequence numbers.
 *
 * Survives daemon restarts and bursts past the 200-entry `events.json` ring so
 * QML, Web, mobile PWA, and long-lived Agents can catch up cleanly by `seq`.
 *
 * Dependency direction: imports `node:sqlite`, `./sqlite.ts`, and `./types.ts`.
 */
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  checkpointWalIfLarge,
  closeQuietly,
  isRecoverableDbCorruption,
  openVersionedDatabase,
  removeDbFiles,
  WAL_JOURNAL_SIZE_LIMIT,
} from "./sqlite.ts";
import type { PluginEvent } from "./types.ts";

export { isRecoverableDbCorruption };

const SCHEMA_VERSION = 1;
export const EVENT_LOG_MAX = 10_000;
const PRUNE_SLOP = 500;
const CHECKPOINT_EVERY_WRITES = 50;
const DEFAULT_SINCE_LIMIT = 200;
const MAX_SINCE_LIMIT = 1_000;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

const PRAGMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -4096;
PRAGMA journal_size_limit = ${WAL_JOURNAL_SIZE_LIMIT};
`;

const SCHEMA_SQL = `
PRAGMA auto_vacuum = INCREMENTAL;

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

function openEventDb(dbPath: string, busyTimeoutMs: number): DatabaseSync {
  return openVersionedDatabase(dbPath, {
    schemaVersion: SCHEMA_VERSION,
    schemaSql: SCHEMA_SQL,
    pragmaSql: PRAGMA_SQL,
    busyTimeoutMs,
    validate: (db) => {
      db.prepare("SELECT key, value FROM event_meta LIMIT 1").get();
      db.prepare("SELECT seq, at, kind, chat, payload FROM events LIMIT 1")
        .get();
    },
  });
}

function requireTruncatedWal(db: DatabaseSync): void {
  // SQLite reports a blocked checkpoint in the result row, without throwing.
  const result = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  if (result?.busy !== 0 || result.log !== 0 || result.checkpointed !== 0) {
    throw new Error("incomplete WAL checkpoint");
  }
}

function hasWalSidecars(dbPath: string): boolean {
  for (const suffix of ["-wal", "-shm"]) {
    try {
      Deno.statSync(`${dbPath}${suffix}`);
      return true;
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
  }
  return false;
}

/**
 * Rebuild a legacy `auto_vacuum=0` eventlog into a fresh staged DB and swap
 * atomically. `VACUUM` itself uses SQLite's `ATTACH` mechanism and fails with
 * `SQLITE_LIMIT_ATTACHED = 0` under Deno's scoped permission flags.
 */
function migrateAutoVacuum(
  dbPath: string,
  opened: DatabaseSync,
  busyTimeoutMs: number,
): DatabaseSync {
  if (dbPath === ":memory:" || dbPath.startsWith("file:")) return opened;
  const avRow = opened.prepare("PRAGMA auto_vacuum").get() as
    | { auto_vacuum?: number }
    | undefined;
  if (Number(avRow?.auto_vacuum ?? 0) === 2) return opened;

  const stagePath = `${dbPath}.migrate-${crypto.randomUUID()}.tmp`;
  let oldInTx = false;
  let reopenSource = false;
  let stage: DatabaseSync | null = null;
  let phase = "source lock";
  try {
    opened.exec("BEGIN IMMEDIATE");
    oldInTx = true;

    const version = opened.prepare("PRAGMA data_version");
    const snapshot = version.get()?.data_version;
    phase = "staging";
    stage = openEventDb(stagePath, busyTimeoutMs);
    stage.exec("BEGIN");
    const metaRows = opened.prepare("SELECT key, value FROM event_meta");
    const insMeta = stage.prepare(
      "INSERT OR REPLACE INTO event_meta (key, value) VALUES (?, ?)",
    );
    for (const row of metaRows.iterate()) insMeta.run(row.key, row.value);
    const eventRows = opened.prepare(
      "SELECT seq, at, kind, chat, payload FROM events ORDER BY seq ASC",
    );
    const insEv = stage.prepare(
      "INSERT INTO events (seq, at, kind, chat, payload) VALUES (?, ?, ?, ?, ?)",
    );
    for (const row of eventRows.iterate()) {
      insEv.run(row.seq, row.at, row.kind, row.chat, row.payload);
    }
    stage.exec("COMMIT");

    phase = "stage checkpoint";
    requireTruncatedWal(stage);
    const stageAv = stage.prepare("PRAGMA auto_vacuum").get() as
      | { auto_vacuum?: number }
      | undefined;
    if (Number(stageAv?.auto_vacuum ?? 0) !== 2) {
      throw new Error("staged eventlog missing incremental auto_vacuum");
    }
    stage.close();
    stage = null;

    phase = "source checkpoint";
    opened.exec("ROLLBACK");
    oldInTx = false;
    requireTruncatedWal(opened);
    // Checkpointing requires releasing our write lock. Reject a stale copy if
    // another connection committed while the lock was released.
    phase = "source recheck";
    opened.exec("BEGIN IMMEDIATE");
    oldInTx = true;
    if (snapshot === undefined || version.get()?.data_version !== snapshot) {
      throw new Error("eventlog changed during migration");
    }
    // Once close starts, even a throwing close may have invalidated the
    // handle. Never try to roll back or serve requests through it again.
    reopenSource = true;
    oldInTx = false;
    opened.close(); // Release the write lock and roll back the empty transaction.
    // SQLite removes these on last close. Never unlink another handle's WAL.
    if (hasWalSidecars(dbPath)) throw new Error("source WAL still present");
    phase = "swap";
    Deno.renameSync(stagePath, dbPath);
  } catch {
    // SQLite and filesystem errors may include paths or event data.
    console.warn(`[eventlog] auto_vacuum migration deferred during ${phase}`);
    if (oldInTx) {
      try {
        opened.exec("ROLLBACK");
      } catch {
        reopenSource = true;
      }
    }
    if (!reopenSource) return opened;
    closeQuietly(opened);
  } finally {
    closeQuietly(stage); // Closing rolls back any uncommitted staging writes.
    removeDbFiles(stagePath);
  }
  return openEventDb(dbPath, busyTimeoutMs);
}

// Find the last missing sequence in the retained interval, before applying
// client filters. Run only on first replay, external changes or gap repair.
function findHighestGap(
  database: DatabaseSync,
  oldest: number,
  last: number,
): number {
  if (
    !oldest ||
    Number(database.prepare("SELECT MAX(seq) AS n FROM events").get()?.n) < last
  ) return last;
  if (
    Number(database.prepare("SELECT COUNT(*) AS n FROM events").get()?.n) ===
      last - oldest + 1
  ) return oldest - 1;
  const row = database.prepare(
    `SELECT e.seq - 1 AS gap FROM events e WHERE e.seq > ?
     AND NOT EXISTS (SELECT 1 FROM events p WHERE p.seq = e.seq - 1)
     ORDER BY e.seq DESC LIMIT 1`,
  ).get(oldest);
  return Number(row?.gap ?? oldest - 1);
}

function hasEventBody(event: PluginEvent): boolean {
  const id = (value: unknown) => typeof value === "string" && value.length > 0;
  const inChat = (row: { chat: string; id: string } | undefined) =>
    row?.chat === event.chat && id(row.id);
  switch (event.kind) {
    case "message":
    case "edit":
      return inChat(event.message);
    case "history":
      return Array.isArray(event.messages) && event.messages.every(inChat);
    case "read":
      return id(event.by) && id(event.upTo);
    case "reaction":
      return id(event.messageId) && Array.isArray(event.reactions);
    case "unsend":
    case "deleteMessage":
      return id(event.messageId);
    case "deleteChat":
      return true;
    case "draft": {
      switch (event.draftAction) {
        case "set":
          return event.draft?.chat === event.chat &&
            typeof event.draft.text === "string";
        case "clear":
          return true;
        case "suggest":
          return inChat(event.suggestion) &&
            typeof event.suggestion?.text === "string";
        case "approve":
        case "dismiss":
          return id(event.draftId);
        default:
          return false;
      }
    }
  }
  return false;
}

function parseEventRow(row: Record<string, unknown>): PluginEvent | null {
  const { seq, at, kind, chat, payload } = row;
  if (
    typeof payload !== "string" || !Number.isSafeInteger(seq) ||
    !Number.isSafeInteger(at) ||
    typeof chat !== "string" || !chat || typeof kind !== "string"
  ) return null;
  try {
    // A corrupt payload must not bypass the SQL chat/kind filters or advance
    // a client's cursor as if the row were complete.
    const parsed = JSON.parse(payload) as PluginEvent | null;
    if (
      parsed && parsed.seq === seq && parsed.at === at &&
      parsed.chat === chat &&
      parsed.kind === kind && hasEventBody(parsed)
    ) return parsed;
  } catch { /* malformed payloads require reconciliation */ }
  return null;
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
  let cachedGapSeq: number | undefined;
  let cachedDataVersion = -1;
  let insertsSincePrune = 0;
  let writesSinceCheckpoint = 0;

  function ensureDb(): DatabaseSync {
    if (db) return db;
    let opened = openEventDb(dbPath, busyTimeoutMs);
    try {
      opened = migrateAutoVacuum(dbPath, opened, busyTimeoutMs);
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

      cachedGapSeq = undefined;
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

  function pruneIfNeeded(database: DatabaseSync): boolean {
    insertsSincePrune++;
    if (insertsSincePrune < pruneThreshold) return false;
    insertsSincePrune = 0;
    const res = database.prepare(
      `DELETE FROM events WHERE seq <= (
         SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?
       )`,
    ).run(maxEvents);
    return Number(res.changes ?? 0) > 0;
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
        let pruned = false;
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
          pruned = pruneIfNeeded(database);
          database.exec("COMMIT");
          // A failed insert must not advance either in-memory watermark.
          if (ev.seq > cachedLastSeq + 1) cachedGapSeq = ev.seq - 1;
          else if (ev.seq === cachedGapSeq) cachedGapSeq = undefined;
          cachedLastSeq = nextLastSeq;
        } catch (e) {
          try {
            database.exec("ROLLBACK");
          } catch { /* rolled back */ }
          throw e;
        }
        if (pruned) {
          try {
            database.exec("PRAGMA incremental_vacuum(64);");
          } catch { /* best-effort */ }
        }
        writesSinceCheckpoint++;
        if (writesSinceCheckpoint >= CHECKPOINT_EVERY_WRITES) {
          writesSinceCheckpoint = 0;
          checkpointWalIfLarge(database, dbPath);
        }
      };
      try {
        writeOnce(ensureDb());
      } catch (err) {
        if (!isRecoverableDbCorruption(err)) throw err;
        closeQuietly(db);
        db = null;
        insertsSincePrune = 0;
        writesSinceCheckpoint = 0;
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
      const version = Number(
        database.prepare("PRAGMA data_version").get()?.data_version,
      );
      if (cachedGapSeq === undefined || cachedDataVersion !== version) {
        cachedGapSeq = findHighestGap(database, oldest, cachedLastSeq);
        cachedDataVersion = version;
      }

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
        `SELECT seq, at, kind, chat, payload FROM events WHERE ${
          conds.join(" AND ")
        } ORDER BY seq ASC LIMIT ?`,
      ).all(...params);

      // A zero cursor starts at the oldest retained row. Pruning alone does
      // not truncate a bootstrap. Missing rows inside the interval still do.
      const boundary = oldest ? oldest - 1 : cachedLastSeq;
      let truncated = Math.max(boundary, cachedGapSeq) > (cursor || boundary);
      const events: PluginEvent[] = [];
      for (const row of rows) {
        const event = parseEventRow(row);
        if (event) events.push(event);
        else truncated = true;
      }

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
      // The logout marker can be unlinked only after the WAL commit is durable.
      database.exec("PRAGMA synchronous = FULL");
      try {
        database.exec("DELETE FROM events");
        cachedGapSeq = cachedLastSeq;
        insertsSincePrune = 0;
      } finally {
        database.exec("PRAGMA synchronous = NORMAL");
      }
      try {
        database.exec("PRAGMA incremental_vacuum;");
      } catch { /* best-effort */ }
    },
    close(): void {
      if (db) {
        checkpointWalIfLarge(db, dbPath);
        closeQuietly(db);
        db = null;
      }
    },
  };
}
