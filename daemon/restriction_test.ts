/**
 * The account-restriction halt: one refused call stops every automatic LINE
 * path until the user asks again.
 *
 * Slices the real restriction block together with the watchdog block it
 * gates, on stub module state: no session, no socket, no state dir.
 *
 *   deno test -A restriction_test.ts
 */
import { assert, assertEquals } from "@std/assert";
import { loadBlocks, watchdogSession } from "./slice_helper.ts";

interface Restriction {
  code: string;
  since: number;
}
interface FakeClient {
  base: {
    push: {
      conns: Array<{ close(): void } | null>;
      initializeConn(): Promise<unknown>;
    };
    poll: { islisten: boolean };
  };
  listen(options?: { signal?: AbortSignal }): void;
}
interface Module {
  calls: {
    listen: number;
    close: number;
    connect: number;
    refresh: number;
    write: number;
  };
  logs: { error: string[]; log: string[] };
  disk: { saves: Restriction[]; erases: number };
  restriction: Restriction | null;
  link: { push: string; since: number; reason?: string; code?: string } | null;
  listenAbort: AbortController | null;
  haltForRestriction(error: unknown): void;
  liftRestriction(): void;
  restoreRestriction(): void;
  holdRestriction(error: unknown): void;
  makeClient(): FakeClient;
  markPushAlive(): void;
  reconnectPush(
    reason: "stale" | "resume" | "error" | "manual" | "outage",
  ): Promise<void>;
  setClient(client: FakeClient | null): void;
  setLastPushAt(at: number): void;
  startListen(): AbortController;
  watchdogTick(): void;
}

/**
 * With `restrictionPath` the real restriction file code runs against that
 * path; without it the save and erase are recorders, so the halt's own tests
 * never touch the disk.
 */
async function loadModule(restrictionPath?: string) {
  const disk = restrictionPath
    ? `const RESTRICTION_PATH = ${JSON.stringify(restrictionPath)};
export const disk = { saves: [], erases: 0 };`
    : `export const disk = { saves: [] as Restriction[], erases: 0 };
function saveRestriction(r: Restriction) { disk.saves.push({ ...r }); }
function eraseRestriction() { disk.erases++; }
export function restoreRestriction() { throw new Error("no file in this load"); }
export function holdRestriction() { throw new Error("no file in this load"); }`;
  const prelude = `
type Restriction = { code: string; since: number };
${disk}
type LoginState = { status: string; reason?: string };
type LinkState = { push: string; since: number; reason?: string; code?: string };
type FakeConn = { close(): void };
type FakeClient = {
  base: {
    push: { conns: Array<FakeConn | null>; initializeConn(): Promise<unknown> };
    poll: { islisten: boolean };
  };
  listen(options?: { signal?: AbortSignal }): void;
};
type Client = FakeClient;
export const calls = { listen: 0, close: 0, connect: 0, refresh: 0, write: 0 };
export const logs = { error: [] as string[], log: [] as string[] };
const console = {
  error(...a: unknown[]) { logs.error.push(a.join(" ")); },
  log(...a: unknown[]) { logs.log.push(a.join(" ")); },
};
export const PUSH_STALE_MS = 180_000;
export const RECONNECT_BASE_MS = 1_000;
export const RECONNECT_CAP_MS = 60_000;
export const PUSH_REINIT_GRACE_MS = 5;
export let lastPushAt = Date.now();
let lastReconnectAt = 0;
let reconnectAttempts = 0;
let nextReconnectAt = 0;
let forceFullRefresh = true;
function setForceFullRefresh(value: boolean) { forceFullRefresh = value; }
export let login: LoginState = { status: "ok" };
export let link: LinkState | null = { push: "up", since: 1 };
export let listenAbort: AbortController | null = null;
export let client: FakeClient | null = null;
export let restriction: { code: string; since: number } | null = null;
function setLink(next: LinkState | null) { link = next; }
${watchdogSession}
function setListenAbort(ctrl: AbortController) { listenAbort = ctrl; return ctrl; }
function abortListen() { listenAbort?.abort(); listenAbort = null; }
export function startListen() { return setListenAbort(new AbortController()); }
export function setClient(c: FakeClient | null) { client = c; }
export function setLastPushAt(t: number) { lastPushAt = t; }
export function makeClient(): FakeClient {
  return {
    base: {
      push: {
        conns: [{ close() { calls.close++; } }],
        initializeConn() { calls.connect++; return Promise.resolve(); },
      },
      poll: { islisten: true },
    },
    listen() { calls.listen++; },
  };
}
function writeState(): Promise<void> { calls.write++; return Promise.resolve(); }
function refreshChats(): Promise<void> { calls.refresh++; return Promise.resolve(); }
function errorLine(e: unknown) { return String((e as Error).message ?? e); }
export { haltForRestriction, liftRestriction, markPushAlive, reconnectPush, watchdogTick };
`;
  return await loadBlocks<Module>(
    restrictionPath
      ? ["loginerror", "restrictionfile", "restriction", "watchdog"]
      : ["loginerror", "restriction", "watchdog"],
    prelude,
  );
}

