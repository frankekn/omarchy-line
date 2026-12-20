/**
 * The real runRefresh()/startRound(), driven across logout without a session.
 * The summary cache and its epoch bookkeeping live in daemon/chatsummary.ts,
 * so the stub prelude imports the real store factory and pokes it the way the
 * daemon's push paths do -- the sliced rounds run against the genuine
 * accessors, not a re-typed stand-in.
 */
import { assert, assertEquals } from "@std/assert";
import { loadDaemonConfig } from "./modules/config.ts";
import {
  HEALTHY_BACKSTOP_POLL_MS,
  isHealthyBackstopSkipped,
} from "./modules/refresh.ts";
import { sliceBlock } from "./slice_helper.ts";

const PUSH = new URL("./modules/push.ts", import.meta.url);
const LOGIN = new URL("./modules/login.ts", import.meta.url);
const CHATSUMMARY = new URL("./chatsummary.ts", import.meta.url);

async function loadModule(withPush = false, realCoalescing = false) {
  // runRefresh and the incremental round moved into modules/refresh.ts.
  const src = await Deno.readTextFile(
    new URL("./modules/refresh.ts", import.meta.url),
  );
  const begin = src.indexOf("async function runRefresh(");
  const end = src.indexOf("// enil:incremental-end");
  if (begin < 0 || end <= begin) throw new Error("runRefresh block missing");
  // The push path (and its summary block) moved into modules/push.ts.
  const pushSrc = await Deno.readTextFile(
    new URL("./modules/push.ts", import.meta.url),
  );
  const summaryBegin = pushSrc.indexOf("// enil:pushsummary-begin");
  const summaryEnd = pushSrc.indexOf("// enil:pushsummary-end", summaryBegin);
  if (summaryBegin < 0 || summaryEnd <= summaryBegin) {
    throw new Error("push summary block missing");
  }
  const summaryBlock = pushSrc.slice(summaryBegin, summaryEnd);
  const block = src.slice(begin, end);
  const entry = src.slice(
    src.indexOf("async function refreshChats("),
    src.indexOf("function isLocallyDeletedChat("),
  );
  const prelude = `
import { createChatSummaryStore, summaryMessageIsCurrent } from "${CHATSUMMARY.href}";
import { withAutomaticTrafficGuard } from "${
    new URL("./modules/session.ts", import.meta.url).href
  }";
type Json = Record<string, unknown>;
type PluginChat = Record<string, unknown>;
let resolveBoxes: (value: unknown) => void = () => {};
let rejectBoxes: (reason: unknown) => void = () => {};
let boxesCalls = 0;
function pendingBoxes() {
  boxesCalls++;
  return new Promise((resolve, reject) => {
    resolveBoxes = resolve;
    rejectBoxes = reject;
  });
}
const calls = {
  writes: 0, failures: 0, oks: 0, retries: 0, names: 0, halts: 0,
  timings: [] as string[], fullRounds: [] as number[],
};
const recentCalls: string[] = [];
const recentResults = new Map<string, unknown>();
const decryptFailures = new Map<string, string>();
const timings = { record(key: string, elapsed: number) {
  if (elapsed >= 0) calls.timings.push(key);
} };
let holdWrite = false;
let releaseWrite: () => void = () => {};
const clientA = {
  base: {
    talk: {
      getMessageBoxes: () => pendingBoxes(),
      getRecentMessagesV2: async (
        args: { messageBoxId: string; messagesCount: number },
      ) => {
        recentCalls.push(args.messageBoxId);
        const value = recentResults.get(args.messageBoxId);
        if (value instanceof Error) throw value;
        return value;
      },
    },
    e2ee: {
      decryptE2EEMessage: async (v: unknown) => {
        const id = (v as { id?: unknown }).id;
        if (typeof id === "string" && decryptFailures.has(id)) {
          throw new Error(decryptFailures.get(id));
        }
        return v;
      },
    },
  },
};
let client: typeof clientA | null = clientA;
let sessionGeneration = 1;
function sessionIsCurrent(c: typeof clientA, generation: number) {
  return client === c && sessionGeneration === generation;
}
let refreshing = false;
let refreshAgain = false;
let refreshGeneration = 0;
let refreshInFlight: Promise<boolean> | null = null;
let refreshRetryTimer: number | null = null;
const REFRESH_RETRY_MS = 1;
const CHAT_LIMIT = 500;
// The real store, not a stub: the sliced rounds read and rebind its state
// through the same accessors the daemon's rounds use. The versions-map alias
// mirrors daemon.ts's -- the one piece of the state that never rebinds.
const chatSummaryStore = createChatSummaryStore({ chatLimit: CHAT_LIMIT });
const { chatSummaryVersions } = chatSummaryStore;
let chats: PluginChat[] = [{ mid: "old" }];
let chatsRevision = 0;
let chatListHealth: { complete: boolean; loaded: number } | null = null;
const hiddenChats = new Set<string>();
function isLocallyDeletedChat(
  chat: string,
  _lastId?: string,
  _lastTime?: number,
) {
  return hiddenChats.has(chat);
}
const hidden = new Set<string>();
function isLocallyDeletedMessage(chat: string, id: string, _time?: number) {
  return hidden.has(chat + "/" + id);
}
// The real rounds reassign the published list through these accessors since
// the state module split; each wraps exactly the assignment it replaced.
function setChats(next: PluginChat[]) {
  chats = next;
}
function bumpChatsRevision() {
  chatsRevision++;
}
function setChatListHealth(
  next: { complete: boolean; loaded: number } | null,
) {
  chatListHealth = next;
}
let replacementResult = true;
const cursors = new Map();
function capCursors() {}
const console = { log() {}, error() {} };
const debugLog = { emit(..._args: unknown[]) {}, capture(..._args: unknown[]) {} };
function errorSummary(_e: unknown) { return { errorClass: "Error" }; }
function errorLine(e: unknown) { return String((e as { message?: unknown } | null)?.message ?? e); }
let selfMid = "";
function isMe(from: unknown) {
  return String(from ?? "") === selfMid;
}
const avatarTokens = new Map();
export const resolving = Promise.withResolvers<void>();
export const releaseName = Promise.withResolvers<void>();
async function resolveName(v: string, _owner: typeof clientA, _generation: number) {
  if (v === "hold-name") { resolving.resolve(); await releaseName.promise; }
  calls.names++;
  return v;
}
// A picture whose file read settles while the round runs: the call that
// builds the row starts it (nothing yet), a later call finds it settled.
const settlingAvatars = new Set<string>();
const settledAvatars = new Map<string, string>();
export function avatarSettlesDuringRound(mid: string) { settlingAvatars.add(mid); }
function avatarNow(mid: string) {
  const hit = settledAvatars.get(mid);
  if (hit) return hit;
  if (settlingAvatars.has(mid)) settledAvatars.set(mid, "/avatars/" + mid);
  return undefined;
}
async function e2eeFilePayload(
  _raw: unknown,
  _owner: typeof clientA,
  _generation: number,
) { return null; }
function previewText(value: unknown) { return String(value ?? ""); }
// The real pool runs decrypts 8 wide; the sliced rounds only need the
// ordered-map contract, and these tests schedule work by hand anyway.
const DECRYPT_WIDTH = 8;
async function pooledMap(items: unknown[], _limit: number, fn: (item: unknown) => Promise<unknown>) {
  const out: unknown[] = [];
  for (const item of items) out.push(await fn(item));
  return out;
}
function noteRefreshOk() { calls.oks++; }
function noteRefreshFailed() { calls.failures++; }
// socket.ts's warm-up hook; a published full round tells it which session.
const fullRoundListener = (_c: unknown, generation: number) => {
  calls.fullRounds.push(generation);
};
// The classifier answers per thrown error so one prelude covers a network
// failure, a maintenance window and an account restriction.
function classifyLoginError(e: unknown) {
  const text = String((e as { message?: unknown } | null)?.message ?? "");
  if (/ABUSE_BLOCK|BANNED|EXCESSIVE_ACCESS/.test(text)) return "restricted";
  if (/MAINTENANCE_ERROR/.test(text)) return "unknown";
  return "network";
}
let restriction: { code: string; since: number } | null = null;
let work = new AbortController();
function automaticWorkSignal() { return work.signal; }
let debounceClears = 0;
const refreshDebouncer = { clear() { debounceClears++; } };
export function cancelledDebounce() { return debounceClears; }
export function haltAndLift() {
  haltForRestriction();
  restriction = null;
  work = new AbortController();
}
function haltForRestriction() {
  calls.halts++;
  restriction = { code: "X", since: 1 };
  work.abort();
}

function clearRefreshRetry() {
  if (refreshRetryTimer !== null) clearTimeout(refreshRetryTimer);
  refreshRetryTimer = null;
}
// state.ts's stateWriteOwed() compares against the revision the last
// committed write carried; this stand-in keeps the same ledger (the real one
// is pinned by statepublished_test.ts), so the round's own decision to skip
// is what runs here.
let publishedRevision: number | null = null;
function stateWriteOwed() { return chatsRevision !== publishedRevision; }
async function writeState() {
  calls.writes++;
  const revision = chatsRevision;
  if (holdWrite) await new Promise<void>((resolve) => releaseWrite = resolve);
  publishedRevision = revision;
}
${
    realCoalescing
      ? entry
      : "async function refreshChats() { calls.retries++; return replacementResult; }"
  }
export function refresh(wait = false) { return refreshChats(wait); }
export function hasCurrentRound() { return refreshing && refreshInFlight !== null; }
export function saveBoxesReply() { const reply = resolveBoxes; return () => reply({messageBoxes: [], hasNext: false}); }
// Incremental-round state; the daemon declares these beside the summary
// store and the test toggles them the way the panel and the env would.
let INCREMENTAL_REFRESH = true;
let forceFullRefresh = true;
const dirtyMids = new Map<
  string,
  { reason: "message" | "unsend"; pending: number; local?: boolean }
>();
export function replacementSucceeds(value: boolean) { replacementResult = value; }
export function start() { return startRound(clientA, 1); }
export function succeed(hasNext = false) { resolveBoxes({ messageBoxes: [], hasNext }); }
export function succeedWithUnread() {
  resolveBoxes({
    messageBoxes: [{ id: "other", unreadCount: 7, lastMessages: [] }],
    hasNext: false,
  });
}
export function succeedWithNewerMessage() {
  resolveBoxes({
    messageBoxes: [{
      id: "pushed",
      unreadCount: 4,
      lastMessages: [{ id: "m2", createdTime: 20, from: "newer", text: "latest" }],
    }],
    hasNext: false,
  });
}
export function succeedWithEqualTimeMessage(id: string, text: string) {
  resolveBoxes({
    messageBoxes: [{
      id: "pushed",
      unreadCount: 4,
      lastMessages: [{ id, createdTime: 10, from: "sender", text }],
    }],
    hasNext: false,
  });
}
export function fail() { rejectBoxes(new Error("late failure")); }
export function failWith(message: string) { rejectBoxes(new Error(message)); }
export function boxesCalled() { return boxesCalls; }
export function restricted() { return restriction !== null; }
export function logout() {
  sessionGeneration++;
  client = null;
  refreshing = false;
  refreshAgain = false;
  refreshGeneration = sessionGeneration;
  // Mirrors the real logout cleanup; the source contract test below ties the
  // two together.
  dirtyMids.clear();
  forceFullRefresh = true;
}
export function pushSummary(id = "m1") {
  chats = [{ mid: "pushed", lastText: "new", lastTime: 10, lastFrom: "sender" }];
  cursors.set("box:pushed", { chat: "pushed" });
  chatsRevision++;
  chatSummaryStore.chatSummaryEpoch++;
  chatSummaryStore.chatSummaryVersions.set(
    "pushed",
    chatSummaryStore.chatSummaryEpoch,
  );
  chatSummaryStore.chatSummaryMessageIds.set("pushed", id);
}
export function recallSummary(id: string) {
  if (chatSummaryStore.chatSummaryMessageIds.get("pushed") !== id) return;
  chats = [{ ...chats[0], lastText: "已收回訊息" }];
  chatsRevision++;
  chatSummaryStore.chatSummaryEpoch++;
  chatSummaryStore.chatSummaryVersions.set(
    "pushed",
    chatSummaryStore.chatSummaryEpoch,
  );
}
// A row patch (push summary, unsend, avatar) moves the revision and leaves
// the file to whoever writes next -- here, nothing else about the list moves.
export function patchRowWithoutWrite() { chatsRevision++; }
export function invalidateMetadata() { chatSummaryStore.chatMetadataEpoch++; }
export function cacheSize() { return chatSummaryStore.summaryCache.size; }
export function hasPushedCursor() { return cursors.has("box:pushed"); }
export function seedBoxCursor(mid: string) { cursors.set("box:" + mid, { chat: mid }); }
export function hasBoxCursor(mid: string) { return cursors.has("box:" + mid); }
export function summaryMessageId(mid: string) {
  return chatSummaryStore.chatSummaryMessageIds.get(mid);
}
export function pauseWrite() { holdWrite = true; }
export function finishWrite() { releaseWrite(); }
export function armRetry() {
  refreshRetryTimer = setTimeout(() => calls.retries++, 1);
}
export function setIncremental(value: boolean) { INCREMENTAL_REFRESH = value; }
export function clearForceFull() { forceFullRefresh = false; }
export function forceFull() { forceFullRefresh = true; }
export function currentRound() { return refreshInFlight; }
export function forceFullValue() { return forceFullRefresh; }
export function dirty(
  mid: string,
  reason: "message" | "unsend" = "message",
  pending = 0,
  local?: boolean,
) {
  dirtyMids.set(mid, { reason, pending, ...(local ? { local } : {}) });
}
export function dirtySize() { return dirtyMids.size; }
export function dirtySet() { return [...dirtyMids.keys()]; }
export function dirtyEntry(mid: string) {
  return dirtyMids.get(mid);
}
export function retryArmed() {
  return refreshRetryTimer !== null;
}
export function seedSummaryId(mid: string, id: string) {
  chatSummaryStore.chatSummaryMessageIds.set(mid, id);
}
export function seedRecent(mid: string, message: unknown) {
  recentResults.set(mid, message);
}
export function failRecent(mid: string) {
  recentResults.set(mid, new Error("no box"));
}
export function failDecrypt(id: string, error = "decrypt boom") { decryptFailures.set(id, error); }
export function recentCallsList() { return [...recentCalls]; }
export function seedChats(rows: PluginChat[]) { chats = rows; }
export function setSelf(mid: string) { selfMid = mid; }
export function seedListHealth() {
  chatListHealth = { complete: true, loaded: 7 };
}
export function summaryOf(mid: string) {
  return chatSummaryStore.summaryCache.get(mid);
}
export { calls };
export function state() { return { chats, refreshing, chatsRevision, chatListHealth }; }
`;
  const file = await Deno.makeTempFile({ suffix: ".ts" });
  const push = withPush ? await pushHarness(src, pushSrc) : "";
  await Deno.writeTextFile(file, prelude + summaryBlock + block + push);
  try {
    return await import("file://" + file + `?v=${crypto.randomUUID()}`);
  } finally {
    await Deno.remove(file).catch(() => {});
  }
}

