/**
 * A stop (SIGTERM/SIGINT) against the login paths, run on the real code: the
 * whole of modules/login.ts from its module state through logoutClaimed(), plus the
 * logout branch of the socket router, with LINE, the state file and the
 * session store stubbed. Every stub can be held at its await, so a test can
 * land the stop, or a logout, inside the exact window it is about.
 *
 * The contract: once stop() has begun, nothing reaches LINE except a revoke a
 * user's logout asked for, the stored session is kept for the next start,
 * and a logout during the exit still finds and revokes a session the stop
 * cut short.
 *
 *   deno test -A stoplogin_test.ts
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { BaseClient } from "@evex/linejs/base";
import { Client } from "@evex/linejs";
import type { Operation } from "@evex/linejs-types";
import {
  cancelAutomaticWork,
  listenForPush,
  setClient,
  withAutomaticTrafficGuard,
} from "./modules/session.ts";
import { MemoryStorage } from "@evex/linejs/storage";
import { CREDENTIAL_KEYS } from "./sessionstore.ts";
import {
  enableNotices,
  flushNoticesFile,
  forgetNoticeHistory,
  publishNotice,
  resetNotices,
} from "./modules/notices.ts";

type Reply = Record<string, unknown>;
interface Held {
  /** Resolves when the stub reaches this point. */
  reached: Promise<void>;
  release(): void;
}
interface StopLoginModule {
  calls: {
    auth: number;
    qr: number;
    commit: number;
    kept: number;
    listen: number;
    refresh: number;
    profile: number;
    revoked: unknown[];
    cleared: string[];
    order: string[];
  };
  stored: Map<string, string>;
  failDelete: { on: boolean };
  failTeardown: { on: boolean };
  failReplayClear: { on: boolean };
  stateWrites: { blocked: boolean };
  nextDelete(key: string): Promise<void>;
  statuses: string[];
  writes: [string, string][];
  storageListeners: string[];
  setCalls: string[];
  fakeClient: {
    base: {
      profile?: unknown;
      authToken?: string;
      storage: { set(key: string, value: unknown): Promise<void> };
    };
  };
  rotate(token: string): Promise<void>;
  refreshLands(token: string): void;
  setLoginState(next: { status: string; reason?: string }): void;
  failAuth: { on: boolean };
  failProfile: { on: boolean };
  failKind: { value: string };
  failListen: { on: boolean };
  restrictionLog: string[];
  setRestriction(held: { code: string; since: number } | null): void;
  getRestriction(): { code: string; since: number } | null;
  failQr: { on: boolean };
  inits: {
    fetch(input: RequestInfo, init?: RequestInit): Promise<Response>;
  }[];
  sent: { frames: string[]; done: Promise<boolean> }[];
  qrUrl: { on: boolean };
  failQrFile: { on: boolean };
  failOpen: { on: boolean };
  qrCallbacks: { onReceiveQRUrl(url: string): Promise<void> }[];
  qrRuns: Promise<void>[];
  retired: unknown[];
  hold(point: string): Held;
  getClient(): object | null;
  setClient(c: object | null): void;
  getLogin(): { status: string; [field: string]: unknown };
  getOperation(): string | null;
  refuseLoginsForStop(): void;
  tryResume(): Promise<string>;
  startLogin(): Promise<boolean>;
  logout(): Promise<Reply>;
  logoutCmd(req?: { keepRestriction?: boolean }): Promise<Reply | null>;
  loginCmd(): Promise<Reply>;
  logoutsSettled(): Promise<void>;
  afterLogouts(after: () => Promise<void>): Promise<void>;
  removeQrImages(keep?: string): Promise<void>;
  setStateDir(dir: string): void;
  setStoragePath(path: string): void;
  failOk: { on: boolean };
  failCommit: { on: boolean };
  failRevoke: { on: boolean };
  logoutCleanupHooks: Set<() => void>;
}

