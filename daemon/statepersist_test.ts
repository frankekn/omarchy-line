/** Session invalidation prevents queued state snapshots from reaching disk. */
import { assertEquals } from "@std/assert";
import { loadBlock } from "./slice_helper.ts";

interface StatePersistModule {
  writes: string[];
  renames: number;
  removes: number;
  timingSamples: number[];
  sizeSamples: number[];
  release(): void;
  setLoginState(status: string): void;
  renameChat(name: string): void;
  blockStateWrites(): void;
  releaseStateWrites(): void;
  setStateSink(sink: (() => void) | null): void;
  writeState(): Promise<void>;
  writeStateHeartbeat(): Promise<void>;
  setFailures(n: number): void;
  failOnce(): void;
  failSyncOnce(): void;
  invalidateStateWrites(): Promise<void>;
  addEvent(seq: number, kind?: string): void;
  hide(mid: string): void;
  setNow(value: number): void;
}

async function mod(path?: string): Promise<StatePersistModule> {
  const prelude = `
type Json = Record<string, unknown>;
const STATE_PATH = ${JSON.stringify(path ?? "/state.json")};
const BOOT_ID = "boot";
const HEARTBEAT_MS = 90_000;
let me: Json = { mid: "old" };
let login: Json = { status: "ok" };
let chats: Json[] = [{ mid: "old-chat" }];
let chatsRevision = 1;
let chatListHealth: Json | null = null;
let events: Json[] = [];
let link: Json | null = null;
let refreshHealth: Json | null = null;
function refreshHealthValue() { return refreshHealth; }
let wanted: Json | null = null;
let ringing: Json | null = null;
let now = 100;
const Date = { now: () => now };
const hidden = new Set<string>();
function hiddenStamped<T extends { mid: string }>(rows: T[]): T[] {
  return rows.map((row) => hidden.has(row.mid) ? { ...row, hidden: true } : row);
}
// writeState() stamps through rowsStamped(), which wraps chatsStamped() and
// so hiddenStamped(); chatprefs_test.ts covers pinned and muted, and
// categories_test.ts the category half.
const rowsStamped = hiddenStamped;
function syncGroupWarningsBeforeSnapshot() {}
const categoryStore = { names: (): string[] => [] };
function noteStateWritten() {}
let publishedFailures = 0;
export function setFailures(n: number) { refreshHealth = { at: 1, failures: n }; }
function noteStatePublished(_revision: number, refresh?: { failures: number }) {
  publishedFailures = refresh?.failures ?? 0;
}
function stateWriteOwed() { return (refreshHealth?.failures ?? 0) !== publishedFailures; }
export const timingSamples: number[] = [];
const timings = {
  snapshot: () => timingSamples.length
    ? { "state.write": { last: timingSamples.at(-1) } }
    : {},
  record(key: string, elapsed: number) {
    if (key === "state.write") timingSamples.push(elapsed);
  },
};
// Same shape as the real SizeTracker, so the published block under test is
// the block a real daemon writes.
export const sizeSamples: number[] = [];
const pct = (sorted: number[], fraction: number) =>
  sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
const stateWriteBytes = {
  snapshot: () => {
    if (!sizeSamples.length) return null;
    const sorted = [...sizeSamples].sort((a, b) => a - b);
    return {
      samples: sizeSamples.length,
      last: sizeSamples[sizeSamples.length - 1],
      p50: pct(sorted, 0.5),
      p95: pct(sorted, 0.95),
      max: sorted[sorted.length - 1],
    };
  },
  record(bytes: number) {
    sizeSamples.push(bytes);
  },
};
let unblock: () => void = () => {};
const gate = new Promise<void>((resolve) => { unblock = resolve; });
let first = true;
export const writes: string[] = [];
export let renames = 0;
export let removes = 0;
let failNext = false;
let failNextSync = false;
export function failOnce() { failNext = true; }
export function failSyncOnce() { failNextSync = true; }
const fakeDeno = {
  open(_path: string, _opts?: unknown) {
    if (failNext) { failNext = false; throw new Error("synthetic open failure"); }
    return Promise.resolve({
      write(bytes: Uint8Array) {
        writes.push(new TextDecoder().decode(bytes));
        return Promise.resolve(bytes.byteLength);
      },
      sync() {
        if (failNextSync) {
          failNextSync = false;
          return Promise.reject(new Error("synthetic sync failure"));
        }
        return Promise.resolve();
      },
      close() {},
    });
  },
  async writeTextFile(_path: string, text: string) {
    writes.push(text);
  },
  async rename() {
    renames++;
    if (first) { first = false; await gate; }
  },
  remove() { removes++; return Promise.resolve(); },
};
const Deno = ${path ? "globalThis.Deno" : "fakeDeno"};
export function release() { unblock(); }
export function addEvent(seq: number, kind?: string) { events.push({ seq, kind }); }
export function renameChat(name: string) { chats = [{ mid: "old-chat", name }]; }
export function hide(mid: string) { hidden.add(mid); }
export function setNow(value: number) { now = value; }
export function setLoginState(status: string) {
  login = { status };
  if (status === "idle") { me = {}; chats = []; }
}
export {
  blockStateWrites,
  releaseStateWrites,
  setStateSink,
  writeState,
  writeStateHeartbeat,
  invalidateStateWrites,
};
`;
  return await loadBlock<StatePersistModule>("statepersist", prelude);
}