// Run the real publication, refreshChat and markChatRead against the same
// rows and dirty entries as the rounds. Only the transport and I/O are fake.
async function pushHarness(refresh: string, push: string) {
  return [
    push.slice(
      push.indexOf("async function prepareIncomingMessage("),
      push.indexOf("// enil:readop-begin"),
    ),
    refresh.slice(
      refresh.indexOf("export function setForceFullRefresh("),
      refresh.lastIndexOf("export {"),
    ),
    await sliceBlock("readrange"),
    await sliceBlock("markread"),
    `
const me = { mid: "me" };
const readRanges = new Map();
const unsentBeforePublication = new Map();
const localDeletes = {
  isMessageHidden: (_me: string, chat: string, id: string) =>
    hiddenChats.has(chat) || isLocallyDeletedMessage(chat, id),
  reviveChat: () => false,
};
export function hideLatest(
  prev?: { id: string; time: number; text: string; from: string },
) {
  hidden.add("c/10");
  chatSummaryStore.summaryCache.delete("c");
  if (prev) {
    chatSummaryStore.chatSummaryMessageIds.set("c", prev.id);
    seedChats([{
      ...row,
      lastTime: prev.time,
      lastText: prev.text,
      lastFrom: prev.from,
    }]);
  } else {
    chatSummaryStore.chatSummaryMessageIds.delete("c");
    seedChats([{ ...row, lastText: "", lastFrom: "" }]);
  }
}
export function markLatestHidden() {
  hidden.add("c/10");
}
export function hideChat(clearRow = true) {
  hiddenChats.add("c");
  if (clearRow) {
    chatSummaryStore.chatSummaryMessageIds.delete("c");
    chatSummaryStore.summaryCache.delete("c");
    seedChats([]);
  }
}
export const publishedEdits: string[] = [];
export const appendedMessages: Array<{ chat: string; id: string }> = [];
const sentRequests = { claim() {} };
const messageStore = {
  append(_myMid: string, chat: string, raws: Array<{ id?: unknown }>) {
    for (const raw of raws) {
      appendedMessages.push({ chat, id: String(raw.id ?? "") });
    }
  },
};
const reactionsByMessage = new Map();
function scheduleStateWrite() {}
function finishIncomingMessage() {}
function capUnsentBeforePublication() {}
function enqueueAutoDownloads() {}
function publishNotice() {}
function finalizeMessageState() {}
function hydrateLocalMediaState() {}
function chatMidOf() { return "c"; }
function pushedPreviewText(message) { return message.text; }
function toPluginMessage(tm) {
  if (tm.failure) throw tm.failure;
  return tm.raw;
}
export let scheduled = 0;
function scheduleRefresh() { scheduled++; }
function pushEvent(event) {
  if (event.kind === "edit") publishedEdits.push(event.message.id);
  if (event.message.text === "fail publication") throw new Error("publish");
}
clientA.base.getReqseq = async () => 1;
clientA.base.talk.sendChatChecked = async () => {};
export function read(id) { return markChatRead(clientA, 1, "c", id); }
export function requestRemote() { refreshChat("c"); }
export function answerWithEdit(hold = false) {
  const messageBoxes = [{id:"c",lastMessages:[{id:"10",createdTime:10,from:"me",text:"confirmed edit"}]}];
  if (hold) messageBoxes.push({id:"hold-name",lastMessages:[]});
  resolveBoxes({messageBoxes});
}
export function incoming(id, time, text, failure?, edit = false) {
  const prepared = prepareIncomingMessage({ raw: { id, time, text, from: "me" }, failure }, clientA, 1);
  return edit ? onEditedMessage(prepared, clientA, 1) : onIncomingMessage(id, prepared, clientA, 1);
}
setSelf("me");
clearForceFull();
const row = { mid: "c", name: "c", lastTime: 10, lastText: "edited", lastFrom: "我", unread: 0 };
seedChats([row]);
seedSummaryId("c", "10");
chatSummaryStore.summaryCache.set("c", { lastMessageId: "10", chat: row });
`,
  ].join("\n");
}