async function load(): Promise<StopLoginModule> {
  const login = await Deno.readTextFile(
    new URL("./modules/login.ts", import.meta.url),
  );
  const start = login.indexOf("/** Held from the first statement");
  const end = login.indexOf(
    "// ------------------------------------------------------------ manual sync",
  );
  assert(
    start >= 0 && end > login.indexOf("async function logoutClaimed(", start),
    "login.ts module state through logoutClaimed()",
  );
  const socket = await Deno.readTextFile(
    new URL("./modules/socket.ts", import.meta.url),
  );
  const branchStart = socket.indexOf('  if (cmd === "logout") {');
  const branchEnd = socket.indexOf(
    "  // Before the guard, so there is exactly one gate for sync",
  );
  assert(branchStart >= 0 && branchEnd > branchStart, "socket logout branch");
  const loginStart = socket.indexOf('  if (cmd === "login") {');
  assert(
    loginStart >= 0 && loginStart < branchStart,
    "socket login branch, just before the logout one",
  );

  const prelude = `
export const calls = {
  auth: 0, qr: 0, commit: 0, kept: 0, listen: 0, refresh: 0, profile: 0,
  revoked: [], cleared: [], order: [],
};
export const statuses = [];
export const writes = [];
export const storageListeners = [];
let onDelete = null;
/** Resolves when logoutClaimed() calls delete(key) on any store, before that
 * store queues it: the point where a store's own ordering takes over. */
export function nextDelete(key) {
  if (onDelete) throw new Error("one nextDelete() at a time");
  return new Promise((resolve) => { onDelete = { key, resolve }; });
}
function deleteCalled(key) {
  if (onDelete?.key !== key) return;
  onDelete.resolve();
  onDelete = null;
}
// The session file: one map behind both the client's store and a bare
// SessionStore, as both are the same storage.json.
export const stored = new Map([
  [".auth", "synthetic-stored"],
  ["refreshToken", "synthetic-refresh"],
  ["expire", "1"],
]);
export const failAuth = { on: false };
// A credential delete the disk refuses (a session file the daemon cannot write).
export const failDelete = { on: false };
// A throw from inside the teardown, after state writes are blocked.
export const failTeardown = { on: false };
export const stateWrites = { blocked: false };
export const failListen = { on: false };
// The "ok" state write fails, after the QR login committed.
export const failOk = { on: false };
// The QR login's commit fails, after LINE handed back a session.
export const failCommit = { on: false };
// LINE refuses the server-side logout. Only then does linejs's auth service
// keep its client: a logoutZ that succeeds clears it, and a refresh begun
// before it fails at its next step instead of landing.
export const failRevoke = { on: false };
export const retired = [];
// Every set() the client's store was asked for, dropped or not.
export const setCalls = [];
// The real list, so a key added there and not deleted here fails a test.
const CREDENTIAL_KEYS = ${JSON.stringify(CREDENTIAL_KEYS)};
// The real one is driven against SessionStore in sessionstore_test.ts; this
// file proves which store logoutClaimed() retires, and when. The client's
// store below drops credential writes once retired, as SessionStore does.
// Like the real one, it knows only the session stores: the client's store
// and SessionStore below stand for SessionStore and StagedSessionStore.
function retireCredentials(storage) {
  if (storage !== fakeClient.base.storage && !(storage instanceof SessionStore)) {
    console.error(
      \`[storage] cannot retire credentials on a \${storage.constructor.name}\`,
    );
    return;
  }
  calls.order.push("retire");
  retired.push(storage);
  storage.retired = true;
}
const holds = new Map();
export function hold(point) {
  let reach, release;
  const reached = new Promise((r) => { reach = r; });
  const released = new Promise((r) => { release = r; });
  holds.set(point, { reach, released });
  return { reached, release };
}
async function at(point) {
  const h = holds.get(point);
  if (!h) return;
  holds.delete(point);
  h.reach();
  await h.released;
}

let client = null;
let sessionGeneration = 0;
export function getClient() { return client; }
export function setClient(c) { client = c; }
function bumpSessionGeneration() { sessionGeneration++; }
function sessionIsCurrent(c, g) { return client === c && sessionGeneration === g; }
import { automaticWorkCancelled, inPushWork, listenForPush } from "${
    new URL("./modules/session.ts", import.meta.url).href
  }";
function setListenAbort(a) { return a; }
let restriction = null;
export function setRestriction(held) { restriction = held; }
export function getRestriction() { return restriction; }
// Lift, hold and cleanup in the order they were called: a hold must come
// before the cleanup's first await, which a stop's forced exit can follow.
// Call order is the same thing while login.ts does not await between the two.
export const restrictionLog = [];
// Whether the lift came after the teardown cleared the client's token.
function liftRestriction() {
  restrictionLog.push(fakeClient.base.authToken ? "lift-with-token" : "lift");
  restriction = null;
}
function holdRestriction() { restrictionLog.push("hold"); }

let login = { status: "starting", attempt: "resume" };
export function getLogin() { return login; }
export function getOperation() { return loginOperation; }
export function setLoginState(next) { login = next; }
// Like the real one: the status changes at once, the state write is awaited.
async function setLogin(status, extra = {}) {
  login = { status, ...extra };
  statuses.push(status);
  await at("setLogin:" + status);
  if (status === "ok" && failOk.on) throw new Error("synthetic state write failure");
}
function setLink() {}
function setMe() {}
function releaseStateWrites() { stateWrites.blocked = false; }

export const fakeClient = {
  authToken: "synthetic-access",
  base: {
    profile: { mid: "u-self", displayName: "self" },
    // One write at a time, in call order, as SessionStore does per instance
    // (sessionstore_test.ts): what decides which of two tokens is stored last.
    storage: {
      queue: Promise.resolve(),
      retired: false,
      set(key, value) {
        setCalls.push(key);
        // Checked when called, as SessionStore.set() does.
        if (this.retired && CREDENTIAL_KEYS.includes(key)) {
          return Promise.resolve();
        }
        return this.serial(async () => {
          await at("write:" + key);
          writes.push([key, value]);
          stored.set(key, value);
        });
      },
      delete(key) {
        deleteCalled(key);
        calls.order.push("delete:" + key);
        return this.serial(async () => {
          if (failDelete.on) throw new Deno.errors.PermissionDenied("synthetic");
          calls.cleared.push(key);
          stored.delete(key);
        });
      },
      serial(op) {
        const run = this.queue.then(op);
        this.queue = run.catch(() => {});
        return run;
      },
    },
    auth: {
      async logoutZ() {
        calls.order.push("logoutZ");
        await at("logoutZ");
        if (failRevoke.on) throw new Error("synthetic revoke failure");
        calls.revoked.push(fakeClient);
      },
    },
    handlers: new Map(),
    on(event, handler) {
      storageListeners.push(event);
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    },
    poll: {},
  },
  on() {},
  listen() {
    calls.listen++;
    if (failListen.on) throw new Error("synthetic network failure");
  },
  async getMyProfile() {
    calls.profile++;
    if (failProfile.on) throw new Error("synthetic profile failure");
    return { mid: "u-self", displayName: "self" };
  },
};
/**
 * What linejs's tryRefreshToken does once LINE answers: set the token, then
 * emit, whose listeners run synchronously and unawaited.
 */
export function refreshLands(token) {
  fakeClient.base.authToken = token;
  for (const h of fakeClient.base.handlers.get("update:authtoken") ?? []) {
    h(token);
  }
}
/** What linejs does on a response carrying x-line-next-access. */
export async function rotate(token) {
  for (const h of fakeClient.base.handlers.get("update:authtoken") ?? []) {
    await h(token);
  }
}
// What each login was handed; a test sends a request through its fetch.
export const inits = [];
// Each login opens its own store, which no logout has retired yet, and
// leaves its client holding the access token, which logoutClaimed() clears.
function newSession() {
  fakeClient.base.storage.retired = false;
  fakeClient.base.authToken = fakeClient.authToken;
  return fakeClient;
}
async function loginWithAuthToken(_credentials, init) {
  inits.push(init);
  calls.auth++;
  await at("auth");
  if (failAuth.on) throw new Error("synthetic auth failure");
  return newSession();
}
export const failQr = { on: false };
// When on, the QR login emits its URL first, unawaited, as linejs does.
export const qrUrl = { on: false };
export const qrCallbacks = [];
export const qrRuns = [];
async function loginWithQR(callbacks, init) {
  inits.push(init);
  calls.qr++;
  qrCallbacks.push(callbacks);
  if (qrUrl.on) qrRuns.push(callbacks.onReceiveQRUrl("synthetic-qr-url"));
  await at("qr");
  if (failQr.on) throw new Error("synthetic QR failure");
  return newSession();
}
/** The bodies of the requests that reached the network, read to the end. */
// Each frame is recorded as it arrives, so a frame delivered before the
// stream fails still shows.
export const sent = [];
function linejsInit(storage) {
  return {
    storage,
    fetch: async (input, options) => {
      const req = new Request(input, options);
      if (req.body) {
        const upload = { frames: [], done: null };
        const body = req.body;
        upload.done = (async () => {
          const text = new TextDecoder();
          try {
            for await (const chunk of body) upload.frames.push(text.decode(chunk));
            return true;
          } catch {
            return false;
          }
        })();
        sent.push(upload);
      }
      return new Response(null);
    },
  };
}
let STATE_DIR = "/nonexistent/enil-stoplogin";
export function setStateDir(dir) { STATE_DIR = dir; }
let STORAGE_PATH = "/nonexistent/enil-stoplogin/storage.json";
export function setStoragePath(path) { STORAGE_PATH = path; }
export const failQrFile = { on: false };
const QRCode = {
  async toFile(path) {
    await at("qrfile");
    if (failQrFile.on) throw new Error("synthetic QR file failure");
    await Deno.writeTextFile(path, "synthetic");
  },
};
export const failOpen = { on: false };
class SessionStore {
  constructor() {
    if (failOpen.on) throw new Deno.errors.PermissionDenied("synthetic");
  }
  async get(key) {
    await at("get:" + key);
    return stored.get(key);
  }
  async delete(key) {
    deleteCalled(key);
    calls.order.push("delete:" + key);
    calls.cleared.push(key);
    stored.delete(key);
  }
  async stageLogin() {
    await at("stage");
    return { async commit() {
      calls.commit++;
      if (failCommit.on) throw new Error("synthetic commit failure");
    } };
  }
}
const draftStore = {
  bindOwner() { return false; },
  clearAll() { return false; },
  async save() {},
};
const nameCache = new Map();
const NAME_CACHE_MAX = 10;
function capMap() {}
function noteAvatar() {}
async function loadKeptNames() { calls.kept++; await at("kept"); }

// What logoutClaimed() tears down besides the session itself.
async function retireClipboardStages() {}
async function retirePanelMediaLane() {}
// The first step of logoutClaimed()'s cleanup, before any of its awaits.
function blockStateWrites() {
  restrictionLog.push("cleanup");
  stateWrites.blocked = true;
}
async function invalidateStateWrites() {}
function cancelStateWrite() {}
function resetRefreshRound() {}
function abortListen() {}
function clearRefreshRetry() {}
const refreshDebouncer = { clear() {} };
function clearRefreshHealth() {}
function setChats() {}
function bumpChatsRevision() {}
function setChatListHealth() {}
function clearWanted() {}
function forgetNames() {}
function resetAvatarSession() {}
const lastNotified = new Map();
const chatSummaryStore = {
  summaryCache: new Map(),
  lastRefreshSummaryEpoch: 0,
  chatSummaryMessageIds: new Map(),
};
const chatSummaryVersions = new Map();
const dirtyMids = new Set();
const sentRequests = { forgetInFlight() {} };
function clearSessionCaches() {}
function resetStickerCache() {}
function resetSticonCache() {}
function clearAlbumCache() {}
export const failReplayClear = { on: false };
function clearEvents(required = false) {
  if (required && failReplayClear.on) throw new Error("event storage unavailable");
  if (failTeardown.on) throw new Error("synthetic teardown failure");
}
export const logoutCleanupHooks = new Set();

function markPushAlive() {}
function onPushLog() {}
function notify() {}
function notifyCall() {}
function onTalkOp() {}
function trackIncomingMessage() {}
function prepareIncomingMessage() {}
function onIncomingMessage() {}
function onEditedMessage() {}
function scheduleRefresh() {}
function setForceFullRefresh() {}
function refreshChats() { calls.refresh++; }
function backoffDelay() { return 1; }
export const failKind = { value: "network" };
export const failProfile = { on: false };
function classifyLoginError() { return failKind.value; }
function qrLoginReason() { return "unknown"; }
const RESTRICTED_TEXT = "synthetic restricted text";
function errorText(e) { return String(e?.message ?? e); }
const debugLog = { emit() {}, capture() {} };
function errorSummary() { return { errorClass: "Error" }; }
function errorLine(e) { return String(e?.message ?? e); }
`;
  const exports = `
export {
  afterLogouts,
  logout,
  logoutsSettled,
  refuseLoginsForStop,
  removeQrImages,
  startLogin,
  tryResume,
};
export async function loginCmd() {
  const cmd = "login";
${socket.slice(loginStart, branchStart)}
  return null;
}
export async function logoutCmd(req = {}) {
  const cmd = "logout";
${socket.slice(branchStart, branchEnd)}
  return null;
}
`;
  const file = await Deno.makeTempFile({ suffix: ".ts" });
  await Deno.writeTextFile(
    file,
    `${prelude}\n${login.slice(start, end)}\n${exports}`,
  );
  try {
    return await import("file://" + file) as StopLoginModule;
  } finally {
    await Deno.remove(file).catch(() => {});
  }
}

