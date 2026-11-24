/**
 * Shared SQLite durability and WAL housekeeping helpers.
 *
 * Keeps transient OS/locking errors distinguishable from genuine corruption or
 * schema mismatches so durable databases (`eventlog.db`, `index.db`) are never
 * wiped on temporary permission, disk-full, or lock errors.
 *
 * Dependency direction: leaf module importing only `node:sqlite`.
 */
import type { DatabaseSync } from "node:sqlite";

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