function refused(code: string) {
  return {
    name: "RequestError",
    message: `Request internal failed, x(/S4) -> {"code":"${code}"}`,
    data: { code },
  };
}

Deno.test("a halt ends the listen, publishes the reason once, and logs once", async () => {
  const m = await loadModule();
  const abort = m.startListen();
  m.haltForRestriction(refused("ABUSE_BLOCK"));
  assertEquals(abort.signal.aborted, true);
  assertEquals(m.listenAbort, null);
  assertEquals(m.restriction?.code, "ABUSE_BLOCK");
  assertEquals(m.link?.push, "down");
  assertEquals(m.link?.reason, "restricted");
  assertEquals(m.link?.code, "ABUSE_BLOCK");
  assertEquals(m.calls.write, 1);
  assertEquals(m.logs.error.length, 1);
  assert(m.logs.error[0].includes("ABUSE_BLOCK"), m.logs.error[0]);
  // The same burst fails three ways at once; the second and third are free.
  m.haltForRestriction(refused("BANNED"));
  m.haltForRestriction(refused("EXCESSIVE_ACCESS"));
  assertEquals(m.restriction?.code, "ABUSE_BLOCK");
  assertEquals(m.calls.write, 1);
  assertEquals(m.logs.error.length, 1);
});

Deno.test("the halt is saved before it returns, once, and only the lift erases it", async () => {
  const m = await loadModule();
  m.setClient(m.makeClient());
  m.haltForRestriction(refused("BANNED"));
  // No await in between: a fatal exit right after the halt still keeps it.
  assertEquals(m.disk.saves.map((r) => r.code), ["BANNED"]);
  m.haltForRestriction(refused("ABUSE_BLOCK"));
  assertEquals(m.disk.saves.length, 1);
  assertEquals(m.disk.erases, 0);
  m.liftRestriction();
  assertEquals(m.disk.erases, 1);
  m.liftRestriction();
  assertEquals(m.disk.erases, 1);
});

/**
 * The file block's failure lines. They go to the slice's own console, which
 * records into m.logs; replacing the global console.error sees none of them.
 */
function fileFailures(m: Module) {
  return m.logs.error.filter((line) => line.startsWith("[line] could not"));
}

async function restrictionDir() {
  const dir = await Deno.makeTempDir();
  return { dir, path: `${dir}/restriction.json` };
}