const authWrites = (m: StopLoginModule) =>
  m.writes.filter(([key]) => key === ".auth").length;

Deno.test("without a stop a resume sets up the whole session (control)", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  assertEquals(m.getClient(), m.fakeClient);
  assertEquals(authWrites(m), 1);
  assertEquals(m.getLogin().status, "ok");
  assertEquals(m.calls.kept, 1);
  assertEquals(m.calls.listen, 1);
  assertEquals(m.calls.refresh, 1);
  assert(m.storageListeners.includes("update:authtoken"));
});

Deno.test("a stop before authentication reaches LINE not at all", async () => {
  const m = await load();
  const held = m.hold("get:expire");
  const resume = m.tryResume();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  assertEquals(await resume, "busy");
  assertEquals(m.calls.auth, 0);
  assertEquals(m.calls.revoked, []);
  assertEquals(m.calls.cleared, [], "the stored session is kept");
});

Deno.test("a stop while authentication runs keeps the token and the client, and starts nothing", async () => {
  const m = await load();
  const held = m.hold("auth");
  const resume = m.tryResume();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  await resume;
  assertEquals(m.getClient(), m.fakeClient, "a logout can still revoke it");
  assertEquals(authWrites(m), 1, "the access token is stored");
  assertEquals(m.calls.listen, 0);
  assertEquals(m.calls.refresh, 0);
  assert(!m.statuses.includes("ok"));
  assertEquals(m.calls.revoked, []);
  assertEquals(m.calls.cleared, [], "the stored session is kept");
});

Deno.test("a logout after a stopped resume gets through the router and revokes", async () => {
  const m = await load();
  const held = m.hold("auth");
  const resume = m.tryResume();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  await resume;
  // What the stop leaves behind: a client, "starting", and no gate holder.
  assertEquals(m.getLogin().status, "starting");
  assertEquals(m.getOperation(), null);
  assertEquals(await m.logoutCmd(), { ok: true });
  assertEquals(m.calls.revoked, [m.fakeClient]);
  assertEquals(m.getClient(), null);
  assertEquals(m.getLogin().status, "idle");
  assertEquals([...m.stored.keys()], [], "the local session is cleared");
});

Deno.test("a logout during a stopped resume's authentication revokes the candidate", async () => {
  const m = await load();
  const held = m.hold("auth");
  const resume = m.tryResume();
  await held.reached;
  m.refuseLoginsForStop();
  const out = m.logoutCmd();
  held.release();
  assertEquals(await resume, "none");
  assertEquals(await out, { ok: true });
  assertEquals(m.calls.revoked, [m.fakeClient]);
});

Deno.test("a logout before a stopped resume authenticates still has the token revoked", async () => {
  // The token has been read, so skipping authentication would delete it
  // locally and leave a copy of it valid on LINE's side.
  const m = await load();
  const held = m.hold("get:expire");
  const resume = m.tryResume();
  await held.reached;
  const out = m.logoutCmd();
  m.refuseLoginsForStop();
  held.release();
  assertEquals(await resume, "none");
  assertEquals(await out, { ok: true });
  assertEquals(m.calls.auth, 1);
  assertEquals(m.calls.revoked, [m.fakeClient]);
});

Deno.test("a failed authentication under a stop revokes nothing, deletes nothing and reports nothing", async () => {
  const m = await load();
  m.failAuth.on = true;
  const held = m.hold("auth");
  const resume = m.tryResume();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  assertEquals(await resume, "busy");
  assertEquals(m.calls.revoked, []);
  assertEquals(m.calls.cleared, []);
  assert(!m.statuses.includes("error"));
});

Deno.test("a resume while a restriction is held sends LINE nothing and writes no starting", async () => {
  const m = await load();
  m.setRestriction({ code: "BANNED", since: 1 });
  assertEquals(await m.tryResume(), "error");
  assertEquals(m.calls.auth, 0);
  assert(!m.statuses.includes("starting"), m.statuses.join());
  const login = m.getLogin();
  assertEquals(login.status, "error");
  assertEquals(login.reason, "restricted");
  assertEquals(login.attempt, "resume");
  assertEquals(login.settled, false);
  assertEquals(m.calls.revoked, []);
  assertEquals(m.calls.cleared, [], "the stored session is kept");
  assertEquals(m.restrictionLog, []);
});

Deno.test("a logout under way still authenticates a restricted session to revoke it", async () => {
  const m = await load();
  m.setRestriction({ code: "BANNED", since: 1 });
  const held = m.hold("get:expire");
  const resume = m.tryResume();
  await held.reached;
  const out = m.logoutCmd();
  held.release();
  assertEquals(await resume, "none");
  assertEquals(await out, { ok: true });
  assertEquals(m.calls.auth, 1);
  assertEquals(m.calls.revoked, [m.fakeClient]);
});

Deno.test("a resume LINE refuses for a restriction is held before its cleanup, which keeps it", async () => {
  const m = await load();
  m.failAuth.on = true;
  m.failKind.value = "restricted";
  assertEquals(await m.tryResume(), "error");
  // Before the cleanup's first await, after which a stop's forced exit
  // could end the process with nothing recorded.
  assertEquals(m.restrictionLog, ["hold", "cleanup"]);
  assertEquals(m.calls.cleared, [], "the stored session is kept");
  assertEquals(m.getLogin().reason, "restricted");
});

for (const path of ["resume", "qr"]) {
  Deno.test(`${path} holds a profile refusal before push, refresh or automatic revoke`, async () => {
    const m = await load();
    m.fakeClient.base.profile = undefined;
    m.failProfile.on = true;
    m.failKind.value = "restricted";
    if (path === "resume") assertEquals(await m.tryResume(), "error");
    else assert(await m.startLogin());
    assertEquals(m.calls.profile, 1);
    assertEquals(m.getLogin().settled, false);
    assert(!m.statuses.includes("idle"));
    assertEquals(m.restrictionLog.slice(-2), ["hold", "cleanup"]);
    assertEquals(m.calls.listen, 0);
    assertEquals(m.calls.refresh, 0);
    assertEquals(m.calls.revoked, []);
    assertEquals(m.calls.cleared, []);
    assertEquals(m.getClient(), null);
  });
}

Deno.test("QR cannot commit another account until previous events have been cleared", async () => {
  const m = await load();
  m.failReplayClear.on = true;
  assert(await m.startLogin());
  assertEquals(m.calls.commit, 0);
  assertEquals(m.calls.listen, 0);
  assertEquals(m.getClient(), null);
  assertEquals(m.getLogin().status, "error");
  m.failReplayClear.on = false;
  assert(await m.startLogin());
  assertEquals(m.calls.commit, 1);
});

Deno.test("a QR login that fails while a restriction is held keeps it", async () => {
  // The stored session this QR did not replace is still the refused one; an
  // expired QR must not let the next start resume it.
  const m = await load();
  m.setRestriction({ code: "EXCESSIVE_ACCESS", since: 1 });
  m.failQr.on = true;
  assertEquals(await m.startLogin(), true);
  assertEquals(m.restrictionLog, ["cleanup"]);
  assertEquals(m.getRestriction(), { code: "EXCESSIVE_ACCESS", since: 1 });
});

Deno.test("a user's logout lifts a halt, and only after its teardown", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  m.setRestriction({ code: "BANNED", since: 1 });
  m.restrictionLog.length = 0; // the resume's own lift
  assertEquals(await m.logout(), { ok: true });
  assertEquals(m.restrictionLog, ["cleanup", "lift"]);
  assertEquals(m.getRestriction(), null);
});

