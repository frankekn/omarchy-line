/**
 * Shared SQLite durability and WAL housekeeping helpers.
 *
 * Keeps transient OS/locking errors distinguishable from genuine corruption or
 * schema mismatches so durable databases (`eventlog.db`, `index.db`) are never
 * wiped on temporary permission, disk-full, or lock errors.
 *
 * Dependency direction: leaf module importing only `node:sqlite`.
 */
import { DatabaseSync } from "node:sqlite";

export const WAL_JOURNAL_SIZE_LIMIT = 1_048_576;
export const WAL_CHECKPOINT_THRESHOLD_BYTES = 1_048_576;

const RECOVERABLE_SQLITE_CODES = new Set([11, 17, 26]);
const CORRUPT_OR_SCHEMA_MSG_RE =
  /database disk image is malformed|file is not a database|malformed database schema|no such table:|no such column:|has no column named|\bSQLITE_(?:CORRUPT|NOTADB|SCHEMA)\b/i;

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

export function removeDbFiles(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      Deno.removeSync(`${dbPath}${suffix}`);
    } catch { /* absent */ }
  }
}

export function closeQuietly(db: DatabaseSync | null): void {
  if (!db) return;
  try {
    db.close();
  } catch { /* already closed */ }
}

export function checkpointWalIfLarge(
  db: DatabaseSync,
  dbPath: string,
  thresholdBytes = WAL_CHECKPOINT_THRESHOLD_BYTES,
): void {
  try {
    const st = Deno.statSync(`${dbPath}-wal`);
    if (st.isFile && st.size >= thresholdBytes) {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    }
  } catch { /* best-effort */ }
}

export interface OpenVersionedDbOptions {
  schemaVersion: number;
  schemaSql: string;
  /** Older version with the same required tables and columns. */
  compatibleVersion?: number;
  /** Runs after validation in the same transaction as any version bump. */
  repair?: (db: DatabaseSync, version: number) => void;
  pragmaSql?: string;
  busyTimeoutMs: number;
  validate?: (db: DatabaseSync) => void;
}

/**
 * Open a private (`0600`) WAL SQLite database, rebuilding cleanly if its
 * `user_version` changed or recoverable corruption/schema errors occur.
 */
export function openVersionedDatabase(
  dbPath: string,
  opts: OpenVersionedDbOptions,
): DatabaseSync {
  const dirEnd = dbPath.lastIndexOf("/");
  if (dirEnd > 0) {
    Deno.mkdirSync(dbPath.slice(0, dirEnd), {
      recursive: true,
      mode: 0o700,
    });
  }
  function repair(db: DatabaseSync, version: number) {
    if (!opts.repair) return;
    try {
      db.exec("BEGIN IMMEDIATE");
      opts.repair(db, version);
      if (version === opts.compatibleVersion) {
        db.exec(`PRAGMA user_version = ${opts.schemaVersion}`);
      }
      db.exec("COMMIT");
    } catch (cause) {
      // Closing rolls back the transaction. A missing table in a repair
      // statement must never authorize deleting an already validated DB.
      const code = cause && typeof cause === "object" && "errcode" in cause
        ? cause.errcode
        : undefined;
      // Preserve SQLite's positive CORRUPT and NOTADB diagnoses, including
      // extended codes. SQL errors in the repair itself are not evidence.
      if (
        typeof code === "number" && Number.isSafeInteger(code) && code > 0 &&
        ((code & 0xff) === 11 || (code & 0xff) === 26)
      ) throw cause;
      throw new Error("SQLite repair failed", { cause });
    }
  }
  const initFresh = (): DatabaseSync => {
    const fresh = new DatabaseSync(dbPath);
    try {
      try {
        Deno.chmodSync(dbPath, 0o600);
      } catch { /* best-effort */ }
      fresh.exec(`PRAGMA busy_timeout = ${opts.busyTimeoutMs};`);
      fresh.exec(opts.schemaSql);
      if (opts.pragmaSql) fresh.exec(opts.pragmaSql);
      repair(fresh, 0);
      return fresh;
    } catch (err) {
      closeQuietly(fresh);
      throw err;
    }
  };
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec(`PRAGMA busy_timeout = ${opts.busyTimeoutMs};`);
    const verRow = db.prepare("PRAGMA user_version").get() as
      | { user_version?: number }
      | undefined;
    const version = Number(verRow?.user_version ?? 0);
    const compatible = opts.repair && version === opts.compatibleVersion;
    if (version !== 0 && version !== opts.schemaVersion && !compatible) {
      db.close();
      db = null;
      removeDbFiles(dbPath);
      return initFresh();
    }
    if (version === 0) db.exec(opts.schemaSql);
    if (opts.pragmaSql) db.exec(opts.pragmaSql);
    if (version !== 0) {
      // Schema DDL was skipped for the matching version; verify OS write
      // permission and lock availability without dirtying page 1.
      if (dbPath !== ":memory:" && !dbPath.startsWith("file:")) {
        const handle = Deno.openSync(dbPath, { read: true, write: true });
        handle.close();
      }
      if (!opts.repair) db.exec("BEGIN IMMEDIATE; ROLLBACK;");
    }
    opts.validate?.(db);
    repair(db, version);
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