Deno.test("a failed edit during a full round cannot reinstall the old preview", async () => {
  const m = await loadModule(true);
  const round = m.start();
  m.answerWithEdit(true);
  await m.resolving.promise;
  await m.incoming("10", 10, "", new Error("conversion"), true);
  m.releaseName.resolve();
  await round;
  assertEquals(m.summaryOf("c"), undefined);
  assert(m.forceFullValue());
  const retry = m.start();
  m.answerWithEdit();
  assert(await retry);
  assertEquals(m.summaryOf("c").chat.lastText, "confirmed edit");
});

Deno.test("a failed edit also invalidates a pending incremental reply", async () => {
  const m = await loadModule(true);
  const recent = Promise.withResolvers<unknown[]>();
  m.requestRemote();
  m.seedRecent("c", recent.promise);
  const round = m.start();
  assertEquals(m.recentCallsList(), ["c"]);
  await m.incoming("10", 10, "", new Error("conversion"), true);
  recent.resolve([{ id: "10", createdTime: 10, from: "me", text: "stale" }]);
  await round;
  assertEquals(m.summaryOf("c"), undefined);
  assert(m.forceFullValue());
  const retry = m.start();
  m.answerWithEdit();
  assert(await retry);
  assertEquals(m.summaryOf("c").chat.lastText, "confirmed edit");
});

Deno.test("a successful edit is not overwritten or cached by an older pending incremental reply", async () => {
  const m = await loadModule(true);
  const recent = Promise.withResolvers<unknown[]>();
  m.requestRemote();
  m.seedRecent("c", recent.promise);
  const round = m.start();
  assertEquals(m.recentCallsList(), ["c"]);
  await m.incoming("10", 10, "fresh", undefined, true);
  recent.resolve([{ id: "10", createdTime: 10, from: "me", text: "stale" }]);
  assert(await round);
  assertEquals(m.state().chats[0].lastText, "fresh");
  assertEquals(m.summaryOf("c"), undefined);
  assertEquals(m.forceFullValue(), false);
  assertEquals(m.dirtySize(), 0);
  // A later full round misses the cache for the edited row and confirms it.
  m.forceFull();
  const full = m.start();
  m.answerWithEdit();
  assert(await full);
  assertEquals(m.state().chats[0].lastText, "confirmed edit");
  assertEquals(m.summaryOf("c").chat.lastText, "confirmed edit");
});

Deno.test("a successful edit during an incremental round preserves unread debt and lets newer messages win", async () => {
  // Same-message stale reply pays booked unread debt onto the edited row.
  const paid = await loadModule(true);
  const paidRecent = Promise.withResolvers<unknown[]>();
  paid.dirty("c", "message", 1);
  paid.seedRecent("c", paidRecent.promise);
  const paidRound = paid.start();
  await paid.incoming("10", 10, "fresh", undefined, true);
  paidRecent.resolve([{
    id: "10",
    createdTime: 10,
    from: "peer",
    text: "stale",
  }]);
  assert(await paidRound);
  assertEquals(paid.state().chats[0].lastText, "fresh");
  assertEquals(paid.state().chats[0].unread, 1);
  assertEquals(paid.summaryOf("c"), undefined);
  assertEquals(paid.forceFullValue(), false);
  assertEquals(paid.dirtySize(), 0);

  // Older lagging reply keeps both the edited preview and the unread debt.
  const lagging = await loadModule(true);
  const laggingRecent = Promise.withResolvers<unknown[]>();
  lagging.dirty("c", "message", 1);
  lagging.seedRecent("c", laggingRecent.promise);
  const laggingRound = lagging.start();
  await lagging.incoming("10", 10, "fresh", undefined, true);
  laggingRecent.resolve([{
    id: "9",
    createdTime: 9,
    from: "peer",
    text: "older",
  }]);
  assert(await laggingRound);
  assertEquals(lagging.state().chats[0].lastText, "fresh");
  assertEquals(lagging.state().chats[0].unread, 0);
  assertEquals(lagging.dirtyEntry("c"), { reason: "message", pending: 1 });
  assertEquals(lagging.summaryOf("c"), undefined);
  assertEquals(lagging.forceFullValue(), false);

  // Strictly newer message fetched during the edit still wins and caches.
  const newer = await loadModule(true);
  const newerRecent = Promise.withResolvers<unknown[]>();
  newer.requestRemote();
  newer.seedRecent("c", newerRecent.promise);
  const newerRound = newer.start();
  await newer.incoming("10", 10, "fresh", undefined, true);
  newerRecent.resolve([{
    id: "11",
    createdTime: 11,
    from: "me",
    text: "newer",
  }]);
  assert(await newerRound);
  assertEquals(newer.state().chats[0].lastText, "newer");
  assertEquals(newer.summaryOf("c").lastMessageId, "11");
  assertEquals(newer.summaryOf("c").chat.lastText, "newer");
  assertEquals(newer.forceFullValue(), false);

  // Timestamp-matched edit without a prior summary id is also protected.
  const byTime = await loadModule(true);
  byTime.seedSummaryId("c", "");
  const byTimeRecent = Promise.withResolvers<unknown[]>();
  byTime.requestRemote();
  byTime.seedRecent("c", byTimeRecent.promise);
  const byTimeRound = byTime.start();
  await byTime.incoming("10", 10, "fresh", undefined, true);
  byTimeRecent.resolve([{
    id: "10",
    createdTime: 10,
    from: "me",
    text: "stale",
  }]);
  assert(await byTimeRound);
  assertEquals(byTime.state().chats[0].lastText, "fresh");
  assertEquals(byTime.summaryOf("c"), undefined);
  assertEquals(byTime.summaryMessageId("c"), "10");
  assertEquals(byTime.forceFullValue(), false);
});

for (const full of [false, true]) {
  Deno.test(`deletion while resolving names invalidates a prepared preview (full=${full})`, async () => {
    const startDelayed = async () => {
      const m = await loadModule(true);
      if (!full) {
        m.requestRemote();
        m.seedRecent("c", [{
          id: "10",
          createdTime: 10,
          from: "hold-name",
          text: "stale",
        }]);
      }
      const round = m.start();
      if (full) m.answerWithEdit(true);
      await m.resolving.promise;
      return { m, round };
    };

    // hideLatest without a previous visible row clears preview, cache and ID.
    {
      const { m, round } = await startDelayed();
      m.hideLatest();
      m.releaseName.resolve();
      assert(await round);
      const chat = m.state().chats.find((row: { mid: string }) =>
        row.mid === "c"
      );
      assertEquals(chat.lastText, "");
      assertEquals(chat.lastFrom, "");
      assertEquals(m.summaryOf("c"), undefined);
      assertEquals(m.summaryMessageId("c"), undefined);
      if (!full) assertEquals(m.dirtySize(), 0);
    }

    // hideLatest with a previous visible row preserves its summary and time.
    {
      const { m, round } = await startDelayed();
      m.hideLatest({ id: "9", time: 9, text: "earlier", from: "Bob" });
      m.releaseName.resolve();
      assert(await round);
      const chat = m.state().chats.find((row: { mid: string }) =>
        row.mid === "c"
      );
      assertEquals(chat.lastText, "earlier");
      assertEquals(chat.lastFrom, "Bob");
      assertEquals(chat.lastTime, 9);
      assertEquals(chat.unread, 0);
      assertEquals(m.summaryMessageId("c"), "9");
      assertEquals(m.summaryOf("c"), undefined);
      if (!full) assertEquals(m.dirtySize(), 0);
    }

    // Mid-flight local delete before standing row updates never exposes deleted
    // content or retains a stale summary ID or cache entry.
    {
      const { m, round } = await startDelayed();
      m.markLatestHidden();
      m.releaseName.resolve();
      assert(await round);
      const chat = m.state().chats.find((row: { mid: string }) =>
        row.mid === "c"
      );
      assertEquals(chat.lastText, "");
      assertEquals(chat.lastFrom, "");
      assertEquals(m.summaryOf("c"), undefined);
      assertEquals(m.summaryMessageId("c"), undefined);
      if (!full) assertEquals(m.dirtySize(), 0);
    }

    // hideChat drops the row, cache and summary ID (both after and mid-delete).
    for (const clearRow of [true, false]) {
      const { m, round } = await startDelayed();
      m.hideChat(clearRow);
      m.releaseName.resolve();
      assert(await round);
      const chat = m.state().chats.find((row: { mid: string }) =>
        row.mid === "c"
      );
      assertEquals(chat, undefined);
      assertEquals(m.summaryOf("c"), undefined);
      assertEquals(m.summaryMessageId("c"), undefined);
      if (!full) assertEquals(m.dirtySize(), 0);
    }
  });
}

Deno.test("an edit overtaken by local deletion stays out of preview, cache and replay", async () => {
  const m = await loadModule(true);
  const recent = Promise.withResolvers<unknown[]>();
  m.requestRemote();
  m.seedRecent("c", recent.promise);
  const round = m.start();
  const edit = m.incoming("10", 10, "late edit", undefined, true);
  m.hideLatest();
  await edit;
  recent.resolve([{ id: "10", createdTime: 10, from: "me", text: "stale" }]);
  assert(await round);
  assertEquals(m.state().chats[0].lastText, "");
  assertEquals(m.summaryOf("c"), undefined);
  assertEquals(m.summaryMessageId("c"), undefined);
  assertEquals(m.publishedEdits, []);
  assertEquals(m.appendedMessages, []);
  assertEquals(m.dirtySize(), 0);

  // Also verify an edit arriving after deletion with a previous visible row
  // never calls messageStore.append and preserves the previous visible summary.
  const prev = await loadModule(true);
  const prevRecent = Promise.withResolvers<unknown[]>();
  prev.requestRemote();
  prev.seedRecent("c", prevRecent.promise);
  const prevRound = prev.start();
  prev.hideLatest({ id: "9", time: 9, text: "earlier", from: "Bob" });
  await prev.incoming("10", 10, "late edit", undefined, true);
  prevRecent.resolve([{
    id: "10",
    createdTime: 10,
    from: "me",
    text: "stale",
  }]);
  assert(await prevRound);
  assertEquals(prev.state().chats[0].lastText, "earlier");
  assertEquals(prev.state().chats[0].lastFrom, "Bob");
  assertEquals(prev.state().chats[0].lastTime, 9);
  assertEquals(prev.summaryMessageId("c"), "9");
  assertEquals(prev.summaryOf("c"), undefined);
  assertEquals(prev.publishedEdits, []);
  assertEquals(prev.appendedMessages, []);
  assertEquals(prev.dirtySize(), 0);
});