Deno.test("a person's logout that joins an agent's lifts the halt, and an agent's that joins a person's does not keep it", async () => {
  for (
    const [first, second, lifted] of [
      [true, false, true],
      [false, true, true],
      [true, true, false],
    ]
  ) {
    const m = await load();
    assertEquals(await m.tryResume(), "ok");
    const held = m.hold("logoutZ");
    const one = m.logoutCmd({ keepRestriction: first });
    await held.reached;
    m.setRestriction({ code: "BANNED", since: 1 });
    m.restrictionLog.length = 0;
    const two = m.logoutCmd({ keepRestriction: second });
    held.release();
    assertEquals(await Promise.all([one, two]), [{ ok: true }, { ok: true }]);
    assertEquals(m.restrictionLog, lifted ? ["lift"] : []);
  }
});

Deno.test("a resume refused for a restriction while a logout waits is held, and a logout that keeps the token keeps it", async () => {
  const dir = await Deno.makeTempDir();
  const error = console.error;
  try {
    const m = await load();
    await Deno.writeTextFile(`${dir}/storage.json`, "{}");
    m.setStoragePath(`${dir}/storage.json`);
    m.failAuth.on = true;
    m.failKind.value = "restricted";
    const held = m.hold("auth");
    const resume = m.tryResume();
    await held.reached;
    // The logout cannot open the session file, so the token stays on disk.
    m.failOpen.on = true;
    const out = m.logoutCmd();
    held.release();
    assertEquals(await resume, "none");
    console.error = () => {};
    assertEquals(await out, {
      ok: false,
      error: "已登出，但登入資料還留在磁碟上的 storage.json",
    });
    // Held before the logout's cleanup; the token stayed, so nothing lifts
    // it, and the next start does not resume into the refused account.
    assertEquals(m.restrictionLog, ["hold", "cleanup"]);
  } finally {
    console.error = error;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a resume refused for a restriction while a logout waits is held, and only a person's logout that removes the token lifts it", async () => {
  for (const keepRestriction of [false, true]) {
    const dir = await Deno.makeTempDir();
    try {
      const m = await load();
      await Deno.writeTextFile(`${dir}/storage.json`, "{}");
      m.setStoragePath(`${dir}/storage.json`);
      m.failAuth.on = true;
      m.failKind.value = "restricted";
      const held = m.hold("auth");
      const resume = m.tryResume();
      await held.reached;
      const out = m.logoutCmd({ keepRestriction });
      held.release();
      assertEquals(await resume, "none");
      assertEquals(await out, { ok: true });
      // Held first, so the refused account cannot resume; then the logout,
      // which took the token off disk, lifts it, unless an agent sent it.
      assertEquals(m.restrictionLog, [
        "hold",
        "cleanup",
        ...(keepRestriction ? [] : ["lift"]),
      ]);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("a resume refused for a restriction during a stop is held too", async () => {
  const m = await load();
  m.failAuth.on = true;
  m.failKind.value = "restricted";
  const held = m.hold("auth");
  const resume = m.tryResume();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  assertEquals(await resume, "busy");
  assertEquals(m.restrictionLog, ["hold"]);
  assertEquals(m.calls.cleared, []);
});

Deno.test("the router still refuses a logout with no client while a login is starting", async () => {
  // The boot window: status "starting" before tryResume claims the gate.
  const m = await load();
  assertEquals(await m.logoutCmd(), { ok: false, error: "登入中，請稍候" });
  assertEquals(m.calls.cleared, []);
  // A QR login on screen.
  const held = m.hold("qr");
  const login = m.startLogin();
  await held.reached;
  assertEquals(await m.logoutCmd(), { ok: false, error: "登入中，請稍候" });
  held.release();
  assert(await login);
  assertEquals(m.calls.cleared, []);
});

Deno.test("a stop refuses a new resume and a new QR login at the gate", async () => {
  const m = await load();
  m.refuseLoginsForStop();
  assertEquals(await m.tryResume(), "busy");
  assertEquals(await m.startLogin(), false);
  assertEquals(m.calls.auth + m.calls.qr, 0);
});

Deno.test("a stop while the resume writes its starting state authenticates nothing", async () => {
  const m = await load();
  const held = m.hold("setLogin:starting");
  const resume = m.tryResume();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  assertEquals(await resume, "busy");
  assertEquals(m.calls.auth, 0);
  assertEquals(m.calls.cleared, []);
});

Deno.test("a stop while the session writes its ok state starts no push or refresh", async () => {
  const m = await load();
  const held = m.hold("setLogin:ok");
  const resume = m.tryResume();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  await resume;
  assertEquals(m.calls.listen, 0);
  assertEquals(m.calls.refresh, 0);
  assertEquals(m.getClient(), m.fakeClient);
});

Deno.test("the token is stored before the profile and cache setup, with the rotation listener already on", async () => {
  const m = await load();
  const write = m.hold("write:.auth");
  const kept = m.hold("kept");
  const resume = m.tryResume();
  await write.reached;
  assertEquals(m.calls.kept, 0, "nothing local runs ahead of the token");
  assert(
    m.storageListeners.includes("update:authtoken"),
    "a rotation from here on is stored too",
  );
  write.release();
  await kept.reached;
  assertEquals(authWrites(m), 1);
  kept.release();
  assertEquals(await resume, "ok");
  assertEquals(authWrites(m), 1, "the token is written once");
});

Deno.test("a stop during authentication skips the profile and cache setup", async () => {
  const m = await load();
  const held = m.hold("auth");
  const resume = m.tryResume();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  await resume;
  assertEquals(authWrites(m), 1);
  assertEquals(m.calls.kept, 0);
  assertEquals(m.calls.cleared, []);
});

Deno.test("a stop before the QR login starts calls LINE not at all", async () => {
  const m = await load();
  const held = m.hold("setLogin:starting");
  const login = m.startLogin();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  assert(await login);
  assertEquals(m.calls.qr, 0);
  assertEquals(m.calls.commit, 0);
});

Deno.test("a QR login that completes during a stop keeps its session and starts nothing", async () => {
  // The user scanned the code: the stored session is what the next start
  // resumes, and the client is what a logout during the exit revokes.
  const m = await load();
  const held = m.hold("qr");
  const login = m.startLogin();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  assert(await login);
  assertEquals(m.calls.commit, 1);
  assertEquals(authWrites(m), 1);
  assertEquals(m.getClient(), m.fakeClient);
  assertEquals(m.calls.listen + m.calls.refresh, 0);
  assertEquals(m.calls.revoked, []);
  assertEquals(m.calls.cleared, [], "the stored session is kept");
});

Deno.test("a stop during the storage reads leaves a retry's state as it was", async () => {
  const m = await load();
  m.setLoginState({ status: "error", reason: "network" });
  const held = m.hold("get:expire");
  const resume = m.tryResume();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  assertEquals(await resume, "busy");
  assertEquals(m.statuses, []);
  assertEquals(m.getLogin().status, "error");
});

Deno.test("a stop while the QR login is staged writes no starting state", async () => {
  const m = await load();
  const held = m.hold("stage");
  const login = m.startLogin();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  assert(await login);
  assertEquals(m.statuses, []);
  assertEquals(m.calls.qr, 0);
});

Deno.test("a stop during the profile setup starts no push or refresh and writes no ok", async () => {
  const m = await load();
  const held = m.hold("kept");
  const resume = m.tryResume();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  await resume;
  assert(!m.statuses.includes("ok"));
  assertEquals(m.calls.listen + m.calls.refresh, 0);
});

Deno.test("a stop during authentication asks LINE for no profile either", async () => {
  const m = await load();
  m.fakeClient.base.profile = undefined; // ready() left none: the fallback asks
  const held = m.hold("auth");
  const resume = m.tryResume();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  await resume;
  assertEquals(m.calls.profile, 0);
  assertEquals(authWrites(m), 1);
  assertEquals(m.calls.cleared, []);
});

Deno.test("a token rotated while the login token is written is the one stored", async () => {
  const m = await load();
  const held = m.hold("write:.auth");
  const resume = m.tryResume();
  await held.reached;
  const rotated = m.rotate("synthetic-rotated");
  held.release();
  await rotated;
  assertEquals(await resume, "ok");
  assertEquals(m.writes.filter(([key]) => key === ".auth").at(-1), [
    ".auth",
    "synthetic-rotated",
  ]);
});

Deno.test("a logout clears the stored session and a later access-token rotation does not bring .auth back", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  assertEquals(await m.logout(), { ok: true });
  assertEquals(m.calls.revoked, [m.fakeClient]);
  assertEquals([...m.stored.keys()], []);
  const before = m.setCalls.length;
  await m.rotate("synthetic-late");
  // The listener ignores a client that is no longer current. The retired
  // store would drop the write as well; the guard must not rely on that.
  assertEquals(m.setCalls.slice(before), []);
  assertEquals([...m.stored.keys()], []);
});

Deno.test("a rotation already being written when the user logs out does not outlive the logout", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const held = m.hold("write:.auth");
  const rotated = m.rotate("synthetic-late");
  await held.reached;
  // Release the write only once the logout has asked for its delete: a
  // delete through any other store than the client's own lands first.
  const deleting = m.nextDelete(".auth");
  const out = m.logout();
  // A logout that never deletes must fail below, not hang here.
  await Promise.race([deleting, out]);
  held.release();
  await rotated;
  assertEquals(await out, { ok: true });
  // Every key: a whole-file write through another store brings all back.
  assertEquals([...m.stored.keys()], []);
});

Deno.test("a logout retires the client's own store between the server-side logout and the deletes", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  assertEquals(await m.logout(), { ok: true });
  // After logoutZ, which may still read the refresh token itself; before the
  // deletes, or a refresh write queued behind a delete brings the key back.
  assertEquals(m.calls.order, [
    "logoutZ",
    "retire",
    ...CREDENTIAL_KEYS.map((key) => "delete:" + key),
  ]);
  assertEquals(m.retired, [m.fakeClient.base.storage]);
});

Deno.test("a refresh that writes back during the logout's deletes leaves nothing stored", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const deleting = m.nextDelete("expire");
  const out = m.logout();
  // A logout that never deletes must fail below, not hang here.
  await Promise.race([deleting, out]);
  // linejs finishing a refresh it began before the logout: its write would
  // queue behind the last delete, after refreshToken was already deleted.
  const late = m.fakeClient.base.storage.set(
    "refreshToken",
    "synthetic-rotated-refresh",
  );
  assertEquals(await out, { ok: true });
  await late;
  assertEquals([...m.stored.keys()], []);
});

Deno.test("linejs's refresh sets the token before it emits and runs the listener synchronously", async () => {
  // What refreshLands() above models, on linejs's own tryRefreshToken with
  // only the call to LINE stubbed: the listener sees the new token already
  // set, and a clear it makes is the last word.
  const storage = new MemoryStorage();
  await storage.set("refreshToken", "synthetic-refresh");
  const base = new BaseClient({
    device: "ANDROIDSECONDARY",
    storage,
    fetch: () => Promise.reject(new Error("no network in this test")),
  });
  type Answer = Awaited<ReturnType<typeof base.auth.refresh>>;
  base.auth.refresh = () =>
    Promise.resolve({
      accessToken: "synthetic-new-access",
      refreshToken: "synthetic-rotated-refresh",
      tokenIssueTimeEpochSec: 10,
      durationUntilRefreshInSec: 20,
    } as Answer);
  const seen: (string | undefined)[] = [];
  base.on("update:authtoken", () => {
    seen.push(base.authToken);
    base.authToken = undefined;
  });
  await base.auth.tryRefreshToken();
  assertEquals(seen, ["synthetic-new-access"]);
  assertEquals(base.authToken, undefined);
  assertEquals(await storage.get("refreshToken"), "synthetic-rotated-refresh");
});

Deno.test("a refresh that lands after a logout LINE refused leaves the ended client without a token", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  m.failRevoke.on = true;
  const error = console.error;
  console.error = () => {};
  try {
    assertEquals(await m.logout(), { ok: true });
  } finally {
    console.error = error;
  }
  assertEquals(m.calls.revoked, []);
  assertEquals(m.fakeClient.base.authToken, undefined);
  m.refreshLands("synthetic-resurrected");
  // Checked right after the emit, before any await: the pusher loop's
  // `while (client.authToken)` must never see the restored token.
  assertEquals(m.fakeClient.base.authToken, undefined);
  assertEquals([...m.stored.keys()], []);
});

