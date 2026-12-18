/** Logout must finish clearing the previous session before another client can
 * replay or append events. The empty marker carries no account information. */
import { dirname } from "node:path";
import type { EventLog } from "./eventlog.ts";

function syncParent(path: string) {
  using dir = Deno.openSync(dirname(path), { read: true });
  dir.syncSync();
}

function markerExists(path: string): boolean {
  try {
    const info = Deno.lstatSync(path);
    if (!info.isFile || info.size !== 0) {
      throw new Error("Invalid event log clear marker");
    }
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

function writeMarker(path: string) {
  try {
    using file = Deno.openSync(path, {
      write: true,
      createNew: true,
      mode: 0o600,
    });
    file.syncSync();
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists) || !markerExists(path)) {
      throw error;
    }
  }
  syncParent(path);
}

function removeMarker(path: string) {
  try {
    Deno.removeSync(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  syncParent(path);
}

export function wrapEventLogClearRecovery(
  inner: EventLog,
  dbPath: string,
): EventLog {
  const path = `${dbPath}.clear-pending`;
  let phase: "startup" | "clear" | "unlink" | "ready" = "startup";

  function recover() {
    if (phase === "startup") phase = markerExists(path) ? "clear" : "ready";
    if (phase === "clear") {
      inner.clear();
      phase = "unlink";
    }
    if (phase === "unlink") {
      // Never admit a new append while a restart could clear it again.
      if (markerExists(path)) removeMarker(path);
      else syncParent(path); // Retry a directory sync that failed after unlink.
      phase = "ready";
    }
  }

  return {
    clear() {
      phase = "clear";
      try {
        writeMarker(path);
      } catch {
        // Still clear SQLite when the marker cannot be created. If both
        // writes fail, keep blocking access in this process.
      }
      recover();
    },
    streamId() {
      recover();
      return inner.streamId();
    },
    lastSeq() {
      recover();
      return inner.lastSeq();
    },
    oldestSeq() {
      recover();
      return inner.oldestSeq();
    },
    record(event) {
      recover();
      return inner.record(event);
    },
    since(seq, options) {
      recover();
      return inner.since(seq, options);
    },
    close() {
      inner.close();
    },
  };
}