Deno.test("a stale equal-timestamp edit does not overwrite a newer known summary", async () => {
  const m = await loadModule(true);
  const rev = m.state().chatsRevision;
  await m.incoming("9", 10, "stale 9", undefined, true);
  assertEquals(m.state().chats[0].lastText, "edited");
  assertEquals(m.state().chatsRevision, rev);
  assertEquals(m.summaryMessageId("c"), "10");
  assertEquals(m.summaryOf("c").lastMessageId, "10");
  assertEquals(m.summaryOf("c").chat.lastText, "edited");
  assertEquals(m.forceFullValue(), false);
});

Deno.test("a stale equal-timestamp edit cannot overwrite ID 10 across an incremental round", async () => {
  // Known summary ID 10: a stale ID 9 edit neither overwrites the row nor
  // blocks the in-flight incremental reply for ID 10 from settling and caching.
  const known = await loadModule(true);
  const knownRecent = Promise.withResolvers<unknown[]>();
  known.requestRemote();
  known.seedRecent("c", knownRecent.promise);
  const knownRound = known.start();
  await known.incoming("9", 10, "stale 9", undefined, true);
  assertEquals(known.state().chats[0].lastText, "edited");
  knownRecent.resolve([{
    id: "10",
    createdTime: 10,
    from: "me",
    text: "confirmed 10",
  }]);
  assert(await knownRound);
  assertEquals(known.state().chats[0].lastText, "confirmed 10");
  assertEquals(known.summaryOf("c").lastMessageId, "10");
  assertEquals(known.summaryOf("c").chat.lastText, "confirmed 10");
  assertEquals(known.summaryMessageId("c"), "10");
  assertEquals(known.forceFullValue(), false);
  assertEquals(known.dirtySize(), 0);

  // A stale ID 9 edit after a live ID 10 edit also keeps ID 10's fresh preview
  // when a stale ID 10 incremental reply settles.
  const afterEdit = await loadModule(true);
  const afterEditRecent = Promise.withResolvers<unknown[]>();
  afterEdit.requestRemote();
  afterEdit.seedRecent("c", afterEditRecent.promise);
  const afterEditRound = afterEdit.start();
  await afterEdit.incoming("10", 10, "fresh 10", undefined, true);
  await afterEdit.incoming("9", 10, "stale 9", undefined, true);
  afterEditRecent.resolve([{
    id: "10",
    createdTime: 10,
    from: "me",
    text: "stale 10",
  }]);
  assert(await afterEditRound);
  assertEquals(afterEdit.state().chats[0].lastText, "fresh 10");
  assertEquals(afterEdit.summaryOf("c"), undefined);
  assertEquals(afterEdit.summaryMessageId("c"), "10");
  assertEquals(afterEdit.forceFullValue(), false);
  assertEquals(afterEdit.dirtySize(), 0);

  // Without a prior summary id, an equal-timestamp ID 9 edit is superseded by
  // ID 10 when the incremental round settles.
  const noId = await loadModule(true);
  noId.seedSummaryId("c", "");
  const noIdRecent = Promise.withResolvers<unknown[]>();
  noId.requestRemote();
  noId.seedRecent("c", noIdRecent.promise);
  const noIdRound = noId.start();
  await noId.incoming("9", 10, "stale 9", undefined, true);
  noIdRecent.resolve([{
    id: "10",
    createdTime: 10,
    from: "me",
    text: "latest 10",
  }]);
  assert(await noIdRound);
  assertEquals(noId.state().chats[0].lastText, "latest 10");
  assertEquals(noId.summaryOf("c").lastMessageId, "10");
  assertEquals(noId.summaryOf("c").chat.lastText, "latest 10");
  assertEquals(noId.summaryMessageId("c"), "10");
  assertEquals(noId.forceFullValue(), false);
  assertEquals(noId.dirtySize(), 0);
});

Deno.test("a stale own replay and its duplicate cannot cache the pre-edit preview", async () => {
  const m = await loadModule(true);
  await m.incoming("10", 10, "original");
  await m.incoming("10", 10, "original");
  assertEquals(m.summaryOf("c"), undefined);
  m.seedRecent("c", [{
    id: "10",
    createdTime: 10,
    from: "me",
    text: "edited",
  }]);
  assert(await m.start());
  assertEquals(m.recentCallsList(), ["c"]);
  assertEquals(m.summaryOf("c").chat.lastText, "edited");
});

Deno.test("refreshChat survives a delayed own repaint and duplicate", async () => {
  const m = await loadModule(true);
  m.requestRemote();
  await m.incoming("11", 11, "delayed");
  assertEquals(m.dirtyEntry("c"), { reason: "message", pending: 0 });
  await m.incoming("11", 11, "delayed");
  m.seedRecent("c", [{
    id: "12",
    createdTime: 12,
    from: "me",
    text: "newest",
  }]);
  assert(await m.start());
  assertEquals(m.recentCallsList(), ["c"]);
  assertEquals(m.state().chats[0].lastText, "newest");
});

Deno.test("safe own pushes stay local, an id-less repaint drops the old identity", async () => {
  const m = await loadModule(true);
  await m.incoming("10", 10, "edited");
  await m.incoming("11", 11, "next");
  assertEquals(m.scheduled, 0);
  assertEquals(m.summaryOf("c").lastMessageId, "11");
  await m.incoming("", 12, "no id");
  assertEquals(m.summaryMessageId("c"), undefined);
  assertEquals(m.summaryOf("c"), undefined);
  assertEquals(m.scheduled, 1);
});

Deno.test("push failures schedule recovery only for an unrestricted current session", async () => {
  const m = await loadModule(true);
  await m.incoming("10", 10, "edit", new Error("conversion"), true);
  assertEquals(m.summaryOf("c"), undefined);
  assert(m.forceFullValue());
  assertEquals(m.scheduled, 1);
  // A fresh cache lets the own push take the path with no normal refresh.
  const publication = await loadModule(true);
  await publication.incoming("11", 11, "fail publication");
  assertEquals(publication.scheduled, 1);
  assert(publication.forceFullValue());
  assertEquals(publication.summaryOf("c"), undefined);
  await m.incoming("12", 12, "", new Error("ABUSE_BLOCK"));
  assertEquals(m.calls.halts, 1);
  assertEquals(m.scheduled, 1);
  const retired = await loadModule(true);
  const work = retired.incoming("11", 11, "", new Error("conversion"));
  retired.logout();
  await work;
  assertEquals(retired.scheduled, 0);
});

Deno.test("markChatRead sees in-flight debt and publication cannot restore it", async () => {
  const m = await loadModule(true);
  m.dirty("c", "message", 1);
  const recent = Promise.withResolvers<unknown[]>();
  m.seedRecent("c", recent.promise);
  const round = m.start();
  assertEquals(m.recentCallsList(), ["c"]);
  assertEquals(await m.read("10"), true);
  recent.resolve([{ id: "10", createdTime: 10, from: "peer", text: "read" }]);
  assert(await round);
  assertEquals(m.state().chats[0].unread, 0);
  assertEquals(m.dirtySize(), 0);
});

Deno.test("a duplicate during a remote refresh cannot retire the next fetch", async () => {
  const m = await loadModule(true);
  m.requestRemote();
  const recent = Promise.withResolvers<unknown[]>();
  m.seedRecent("c", recent.promise);
  const round = m.start();
  await m.incoming("11", 11, "delayed");
  await m.incoming("11", 11, "delayed");
  recent.resolve([{ id: "10", createdTime: 10, from: "me", text: "old" }]);
  assert(await round);
  assertEquals(m.dirtyEntry("c"), { reason: "message", pending: 0 });
  m.seedRecent("c", [{
    id: "12",
    createdTime: 12,
    from: "me",
    text: "latest",
  }]);
  assert(await m.start());
  assertEquals(m.state().chats[0].lastText, "latest");
  assertEquals(m.recentCallsList(), ["c", "c"]);
});

for (const incremental of [false, true]) {
  Deno.test(`manual lift starts a fresh round before a retired ${incremental ? "incremental" : "full"} round settles`, async () => {
    const m = await loadModule(false, true);
    if (incremental) {
      m.clearForceFull();
      m.dirty("c1", "message");
    }
    const old = m.refresh();
    const finishOld = m.saveBoxesReply();
    assert(m.hasCurrentRound());
    m.haltAndLift();
    assert(!m.hasCurrentRound(), "manual sync must not await retired work");
    m.forceFull();
    const before = m.boxesCalled();
    const current = m.refresh(true);
    assertEquals(m.boxesCalled(), before + 1);
    const joined = m.refresh(true);
    assertEquals(m.boxesCalled(), before + 1);
    if (!incremental) finishOld();
    assertEquals(await old, false);
    assert(
      m.hasCurrentRound(),
      "retired cleanup must leave the new round intact",
    );
    m.succeed();
    assert(await current);
    assert(await joined);
    assertEquals(m.boxesCalled(), before + 2, "one queued refresh survives");
    const last = m.currentRound();
    m.succeed();
    assert(await last);
    assert(!m.hasCurrentRound());
  });
}