Deno.test("a restart keeps the halt until a lift, on the real file", async () => {
  const { dir, path } = await restrictionDir();
  try {
    const before = await loadModule(path);
    before.setClient(before.makeClient());
    before.haltForRestriction(refused("EXCESSIVE_ACCESS"));
    // Synchronously on disk, private, and no temp file left beside it.
    const kept = JSON.parse(Deno.readTextFileSync(path));
    assertEquals(kept.code, "EXCESSIVE_ACCESS");
    assertEquals(Deno.statSync(path).mode! & 0o777, 0o600);
    assertEquals([...Deno.readDirSync(dir)].map((e) => e.name), [
      "restriction.json",
    ]);
    // The next process starts with nothing in memory and reads it back.
    const after = await loadModule(path);
    assertEquals(after.restriction, null);
    after.restoreRestriction();
    assertEquals(after.restriction, kept);
    assert(after.logs.error.some((l) => l.includes("EXCESSIVE_ACCESS")));
    after.liftRestriction();
    assertEquals([...Deno.readDirSync(dir)].length, 0);
    const third = await loadModule(path);
    third.restoreRestriction();
    assertEquals(third.restriction, null);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/**
 * Records, while installed and in order, each sync of a handle from
 * Deno.openSync ("sync <path>"), each rename ("rename <to>") and each removal
 * ("remove <path>"), so a test sees that the directory sync follows the name
 * change. A call that throws is not recorded; restriction.ts logs and carries
 * past it, which fileFailures() sees. `base`, when given, is where a relative
 * path goes: the event keeps the path as the code wrote it, and no test has to
 * change the process-wide working directory.
 */
function spyFs(base?: string): { events: string[]; restore: () => void } {
  const real = {
    open: Deno.openSync,
    rename: Deno.renameSync,
    remove: Deno.removeSync,
  };
  const at = (path: string | URL) => {
    const p = String(path);
    return base && !p.startsWith("/") ? `${base}/${p}` : p;
  };
  const events: string[] = [];
  Deno.openSync = ((file: string | URL, options?: Deno.OpenOptions) => {
    const handle = real.open(at(file), options);
    const sync = handle.syncSync.bind(handle);
    handle.syncSync = () => {
      sync();
      events.push(`sync ${file}`);
    };
    return handle;
  }) as typeof Deno.openSync;
  Deno.renameSync = (from: string | URL, to: string | URL) => {
    real.rename(at(from), at(to));
    events.push(`rename ${to}`);
  };
  Deno.removeSync = (path: string | URL, options?: Deno.RemoveOptions) => {
    real.remove(at(path), options);
    events.push(`remove ${path}`);
  };
  return {
    events,
    restore: () => {
      Deno.openSync = real.open;
      Deno.renameSync = real.rename;
      Deno.removeSync = real.remove;
    },
  };
}

Deno.test("the save and the erase each sync the state dir after the name change", async () => {
  const { dir, path } = await restrictionDir();
  const spy = spyFs();
  try {
    const m = await loadModule(path);
    m.setClient(m.makeClient());
    m.haltForRestriction(refused("BANNED"));
    // The temp file's own sync, the rename, then the directory that holds
    // the new name.
    assertEquals(spy.events.slice(-2), [`rename ${path}`, `sync ${dir}`]);
    const afterSave = spy.events.length;
    m.liftRestriction();
    assertEquals(spy.events.slice(afterSave), [
      `remove ${path}`,
      `sync ${dir}`,
    ]);
    assertEquals(fileFailures(m), []);
  } finally {
    spy.restore();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a restriction path with no directory part syncs the working dir", async () => {
  const { dir } = await restrictionDir();
  const spy = spyFs(dir);
  try {
    const m = await loadModule("restriction.json");
    m.setClient(m.makeClient());
    m.haltForRestriction(refused("BANNED"));
    assertEquals(spy.events.slice(-2), ["rename restriction.json", "sync ."]);
    assertEquals(fileFailures(m), []);
    assertEquals(
      JSON.parse(Deno.readTextFileSync(`${dir}/restriction.json`)).code,
      "BANNED",
    );
  } finally {
    spy.restore();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a restriction file that cannot be read or parsed counts as held", async () => {
  const { dir, path } = await restrictionDir();
  try {
    for (const text of ["{", '{"code":1,"since":2}', "null", '{"since":1}']) {
      await Deno.writeTextFile(path, text);
      const m = await loadModule(path);
      m.restoreRestriction();
      assertEquals(m.restriction?.code, "RESTRICTED", text);
    }
    await Deno.remove(path);
    await Deno.mkdir(path);
    const unreadable = await loadModule(path);
    unreadable.restoreRestriction();
    assertEquals(unreadable.restriction?.code, "RESTRICTED");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a refused login is kept for the next start without a client", async () => {
  const { dir, path } = await restrictionDir();
  try {
    const m = await loadModule(path);
    m.holdRestriction(refused("ABUSE_BLOCK"));
    assertEquals(m.restriction?.code, "ABUSE_BLOCK");
    m.holdRestriction(refused("BANNED"));
    assertEquals(JSON.parse(Deno.readTextFileSync(path)).code, "ABUSE_BLOCK");
    const next = await loadModule(path);
    next.restoreRestriction();
    assertEquals(next.restriction?.code, "ABUSE_BLOCK");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("while halted the watchdog, the reconnect and the ping all stand down", async () => {
  for (const code of ["ABUSE_BLOCK", "BANNED", "EXCESSIVE_ACCESS"]) {
    const m = await loadModule();
    m.setClient(m.makeClient());
    m.haltForRestriction(refused(code));
    m.setLastPushAt(0);
    m.watchdogTick();
    await m.reconnectPush("stale");
    await m.reconnectPush("resume");
    await m.reconnectPush("manual");
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(m.calls.listen, 0, code);
    // The one close is the halt's own: it drops the open push connection.
    assertEquals(m.calls.close, 1, code);
    assertEquals(m.calls.refresh, 0, code);
    // A ping on the idle connection must not write "up" over the reason.
    m.markPushAlive();
    assertEquals(m.link?.push, "down", code);
    assertEquals(m.link?.reason, "restricted", code);
    assertEquals(m.calls.write, 1, code);
  }
});

Deno.test("lifting the halt hands the next stale tick back to the watchdog", async () => {
  const m = await loadModule();
  m.setClient(m.makeClient());
  m.haltForRestriction(refused("EXCESSIVE_ACCESS"));
  m.setLastPushAt(0);
  m.watchdogTick();
  assertEquals(m.calls.listen, 0);
  m.liftRestriction();
  assertEquals(m.restriction, null);
  const resumed = () =>
    m.logs.log.filter((line) => line.includes("traffic resumed")).length;
  assertEquals(resumed(), 1);
  m.watchdogTick();
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(m.calls.listen, 1);
  assertEquals(m.calls.refresh, 1);
  // Lifting twice is as free as halting twice.
  m.liftRestriction();
  assertEquals(resumed(), 1);
});

Deno.test("the halt takes the pusher's connect step and the lift hands it back", async () => {
  const m = await loadModule();
  const c = m.makeClient();
  m.setClient(c);
  const original = c.base.push.initializeConn;
  const refusal = refused("BANNED");
  m.haltForRestriction(refusal);
  // The vendor loop's next turn must fail without reaching the network, and
  // fail with the refusal so onPushLog reads it as the same restriction.
  const rejected = await c.base.push.initializeConn().then(
    () => null,
    (e: unknown) => e,
  );
  assertEquals(rejected, refusal);
  assertEquals(m.calls.connect, 0);
  m.liftRestriction();
  assertEquals(c.base.push.initializeConn, original);
  await c.base.push.initializeConn();
  assertEquals(m.calls.connect, 1);
});

Deno.test("a client that logged out while halted keeps nothing of the halt", async () => {
  const m = await loadModule();
  const old = m.makeClient();
  m.setClient(old);
  m.haltForRestriction(refused("EXCESSIVE_ACCESS"));
  // logout's teardown nulls the client before logout lifts; the next
  // login's client is a different object and never lost its connect step.
  m.setClient(null);
  m.liftRestriction();
  const fresh = m.makeClient();
  m.setClient(fresh);
  await fresh.base.push.initializeConn();
  assertEquals(m.calls.connect, 1);
  // The retired client stays as the halt left it: no restore onto a session
  // that is gone.
  const rejected = await old.base.push.initializeConn().then(
    () => null,
    (e: unknown) => e,
  );
  assertEquals(
    (rejected as { data: { code: string } }).data.code,
    "EXCESSIVE_ACCESS",
  );
});

Deno.test("the halt log line carries the code and the class, never a mid", async () => {
  const m = await loadModule();
  m.haltForRestriction({
    name: "RequestError",
    message:
      'Request internal failed, sendMessage(/S4) -> {"code":"BANNED","to":"u0123456789abcdef0123456789abcdef"}',
  });
  assertEquals(m.logs.error.length, 1);
  assert(m.logs.error[0].startsWith("[line] BANNED:"), m.logs.error[0]);
  // The real errorLine redacts mids; the stub above does not, so this pins
  // only that the line goes through it rather than through the raw message.
  assert(m.logs.error[0].includes("until login or sync"), m.logs.error[0]);
});

Deno.test("the user actions that lift the halt are login, sync and logout", async () => {
  const login = await Deno.readTextFile(
    new URL("./modules/login.ts", import.meta.url),
  );
  const loggedIn = login.slice(
    login.indexOf("async function onLoggedIn("),
    login.indexOf("async function tryResume"),
  );
  assert(loggedIn.includes("liftRestriction();"));
  // A user's logout lifts it once the teardown is done; the teardown itself
  // also cleans up a failed login, which must keep the halt.
  const logout = login.slice(
    login.indexOf("async function logout("),
    login.indexOf("async function logoutClaimed("),
  );
  assert(
    logout.indexOf("await logoutClaimed();") <
      logout.indexOf("liftRestriction();"),
  );
  const teardown = login.slice(
    login.indexOf("async function logoutClaimed("),
    login.indexOf("// enil:sync-begin"),
  );
  assertEquals(teardown.includes("liftRestriction();"), false);
  const sync = login.slice(
    login.indexOf("async function syncNow("),
    login.indexOf("// enil:sync-end"),
  );
  assert(
    sync.indexOf("liftRestriction();") <
      sync.indexOf("await refreshChats(true)"),
  );
  // And nothing automatic does: the poll, the watchdog and the refresh
  // module only read the flag.
  for (const file of ["refresh.ts", "watchdog.ts", "push.ts", "socket.ts"]) {
    const src = await Deno.readTextFile(
      new URL(`./modules/${file}`, import.meta.url),
    );
    assertEquals(src.includes("liftRestriction("), false, file);
  }
  const daemon = await Deno.readTextFile(
    new URL("./daemon.ts", import.meta.url),
  );
  assertEquals(daemon.includes("liftRestriction("), false);
  // An earlier run's halt is back in force before anything can log in.
  const restore = daemon.indexOf("restoreRestriction();");
  assert(restore > 0);
  assert(restore < daemon.indexOf("Deno.listen("));
  assert(restore < daemon.indexOf("await tryResume()"));
});

Deno.test("restriction blocks LINE traffic for history, media, and markRead while serving stored cache", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-restrict-behavior-" });
  const daemonDir = new URL(".", import.meta.url).pathname;
  const me = "u" + "0".repeat(31) + "1";
  const peerStored = "u" + "0".repeat(31) + "9";
  const script = `
    import type { Client } from "@evex/linejs";
    import { cursors } from "./modules/caches.ts";
    import { eventLog, messageIndex, messageStore, STATE_DIR } from "./modules/env.ts";
    import { haltForRestriction } from "./modules/restriction.ts";
    import { automaticWorkSignal, sessionGeneration, setClient } from "./modules/session.ts";
    import { handle } from "./modules/socket.ts";
    import { setMe } from "./modules/state.ts";
    import { RESTRICTED_TEXT } from "./modules/text.ts";

    await Deno.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
    setMe({ mid: "${me}", displayName: "Me" });
    let reqseqCalls = 0;
    let readRangeCalls = 0;
    let fetchCalls = 0;
    let sendChatCheckedCalls = 0;
    let obsCalls = 0;
    const fakeClient = {
      base: {
        getReqseq: async () => ++reqseqCalls,
        push: {
          conns: [],
          initializeConn: () => Promise.resolve(),
        },
        talk: {
          getMessageReadRange: async () => {
            readRangeCalls++;
            return [];
          },
          getPreviousMessagesV2WithRequest: async () => {
            fetchCalls++;
            return [];
          },
          sendChatChecked: async () => {
            sendChatCheckedCalls++;
            return {};
          },
          getContactsV2: async () => [],
        },
        obs: {
          downloadMessageData: async () => {
            obsCalls++;
            return new Uint8Array();
          },
        },
      },
    } as unknown as Client;
    setClient(fakeClient);

    messageStore.append("${me}", "${peerStored}", [{
      id: "101",
      from: "${me}",
      to: "${peerStored}",
      createdTime: 1700000000000,
      contentType: "NONE",
      text: "cached-line",
    }]);
    await messageStore.flush();
    cursors.set("101", {
      chat: "${peerStored}",
      deliveredTime: "1700000000000",
      contentType: "NONE",
    } as never);
    cursors.set("202", {
      chat: "${peerStored}",
      deliveredTime: "1700000001000",
      contentType: "IMAGE",
      contentMetadata: {},
    } as never);

    const work = automaticWorkSignal(fakeClient, sessionGeneration);
    if (work.aborted) throw new Error("fixture started retired");
    haltForRestriction({ data: { code: "ABUSE_BLOCK" } });
    if (!work.aborted) throw new Error("restriction did not cancel work");

    const headHistory = await handle({
      cmd: "history",
      chat: "${peerStored}",
      markRead: true,
    });
    await new Promise((r) => setTimeout(r, 25));
    const olderMiss = await handle({
      cmd: "history",
      chat: "${peerStored}",
      before: "101",
    });
    const downloadMiss = await handle({
      cmd: "download",
      chat: "${peerStored}",
      messageId: "202",
    });
    const previewMiss = await handle({
      cmd: "preview",
      chat: "${peerStored}",
      messageId: "202",
    });
    const autoMarkRead = await handle({
      cmd: "markRead",
      chat: "${peerStored}",
      upTo: "101",
    });
    const forceMarkRead = await handle({
      cmd: "markRead",
      chat: "${peerStored}",
      upTo: "101",
      force: true,
    });

    setClient(null);
    eventLog.close();
    messageIndex.close();
    console.log(JSON.stringify({
      headOk: headHistory.ok,
      headIds: Array.isArray(headHistory.data)
        ? headHistory.data.map((m) => (m as { id?: string }).id)
        : [],
      olderMiss,
      downloadMiss,
      previewMiss,
      autoMarkRead,
      forceMarkRead,
      restrictedText: RESTRICTED_TEXT,
      calls: { reqseqCalls, readRangeCalls, fetchCalls, sendChatCheckedCalls, obsCalls },
    }));
  `;
  try {
    const out = await new Deno.Command(Deno.execPath(), {
      cwd: daemonDir,
      args: ["eval", "--config=deno.json", script],
      env: { ...Deno.env.toObject(), XDG_STATE_HOME: dir },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stderr = new TextDecoder().decode(out.stderr);
    const stdout = new TextDecoder().decode(out.stdout).trim();
    assertEquals(out.success, true, stderr);
    const lastLine = stdout.split("\n").pop() ?? "";
    const parsed = JSON.parse(lastLine);
    const expectedRestricted = { ok: false, error: parsed.restrictedText };
    assertEquals(parsed.headOk, true);
    assertEquals(parsed.headIds, ["101"]);
    assertEquals(parsed.olderMiss, expectedRestricted);
    assertEquals(parsed.downloadMiss, expectedRestricted);
    assertEquals(parsed.previewMiss, expectedRestricted);
    assertEquals(parsed.autoMarkRead, {
      ok: true,
      data: { marked: false, suppressed: true },
    });
    assertEquals(parsed.forceMarkRead, expectedRestricted);
    assertEquals(parsed.calls, {
      reqseqCalls: 0,
      readRangeCalls: 0,
      fetchCalls: 0,
      sendChatCheckedCalls: 0,
      obsCalls: 0,
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