Deno.test("a refresh that lands after a failed setup keeps its refresh token but no live token", async () => {
  const m = await load();
  m.failListen.on = true;
  assertEquals(await m.tryResume(), "error");
  assertEquals(m.getClient(), null);
  // linejs stores the rotated refresh token before it sets the access token;
  // the kept session needs it at the next start.
  await m.fakeClient.base.storage.set(
    "refreshToken",
    "synthetic-rotated-refresh",
  );
  const before = m.setCalls.length;
  m.refreshLands("synthetic-resurrected");
  assertEquals(m.fakeClient.base.authToken, undefined);
  // What the cleanup and the listener left on disk: the store is not retired,
  // so the refresh token landed; the new access token is not stored, and the
  // .auth is the one the login wrote. linejs refreshes only once LINE has
  // refused that token, so the next start gets the same refusal and
  // refreshes from the stored refresh token.
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(m.setCalls.slice(before), []);
  assertEquals(Object.fromEntries(m.stored), {
    ".auth": "synthetic-access",
    refreshToken: "synthetic-rotated-refresh",
    expire: "1",
  });
});

Deno.test("a refresh on the live session keeps its token", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  m.refreshLands("synthetic-refreshed");
  assertEquals(m.fakeClient.base.authToken, "synthetic-refreshed");
});

Deno.test("a failed setup that keeps the stored session retires nothing", async () => {
  // A network failure keeps the credentials for the next start: a refresh
  // that rotates the refresh token meanwhile must still be able to store it.
  const m = await load();
  m.failListen.on = true;
  assertEquals(await m.tryResume(), "error");
  assertEquals(m.getClient(), null);
  assertEquals(m.retired, []);
  assertEquals(m.calls.cleared, []);
});

Deno.test("a logout that cannot delete the token says so and keeps the halt", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  m.setRestriction({ code: "EXCESSIVE_ACCESS", since: 1 });
  m.failDelete.on = true;
  const logged: string[] = [];
  const error = console.error;
  console.error = (...args: unknown[]) => logged.push(args.join(" "));
  let reply: Reply;
  try {
    reply = await m.logout();
  } finally {
    console.error = error;
  }
  assertEquals(reply, {
    ok: false,
    error: "已登出，但登入資料還留在磁碟上的 storage.json",
  });
  // The session is still over in this process.
  assertEquals(m.getClient(), null);
  assertEquals(m.getLogin().status, "idle");
  assertEquals(m.stateWrites.blocked, false);
  // The token is still on disk, so the next start must not resume it into a
  // restricted account.
  for (const key of CREDENTIAL_KEYS) assertEquals(m.stored.has(key), true);
  assertEquals(m.getRestriction(), { code: "EXCESSIVE_ACCESS", since: 1 });
  // Key names and the error's name only.
  assertEquals(
    logged,
    CREDENTIAL_KEYS.map((key) =>
      `[logout] could not delete ${key}: PermissionDenied`
    ),
  );

  // Once the disk lets it, a second logout finishes the job.
  m.failDelete.on = false;
  assertEquals(await m.logout(), { ok: true });
  for (const key of CREDENTIAL_KEYS) assertEquals(m.stored.has(key), false);
  assertEquals(m.getRestriction(), null);
});

Deno.test("a teardown that throws still releases state writes and the gate", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  m.failTeardown.on = true;
  await assertRejects(() => m.logout(), Error, "synthetic teardown failure");
  assertEquals(m.stateWrites.blocked, false);
  assertEquals(m.getOperation(), null);
  // And the next logout is not refused as a login in progress.
  m.failTeardown.on = false;
  assertEquals(await m.logout(), { ok: true });
});

/** Whether `p` has settled once every queued task has run. */
async function settledYet(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  p.then(() => (done = true), () => (done = true));
  await new Promise((r) => setTimeout(r, 0));
  return done;
}