Deno.test("idle checks skip disk work, but publish stale counts promptly and retry a blocked pulse", async () => {
  const m = await mod();
  m.release();
  await m.writeState();
  await m.writeStateHeartbeat();
  await m.writeStateHeartbeat();
  assertEquals(m.writes.length, 1);
  await m.writeStateHeartbeat();
  assertEquals(JSON.parse(m.writes[1]).heartbeatSeq, 1);
  m.setFailures(2);
  await m.writeStateHeartbeat();
  const stale = JSON.parse(m.writes[2]);
  assertEquals(stale.refresh.failures, 2);
  assertEquals(stale.heartbeatSeq, 1);
  await m.writeStateHeartbeat();
  m.blockStateWrites();
  await m.writeStateHeartbeat();
  assertEquals(m.writes.length, 3);
  m.releaseStateWrites();
  await m.writeStateHeartbeat();
  assertEquals(JSON.parse(m.writes[3]).heartbeatSeq, 2);
});

Deno.test("a clock jump or failed ordinary write makes the next state check due", async () => {
  const m = await mod();
  m.release();
  await m.writeState();
  m.setNow(190_100);
  await m.writeStateHeartbeat();
  assertEquals(JSON.parse(m.writes[1]).updatedAt, 190_100);
  m.setLoginState("starting");
  m.failOnce();
  await m.writeState();
  assertEquals(m.writes.length, 2);
  await m.writeStateHeartbeat();
  assertEquals(JSON.parse(m.writes[2]).login.status, "starting");
  m.setNow(50);
  await m.writeStateHeartbeat();
  assertEquals(JSON.parse(m.writes[3]).updatedAt, 50);
});

Deno.test("state notifications follow successful atomic commits only", async () => {
  const m = await mod();
  const committed: number[] = [];
  m.setStateSink(() => committed.push(m.renames));
  const active = m.writeState();
  while (m.renames === 0) await Promise.resolve();
  assertEquals(committed, []);
  const stale = m.writeState();
  const invalidated = m.invalidateStateWrites();
  m.release();
  await Promise.all([active, stale, invalidated]);
  assertEquals(committed, [1]);

  m.setStateSink(null);
  await m.writeState();
  assertEquals(committed, [1]);
});

