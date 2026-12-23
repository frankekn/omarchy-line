/**
 * Opening a chat from the local store: the page goes out before the read
 * range lands, so the background half owns 已讀.
 *
 *   deno test -A historyopen_test.ts
 *
 * `history` used to await getMessageReadRange before it even looked at the
 * store, so every open paid a LINE round trip the store already made
 * unnecessary. Now the range is started, not awaited. These tests pin what
 * that moved into the background: a late range can never pull a cursor back,
 * the served page still gets its 已讀 when the re-fetch fails, two background
 * paths publish one event between them, and nothing reaches the event stream
 * after a logout. The blocks are the daemon's own, sliced verbatim.
 */
import { assertEquals } from "@std/assert";
import { loadBlocks } from "./slice_helper.ts";

const ME = "u" + "0".repeat(31) + "1";
const PEER = "u" + "0".repeat(31) + "2";
const CHAT = "c" + "0".repeat(31) + "9";

interface Msg {
  id: string;
  text: string;
  readBy?: { count: number; all: boolean };
}
interface Module {
  revalidateHistory(
    chat: string,
    count: number,
    owner: unknown,
    generation: number,
    served: Msg[] | null,
    servedRaws?: unknown[],
    readRangeLoad?: Promise<void> | null,
  ): Promise<void>;
  loadReadRange(
    chat: string,
    owner: unknown,
    generation: number,
  ): Promise<void>;
  owner: unknown;
  events: Array<{ kind: string; chat: string; messages: Msg[] }>;
  errors: string[];
  readRanges: Map<string, Map<string, bigint>>;
  setRange(entries: Record<string, bigint>): void;
  setPage(ids: string[]): void;
  failFetch(): void;
  setCursor(): void;
  retireOnConvert(): void;
  store(rows: Array<{ id: string; text?: string }>): void;
  setEdit(id: string, text: string): void;
}

const PROTOCOL = new URL("./modules/protocol.ts", import.meta.url).href;
const PRELUDE = `
import { historyDelta } from "${PROTOCOL}";
type Json = Record<string, unknown>;
interface PluginReadBy { count: number; all: boolean; }
interface PluginMessage { id: string; text: string; readBy?: PluginReadBy; unsent?: boolean; edited?: boolean; reactions?: unknown[] }
type Client = typeof owner;
export const events: Array<{ kind: string; chat: string; messages: PluginMessage[] }> = [];
export const readRanges = new Map<string, Map<string, bigint>>();
const readIndex = new Map<string, unknown>();
let restriction = false;
function classifyLoginError(e: unknown) { return String(e).includes("BANNED") ? "restricted" : "other"; }
function haltForRestriction() { restriction = true; }
let range: Record<string, bigint> = {};
let page: string[] = [];
let edits: Record<string, string> = {};
export function setEdit(id: string, text: string) { edits[id] = text; }
let fetchFails = false;
let retire = false;
let current = 1;
const cursors = new Map<string, { chat: string; messageId: string; deliveredTime: number }>();
export function setRange(entries: Record<string, bigint>) { range = entries; }
export function setPage(ids: string[]) { page = ids; }
export function failFetch() { fetchFails = true; }
export function setCursor() {
  cursors.set("box:${CHAT}", { chat: "${CHAT}", messageId: "x", deliveredTime: 0 });
}
export function retireOnConvert() { retire = true; }
export const owner = {
  base: {
    talk: {
      getMessageReadRange: async () => [{ chatId: "${CHAT}", ranges: range }],
      getPreviousMessagesV2WithRequest: async () => {
        if (fetchFails) throw new Error("timeout");
        // Newest-first, like LINE.
        return page.map((id) => ({ id, text: edits[id] ?? id })).reverse();
      },
    },
  },
};
function sessionIsCurrent(c: unknown, generation: number) {
  return c === owner && generation === current;
}
function readRangeToMap(entry: { ranges: Record<string, bigint> }) {
  return new Map(Object.entries(entry.ranges));
}
const me: Json = { mid: "${ME}" };
const stored = new Map<string, { id: string; text?: string }>();
const messageStore = {
  // The real store's contract: the held record per row, in order.
  append(_me: string, _chat: string, rows: Array<{ id: string; text?: string }>) {
    for (const r of rows) stored.set(r.id, r);
    return rows.map((r) => stored.get(r.id)!);
  },
  async tail(_me: string, _chat: string, n: number) {
    const rows = [...stored.values()].sort((a, b) => Number(a.id) - Number(b.id));
    return rows.slice(-n);
  },
};
export function store(rows: Array<{ id: string; text?: string }>) {
  messageStore.append("", "", rows);
}
function rememberPaginationCursor() {}
// 已讀 N: how many members' cursors are at or past the message.
async function convertHistoryPage(raws: unknown[], chat: string): Promise<PluginMessage[] | null> {
  const ranges = readRanges.get(chat) ?? new Map<string, bigint>();
  const out = (raws as Array<{ id: string }>).map((r) => {
    const count = [...ranges.entries()].filter(([mid, id]) => mid !== "${ME}" && id >= BigInt(r.id)).length;
    const text = (r as { text?: string }).text ?? r.id;
    return count ? { id: r.id, text, readBy: { count, all: false } } : { id: r.id, text };
  });
  await Promise.resolve();
  if (retire) current++;
  return out;
}
function pushEvent(ev: { kind: string; chat: string; messages: PluginMessage[] }) { events.push(ev); }
// Recorded, not dropped: a success path that throws inside the outer catch
// would otherwise pass every assertion that only checks for silence.
export const errors: string[] = [];
const console = { error(...args: unknown[]) { errors.push(args.map(String).join(" ")); } };
function errorLine(e: unknown) { return String(e); }
export { loadReadRange, revalidateHistory };
`;