Deno.test("a manual lift cannot revive an old refresh or its timers", async () => {
  const m = await loadModule();
  const stale = m.start();
  m.armRetry();
  m.haltAndLift();
  assertEquals(m.retryArmed(), false);
  assertEquals(m.cancelledDebounce(), 1);
  m.succeedWithUnread();
  assertEquals(await stale, false);
  assertEquals(m.calls.writes, 0);
  assertEquals(m.calls.fullRounds, []);
  const fresh = m.start();
  m.succeedWithUnread();
  assert(await fresh);
  assertEquals(m.calls.fullRounds, [1]);
});

Deno.test("cancelled refresh ignores late network failures but honors a fresh refusal", async () => {
  for (const failure of ["network", "BANNED"]) {
    const m = await loadModule();
    const stale = m.start();
    m.haltAndLift();
    m.failWith(failure);
    assertEquals(await stale, false);
    assertEquals(m.retryArmed(), false);
    assertEquals(m.calls.failures, 0);
    assertEquals(m.restricted(), failure === "BANNED");
  }
});

Deno.test("late incremental failures cannot reinsert debt after logout or retry a restriction", async () => {
  const m = await loadModule(true);
  m.dirty("c", "message", 1);
  const recent = Promise.withResolvers<unknown[]>();
  m.seedRecent("c", recent.promise);
  const round = m.start();
  m.logout();
  recent.reject(new Error("network"));
  assertEquals(await round, false);
  assertEquals(m.dirtySize(), 0);
  const blocked = await loadModule(true);
  blocked.requestRemote();
  blocked.seedRecent("c", new Error("EXCESSIVE_ACCESS"));
  assertEquals(await blocked.start(), false);
  assert(blocked.restricted());
  assertEquals(blocked.retryArmed(), false);
  const decrypt = await loadModule(true);
  decrypt.requestRemote();
  decrypt.seedRecent("c", [{ id: "11", createdTime: 11, from: "me" }]);
  decrypt.failDecrypt("11", "BANNED");
  assertEquals(await decrypt.start(), false);
  assert(decrypt.restricted());
  assertEquals(decrypt.retryArmed(), false);
});

Deno.test("a restriction during full summary decryption halts the session", async () => {
  const m = await loadModule();
  m.failDecrypt("m2", "ABUSE_BLOCK");
  const round = m.start();
  m.succeedWithNewerMessage();
  assertEquals(await round, false);
  assertEquals(m.calls.halts, 1);
  assertEquals(m.calls.failures, 1);
  assertEquals(m.calls.oks, 0);
  assertEquals(m.retryArmed(), false);
});

Deno.test("a successful refresh that settles after logout cannot publish", async () => {
  const m = await loadModule();
  const round = m.start();
  m.logout();
  m.succeed();
  assertEquals(await round, false);
  assertEquals(m.calls, {
    writes: 0,
    failures: 0,
    oks: 0,
    retries: 0,
    names: 0,
    halts: 0,
    // Logout now retires the round before it can enter the decrypt pool.
    timings: ["chats.refresh"],
    fullRounds: [],
  });
  assertEquals(m.state(), {
    chats: [{ mid: "old" }],
    refreshing: false,
    chatsRevision: 0,
    chatListHealth: null,
  });
});

Deno.test("a failed refresh that settles after logout cannot restore health", async () => {
  const m = await loadModule();
  const round = m.start();
  m.logout();
  m.fail();
  assertEquals(await round, false);
  assertEquals(m.calls, {
    writes: 0,
    failures: 0,
    oks: 0,
    retries: 0,
    names: 0,
    halts: 0,
    // The boxes fetch itself failed: no decrypt pool ever started.
    timings: ["chats.refresh"],
    fullRounds: [],
  });
  assertEquals(m.state(), {
    chats: [{ mid: "old" }],
    refreshing: false,
    chatsRevision: 0,
    chatListHealth: null,
  });
});

Deno.test("a current refresh publishes revision and incomplete-list health", async () => {
  const m = await loadModule();
  const round = m.start();
  m.succeed(true);
  assertEquals(await round, true);
  assertEquals(m.calls, {
    writes: 1,
    failures: 0,
    oks: 1,
    retries: 0,
    names: 0,
    halts: 0,
    timings: ["chats.decrypt", "chats.refresh"],
    fullRounds: [1],
  });
  assertEquals(m.state(), {
    chats: [],
    refreshing: false,
    chatsRevision: 1,
    chatListHealth: { complete: false, loaded: 0 },
  });
});

Deno.test("a full round that changes nothing does not rewrite state.json", async () => {
  const m = await loadModule();
  const first = m.start();
  m.succeed();
  assertEquals(await first, true);
  assertEquals(m.calls.writes, 1);
  // Same boxes, same list health: the file already says all of it. The
  // round still counts as a success -- health and the dirty set settle.
  const second = m.start();
  m.succeed();
  assertEquals(await second, true);
  assertEquals(m.calls.writes, 1);
  assertEquals(m.calls.oks, 2);
  // Every published full round tells the warm-up hook its session.
  assertEquals(m.calls.fullRounds.length, 2);
  assertEquals(m.state().chatsRevision, 1);
  assertEquals(m.forceFullValue(), false);
});

Deno.test("a full round still writes what the list changed", async () => {
  const m = await loadModule();
  const first = m.start();
  m.succeed();
  assertEquals(await first, true);
  // The list health flips from complete to partial: a revision bump.
  const second = m.start();
  m.succeed(true);
  assertEquals(await second, true);
  assertEquals(m.calls.writes, 2);
  // A row patch the file never received is flushed by the next round even
  // though that round itself found nothing new.
  m.patchRowWithoutWrite();
  const third = m.start();
  m.succeed(true);
  assertEquals(await third, true);
  assertEquals(m.calls.writes, 3);
});

Deno.test("an incomplete refresh retains cursors for omitted chats", async () => {
  const m = await loadModule();
  m.seedBoxCursor("retained");
  const round = m.start();
  m.succeed(true);
  assertEquals(await round, true);
  assertEquals(m.hasBoxCursor("retained"), true);
});

Deno.test("a complete refresh removes cursors for omitted chats", async () => {
  const m = await loadModule();
  m.seedBoxCursor("gone");
  const round = m.start();
  m.succeed(false);
  assertEquals(await round, true);
  assertEquals(m.hasBoxCursor("gone"), false);
});

Deno.test("a push prevents an older refresh snapshot from replacing its summary", async () => {
  const m = await loadModule();
  const round = m.start();
  m.pushSummary();
  m.succeed();
  assertEquals(await round, true);
  assertEquals(m.state().chats, [
    { mid: "pushed", lastText: "new", lastTime: 10, lastFrom: "sender" },
  ]);
  assertEquals(m.calls.writes, 1);
  assertEquals(m.calls.retries, 0);
  assertEquals(m.hasPushedCursor(), true);
});

Deno.test("a pushed summary does not discard unrelated fetched unread counts", async () => {
  const m = await loadModule();
  const round = m.start();
  m.pushSummary();
  m.succeedWithUnread();
  assertEquals(await round, true);
  assertEquals(m.state().chats, [
    { mid: "pushed", lastText: "new", lastTime: 10, lastFrom: "sender" },
    {
      mid: "other",
      name: "other",
      unread: 7,
      lastText: "",
      lastTime: 0,
      lastFrom: "",
    },
  ]);
  assertEquals(m.calls.retries, 0);
});

Deno.test("an older pushed summary cannot replace a newer fetched message", async () => {
  const m = await loadModule();
  const round = m.start();
  m.pushSummary();
  m.succeedWithNewerMessage();
  assertEquals(await round, true);
  assertEquals(m.state().chats, [{
    mid: "pushed",
    name: "pushed",
    unread: 4,
    lastText: "latest",
    lastTime: 20,
    lastFrom: "newer",
  }]);
  assertEquals(m.summaryMessageId("pushed"), "m2");
});

Deno.test("an older equal-time recall cannot replace a newer fetched message", async () => {
  const m = await loadModule();
  const round = m.start();
  m.pushSummary("100");
  m.recallSummary("100");
  m.succeedWithEqualTimeMessage("200", "latest");
  assertEquals(await round, true);
  assertEquals(m.state().chats[0].lastText, "latest");
  assertEquals(m.summaryMessageId("pushed"), "200");
});

Deno.test("a same-message recall wins equal-time refresh reconciliation", async () => {
  const m = await loadModule();
  const round = m.start();
  m.pushSummary("200");
  m.recallSummary("200");
  m.succeedWithEqualTimeMessage("200", "已收回訊息");
  assertEquals(await round, true);
  assertEquals(m.state().chats[0].lastText, "已收回訊息");
  assertEquals(m.summaryMessageId("pushed"), "200");
});

Deno.test("metadata invalidated during refresh is not put back in cache", async () => {
  const m = await loadModule();
  const round = m.start();
  m.invalidateMetadata();
  m.succeedWithUnread();
  assertEquals(await round, true);
  assertEquals(m.cacheSize(), 0);
});

Deno.test("summary version eviction preserves updates needed by an active refresh", async () => {
  const source = await Deno.readTextFile(PUSH);
  const update = source.slice(
    source.indexOf("chatSummaryVersions.delete(chat)"),
    source.indexOf(
      "pushEvent({",
      source.indexOf("chatSummaryVersions.delete(chat)"),
    ),
  );
  // The cap moved with the state into chatsummary.ts, so its pin reads there;
  // the update ordering it protects is still daemon.ts's push path.
  const moduleSource = await Deno.readTextFile(CHATSUMMARY);
  const cap = moduleSource.slice(
    moduleSource.indexOf("function capChatSummaryVersions"),
    moduleSource.indexOf(
      "// The rounds read and rebind",
      moduleSource.indexOf("function capChatSummaryVersions"),
    ),
  );
  assertEquals(
    update.indexOf("delete(chat)") < update.indexOf("set(chat"),
    true,
  );
  assertEquals(cap.includes("version > activeSummaryWindow.epoch"), true);
  assertEquals(cap.includes("if (!removed) break"), true);
});