Deno.test("a stop waits for a logout under way to revoke and delete", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  assert(await settledYet(m.logoutsSettled()), "nothing to wait for yet");
  const held = m.hold("logoutZ");
  const out = m.logoutCmd();
  await held.reached;
  m.refuseLoginsForStop();
  const waited = m.logoutsSettled();
  assert(!(await settledYet(waited)), "not before the revoke and the deletes");
  held.release();
  await waited;
  assertEquals(m.calls.revoked, [m.fakeClient]);
  assertEquals([...m.stored.keys()], []);
  assertEquals(await out, { ok: true });
});

Deno.test("a stop also waits for a logout still waiting out a cancelled resume", async () => {
  const m = await load();
  const held = m.hold("auth");
  const resume = m.tryResume();
  await held.reached;
  const out = m.logoutCmd();
  m.refuseLoginsForStop();
  const waited = m.logoutsSettled();
  assert(!(await settledYet(waited)), "the logout has not claimed the gate");
  held.release();
  await waited;
  assertEquals(await resume, "none");
  assertEquals(await out, { ok: true });
  assertEquals(m.calls.revoked, [m.fakeClient]);
  assertEquals([...m.stored.keys()], []);
});

Deno.test("a stop's last pass waits for a logout that came in during it", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const held = m.hold("logoutZ");
  const first = m.logoutCmd();
  await held.reached;
  const passes: string[] = [];
  let late: Promise<Reply | null> | null = null;
  const done = m.afterLogouts(async () => {
    passes.push(m.getLogin().status);
    // A whole logout begins and ends inside the pass, as one sent while
    // the notices flush waits would; its cleanup's write needs one more.
    late ??= m.logoutCmd();
    if (passes.length === 1) await late;
  });
  assert(!(await settledYet(done)), "not before the held logout ends");
  assertEquals(passes, []);
  held.release();
  await done;
  assertEquals(passes.length, 2);
  assertEquals(await first, { ok: true });
});

Deno.test("a stop's next pass waits for a logout still running when the last one ended", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const held = m.hold("logoutZ");
  let passes = 0;
  let late: Promise<Reply | null> | null = null;
  const done = m.afterLogouts(async () => {
    passes++;
    // Begins in the first pass and is still at LINE when it ends.
    if (!late) {
      late = m.logoutCmd();
      await held.reached;
    }
  });
  await held.reached;
  assert(!(await settledYet(done)), "not before the late logout ends");
  assertEquals(passes, 1);
  held.release();
  await done;
  assertEquals(passes, 2);
  assertEquals(await late, { ok: true });
});

Deno.test("a pass whose flush fails still gets the next, then the stop sees the failure", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  let passes = 0;
  let late: Promise<Reply | null> | null = null;
  const done = m.afterLogouts(async () => {
    passes++;
    if (!late) {
      late = m.logoutCmd();
      await late;
      throw new Error("synthetic flush failure");
    }
  });
  await assertRejects(() => done, Error, "synthetic flush failure");
  assertEquals(passes, 2);
});

Deno.test("a stop flushes the cleared notices of a logout that came in during the flush", async () => {
  const dir = await Deno.makeTempDir();
  const rename = Deno.rename;
  try {
    const m = await load();
    m.logoutCleanupHooks.add(forgetNoticeHistory);
    const path = `${dir}/notices.json`;
    resetNotices();
    enableNotices(path);
    // The ring's first write is held at its rename: the flush waits on it.
    let reachRename!: () => void;
    let releaseRename!: () => void;
    const renaming = new Promise<void>((r) => (reachRename = r));
    const renamed = new Promise<void>((r) => (releaseRename = r));
    let renames = 0;
    Deno.rename = async (from, to) => {
      if (renames++ === 0) {
        reachRename();
        await renamed;
      }
      return await rename(from, to);
    };
    publishNotice({
      kind: "notice",
      chat: "c" + "0".repeat(32),
      msg: "1001",
      title: "room",
      body: "synthetic",
    });
    await renaming;
    assertEquals(await m.tryResume(), "ok");
    const done = m.afterLogouts(flushNoticesFile);
    // The whole logout runs while the old snapshot is still being written.
    assertEquals(await m.logoutCmd(), { ok: true });
    releaseRename();
    await done;
    const file = JSON.parse(await Deno.readTextFile(path));
    assertEquals(file.notices, []);
  } finally {
    Deno.rename = rename;
    resetNotices();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a QR write that lands while the login finishes leaves it logged in", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await load();
    m.setStateDir(dir);
    m.qrUrl.on = true;
    const file = m.hold("qrfile");
    const ok = m.hold("setLogin:ok");
    const login = m.startLogin();
    await file.reached;
    // The login runs as far as it can before the image lands.
    await ok.reached;
    file.release();
    await Promise.allSettled(m.qrRuns);
    ok.release();
    assert(await login);
    assertEquals(m.getLogin().status, "ok");
    assert(!m.statuses.includes("qr"), m.statuses.join());
    assertEquals(await qrNames(dir), []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a QR write past its first check when the login fails shows no QR", async () => {
  const dir = await Deno.makeTempDir();
  const readDir = Deno.readDir;
  try {
    const m = await load();
    m.setStateDir(dir);
    m.qrUrl.on = true;
    m.failQr.on = true;
    const file = m.hold("qrfile");
    const qr = m.hold("qr");
    const failed = m.hold("setLogin:error");
    const login = m.startLogin();
    await file.reached;
    await qr.reached;
    // The write's own sweep of older QR images is held: it has passed the
    // check before the sweep, and the login fails meanwhile.
    let reachSweep!: () => void;
    let releaseSweep!: () => void;
    const sweep = new Promise<void>((r) => (reachSweep = r));
    const swept = new Promise<void>((r) => (releaseSweep = r));
    let sweeps = 0;
    Deno.readDir = (path) => {
      if (sweeps++ > 0) return readDir(path);
      reachSweep();
      return (async function* () {
        await swept;
        yield* readDir(path);
      })();
    };
    file.release();
    await sweep;
    qr.release();
    // The write goes on while the failed login is still writing its error,
    // before its finally: only the catch has marked it ended.
    await failed.reached;
    releaseSweep();
    await Promise.allSettled(m.qrRuns);
    failed.release();
    assert(await login);
    assertEquals(m.getLogin().status, "error");
    assert(!m.statuses.includes("qr"), m.statuses.join());
    assertEquals(await qrNames(dir), []);
  } finally {
    Deno.readDir = readDir;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a QR login whose setup fails during a stop keeps the scanned session", async () => {
  const m = await load();
  m.failOk.on = true;
  const held = m.hold("setLogin:ok");
  const login = m.startLogin();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  assert(await login);
  assertEquals(m.calls.commit, 1);
  assertEquals(m.calls.revoked, []);
  assertEquals(m.calls.cleared, [], "the next start resumes it");
  assertEquals(m.getClient(), m.fakeClient, "a logout can still revoke it");
  assert(!m.statuses.includes("error"));
});

Deno.test("without a stop the same failed setup still ends the scanned session", async () => {
  const m = await load();
  m.failOk.on = true;
  assert(await m.startLogin());
  assertEquals(m.calls.revoked, [m.fakeClient]);
  assert(m.calls.cleared.includes(".auth"));
  assertEquals(m.getLogin().status, "error");
});

Deno.test("an uncommitted QR session is still revoked during a stop", async () => {
  // Nothing keeps its token: left alone it stays a logged-in device.
  const m = await load();
  m.failCommit.on = true;
  const held = m.hold("qr");
  const login = m.startLogin();
  await held.reached;
  m.refuseLoginsForStop();
  held.release();
  assert(await login);
  assertEquals(m.calls.revoked, [m.fakeClient]);
});

Deno.test("a login click during a stop is told enil is closing, not that a login runs", async () => {
  const m = await load();
  // Control: a resume holding the gate is a login under way.
  const held = m.hold("auth");
  const resume = m.tryResume();
  await held.reached;
  assertEquals(await m.loginCmd(), { ok: false, error: "登入中，請稍候" });
  held.release();
  await resume;
  m.setClient(null);
  m.refuseLoginsForStop();
  assertEquals(await m.loginCmd(), {
    ok: false,
    error: "enil 正在關閉，請稍後再試",
  });
  assertEquals(m.calls.qr, 0);
});

Deno.test("a QR login removes its spent QR images when it ends", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await load();
    m.setStateDir(dir);
    for (const name of ["qr-1.png", "qr-2.png", "qr-3.txt", "other.png"]) {
      await Deno.writeTextFile(`${dir}/${name}`, "synthetic");
    }
    // The one on screen stays while the login runs.
    await m.removeQrImages(`${dir}/qr-2.png`);
    const left = async () =>
      (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name).sort();
    assertEquals(await left(), ["other.png", "qr-2.png", "qr-3.txt"]);
    assert(await m.startLogin());
    assertEquals(await left(), ["other.png", "qr-3.txt"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a login request during a stop is told enil is closing with a live session too", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  m.refuseLoginsForStop();
  assertEquals(await m.loginCmd(), {
    ok: false,
    error: "enil 正在關閉，請稍後再試",
  });
});

async function qrNames(dir: string): Promise<string[]> {
  return (await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name).sort();
}

Deno.test("a QR image still being written when the login fails is removed and not shown", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await load();
    m.setStateDir(dir);
    m.qrUrl.on = true;
    m.failQr.on = true;
    const file = m.hold("qrfile");
    const login = m.startLogin();
    await file.reached;
    // The write is still held when the login fails: its end must wait for it
    // rather than sweep the directory first and let the image land after.
    const ended = await Promise.race([
      login.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 100)),
    ]);
    assert(!ended, "the end waits for the QR write");
    file.release();
    assert(await login);
    await Promise.allSettled(m.qrRuns);
    assertEquals(await qrNames(dir), []);
    assertEquals(m.getLogin().status, "error");
    assert(!m.statuses.includes("qr"), m.statuses.join());
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a QR URL that arrives after the login ended writes no image", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await load();
    m.setStateDir(dir);
    m.failQr.on = true;
    assert(await m.startLogin());
    await m.qrCallbacks[0].onReceiveQRUrl("synthetic-qr-url");
    assertEquals(await qrNames(dir), []);
    assertEquals(m.getLogin().status, "error");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const LEGY = "https://legy.invalid";

async function passes(f: (url: string) => Promise<Response>, path: string) {
  return await f(LEGY + path).then(() => true, () => false);
}

Deno.test("a retired refresh cannot make a nested key lookup after the halt was lifted", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const send = m.inits[0].fetch;
  const work = new AbortController();
  const pending = withAutomaticTrafficGuard(async () => {
    await Promise.resolve();
    return await withAutomaticTrafficGuard(() => passes(send, "/S4"));
  }, work.signal);
  m.setRestriction({ code: "BANNED", since: 1 });
  work.abort();
  m.setRestriction(null);
  assertEquals(await pending, false);
  assert(await passes(send, "/S4"));
});

Deno.test("a restriction after media bytes blocks the follow-up metadata request", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const send = m.inits[0].fetch;
  const bytes = Promise.withResolvers<void>();
  const transfer = withAutomaticTrafficGuard(async () => {
    assert(await passes(send, "/r/talk/m/1"));
    m.setRestriction({ code: "EXCESSIVE_ACCESS", since: Date.now() });
    await bytes.promise;
    return await passes(send, "/r/talk/m/1/object_info.obs");
  });
  bytes.resolve();
  assertEquals(await transfer, false);
  assert(await passes(send, "/S4"));
});

Deno.test("a restriction blocks a queued push key lookup but leaves manual requests alone", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const send = m.inits[0].fetch;
  const base = new BaseClient({ device: "ANDROIDSECONDARY", fetch: send });
  const c = new Client(base);
  const reader = new AbortController();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const lookup = Promise.withResolvers<boolean>();
  base.e2ee.decryptE2EEMessage = async (message) => {
    started.resolve();
    await resume.promise;
    lookup.resolve(passes(send, "/S4"));
    return message;
  };
  try {
    setClient(c);
    listenForPush(c, reader.signal);
    base.push.opStream.enqueue({ type: "RECEIVE_MESSAGE" } as Operation);
    await started.promise;
    m.setRestriction({ code: "ABUSE_BLOCK", since: Date.now() });
    cancelAutomaticWork();
    reader.abort();
    resume.resolve();
    assertEquals(await lookup.promise, false);
    assert(
      await passes(send, "/S4"),
      "a manual request uses the same endpoint",
    );
    assert(!(await passes(send, "/PUSH/1/subs")));
    assert(await passes(send, "/RS4"), "explicit logout can still revoke");
  } finally {
    reader.abort();
    setClient(null);
  }
});