async function load(): Promise<Module> {
  return await loadBlocks<Module>(["rangeload", "revalidate"], PRELUDE);
}

const raws = (ids: string[]) => ids.map((id) => ({ id }));
const plain = (ids: string[]): Msg[] => ids.map((id) => ({ id, text: id }));

Deno.test("a range that lands late never pulls a cursor back", async () => {
  const m = await load();
  m.readRanges.set(CHAT, new Map([[ME, 120n], [PEER, 90n]]));
  m.setRange({ [ME]: 100n, [PEER]: 110n });
  await m.loadReadRange(CHAT, m.owner, 1);
  assertEquals(m.readRanges.get(CHAT)?.get(ME), 120n);
  assertEquals(m.readRanges.get(CHAT)?.get(PEER), 110n);
});

Deno.test("a failed re-fetch still publishes the 已讀 the range brought", async () => {
  const m = await load();
  m.setCursor();
  m.failFetch();
  m.setRange({ [PEER]: 2n });
  const load1 = m.loadReadRange(CHAT, m.owner, 1);
  await m.revalidateHistory(
    CHAT,
    60,
    m.owner,
    1,
    plain(["1", "2"]),
    raws(["1", "2"]),
    load1,
  );
  assertEquals(m.events.length, 1);
  assertEquals(m.events[0].messages.map((x) => x.readBy?.count ?? 0), [1, 1]);
});

Deno.test("an unchanged page publishes nothing", async () => {
  const m = await load();
  m.setCursor();
  m.setPage(["1", "2"]);
  const load1 = m.loadReadRange(CHAT, m.owner, 1);
  await m.revalidateHistory(
    CHAT,
    60,
    m.owner,
    1,
    plain(["1", "2"]),
    raws(["1", "2"]),
    load1,
  );
  assertEquals(m.events.length, 0);
  assertEquals(m.errors, []);
});

Deno.test("two background paths for one chat publish the same page once", async () => {
  const m = await load();
  m.setCursor();
  m.setPage(["1", "2"]);
  m.setRange({ [PEER]: 2n });
  const first = m.revalidateHistory(
    CHAT,
    60,
    m.owner,
    1,
    plain(["1", "2"]),
    raws(["1", "2"]),
    m.loadReadRange(CHAT, m.owner, 1),
  );
  const second = m.revalidateHistory(
    CHAT,
    60,
    m.owner,
    1,
    plain(["1", "2"]),
    raws(["1", "2"]),
    m.loadReadRange(CHAT, m.owner, 1),
  );
  await Promise.all([first, second]);
  assertEquals(m.events.length, 1);
  assertEquals(m.errors, []);
});

