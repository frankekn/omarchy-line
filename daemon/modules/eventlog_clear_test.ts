import "../statehome_helper.ts";
import { assert, assertEquals, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { resolveStatePaths } from "./config.ts";
import { createEventLog } from "./eventlog.ts";
import { wrapEventLogClearRecovery } from "./eventlog-clear.ts";
import { createDaemonServices } from "./services.ts";
import {
  clearEvents,
  flushStateFiles,
  hydrateEventLog,
  liveEventHead,
  pushEvent,
} from "./state.ts";
import { handleEventCommand } from "./eventcommands.ts";

const event = (seq: number) => ({
  seq,
  at: seq,
  kind: "read" as const,
  by: "u2",
  upTo: String(seq),
  chat: "c1",
});
function open(path: string) {
  return wrapEventLogClearRecovery(
    createEventLog(path, { busyTimeoutMs: 1 }),
    path,
  );
}

Deno.test("a locked logout blocks replay and appends across restart, preserving the watermark", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/eventlog.db`;
  const marker = `${path}.clear-pending`;
  let log = open(path);
  try {
    log.record(event(1));
    log.record(event(2));
    const stream = log.streamId();
    const lock = new DatabaseSync(path);
    try {
      lock.exec("BEGIN IMMEDIATE");
      assertThrows(() => log.clear());
      const info = Deno.lstatSync(marker);
      assertEquals(info.size, 0);
      assertEquals((info.mode ?? 0) & 0o777, 0o600);
      assertThrows(() => log.since(0));
      assertThrows(() => log.record(event(3)));
      log.close();
      log = open(path);
      assertThrows(() => hydrateEventLog(log));
      pushEvent({ kind: "read", chat: "c2", by: "u2", upTo: "2" });
      const temporary = pushEvent({
        kind: "read",
        chat: "c2",
        by: "u2",
        upTo: "3",
      });
      assertEquals(temporary.seq, 2);
    } finally {
      lock.close();
    }
    const reply = await handleEventCommand({ cmd: "subscribe", sinceSeq: 2 }, {
      eventLog: log,
      liveSeq: liveEventHead(),
      bootId: "test",
      isChatMid: () => true,
      setFilter: () => {},
    });
    assertEquals((reply?.data as { truncated: boolean }).truncated, true);
    const next = pushEvent({ kind: "read", chat: "c2", by: "u2", upTo: "4" });
    assertEquals(liveEventHead(), next.seq);
    assertEquals(next.seq, 5);
    assertEquals(log.streamId(), stream);
    assertThrows(() => Deno.lstatSync(marker), Deno.errors.NotFound);
    log.close();
    log = open(path);
    assertEquals(log.since(0).events.map((e) => e.seq), [5]);
    assert(log.since(2).truncated);
    assert(log.since(3).truncated);
    assert(!log.since(4).truncated);
  } finally {
    await flushStateFiles();
    log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("marker removal must finish before new events can be recorded", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/eventlog.db`;
  const marker = `${path}.clear-pending`;
  const remove = Deno.removeSync;
  let log = open(path);
  try {
    log.record(event(1));
    Deno.removeSync = (file, options) => {
      if (file === marker) throw new Deno.errors.PermissionDenied();
      return remove(file, options);
    };
    assertThrows(() => log.clear());
    assertThrows(() => log.record(event(2)));
    Deno.removeSync = remove;
    log.record(event(3));
    log.close();
    log = open(path);
    assertEquals(log.since(0).events.map((e) => e.seq), [3]);
  } finally {
    Deno.removeSync = remove;
    log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a failed directory sync after unlink blocks appends until retry", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/eventlog.db`;
  const log = open(path);
  const openSync = Deno.openSync;
  try {
    log.record(event(1));
    let syncs = 0;
    Deno.openSync = (name, options) => {
      if (name === dir && ++syncs >= 2) {
        throw new Deno.errors.PermissionDenied();
      }
      return openSync(name, options);
    };
    assertThrows(() => log.clear());
    assertThrows(() => log.record(event(2)));
    Deno.openSync = openSync;
    log.record(event(3));
    assertEquals(log.since(0).events.map((e) => e.seq), [3]);
  } finally {
    Deno.openSync = openSync;
    log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a failed marker write still attempts clear and blocks replay during a database lock", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/eventlog.db`;
  const log = open(path);
  const openSync = Deno.openSync;
  try {
    log.record(event(1));
    Deno.openSync = (name, options) => {
      if (name === `${path}.clear-pending`) {
        throw new Deno.errors.PermissionDenied();
      }
      return openSync(name, options);
    };
    const db = new DatabaseSync(path);
    try {
      db.exec("BEGIN IMMEDIATE");
      assertThrows(() => log.clear());
      assertThrows(() => log.since(0));
    } finally {
      db.close();
    }
    assertEquals(log.since(0).events, []);
    log.record(event(2));
    log.clear();
    assertEquals(log.since(0).events, []);
  } finally {
    Deno.openSync = openSync;
    log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("services enforce logout recovery without creating idle databases", async () => {
  const dir = await Deno.makeTempDir();
  const paths = resolveStatePaths({
    get: (key) => key === "HOME" || key === "XDG_STATE_HOME" ? dir : undefined,
  });
  const path = paths.EVENT_LOG_PATH;
  let services = createDaemonServices(paths);
  try {
    assertThrows(() => Deno.lstatSync(path), Deno.errors.NotFound);
    services.eventLog.record(event(1));
    const fault = new DatabaseSync(path);
    try {
      fault.exec(
        `CREATE TRIGGER block_clear BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'test'); END;`,
      );
      assertThrows(() => services.eventLog.clear());
      assertThrows(() => services.eventLog.since(0));
      services.close();
      fault.exec("DROP TRIGGER block_clear");
    } finally {
      fault.close();
    }
    services = createDaemonServices(paths);
    assertEquals(services.eventLog.since(0).events, []);
    assertEquals(services.eventLog.lastSeq(), 1);
  } finally {
    services.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("liveEventHead and clearEvents recover eventSeq once startup lock clears without waiting for pushEvent", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/eventlog.db`;
  let log = open(path);
  try {
    // 1. Lock clears with 0 live-only events: liveEventHead recovers and subscribe is not truncated.
    log.record(event(10));
    log.record(event(11));
    const lock1 = new DatabaseSync(path);
    try {
      lock1.exec("BEGIN IMMEDIATE");
      log.close();
      log = open(path);
      assertThrows(() => hydrateEventLog(log));
      assertEquals(liveEventHead(), null);
    } finally {
      lock1.close();
    }
    assertEquals(liveEventHead(), 11);
    const reply = await handleEventCommand({ cmd: "subscribe", sinceSeq: 11 }, {
      eventLog: log,
      liveSeq: liveEventHead(),
      bootId: "test",
      isChatMid: () => true,
      setFilter: () => {},
    });
    assertEquals((reply?.data as { truncated: boolean }).truncated, false);

    // 2. Post-lock clearEvents(true) also clears recoverSequence and preserves log.lastSeq().
    log.record(event(20));
    const lock2 = new DatabaseSync(path);
    try {
      lock2.exec("BEGIN IMMEDIATE");
      assertThrows(() => log.clear());
      log.close();
      log = open(path);
      assertThrows(() => hydrateEventLog(log));
      assertEquals(liveEventHead(), null);
    } finally {
      lock2.close();
    }
    await clearEvents(true);
    assertEquals(liveEventHead(), 20);
    assertEquals(liveEventHead(), log.lastSeq());
  } finally {
    await flushStateFiles();
    log.close();
    await Deno.remove(dir, { recursive: true });
  }
});