Deno.test("a retired push key lookup stays blocked after immediate lift while a new reader works", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const send = m.inits[0].fetch;
  const base = new BaseClient({ device: "ANDROIDSECONDARY", fetch: send });
  const c = new Client(base);
  const firstReader = new AbortController();
  const secondReader = new AbortController();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const retiredLookup = Promise.withResolvers<boolean>();
  const freshLookup = Promise.withResolvers<boolean>();
  let seq = 0;
  base.e2ee.decryptE2EEMessage = async (message) => {
    seq++;
    if (seq === 1) {
      assert(await passes(send, "/S4"), "live push work can fetch before halt");
      started.resolve();
      await resume.promise;
      retiredLookup.resolve(passes(send, "/S4"));
    } else {
      freshLookup.resolve(passes(send, "/S4"));
    }
    return message;
  };
  try {
    setClient(c);
    listenForPush(c, firstReader.signal);
    base.push.opStream.enqueue({ type: "RECEIVE_MESSAGE" } as Operation);
    await started.promise;
    m.setRestriction({ code: "ABUSE_BLOCK", since: Date.now() });
    cancelAutomaticWork();
    firstReader.abort();
    m.setRestriction(null);
    resume.resolve();
    assertEquals(await retiredLookup.promise, false);

    listenForPush(c, secondReader.signal);
    base.push.opStream.enqueue({ type: "RECEIVE_MESSAGE" } as Operation);
    assertEquals(await freshLookup.promise, true);
  } finally {
    firstReader.abort();
    secondReader.abort();
    setClient(null);
  }
});

Deno.test("an ended session sends nothing but its logout's revoke", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const send = m.inits[0].fetch;
  assert(await passes(send, "/S4"), "a live session talks to LINE");
  const held = m.hold("logoutZ");
  const out = m.logoutCmd();
  await held.reached;
  assert(!(await passes(send, "/S4")), "a re-send during the logout");
  assert(!(await passes(send, "/P5")), "the pusher reconnecting");
  assert(await passes(send, "/RS4"), "the revoke itself");
  assert(
    !(await passes(send, "/EXT/auth/tokenrefresh/v1")),
    "a refresh, which logoutZ never sends",
  );
  assert(
    await send(new Request(LEGY + "/RS4", { method: "POST" })).then(
      () => true,
      () => false,
    ),
    "the revoke as a Request",
  );
  assert(
    !(await send(new Request(LEGY + "/S4", { method: "POST" })).then(
      () => true,
      () => false,
    )),
    "a re-send as a Request",
  );
  held.release();
  assertEquals(await out, { ok: true });
  assert(!(await passes(send, "/S4")), "a re-send after the logout");
  assert(!(await passes(send, "/RS4")), "the revoke is done");
});

Deno.test("a stop leaves a live session only the revoke", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const send = m.inits[0].fetch;
  m.refuseLoginsForStop();
  assert(!(await passes(send, "/S4")));
  assert(!(await passes(send, "/EXT/auth/tokenrefresh/v1")));
  assert(await passes(send, "/RS4"));
});

/** Opens a push connection the way linejs does: one POST whose body stays
 * open, each later frame enqueued on it. */
async function openPush(
  send: (input: RequestInfo, init?: RequestInit) => Promise<Response>,
) {
  let frames!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      frames = c;
    },
  });
  await send(LEGY + "/PUSH/1/subs?m=20", { method: "POST", body });
  return frames;
}

/** Waits until the network side has read `count` frames of the upload. */
async function delivered(upload: { frames: string[] }, count: number) {
  for (let turn = 0; turn < 50 && upload.frames.length < count; turn++) {
    await new Promise((r) => setTimeout(r, 0));
  }
  assertEquals(upload.frames.length, count);
}

Deno.test("a push connection opened before a logout sends no frame after it begins", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const frames = await openPush(m.inits[0].fetch);
  const [upload] = m.sent;
  frames.enqueue(new TextEncoder().encode("before"));
  await delivered(upload, 1);
  const held = m.hold("logoutZ");
  const out = m.logoutCmd();
  await held.reached;
  frames.enqueue(new TextEncoder().encode("during"));
  held.release();
  assertEquals(await out, { ok: true });
  assertEquals(await upload.done, false, "the upload is cut");
  assertEquals(upload.frames, ["before"]);
});