Deno.test("an old write cannot clear the new session's retry timer", async () => {
  const m = await loadModule();
  m.pauseWrite();
  const round = m.start();
  m.succeed();
  while (m.calls.writes === 0) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  m.logout();
  m.armRetry();
  m.finishWrite();
  assertEquals(await round, false);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assertEquals(m.calls.retries, 1);
});

// ---- incremental rounds ----

Deno.test("an incremental round rebuilds only the dirty chat's row", async () => {
  const m = await loadModule();
  const untouched = {
    mid: "still",
    name: "still",
    unread: 1,
    lastText: "old",
    lastTime: 5,
    lastFrom: "peer",
  };
  m.seedChats([
    {
      mid: "dirty",
      name: "dirty",
      unread: 2,
      lastText: "old",
      lastTime: 10,
      lastFrom: "peer",
    },
    untouched,
  ]);
  m.clearForceFull();
  m.seedRecent("dirty", [{
    id: "m2",
    createdTime: 20,
    from: "peer",
    text: "hello",
  }]);
  m.dirty("dirty");
  const round = m.start();
  assertEquals(await round, true);
  // Only the dirty chat went to the box API.
  assertEquals(m.recentCallsList(), ["dirty"]);
  // Its row was replaced in place and moved to the front by lastTime; the
  // other row is the same object the round started with.
  assertEquals(m.state().chats, [
    {
      mid: "dirty",
      name: "dirty",
      unread: 3,
      lastText: "hello",
      lastTime: 20,
      lastFrom: "peer",
    },
    untouched,
  ]);
  assert(m.state().chats[1] === untouched);
  // The rebuilt row entered the summary cache, so the next full round hits.
  assertEquals(m.summaryOf("dirty"), {
    lastMessageId: "m2",
    chat: {
      mid: "dirty",
      name: "dirty",
      unread: 3,
      lastText: "hello",
      lastTime: 20,
      lastFrom: "peer",
    },
  });
  assertEquals(m.summaryMessageId("dirty"), "m2");
  assertEquals(m.calls.writes, 1);
  assertEquals(m.state().chatsRevision, 1);
});

Deno.test("a dirty set larger than the cap falls back to a full round", async () => {
  const m = await loadModule();
  m.clearForceFull();
  for (let i = 0; i < 9; i++) m.dirty("chat" + i);
  const round = m.start();
  m.succeed();
  assertEquals(await round, true);
  // No per-chat requests: the round was a full sweep.
  assertEquals(m.recentCallsList(), []);
  // And publishing the full list retired the dirty set and the forced-full
  // flag with it.
  assertEquals(m.dirtySize(), 0);
  assertEquals(m.forceFullValue(), false);
});

Deno.test("a dirty set at the cap still goes incremental", async () => {
  const m = await loadModule();
  m.clearForceFull();
  for (let i = 0; i < 8; i++) {
    m.dirty("chat" + i);
    m.seedRecent("chat" + i, [{
      id: "m" + i,
      createdTime: 1,
      from: "peer",
      text: "t" + i,
    }]);
  }
  const round = m.start();
  assertEquals(await round, true);
  assertEquals(m.recentCallsList().length, 8);
});

Deno.test("an incremental round leaves box cursors and list health alone", async () => {
  const m = await loadModule();
  m.clearForceFull();
  m.seedListHealth();
  m.seedBoxCursor("dirty");
  m.dirty("dirty");
  m.seedRecent("dirty", [{
    id: "m2",
    createdTime: 20,
    from: "peer",
    text: "hello",
  }]);
  const round = m.start();
  assertEquals(await round, true);
  // Cursor GC and the completeness claim belong to full rounds only: this
  // round cannot know the chat did not just drop off the list's last page.
  assertEquals(m.hasBoxCursor("dirty"), true);
  assertEquals(m.state().chatListHealth, { complete: true, loaded: 7 });
});

Deno.test("an incremental round does not recount the message the row shows", async () => {
  const m = await loadModule();
  m.clearForceFull();
  // The row a push CREATED already counted this message (its literal 1), so
  // the dirty entry carries no debt; the fetched newest is the very message
  // the row shows, and adding one again would read 2 for a single unseen
  // message. The row a push merely updated is the other case -- see the
  // credit test below.
  m.seedChats([{
    mid: "dirty",
    name: "dirty",
    unread: 1,
    lastText: "hi",
    lastTime: 20,
    lastFrom: "peer",
  }]);
  m.seedRecent("dirty", [{
    id: "m2",
    createdTime: 20,
    from: "peer",
    text: "hi",
  }]);
  m.dirty("dirty");
  assertEquals(await m.start(), true);
  assertEquals(m.state().chats[0].unread, 1);
});

Deno.test("an incremental round credits the unread a push left uncounted on an existing row", async () => {
  const m = await loadModule();
  m.clearForceFull();
  // The push REPAINTED a row the list already had: lastTime moved onto the
  // pushed message while unread stayed at the pre-push 2, and the push booked
  // that one message as debt (pending 1). The fetched newest is the very
  // message the row shows -- strictly-newer is false, which is exactly why
  // the debt exists -- so the payoff is the only source of the +1.
  m.seedChats([{
    mid: "dirty",
    name: "dirty",
    unread: 2,
    lastText: "hi",
    lastTime: 20,
    lastFrom: "peer",
  }]);
  m.seedRecent("dirty", [{
    id: "m2",
    createdTime: 20,
    from: "peer",
    text: "hi",
  }]);
  m.dirty("dirty", "message", 1);
  assertEquals(await m.start(), true);
  assertEquals(m.state().chats[0].unread, 3);
  // Paid once: nothing is left owed on the entry, and the entry is gone with
  // the round that answered it.
  assertEquals(m.dirtySize(), 0);
});

Deno.test("two uncounted pushes on one row settle together", async () => {
  const m = await loadModule();
  m.clearForceFull();
  // Two pushes landed between full rounds; neither counted. The entry
  // accumulated one debt per pushed message, and one incremental round pays
  // both at once.
  m.seedChats([{
    mid: "dirty",
    name: "dirty",
    unread: 1,
    lastText: "hi",
    lastTime: 30,
    lastFrom: "peer",
  }]);
  m.seedRecent("dirty", [{
    id: "m3",
    createdTime: 30,
    from: "peer",
    text: "hi",
  }]);
  m.dirty("dirty", "message", 2);
  assertEquals(await m.start(), true);
  assertEquals(m.state().chats[0].unread, 3);
  assertEquals(m.dirtySize(), 0);
});

Deno.test("an incremental round still counts a fetched message strictly newer than the row", async () => {
  const m = await loadModule();
  m.clearForceFull();
  // No debt: the fetch answered a message the push path never showed (its
  // push simply has not landed yet). Strictly newer than the row's summary
  // is the one increment the round proves on its own.
  m.seedChats([{
    mid: "dirty",
    name: "dirty",
    unread: 2,
    lastText: "old",
    lastTime: 10,
    lastFrom: "peer",
  }]);
  m.seedRecent("dirty", [{
    id: "m2",
    createdTime: 20,
    from: "peer",
    text: "fresh",
  }]);
  m.dirty("dirty", "message", 0);
  assertEquals(await m.start(), true);
  assertEquals(m.state().chats[0].unread, 3);
});

Deno.test("a per-chat failure keeps its booked unread debt for the retry", async () => {
  const m = await loadModule();
  m.clearForceFull();
  m.failRecent("dirty");
  m.dirty("dirty", "message", 1);
  assertEquals(await m.start(), true);
  // The row was left as the push rendered it, so the debt was not paid; the
  // re-added entry must carry it into the round that eventually answers.
  assertEquals(m.forceFullValue(), true);
  assertEquals(m.dirtyEntry("dirty"), { reason: "message", pending: 1 });
  // The armed retry fires within the prelude's REFRESH_RETRY_MS; drain it so
  // no timer leaks past the test.
  await new Promise((resolve) => setTimeout(resolve, 5));
});

Deno.test("a row the round cannot install puts its unread debt back on the book", async () => {
  const m = await loadModule();
  m.clearForceFull();
  // Server lag: the box answers with the message before the push, while the
  // row already shows the pushed one. The guard keeps the newer shown row,
  // so the round installs nothing -- and the debt it was carrying must not
  // vanish with the dirty set it started from.
  const row = {
    mid: "dirty",
    name: "dirty",
    unread: 2,
    lastText: "new",
    lastTime: 20,
    lastFrom: "peer",
  };
  m.seedChats([row]);
  m.seedSummaryId("dirty", "m2");
  m.seedRecent("dirty", [{
    id: "m1",
    createdTime: 15,
    from: "peer",
    text: "older",
  }]);
  m.dirty("dirty", "message", 1);
  assertEquals(await m.start(), true);
  assert(m.state().chats[0] === row);
  assertEquals(m.dirtyEntry("dirty"), { reason: "message", pending: 1 });
});

Deno.test("an unsend on a chat with booked debt pays it without an API call", async () => {
  const m = await loadModule();
  m.clearForceFull();
  // A push repainted the row and booked one uncounted message; the recall
  // then drew the tombstone. The recall changes no unread -- the message is
  // still unread on the server -- so the debt stands, and this round must
  // pay it onto the standing row precisely because fetching here could
  // paint the recalled message back.
  const row = {
    mid: "dirty",
    name: "dirty",
    unread: 2,
    lastText: "已收回訊息",
    lastTime: 20,
    lastFrom: "peer",
  };
  m.seedChats([row]);
  m.dirty("dirty", "unsend", 1);
  assertEquals(await m.start(), true);
  assertEquals(m.recentCallsList(), []);
  assertEquals(m.state().chats[0].unread, 3);
  assertEquals(m.state().chats[0].lastText, "已收回訊息");
});