Deno.test("a conversion that straddles a logout publishes nothing", async () => {
  const m = await load();
  m.setRange({ [PEER]: 2n });
  m.retireOnConvert();
  // No box cursor: the republish path.
  const load1 = m.loadReadRange(CHAT, m.owner, 1);
  await m.revalidateHistory(
    CHAT,
    60,
    m.owner,
    1,
    plain(["1", "2"]),
    raws(["1", "2"]),
    load1,
  );
  assertEquals(m.events.length, 0);
});

Deno.test("a slower open's republish neither repeats nor rolls back a newer page", async () => {
  const m = await load();
  m.setCursor();
  m.store(raws(["1", "2"]));
  m.setPage(["1", "2"]);
  m.setEdit("2", "edited");
  m.setRange({ [PEER]: 2n });
  let release = () => {};
  const slowRange = new Promise<void>((r) => release = r)
    .then(() => m.loadReadRange(CHAT, m.owner, 1));
  // Open 1 owns the re-fetch; open 2 is served next and waits on its range.
  const first = m.revalidateHistory(
    CHAT,
    60,
    m.owner,
    1,
    plain(["1", "2"]),
    raws(["1", "2"]),
    m.loadReadRange(CHAT, m.owner, 1),
  );
  const second = m.revalidateHistory(
    CHAT,
    60,
    m.owner,
    1,
    plain(["1", "2"]),
    raws(["1", "2"]),
    slowRange,
  );
  await first;
  release();
  await second;
  assertEquals(m.events.length, 1);
  assertEquals(m.events[0].messages[1].text, "edited");
  assertEquals(m.errors, []);
});