for (const failure of ["none", "error", "zero"] as const) {
  Deno.test(`state short writes with ${failure} publish only complete snapshots`, async () => {
    const dir = await Deno.makeTempDir({ prefix: "enil-state-short-write-" });
    const path = `${dir}/state.json`;
    const write = Deno.FsFile.prototype.write;
    try {
      const m = await mod(path);
      let notifications = 0;
      m.setStateSink(() => notifications++);
      await m.writeState();
      assertEquals(notifications, 1);
      const before = await Deno.readTextFile(path);
      m.renameChat("測試🔑");
      let calls = 0;
      Deno.FsFile.prototype.write = function (bytes: Uint8Array) {
        if (calls++ > 0 && failure !== "none") {
          return failure === "zero"
            ? Promise.resolve(0)
            : Promise.reject(new Error("disk full"));
        }
        return write.call(this, bytes.subarray(0, 3));
      };
      await m.writeState();
      Deno.FsFile.prototype.write = write;
      const saved = await Deno.readTextFile(path);
      if (failure === "none") {
        assertEquals(JSON.parse(saved).chats[0].name, "測試🔑");
        assertEquals(m.sizeSamples.length, 2);
        assertEquals(notifications, 2);
      } else {
        assertEquals(saved, before);
        assertEquals(m.sizeSamples.length, 1);
        assertEquals(notifications, 1);
        await m.writeState();
        assertEquals(notifications, 2);
        assertEquals(
          JSON.parse(await Deno.readTextFile(path)).chats[0].name,
          "測試🔑",
        );
      }
    } finally {
      Deno.FsFile.prototype.write = write;
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test("queued snapshots from an ended session are skipped", async () => {
  const m = await mod();
  const active = m.writeState();
  m.addEvent(1);
  while (m.renames === 0) await Promise.resolve();
  const staleQueued = m.writeState();
  const invalidated = m.invalidateStateWrites();
  m.release();
  await invalidated;
  m.setLoginState("idle");
  const idle = m.writeState();
  m.setNow(500);
  await Promise.all([active, staleQueued, idle, invalidated]);

  assertEquals(m.writes.length, 2);
  const first = JSON.parse(m.writes[0]);
  const last = JSON.parse(m.writes[1]);
  assertEquals(first.login.status, "ok");
  // Events live in events.json now -- the ring's own file keeps half a
  // megabyte of message payloads out of every state write.
  assertEquals(first.events, undefined);
  assertEquals(first.timings, undefined);
  assertEquals(first.stateBytes, undefined);
  assertEquals(last.login.status, "idle");
  assertEquals(last.chats, []);
  assertEquals(last.events, undefined);
  assertEquals(last.updatedAt, 500);
  assertEquals(last.timings["state.write"].last, m.timingSamples[0]);
  assertEquals(m.timingSamples.length, 2);
  assertEquals(m.sizeSamples.length, 2);
  assertEquals(m.removes, 0);
  assertEquals(m.renames, 2);
});

Deno.test("a committed write publishes its timing on the next write", async () => {
  const m = await mod();
  const first = m.writeState();
  m.release();
  await first;
  assertEquals(m.timingSamples.length, 1);

  await m.writeState();
  const published = JSON.parse(m.writes[1]);
  assertEquals(
    published.timings["state.write"].last,
    m.timingSamples[0],
  );
});

Deno.test("stateBytes samples serialized bytes and publishes them one write later", async () => {
  const m = await mod();
  // CJK chat text is where UTF-16 code units diverge from UTF-8 bytes: the
  // sample must be what the file weighs, not what .length counts.
  m.renameChat("暱稱");
  const first = m.writeState();
  m.release();
  await first;
  assertEquals(m.sizeSamples.length, 1);
  assertEquals(
    m.sizeSamples[0],
    new TextEncoder().encode(m.writes[0]).length,
  );
  assertEquals(m.sizeSamples[0] > m.writes[0].length, true);
  // The first write cannot know its own size, so it publishes no block.
  assertEquals(JSON.parse(m.writes[0]).stateBytes, undefined);

  await m.writeState();
  assertEquals(JSON.parse(m.writes[1]).stateBytes, {
    samples: 1,
    last: m.sizeSamples[0],
    p50: m.sizeSamples[0],
    p95: m.sizeSamples[0],
    max: m.sizeSamples[0],
    chats: 1,
  });
});

Deno.test("an invalidated write never reaches the size window", async () => {
  const m = await mod();
  const active = m.writeState();
  // The first rename is gated; hold invalidation until this write is
  // mid-flight, so what gets tested is a write queued behind one that commits.
  while (m.renames === 0) await Promise.resolve();
  const staleQueued = m.writeState();
  const invalidated = m.invalidateStateWrites();
  m.release();
  await Promise.all([active, staleQueued, invalidated]);
  assertEquals(m.writes.length, 1);
  assertEquals(m.renames, 1);
  assertEquals(m.sizeSamples.length, 1);
  assertEquals(m.timingSamples.length, 1);
});

Deno.test("a queued snapshot stamps hidden preferences when it serializes", async () => {
  const m = await mod();
  const active = m.writeState();
  await Promise.resolve();
  const queued = m.writeState();
  m.hide("old-chat");
  m.release();
  await Promise.all([active, queued]);

  const last = JSON.parse(m.writes[1]);
  assertEquals(last.chats, [{ mid: "old-chat", hidden: true }]);
});

Deno.test("logout barrier blocks writes until terminal state is ready", async () => {
  const m = await mod();
  m.blockStateWrites();
  await m.invalidateStateWrites();

  // Models a heartbeat firing while logoutZ and local cleanup are in flight.
  await m.writeState();
  assertEquals(m.writes, []);
  assertEquals(m.renames, 0);

  m.setLoginState("idle");
  m.releaseStateWrites();
  m.release();
  await m.writeState();
  assertEquals(m.writes.length, 1);
  assertEquals(JSON.parse(m.writes[0]).login.status, "idle");
  assertEquals(JSON.parse(m.writes[0]).chats, []);
  assertEquals(m.renames, 1);
});

Deno.test("writeState removes its opened temp file if sync or rename fails", async () => {
  const m = await mod();
  m.release();
  m.failSyncOnce();
  await m.writeState();
  assertEquals(m.removes, 1);
  assertEquals(m.renames, 0);
});

Deno.test("flushStateFiles writes queued throttled state.json and events.json unless blocked", async () => {
  const stateHome = await Deno.makeTempDir({ prefix: "enil-flushstate-" });
  const daemonDir = new URL("./", import.meta.url).pathname;
  const script = `
    import { assertEquals } from "@std/assert";
    import {
      blockStateWrites,
      bumpChatsRevision,
      flushStateFiles,
      pushEvent,
      scheduleStateWrite,
      writeState,
    } from ${JSON.stringify(daemonDir + "modules/state.ts")};
    import { EVENTS_PATH, STATE_DIR, STATE_PATH } from ${
    JSON.stringify(daemonDir + "modules/env.ts")
  };

    let clock = 1_700_000_000_000;
    Date.now = () => clock;
    const trackedTimers = new Set<number>();
    let scheduledTimers = 0;
    let clearedTimers = 0;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ): number => {
      const id = origSetTimeout(fn, delay, ...args);
      trackedTimers.add(id);
      scheduledTimers++;
      return id;
    }) as typeof globalThis.setTimeout;
    globalThis.clearTimeout = ((id?: number): void => {
      if (id !== undefined && trackedTimers.delete(id)) clearedTimers++;
      origClearTimeout(id);
    }) as typeof globalThis.clearTimeout;

    try {
      await Deno.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
      await writeState();
      pushEvent({ kind: "deleteChat", chat: "c-initial" });
      await flushStateFiles();

      clock += 10;
      scheduledTimers = 0;
      clearedTimers = 0;
      bumpChatsRevision();
      scheduleStateWrite();
      pushEvent({ kind: "deleteChat", chat: "c-flushed" });
      assertEquals(scheduledTimers, 2);
      assertEquals(clearedTimers, 0);

      // Both trailing timers are queued within the 250ms throttle window.
      const sBefore = JSON.parse(Deno.readTextFileSync(STATE_PATH));
      const eBefore = JSON.parse(Deno.readTextFileSync(EVENTS_PATH));
      assertEquals(sBefore.chatsRevision, 0);
      assertEquals(
        eBefore.events.map((e: { chat?: string }) => e.chat),
        ["c-initial"],
      );

      await flushStateFiles();
      assertEquals(scheduledTimers, 2);
      assertEquals(clearedTimers, 2);

      const s1 = JSON.parse(await Deno.readTextFile(STATE_PATH));
      const e1 = JSON.parse(await Deno.readTextFile(EVENTS_PATH));
      assertEquals(s1.chatsRevision, 1);
      assertEquals(
        e1.events.map((e: { chat?: string }) => e.chat),
        ["c-initial", "c-flushed"],
      );

      clock += 10;
      scheduledTimers = 0;
      clearedTimers = 0;
      blockStateWrites();
      bumpChatsRevision();
      scheduleStateWrite();
      pushEvent({ kind: "deleteChat", chat: "c-blocked" });
      assertEquals(scheduledTimers, 2);
      assertEquals(clearedTimers, 0);
      await flushStateFiles();
      assertEquals(clearedTimers, 2);

      const s2 = JSON.parse(await Deno.readTextFile(STATE_PATH));
      const e2 = JSON.parse(await Deno.readTextFile(EVENTS_PATH));
      assertEquals(s2.chatsRevision, 1);
      assertEquals(
        e2.events.map((e: { chat?: string }) => e.chat),
        ["c-initial", "c-flushed"],
      );
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  `;
  try {
    const out = await new Deno.Command(Deno.execPath(), {
      args: ["eval", "--ext=ts", script],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      clearEnv: true,
      env: {
        HOME: Deno.env.get("HOME") ?? "/",
        PATH: Deno.env.get("PATH") ?? "",
        XDG_STATE_HOME: stateHome,
      },
    }).output();
    assertEquals(
      out.code,
      0,
      new TextDecoder().decode(out.stderr) +
        new TextDecoder().decode(out.stdout),
    );
  } finally {
    await Deno.remove(stateHome, { recursive: true }).catch(() => {});
  }
});