Deno.test("an incremental round leaves unread alone for our own message", async () => {
  const m = await loadModule();
  m.setSelf("me");
  m.clearForceFull();
  m.seedChats([{
    mid: "dirty",
    name: "dirty",
    unread: 0,
    lastText: "old",
    lastTime: 10,
    lastFrom: "我",
  }]);
  m.seedRecent("dirty", [{
    id: "m2",
    createdTime: 20,
    from: "me",
    text: "sent from the phone",
  }]);
  m.dirty("dirty");
  assertEquals(await m.start(), true);
  assertEquals(m.state().chats[0].unread, 0);
  assertEquals(m.state().chats[0].lastFrom, "我");
});

Deno.test("an unsend-dirtied chat is reconciled locally without an API call", async () => {
  const m = await loadModule();
  m.clearForceFull();
  // onTalkOp already painted the tombstone before the round ran.
  const row = {
    mid: "dirty",
    name: "dirty",
    unread: 0,
    lastText: "已收回訊息",
    lastTime: 20,
    lastFrom: "peer",
  };
  m.seedChats([row]);
  m.dirty("dirty", "unsend");
  assertEquals(await m.start(), true);
  assertEquals(m.recentCallsList(), []);
  assert(m.state().chats[0] === row);
  // Nothing changed, so nothing was published.
  assertEquals(m.calls.writes, 0);
  assertEquals(m.state().chatsRevision, 0);
});

Deno.test("a chat the box API refuses forces the next round full and stays dirty", async () => {
  const m = await loadModule();
  m.clearForceFull();
  m.failRecent("dirty");
  m.dirty("dirty");
  assertEquals(await m.start(), true);
  assertEquals(m.forceFullValue(), true);
  assertEquals(m.dirtySet(), ["dirty"]);
  // The armed retry fires within the prelude's REFRESH_RETRY_MS; drain it so
  // no timer leaks past the test.
  await new Promise((resolve) => setTimeout(resolve, 5));
});

Deno.test("a per-chat failure arms the retry chain without failing the round", async () => {
  const m = await loadModule();
  m.clearForceFull();
  m.failRecent("dirty");
  m.dirty("dirty");
  assertEquals(await m.start(), true);
  // The round answers true -- the list did get fresher and the panel has
  // nothing to be alarmed about -- but it must not report a clean refresh,
  // and the repair may not wait for the five-minute backstop or the next
  // push: the same timer a whole-round failure arms is armed here.
  assertEquals(m.calls.oks, 0);
  assertEquals(m.calls.failures, 0);
  assertEquals(m.retryArmed(), true);
  assertEquals(m.forceFullValue(), true);
  // The timer runs the repair itself, and forceFullRefresh makes that repair
  // answer the whole list.
  await new Promise((resolve) => setTimeout(resolve, 5));
  assertEquals(m.calls.retries, 1);
});

Deno.test("a clean incremental round leaves the retry chain alone", async () => {
  const m = await loadModule();
  m.clearForceFull();
  m.seedChats([{
    mid: "dirty",
    name: "dirty",
    unread: 0,
    lastText: "old",
    lastTime: 10,
    lastFrom: "peer",
  }]);
  m.seedRecent("dirty", [{
    id: "m2",
    createdTime: 20,
    from: "peer",
    text: "hello",
  }]);
  m.dirty("dirty");
  assertEquals(await m.start(), true);
  // A round with nothing to retry reports success to the health tracker and
  // never touches the timer.
  assertEquals(m.calls.oks, 1);
  assertEquals(m.calls.failures, 0);
  assertEquals(m.retryArmed(), false);
  assertEquals(m.calls.retries, 0);
});

Deno.test("a decrypt failure keeps the shown row and forces a full round", async () => {
  const m = await loadModule();
  m.clearForceFull();
  const row = {
    mid: "dirty",
    name: "dirty",
    unread: 2,
    lastText: "pushed",
    lastTime: 20,
    lastFrom: "peer",
  };
  m.seedChats([row]);
  m.seedRecent("dirty", [{
    id: "m2",
    createdTime: 30,
    from: "peer",
    text: "secret",
  }]);
  m.failDecrypt("m2");
  m.dirty("dirty");
  assertEquals(await m.start(), true);
  // The pushed row stands; a fallback-text row was not published over it and
  // nothing entered the summary cache.
  assert(m.state().chats[0] === row);
  assertEquals(m.summaryOf("dirty"), undefined);
  assertEquals(m.forceFullValue(), true);
  // The armed retry fires within the prelude's REFRESH_RETRY_MS; drain it so
  // no timer leaks past the test.
  await new Promise((resolve) => setTimeout(resolve, 5));
});

Deno.test("logout clears the dirty set and forces the next round full", async () => {
  const m = await loadModule();
  m.clearForceFull();
  m.dirty("c1");
  m.logout();
  assertEquals(m.dirtySize(), 0);
  assertEquals(m.forceFullValue(), true);
});

Deno.test("the real logout clears incremental state with the rest of the session", async () => {
  const source = await Deno.readTextFile(LOGIN);
  const start = source.indexOf("  setMe({});");
  const end = source.indexOf("releaseStateWrites();", start);
  const cleanup = source.slice(start, end);
  assertEquals(cleanup.includes("dirtyMids.clear();"), true);
  // The full-round switch is flipped through the refresh module's accessor.
  assertEquals(cleanup.includes("setForceFullRefresh(true);"), true);
});

Deno.test("the real push path books the uncounted debt on the dirty entry", async () => {
  const source = await Deno.readTextFile(PUSH);
  const start = source.indexOf("async function onIncomingMessage(");
  const end = source.indexOf("// enil:readop-begin", start);
  const push = source.slice(start, end);
  // The booking rides on the row-update branch: a push that repaints an
  // existing row owes one unread, and only when the message is not our own.
  // The dirty set must be written after that branch, carrying the debt.
  assertEquals(push.includes("repaintedRow = true;"), true);
  const booking = push.indexOf(
    "const priorDebt = dirtyMids.get(chat)?.pending ?? 0;",
  );
  const painted = push.indexOf("repaintedRow = true;");
  const set = push.indexOf("dirtyMids.set(chat, {", booking);
  assert(booking > 0 && painted > 0 && set > booking);
  assertEquals(push.slice(booking, set).includes("owesOne"), true);
});

Deno.test("the incremental switch off sends every round to the full sweep", async () => {
  const m = await loadModule();
  m.setIncremental(false);
  m.clearForceFull();
  m.seedRecent("c1", [{
    id: "m1",
    createdTime: 1,
    from: "peer",
    text: "t",
  }]);
  m.dirty("c1");
  const round = m.start();
  m.succeed();
  assertEquals(await round, true);
  assertEquals(m.recentCallsList(), []);
  assertEquals(m.dirtySize(), 0);
});

Deno.test("the incremental switch reads ENIL_INCREMENTAL", async () => {
  // The constant itself lives beside the other ENIL_* knobs in config.ts;
  // verify both its parsing behavior and its consultation order in refresh.ts.
  assertEquals(
    loadDaemonConfig({ get: () => undefined }).INCREMENTAL_REFRESH,
    true,
  );
  assertEquals(
    loadDaemonConfig({ get: (k) => k === "ENIL_INCREMENTAL" ? "0" : undefined })
      .INCREMENTAL_REFRESH,
    false,
  );
  // The kill switch is consulted before the dirty set is, so ENIL_INCREMENTAL=0
  // alone is enough to keep every round full.
  const refresh = await Deno.readTextFile(
    new URL("./modules/refresh.ts", import.meta.url),
  );
  const due = refresh.indexOf("function incrementalRefreshDue(");
  const gate = refresh.indexOf("if (!INCREMENTAL_REFRESH)", due);
  const empty = refresh.indexOf("dirtyMids.size === 0", due);
  assert(gate > 0 && empty > gate);
});

// ---- the read branch books its own unread correction ----

const READ_ME = "u" + "0".repeat(31) + "1";
const READ_PEER = "u" + "0".repeat(31) + "2";

/**
 * The read branch of onTalkOp, hand-sliced out of the daemon and wrapped in a
 * function the test can call. It lives between the enil: marker blocks -- it
 * is one branch of a larger function -- but its wiring is what the incremental
 * round stands on: which reads force the next round full, and which ones the
 * panel hears about. applyReadOp and asMessageId come from the real readop and
 * readrange blocks, so the self-read withholding is the daemon's own decision
 * rather than a stub's.
 */