Deno.test("a chat with no cursor and no stored rows asks LINE once, and only when a person is opened", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-history-empty-" });
  const daemonDir = new URL(".", import.meta.url).pathname;
  const peerEmpty = "u" + "0".repeat(31) + "7";
  const peerStored = "u" + "0".repeat(31) + "8";
  const peerOutside = "u" + "0".repeat(31) + "9";
  const peerRefused = "u" + "0".repeat(31) + "a";
  const peerTwice = "u" + "0".repeat(31) + "c";
  const peerHeld = "u" + "0".repeat(31) + "b";
  const script = `
    import type { Client } from "@evex/linejs";
    import { eventLog, messageIndex, messageStore, STATE_DIR } from "./modules/env.ts";
    import { bumpSessionGeneration, setClient } from "./modules/session.ts";
    import { restriction } from "./modules/restriction.ts";
    import { setMe, flushStateFiles } from "./modules/state.ts";
    import { createLocalBridgeBus, handle } from "./modules/socket.ts";

    await Deno.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
    setMe({ mid: "${ME}", displayName: "Me" });
    let readRangeCalls = 0;
    let fetchCalls = 0;
    const recentCalls = [];
    let recent = async () => [];
    const fakeClient = {
      base: {
        talk: {
          getRecentMessagesV2: async (request) => {
            recentCalls.push([request.messageBoxId, request.messagesCount]);
            return await recent();
          },
          getMessageReadRange: async () => {
            readRangeCalls++;
            return [];
          },
          getPreviousMessagesV2WithRequest: async () => {
            fetchCalls++;
            return [];
          },
          getContactsV2: async () => [],
        },
      },
    } as unknown as Client;
    setClient(fakeClient);

    // A link, a reconnect or an agent can name any id: no request.
    const unasked = await handle({ cmd: "history", chat: "${peerEmpty}" });
    const afterUnasked = recentCalls.length + fetchCalls + readRangeCalls;

    const emptyRes = await handle({ cmd: "history", chat: "${peerEmpty}", recent: true });
    const afterEmptyRange = readRangeCalls;
    const afterEmptyFetch = fetchCalls;

    const afterEmptyRecent = recentCalls.length;
    const emptyAgain = await handle({ cmd: "history", chat: "${peerEmpty}", recent: true });
    const emptyAgainAsked = recentCalls.length + fetchCalls + readRangeCalls -
      afterEmptyRecent - afterEmptyFetch - afterEmptyRange;

    const beforeRes = await handle({ cmd: "history", chat: "${peerEmpty}", before: "100" });
    const afterBeforeRange = readRangeCalls;
    const afterBeforeFetch = fetchCalls;

    // LINE still has messages with someone who is not in the chat list.
    const row = (id, text) => ({ id, from: "${peerOutside}", to: "${ME}", createdTime: 1700000000000 + Number(id), contentType: "NONE", text });
    recent = async () => [row("202", "newer"), row("201", "older")];
    const outside = await handle({ cmd: "history", chat: "${peerOutside}", count: 30, recent: true });
    const outsideCall = recentCalls.at(-1);
    await messageStore.flush();
    const outsideAgain = await handle({ cmd: "history", chat: "${peerOutside}", count: 30, recent: true });
    const outsideCalls = recentCalls.length;
    // A message of that chat cannot page back through another one.
    const askedSoFar = recentCalls.length + fetchCalls + readRangeCalls;
    const foreign = await handle({ cmd: "history", chat: "${peerEmpty}", before: "201" });
    const foreignRepair = await handle({ cmd: "history", chat: "${peerEmpty}", before: "201", refresh: true });
    const foreignAsked = recentCalls.length + fetchCalls + readRangeCalls - askedSoFar;
    // Two opens at once, such as a reload on reconnect, share one request and
    // both get the page in order; so does a failure, which clears the way.
    const twice = { cmd: "history", chat: "${peerTwice}", recent: true };
    const sharedBefore = recentCalls.length;
    recent = async () => { throw new Error("fetch failed"); };
    const sharedFailure = await Promise.allSettled([handle(twice), handle(twice)]);
    const sharedFailed = recentCalls.length - sharedBefore;
    recent = async () => [
      { ...row("302", "newer"), from: "${peerTwice}" },
      { ...row("301", "older"), from: "${peerTwice}" },
    ];
    const shared = await Promise.all([handle(twice), handle(twice)]);
    const sharedAsked = recentCalls.length - sharedBefore - sharedFailed;
    // A dead line is a failure, or it would read as "no messages yet". It is
    // no answer either, so the next open asks again.
    recent = async () => { throw new Error("fetch failed"); };
    const offline = await handle({ cmd: "history", chat: "${peerRefused}", recent: true }).then(() => "answered", () => "failed");
    // So is a server error nobody has classified.
    const broken = [];
    for (const text of ["INTERNAL_ERROR", "SERVER_BUSY", "HTTP 503", "Unexpected end of input", "MESSAGE_NOT_FOUND"]) {
      recent = async () => { throw new Error(text); };
      broken.push(await handle({ cmd: "history", chat: "${peerRefused}", recent: true }).then(() => "answered", () => "failed"));
    }
    // LINE refuses a chat it never had: an empty conversation, not an error.
    recent = async () => { throw new Error("TalkException NOT_FOUND"); };
    const refusedBefore = recentCalls.length;
    const refused = await handle({ cmd: "history", chat: "${peerRefused}", recent: true });
    await handle({ cmd: "history", chat: "${peerRefused}", recent: true });
    const refusedAsked = recentCalls.length - refusedBefore;

    messageStore.append("${ME}", "${peerStored}", [{
      id: "101",
      from: "${ME}",
      to: "${peerStored}",
      createdTime: 1700000000000,
      contentType: "NONE",
      text: "saved",
    }]);
    await messageStore.flush();
    const storedRes = await handle({ cmd: "history", chat: "${peerStored}" });
    const badRes = await handle({ cmd: "history", chat: "../bad" });
    const stored = {id: "99", from: "${ME}", to: "${peerStored}", createdTime: 1699999999000, contentType: "NONE", text: "older"};
    messageStore.append("${ME}", "${peerStored}", [stored]);
    await messageStore.flush();
    const page = {cmd: "history", chat: "${peerStored}", before: "101", count: 10};
    const cached = await handle(page);
    const priorFetches = fetchCalls;
    const receipts = [];
    fakeClient.base.talk.sendChatChecked = async () => { receipts.push(1); };
    fakeClient.base.talk.getPreviousMessagesV2WithRequest = async ({request}) => {
      if (String(request.endMessageId.messageId) !== "101") throw new Error("wrong anchor");
      fetchCalls++;
      return [{...stored, id: "100", createdTime: 1699999999500}, stored];
    };
    const repaired = await handle({...page, refresh: true, markRead: true});
    await messageStore.flush();
    const recovered = await messageStore.get("${ME}", "${peerStored}", "100");
    const noAnchor = await handle({...page, before: "", refresh: true});
    const repair = {cached: cached.data.map(m => m.id), before: priorFetches, after: fetchCalls, result: repaired.data.map(m => m.id), stored: recovered?.id, noAnchor: noAnchor.ok, receipts: receipts.length};

    // A late refusal from the retired session must never reach the shared
    // failure reporter as a restriction on the replacement account.
    const issued = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<never>();
    fakeClient.base.talk.getPreviousMessagesV2WithRequest = () => {
      issued.resolve();
      return pending.promise;
    };
    const reply = createLocalBridgeBus().dispatch({...page, id: 1, refresh: true});
    await issued.promise;
    bumpSessionGeneration();
    setClient({base:{push:{conns:[]}, talk:fakeClient.base.talk}} as unknown as Client);
    pending.reject(new Error("EXCESSIVE_ACCESS"));
    const retired = await reply;
    const late = {ok:retired.ok, error:retired.error, restricted:!!restriction};
    // The same refusal from the current account must still halt traffic.
    const current = await createLocalBridgeBus().dispatch({...page, id: 2, refresh:true});
    const held = current.ok === false && !!restriction;
    const heldCalls = recentCalls.length;
    const heldEmpty = await handle({ cmd: "history", chat: "${peerHeld}", recent: true });
    const heldAsked = recentCalls.length - heldCalls;
    await flushStateFiles();
    setClient(null);
    eventLog.close();
    messageIndex.close();
    console.log(JSON.stringify({
      unasked,
      afterUnasked,
      emptyRes,
      emptyAgain,
      emptyAgainAsked,
      refusedAsked,
      broken,
      afterEmptyRange,
      afterEmptyFetch,
      afterEmptyRecent,
      outsideCall,
      outside: outside.data.map((m) => [m.id, m.text]),
      outsideAgain: outsideAgain.data.map((m) => m.id),
      outsideCalls,
      sharedFailure: sharedFailure.map((r) => r.status),
      sharedFailed,
      shared: shared.map((r) => r.data.map((m) => m.id)),
      sharedAsked,
      foreign,
      foreignRepair,
      foreignAsked,
      refused,
      offline,
      heldEmpty,
      heldAsked,
      beforeRes,
      afterBeforeRange,
      afterBeforeFetch,
      repair,
      late,
      held,
      storedOk: storedRes.ok,
      storedIds: Array.isArray(storedRes.data) ? storedRes.data.map((m) => (m as { id?: string }).id) : [],
      badRes,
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
    assertEquals(JSON.parse(lastLine), {
      unasked: { ok: true, data: [] },
      afterUnasked: 0,
      emptyRes: { ok: true, data: [] },
      emptyAgain: { ok: true, data: [] },
      emptyAgainAsked: 0,
      refusedAsked: 1,
      broken: Array(5).fill("failed"),
      afterEmptyRange: 1,
      afterEmptyFetch: 0,
      afterEmptyRecent: 1,
      outsideCall: [peerOutside, 30],
      outside: [["201", "older"], ["202", "newer"]],
      outsideAgain: ["201", "202"],
      outsideCalls: 2,
      sharedFailure: ["rejected", "rejected"],
      sharedFailed: 1,
      shared: [["301", "302"], ["301", "302"]],
      sharedAsked: 1,
      foreign: { ok: false, error: "沒有這個聊天室的游標" },
      foreignRepair: { ok: false, error: "沒有這個聊天室的游標" },
      foreignAsked: 0,
      refused: { ok: true, data: [] },
      offline: "failed",
      heldEmpty: { ok: true, data: [] },
      heldAsked: 0,
      beforeRes: { ok: false, error: "沒有這個聊天室的游標" },
      afterBeforeRange: 1,
      afterBeforeFetch: 0,
      repair: {
        cached: ["99"],
        before: 0,
        after: 1,
        result: ["99", "100"],
        stored: "100",
        noAnchor: false,
        receipts: 0,
      },
      late: { ok: false, error: "尚未登入", restricted: false },
      held: true,
      storedOk: true,
      storedIds: ["101"],
      badRes: { ok: false, error: "不支援的聊天室" },
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