Deno.test("a restriction cuts off an already open push upload", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const frames = await openPush(m.inits[0].fetch);
  const [upload] = m.sent;
  frames.enqueue(new TextEncoder().encode("before"));
  await delivered(upload, 1);
  m.setRestriction({ code: "EXCESSIVE_ACCESS", since: Date.now() });
  frames.enqueue(new TextEncoder().encode("after"));
  assertEquals(await upload.done, false);
  assertEquals(upload.frames, ["before"]);
});

Deno.test("a push connection sends no frame once a stop begins", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const frames = await openPush(m.inits[0].fetch);
  const [upload] = m.sent;
  frames.enqueue(new TextEncoder().encode("ping"));
  await delivered(upload, 1);
  m.refuseLoginsForStop();
  frames.enqueue(new TextEncoder().encode("ack"));
  assertEquals(await upload.done, false);
  assertEquals(upload.frames, ["ping"]);
});

Deno.test("a live push connection's frames go out", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const frames = await openPush(m.inits[0].fetch);
  frames.enqueue(new TextEncoder().encode("ping"));
  frames.close();
  assertEquals(await m.sent[0].done, true);
  assertEquals(m.sent[0].frames, ["ping"]);
});

Deno.test("linejs's own push request is gated as it goes out", async () => {
  // BaseClient hands the custom fetch one Request built from the init that
  // linejs's push Conn passes: a stream body, an abort signal, duplex.
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const client = new BaseClient({
    device: "ANDROIDSECONDARY",
    storage: new MemoryStorage(),
    fetch: m.inits[0].fetch,
  });
  let frames!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      frames = c;
    },
  });
  const init = {
    method: "POST",
    body,
    signal: new AbortController().signal,
    duplex: "half",
  };
  await client.fetchPush(LEGY + "/PUSH/1/subs?m=20", init);
  const [upload] = m.sent;
  frames.enqueue(new TextEncoder().encode("ping"));
  await delivered(upload, 1);
  assertEquals(await m.logoutCmd(), { ok: true });
  frames.enqueue(new TextEncoder().encode("late"));
  assertEquals(await upload.done, false);
  assertEquals(upload.frames, ["ping"]);
  await assertRejects(
    () => client.fetch(LEGY + "/S4", { method: "POST" }),
    Error,
    "請求沒有送出",
  );
});

Deno.test("a stop does not hold back a resume still authenticating", async () => {
  const m = await load();
  const held = m.hold("auth");
  const resume = m.tryResume();
  await held.reached;
  m.refuseLoginsForStop();
  assert(await passes(m.inits[0].fetch, "/S4"), "authentication goes on");
  held.release();
  await resume;
  assert(
    !(await passes(m.inits[0].fetch, "/S4")),
    "and the session stops there",
  );
});

Deno.test("a QR login's session is gated as a resumed one is", async () => {
  const m = await load();
  assert(await m.startLogin());
  const send = m.inits[0].fetch;
  assert(await passes(send, "/S4"));
  assertEquals(await m.logoutCmd(), { ok: true });
  assert(!(await passes(send, "/S4")));
});

Deno.test("a logout closes the live push conn before it waits on the revoke", async () => {
  const m = await load();
  assertEquals(await m.tryResume(), "ok");
  const closed: string[] = [];
  const base = m.fakeClient.base as { push?: unknown };
  base.push = { conns: [{ close: () => closed.push("conn") }] };
  const held = m.hold("logoutZ");
  const out = m.logoutCmd();
  await held.reached;
  assertEquals(closed, ["conn"]);
  held.release();
  assertEquals(await out, { ok: true });
});

Deno.test("a QR image that cannot be written is logged, not left unhandled", async () => {
  const dir = await Deno.makeTempDir();
  const error = console.error;
  try {
    const m = await load();
    m.setStateDir(dir);
    m.qrUrl.on = true;
    m.failQrFile.on = true;
    const logged: string[] = [];
    console.error = (...args: unknown[]) => logged.push(args.join(" "));
    assert(await m.startLogin());
    await Promise.allSettled(m.qrRuns);
    assertEquals(m.getLogin().status, "ok");
    assert(
      logged.some((l) => l.startsWith("[login] QR image failed:")),
      logged.join("\n"),
    );
  } finally {
    console.error = error;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a logout that cannot open the session file still ends the session and says the token stayed", async () => {
  const dir = await Deno.makeTempDir();
  const error = console.error;
  try {
    const m = await load();
    await Deno.writeTextFile(`${dir}/storage.json`, "{}");
    m.setStoragePath(`${dir}/storage.json`);
    m.setLoginState({ status: "idle" });
    // The stub's constructor throws; the real one keeps an existing file, so
    // in production this failure comes from the read. The next test takes
    // the real path.
    m.failOpen.on = true;
    let cleaned = 0;
    m.logoutCleanupHooks.add(() => cleaned++);
    console.error = () => {};
    assertEquals(await m.logoutCmd(), {
      ok: false,
      error: "已登出，但登入資料還留在磁碟上的 storage.json",
    });
    assertEquals(m.getLogin().status, "idle");
    assertEquals(m.getOperation(), null);
    assertEquals(cleaned, 1, "the cached account data is cleared");
  } finally {
    console.error = error;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a logout that cannot even look for the session file says the token stayed", async () => {
  const dir = await Deno.makeTempDir();
  const error = console.error;
  try {
    const m = await load();
    // A file where the state dir should be: the read and the lstat both fail
    // with NotADirectory, not NotFound, so the token may still be on disk.
    await Deno.writeTextFile(`${dir}/state`, "");
    m.setStoragePath(`${dir}/state/storage.json`);
    m.setLoginState({ status: "idle" });
    m.setRestriction({ code: "BANNED", since: 1 });
    let cleaned = 0;
    m.logoutCleanupHooks.add(() => cleaned++);
    console.error = () => {};
    assertEquals(await m.logoutCmd(), {
      ok: false,
      error: "已登出，但登入資料還留在磁碟上的 storage.json",
    });
    assertEquals(m.getRestriction()?.code, "BANNED", "the halt stays");
    assertEquals(cleaned, 1, "the cached account data is cleared");
  } finally {
    console.error = error;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a logout with no session file to open says nothing stayed on disk", async () => {
  const dir = await Deno.makeTempDir();
  const error = console.error;
  try {
    const m = await load();
    m.setStoragePath(`${dir}/storage.json`);
    m.setLoginState({ status: "idle" });
    m.setRestriction({ code: "BANNED", since: 1 });
    m.failOpen.on = true;
    let cleaned = 0;
    m.logoutCleanupHooks.add(() => cleaned++);
    console.error = () => {};
    assertEquals(await m.logoutCmd(), { ok: true });
    assertEquals(m.getRestriction(), null, "the halt is lifted");
    // The test set idle itself; the logout's own settled idle is what counts.
    assertEquals(m.getLogin(), {
      status: "idle",
      attempt: "logout",
      settled: true,
    });
    assertEquals(cleaned, 1, "the cached account data is cleared");
  } finally {
    console.error = error;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a stop waits for the revoke of a QR login that failed before its commit", async () => {
  const m = await load();
  m.setLoginState({ status: "idle" });
  m.failCommit.on = true;
  const held = m.hold("logoutZ");
  const login = m.startLogin();
  await held.reached;
  m.refuseLoginsForStop();
  const done = m.afterLogouts(async () => {});
  assert(!(await settledYet(done)), "not before the candidate is revoked");
  held.release();
  await done;
  assertEquals(m.calls.revoked, [m.fakeClient]);
  assert(await login);
});

Deno.test("a stop waits, through the user's logout, for the revoke of a resume it cancelled", async () => {
  const m = await load();
  const auth = m.hold("auth");
  const resume = m.tryResume();
  await auth.reached;
  const out = m.logoutCmd();
  const held = m.hold("logoutZ");
  auth.release();
  await held.reached;
  m.refuseLoginsForStop();
  const done = m.afterLogouts(async () => {});
  assert(!(await settledYet(done)), "not before the candidate is revoked");
  held.release();
  await done;
  assertEquals(await resume, "none");
  assertEquals(await out, { ok: true });
});