async function loadReadBranch() {
  // onTalkOp moved into modules/push.ts.
  const src = await Deno.readTextFile(
    new URL("./modules/push.ts", import.meta.url),
  );
  const start = src.indexOf(`    if (ev.kind === "read") {`);
  const end = src.indexOf(`if (ev.kind === "reaction") {`, start);
  if (start < 0 || end <= start) throw new Error("read branch missing");
  const branch = src.slice(start, end).trimEnd();
  const prelude = `
type Json = Record<string, unknown>;
interface PluginEvent {
  kind: "read";
  chat: string;
  by?: string;
  upTo?: string;
}
interface ReadEvent extends PluginEvent {
  messageId: string;
}
const me: Json = { mid: "${READ_ME}" };
const readRanges = new Map<string, Map<string, bigint>>();
const readIndex = new Map<string, bigint[]>();
// The state the branch owns, spied the way the panel would feel it.
let forceFullRefresh = false;
function setForceFullRefresh(value: boolean) {
  forceFullRefresh = value;
}
let scheduled = 0;
function scheduleRefresh(): void {
  scheduled++;
}
const pushed: PluginEvent[] = [];
function pushEvent(ev: PluginEvent): void {
  pushed.push(ev);
}
const cleared: Json[] = [];
function publishNotice(notice: Json): void {
  cleared.push(notice);
}
`;
  const [readrange, readop] = await Promise.all([
    sliceBlock("readrange"),
    sliceBlock("readop"),
  ]);
  const file = await Deno.makeTempFile({ suffix: ".ts" });
  await Deno.writeTextFile(
    file,
    prelude + readrange + readop +
      `export function onReadBranch(ev: ReadEvent): void {
` + branch + `
}
export function forceFullValue() {
  return forceFullRefresh;
}
export function scheduledCount() {
  return scheduled;
}
export function pushedList() {
  return pushed;
}
export function clearedList() {
  return cleared;
}
export function seedOwnCursor(chat: string, upTo: bigint) {
  let ranges = readRanges.get(chat);
  if (!ranges) readRanges.set(chat, ranges = new Map());
  ranges.set(String(me.mid), upTo);
}
export function ownCursor(chat: string) {
  return readRanges.get(chat)?.get(String(me.mid));
}
export function resetSpies() {
  forceFullRefresh = false;
  scheduled = 0;
  cleared.length = 0;
}
`,
  );
  try {
    return await import("file://" + file + `?v=${crypto.randomUUID()}`);
  } finally {
    await Deno.remove(file).catch(() => {});
  }
}

Deno.test("our own read op from another device forces a full round and schedules it", async () => {
  const m = await loadReadBranch();
  // op 40 arrives decoded as by=ourselves. The unread the list shows is the
  // last full round's server count, and the phone just moved that count with
  // no per-box source able to say by how much -- so the branch must book a
  // full round and set the debouncer moving. Without it the next dirty push
  // pays its pending onto the stale number (5 shown, phone reads, server 0,
  // +1 arrives, shows 6 instead of 1).
  m.onReadBranch({
    kind: "read",
    chat: READ_PEER,
    messageId: "18000000000006",
    by: READ_ME,
  });
  assertEquals(m.forceFullValue(), true);
  assertEquals(m.scheduledCount(), 1);
  // And the withholding stands: our own read is still not an event.
  assertEquals(m.pushedList(), []);
});

Deno.test("an own read that advances a known cursor still forces a full round", async () => {
  const m = await loadReadBranch();
  m.seedOwnCursor(READ_PEER, 18000000000005n);
  m.onReadBranch({
    kind: "read",
    chat: READ_PEER,
    messageId: "18000000000006",
    by: READ_ME,
  });
  assertEquals(m.forceFullValue(), true);
  assertEquals(m.scheduledCount(), 1);
  assertEquals(m.ownCursor(READ_PEER), 18000000000006n);
});

Deno.test("the echo of our own markRead does not book a second full round", async () => {
  const m = await loadReadBranch();
  // markChatRead recorded the cursor it sent and already scheduled the round
  // that settles unread; the op 40 LINE echoes back for that very check must
  // not force one more.
  m.seedOwnCursor(READ_PEER, 18000000000006n);
  m.onReadBranch({
    kind: "read",
    chat: READ_PEER,
    messageId: "18000000000006",
    by: READ_ME,
  });
  assertEquals(m.forceFullValue(), false);
  assertEquals(m.scheduledCount(), 0);
  assertEquals(m.pushedList(), []);
});

Deno.test("a duplicate or replayed own read op books nothing", async () => {
  const m = await loadReadBranch();
  const op = {
    kind: "read" as const,
    chat: READ_PEER,
    messageId: "18000000000008",
    by: READ_ME,
  };
  m.onReadBranch(op);
  assertEquals(m.scheduledCount(), 1);
  m.resetSpies();
  // The same op again (a reconnect replaying the backlog), then an older one.
  m.onReadBranch(op);
  m.onReadBranch({ ...op, messageId: "18000000000007" });
  assertEquals(m.forceFullValue(), false);
  assertEquals(m.scheduledCount(), 0);
  assertEquals(m.ownCursor(READ_PEER), 18000000000008n);
});

Deno.test("a peer's read op leaves the next round incremental", async () => {
  const m = await loadReadBranch();
  // op 55 says the peer read ours; our own unread did not move, so no full
  // round is owed and none is booked.
  m.onReadBranch({
    kind: "read",
    chat: READ_PEER,
    messageId: "18000000000007",
    by: READ_PEER,
  });
  assertEquals(m.forceFullValue(), false);
  assertEquals(m.scheduledCount(), 0);
  // The announcement the branch exists for is untouched.
  assertEquals(m.pushedList(), [{
    kind: "read",
    chat: READ_PEER,
    by: READ_PEER,
    upTo: "18000000000007",
  }]);
});

Deno.test("a refused account halts the round: no retry, and the next round sends nothing", async () => {
  for (const code of ["ABUSE_BLOCK", "BANNED", "EXCESSIVE_ACCESS"]) {
    const m = await loadModule();
    const round = m.start();
    m.failWith(
      `Request internal failed, getMessageBoxes(/S4) -> {"code":"${code}"}`,
    );
    assertEquals(await round, false, code);
    assertEquals(m.calls.halts, 1, code);
    assertEquals(m.calls.failures, 1, code);
    assertEquals(m.retryArmed(), false, code);
    // The poll, the debouncer and the refreshAgain chain all land here: a
    // halted account answers them with no request on the wire.
    assertEquals(await m.start(), false, code);
    assertEquals(m.boxesCalled(), 1, code);
  }
});

Deno.test("a maintenance window halts nothing: the next poll runs a round", async () => {
  const m = await loadModule();
  const round = m.start();
  m.failWith(
    'Request internal failed, getMessageBoxes(/S4) -> {"code":"MAINTENANCE_ERROR"}',
  );
  assertEquals(await round, false);
  assertEquals(m.calls.halts, 0);
  assertEquals(m.restricted(), false);
  const next = m.start();
  m.succeed();
  assertEquals(await next, true);
  assertEquals(m.boxesCalled(), 2);
});

Deno.test("a picture that settles while the round runs is published with it", async () => {
  const m = await loadModule();
  m.avatarSettlesDuringRound("other");
  const round = m.start();
  m.succeedWithUnread();
  assertEquals(await round, true);
  // settleAvatar patched the list this round replaced; the round must not
  // drop it until the next full round, five minutes later.
  assertEquals(
    m.state().chats.find((c: { mid: string }) => c.mid === "other")?.avatarPath,
    "/avatars/other",
  );
});

Deno.test("a read on another device clears the phone; its echo and a peer's do not", async () => {
  const m = await loadReadBranch();
  const read = (messageId: string, by = READ_ME) =>
    m.onReadBranch({ kind: "read", chat: READ_PEER, messageId, by });
  read("18000000000006");
  assertEquals(m.clearedList(), [
    { kind: "clear", chat: READ_PEER, upTo: "18000000000006" },
  ]);
  m.resetSpies();
  // markChatRead already cleared it and moved the cursor; LINE echoes it.
  m.seedOwnCursor(READ_PEER, 18000000000009n);
  read("18000000000009");
  read("18000000000007");
  read("18000000000012", "u" + "f".repeat(32));
  assertEquals(m.clearedList(), []);
});

Deno.test("locally settled push entries skip getRecentMessagesV2 when pending is 0", async () => {
  const m = await loadModule();
  m.clearForceFull();
  const row = {
    mid: "local-chat",
    name: "Local Chat",
    unread: 0,
    lastText: "from me",
    lastTime: 50,
    lastFrom: "我",
  };
  m.seedChats([row]);
  m.seedSummaryId("local-chat", "m50");
  m.dirty("local-chat", "message", 0, true);
  assertEquals(await m.start(), true);
  assertEquals(m.recentCallsList(), []);
  assertEquals(m.summaryOf("local-chat"), { lastMessageId: "m50", chat: row });

  // Non-zero pending debt still reconciles against getRecentMessagesV2.
  m.seedRecent("local-chat", [{
    id: "m51",
    createdTime: 60,
    from: "peer",
    text: "next",
  }]);
  m.dirty("local-chat", "message", 1, true);
  assertEquals(await m.start(), true);
  assertEquals(m.recentCallsList(), ["local-chat"]);
});

Deno.test("isHealthyBackstopSkipped relaxes floor polling to 30m only when push and refresh are healthy", () => {
  const now = 10_000_000;
  const base = {
    hasClient: true,
    forceFull: false,
    dirtyCount: 0,
    pushState: "up",
    refreshFailures: 0,
    lastFullRefreshAt: now - (HEALTHY_BACKSTOP_POLL_MS - 1_000),
    now,
  };
  assertEquals(isHealthyBackstopSkipped(base), true);
  assertEquals(
    isHealthyBackstopSkipped({
      ...base,
      lastFullRefreshAt: now - HEALTHY_BACKSTOP_POLL_MS,
    }),
    false,
  );
  assertEquals(isHealthyBackstopSkipped({ ...base, pushState: "down" }), false);
  assertEquals(
    isHealthyBackstopSkipped({ ...base, refreshFailures: 1 }),
    false,
  );
  assertEquals(
    isHealthyBackstopSkipped({ ...base, refreshFailures: null }),
    false,
  );
  assertEquals(isHealthyBackstopSkipped({ ...base, forceFull: true }), false);
  assertEquals(isHealthyBackstopSkipped({ ...base, dirtyCount: 1 }), false);
  assertEquals(
    isHealthyBackstopSkipped({ ...base, lastFullRefreshAt: 0 }),
    false,
  );
  assertEquals(
    isHealthyBackstopSkipped({ ...base, lastFullRefreshAt: now + 5_000 }),
    false,
  );
});
