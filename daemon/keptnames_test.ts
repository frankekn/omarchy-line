/**
 * names.ts's half of names.json: what reaches the file, under whose account,
 * and what a login reads back.
 *
 *   deno test -A keptnames_test.ts
 *
 * The block is sliced verbatim from modules/names.ts; the file and the timer
 * are stand-ins, so each test decides when the debounced save runs and when
 * a write finishes.
 */
import { assertEquals } from "@std/assert";
import { loadBlock } from "./slice_helper.ts";

interface Kept {
  name: string;
  at: number;
  token?: string;
  official?: true;
}
interface Module {
  rememberName(mid: string, name: string): void;
  loadKeptNames(owner: string): Promise<void>;
  forgetNames(): void;
  namesSaved(): Promise<void>;
  nameCache: Map<string, string>;
  avatarTokens: Map<string, string>;
  saves: Array<{ owner: string; rows: Map<string, Kept> }>;
  onDisk: Map<string, Kept>;
  runTimers(): void;
  timers(): number;
  me: { mid?: string };
  switchDuringLoad(mid: string): void;
  holdWrites(): () => void;
  writing: number;
  noteKeptNameUsed(mid: string): void;
  onNameChanged(listener: (mids: string[]) => void): void;
  asked: { contacts: string[][]; chats: string[][] };
  lineSays: Map<string, { name: string; token?: string; buddy?: boolean }>;
  officialMids: Set<string>;
  restriction: unknown;
  restrict(): void;
  haltAndLift(): void;
  retireReader(mid: string): Promise<void>;
  holdAsk(): { reached: Promise<void>; release(): void };
  failNextAsk(error: unknown): void;
  notedFailures: unknown[];
  askGuardStates: Array<{ inPush: boolean; cancelled: boolean }>;
  guardState(): { inPush: boolean; cancelled: boolean };
  replaceAccount(mid: string, rows?: Record<string, Kept>): Promise<void>;
  renameWhileAsking(mid: string): void;
  settle(): Promise<void>;
}

const SESSION_MOD = new URL("./modules/session.ts", import.meta.url).href;

const PRELUDE = `
import {
  automaticWorkCancelled,
  inPushWork,
  withAutomaticTrafficGuard,
} from "${SESSION_MOD}";
type KeptName = { name: string; at: number; token?: string; official?: true };
export const me: { mid?: string } = { mid: "ME" };
export const nameCache = new Map<string, string>();
export const avatarTokens = new Map<string, string>();
const NAME_CACHE_MAX = 5000;
function capMap<V>(_m: Map<string, V>, _n: number) {}
const NAMES_PATH = "/dev/null";
export const saves: Array<{ owner: string; rows: Map<string, KeptName> }> = [];
export const onDisk = new Map<string, KeptName>();
export let writing = 0;
let gate: Promise<void> | null = null;
export function holdWrites() {
  let release = () => {};
  gate = new Promise<void>((r) => release = r);
  return () => { gate = null; release(); };
}
let diskOwner = "ME";
let switchTo: string | null = null;
export function switchDuringLoad(mid: string) { switchTo = mid; }
function createNameStore(_path: string) {
  return {
    async load(owner: string) {
      if (switchTo !== null) me.mid = switchTo;
      return owner === diskOwner ? new Map(onDisk) : new Map();
    },
    async save(owner: string, rows: Map<string, KeptName>) {
      // Two saves on the disk at once would share writeAtomic's temp file.
      if (writing) throw new Error("overlapping save");
      writing++;
      saves.push({ owner, rows });
      if (gate) await gate;
      // What the next load reads: the file as this save left it.
      if (owner === diskOwner) { onDisk.clear(); for (const [k, v] of rows) onDisk.set(k, v); }
      writing--;
    },
  };
}
// What the confirmation reaches for.
export const asked = { contacts: [] as string[][], chats: [] as string[][] };
export const lineSays = new Map<string, { name: string; token?: string; buddy?: boolean }>();
export const officialMids = new Set<string>();
function setOfficial(mid: string, on: boolean) { if (on) officialMids.add(mid); else officialMids.delete(mid); }
function clearOfficial() { officialMids.clear(); }
function noteOfficial(mid: string, src: { capableBuddy?: unknown } | undefined) {
  if (typeof src?.capableBuddy === "boolean") setOfficial(mid, src.capableBuddy);
}
export let restriction: unknown = null;
let work = new AbortController();
function automaticWorkSignal(c: unknown, g: number) {
  return sessionIsCurrent(c, g) ? work.signal : AbortSignal.abort();
}
export function restrict() {
  restriction = { code: "ABUSE_BLOCK" };
  work.abort();
}
export function haltAndLift() {
  restriction = { code: "ABUSE_BLOCK" };
  work.abort();
  restriction = null;
  work = new AbortController();
}
export async function retireReader(mid: string) {
  await withAutomaticTrafficGuard(async () => {
    haltAndLift();
    await Promise.resolve();
    noteKeptNameUsed(mid);
  }, work.signal);
}
let askGate: { reached: () => void; promise: Promise<void> } | null = null;
export function holdAsk() {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const current = { reached: reached.resolve, promise: release.promise };
  askGate = current;
  return {
    reached: reached.promise,
    release() {
      if (askGate === current) askGate = null;
      release.resolve();
    },
  };
}
let nextAskError: unknown = null;
export function failNextAsk(error: unknown) { nextAskError = error; }
export const notedFailures: unknown[] = [];
export const askGuardStates: Array<{ inPush: boolean; cancelled: boolean }> = [];
let renameDuringAsk: string | null = null;
export function renameWhileAsking(mid: string) { renameDuringAsk = mid; }
export const nameCacheEpoch = new Map<string, number>();
const CONTACT_BATCH = 100;
function midKind(mid: string) { return mid.startsWith("c") ? "group" : "user"; }
function isMe(mid: string) { return mid === "ME"; }
function noteNameFailure(e: unknown) {
  notedFailures.push(e);
  if (/ABUSE_BLOCK|BANNED|EXCESSIVE_ACCESS/.test(String((e as { message?: unknown } | null)?.message ?? e))) {
    restrict();
  }
}
function errorLine(e: unknown) { return String(e); }
function noteAvatar(mid: string, src: unknown) {
  const t = (src as { picturePath?: string } | undefined)?.picturePath;
  if (t) avatarTokens.set(mid, t); else avatarTokens.delete(mid);
}
const answer = (mid: string) => {
  if (renameDuringAsk === mid) nameCacheEpoch.set(mid, 1);
  return lineSays.get(mid);
};
async function maybePauseAsk() {
  askGuardStates.push({ inPush: inPushWork(), cancelled: automaticWorkCancelled() });
  if (askGate) {
    const current = askGate;
    current.reached();
    await current.promise;
  }
  if (nextAskError !== null) {
    const error = nextAskError;
    nextAskError = null;
    throw error;
  }
}
export const owner = {
  base: { talk: {
    async getContactsV2({ mids }: { mids: string[] }) {
      asked.contacts.push(mids);
      await maybePauseAsk();
      const contacts: Record<string, unknown> = {};
      for (const mid of mids) {
        const a = answer(mid);
        if (a) contacts[mid] = { contact: { displayName: a.name, picturePath: a.token, capableBuddy: a.buddy } };
      }
      return { contacts };
    },
    async getChats({ chatMids }: { chatMids: string[] }) {
      asked.chats.push(chatMids);
      await maybePauseAsk();
      return { chats: chatMids.flatMap((mid) => {
        const a = answer(mid);
        return a ? [{ chatMid: mid, chatName: a.name, picturePath: a.token }] : [];
      }) };
    },
  } },
};
type Client = typeof owner;
let client = owner;
let sessionGeneration = 1;
function sessionIsCurrent(c: unknown, g: number) {
  return c === client && g === sessionGeneration;
}
export function guardState() {
  return { inPush: inPushWork(), cancelled: automaticWorkCancelled() };
}
export async function replaceAccount(
  mid: string,
  rows: Record<string, KeptName> = {},
) {
  sessionGeneration++;
  work.abort();
  work = new AbortController();
  restriction = null;
  client = owner;
  forgetNames();
  me.mid = mid;
  diskOwner = mid;
  onDisk.clear();
  for (const [k, v] of Object.entries(rows)) onDisk.set(k, v);
  await loadKeptNames(mid);
}
export const changes: string[][] = [];
let nextTimerId = 1;
const queued = new Map<number, () => void>();
function setTimeout(fn: () => void, _ms: number) {
  const id = nextTimerId++;
  queued.set(id, fn);
  return id;
}
function clearTimeout(id: number) { queued.delete(id); }
export function runTimers() {
  const callbacks = [...queued.values()];
  queued.clear();
  for (const f of callbacks) f();
}
export async function settle() { for (let i = 0; i < 10; i++) await Promise.resolve(); }
export function timers() { return queued.size; }
`;

const load = async () => {
  const m = await loadBlock<Module>("keptnames", PRELUDE);
  await m.loadKeptNames("ME"); // logged in as ME, nothing kept yet
  return m;
};

Deno.test("answered names reach the file once, bare mids never", async () => {
  const m = await load();
  m.rememberName("uA", "Alice");
  m.rememberName("uB", "uB"); // the lookup failed: only the mid came back
  m.rememberName("uC", "Carol");
  assertEquals(m.timers(), 1); // coalesced into one save
  m.runTimers();
  await m.namesSaved();
  assertEquals(m.saves.length, 1);
  assertEquals(m.saves[0].owner, "ME");
  assertEquals([...m.saves[0].rows.keys()], ["uA", "uC"]);
  assertEquals(m.saves[0].rows.get("uA")?.name, "Alice");
});

Deno.test("a failed lookup later drops a kept name instead of keeping a stale one", async () => {
  const m = await load();
  m.rememberName("uA", "Alice");
  m.rememberName("uA", "uA");
  m.runTimers();
  await m.namesSaved();
  assertEquals([...m.saves[0].rows.keys()], []);
});

Deno.test("the picture token travels with the name, both ways", async () => {
  const m = await load();
  m.avatarTokens.set("uA", "tok-a");
  m.rememberName("uA", "Alice");
  m.runTimers();
  await m.namesSaved();
  assertEquals(m.saves[0].rows.get("uA")?.token, "tok-a");
  // A restart: the name makes no lookup, so only the file can bring the
  // token back -- without it the avatar on disk could not be shown.
  const n = await loadBlock<Module>("keptnames", PRELUDE);
  n.onDisk.set("uB", { name: "Bob", at: 1, token: "tok-b" });
  await n.loadKeptNames("ME");
  assertEquals(n.avatarTokens.get("uB"), "tok-b");
});

Deno.test("the official mark travels with the name and is confirmed with it", async () => {
  const m = await load();
  m.officialMids.add("uS");
  m.rememberName("uS", "Shop");
  m.rememberName("uA", "Alice");
  m.runTimers();
  await m.namesSaved();
  assertEquals(m.saves[0].rows.get("uS")?.official, true);
  assertEquals(m.saves[0].rows.get("uA")?.official, undefined);
  // A restart serves it from the file; the background confirmation then
  // takes LINE's answer, which can take the mark away again.
  const n = await loadBlock<Module>("keptnames", PRELUDE);
  n.onDisk.set("uS", { name: "Shop", at: 1, official: true });
  await n.loadKeptNames("ME");
  assertEquals([...n.officialMids], ["uS"]);
  n.lineSays.set("uS", { name: "Shop", buddy: false });
  n.noteKeptNameUsed("uS");
  n.runTimers();
  await n.settle();
  assertEquals([...n.officialMids], []);
  n.forgetNames();
  assertEquals(n.officialMids.size, 0);
});

Deno.test("login reads this account's names without overriding fresh ones", async () => {
  const m = await loadBlock<Module>("keptnames", PRELUDE);
  m.onDisk.set("uA", { name: "Alice (kept)", at: 1 });
  m.onDisk.set("uB", { name: "Bob (kept)", at: 1 });
  m.nameCache.set("uB", "Bob (this session)");
  await m.loadKeptNames("ME");
  assertEquals(m.nameCache.get("uA"), "Alice (kept)");
  assertEquals(m.nameCache.get("uB"), "Bob (this session)");
});

Deno.test("a logout or account switch during the read applies nothing", async () => {
  const m = await loadBlock<Module>("keptnames", PRELUDE);
  m.onDisk.set("uA", { name: "Alice", at: 1 });
  m.switchDuringLoad("OTHER");
  await m.loadKeptNames("ME");
  assertEquals(m.nameCache.has("uA"), false);
});

Deno.test("logout writes what the session has not saved yet, under its account", async () => {
  const m = await load();
  m.rememberName("uA", "Alice");
  m.me.mid = ""; // logout clears me before it forgets the names
  m.forgetNames();
  await m.namesSaved();
  assertEquals(m.saves.length, 1);
  assertEquals(m.saves[0].owner, "ME");
  assertEquals(m.nameCache.size, 0);
  assertEquals(m.timers(), 0);
  // Nothing after it is written: there is no account to write it under.
  m.rememberName("uB", "Bob");
  m.runTimers();
  await m.namesSaved();
  assertEquals(m.saves.length, 1);
});

Deno.test("saves never overlap, and the newest snapshot lands last", async () => {
  const m = await load();
  const release = m.holdWrites();
  m.rememberName("uA", "Alice");
  m.runTimers(); // first save starts and stalls on the disk
  m.rememberName("uB", "Bob");
  m.runTimers(); // second save waits its turn
  release();
  await m.namesSaved();
  assertEquals(m.saves.length, 2);
  assertEquals([...m.saves[1].rows.keys()], ["uA", "uB"]);
});

Deno.test("a login waits for the logout's save before reading the file", async () => {
  const m = await loadBlock<Module>("keptnames", PRELUDE);
  m.onDisk.set("uA", { name: "Alice (old)", at: 1 });
  await m.loadKeptNames("ME");
  // The session learns the kept name is gone (the lookup failed / a rename).
  m.rememberName("uA", "uA");
  const release = m.holdWrites();
  m.forgetNames(); // logout: the save without uA is queued and stalls
  const relogin = m.loadKeptNames("ME"); // same account, right away
  release();
  await relogin;
  assertEquals(m.nameCache.has("uA"), false);
});

async function keptSession(rows: Record<string, Kept>) {
  const m = await loadBlock<Module>("keptnames", PRELUDE);
  for (const [mid, k] of Object.entries(rows)) m.onDisk.set(mid, k);
  await m.loadKeptNames("ME");
  const changed: string[][] = [];
  m.onNameChanged((mids) => changed.push(mids));
  return { m, changed };
}

Deno.test("a kept name is served at once and confirmed once, in one batch", async () => {
  const { m, changed } = await keptSession({
    uA: { name: "Alice", at: 1 },
    cG: { name: "Family", at: 1 },
  });
  m.lineSays.set("uA", { name: "Alice" });
  m.lineSays.set("cG", { name: "Family" });
  m.noteKeptNameUsed("uA");
  m.noteKeptNameUsed("uA"); // shown twice, asked once
  m.noteKeptNameUsed("cG");
  m.runTimers();
  await m.settle();
  assertEquals(m.asked.contacts, [["uA"]]);
  assertEquals(m.asked.chats, [["cG"]]);
  assertEquals(changed, []); // nothing moved: no refresh
  m.noteKeptNameUsed("uA"); // later in the same session: never again
  m.runTimers();
  await m.settle();
  assertEquals(m.asked.contacts.length, 1);
});

Deno.test("a rename or new picture made while the daemon was off is caught", async () => {
  const { m, changed } = await keptSession({
    uA: { name: "Alice", at: 1, token: "old" },
    uB: { name: "Bob", at: 1, token: "same" },
  });
  m.avatarTokens.set("uA", "old");
  m.avatarTokens.set("uB", "same");
  m.lineSays.set("uA", { name: "Alice", token: "new" }); // new picture only
  m.lineSays.set("uB", { name: "Robert", token: "same" }); // renamed
  m.noteKeptNameUsed("uA");
  m.noteKeptNameUsed("uB");
  m.runTimers();
  await m.settle();
  assertEquals(m.nameCache.get("uB"), "Robert");
  assertEquals(m.avatarTokens.get("uA"), "new");
  assertEquals(changed, [["uA", "uB"]]);
});

Deno.test("a name nobody shows is never asked about", async () => {
  const { m } = await keptSession({ uA: { name: "Alice", at: 1 } });
  m.runTimers();
  await m.settle();
  assertEquals(m.asked.contacts, []);
});

Deno.test("names LINE already answered this session are not confirmed again", async () => {
  const { m } = await keptSession({ uA: { name: "Alice", at: 1 } });
  m.rememberName("uA", "Alice"); // e.g. a member list lookup
  m.noteKeptNameUsed("uA");
  m.runTimers();
  await m.settle();
  assertEquals(m.asked.contacts, []);
});

Deno.test("a restricted account confirms nothing", async () => {
  const { m } = await keptSession({ uA: { name: "Alice", at: 1 } });
  m.restrict();
  m.noteKeptNameUsed("uA");
  m.runTimers();
  await m.settle();
  assertEquals(m.asked.contacts, []);
});

Deno.test("a rename operation during the ask wins over the answer", async () => {
  const { m, changed } = await keptSession({ uA: { name: "Alice", at: 1 } });
  m.lineSays.set("uA", { name: "Old answer" });
  m.renameWhileAsking("uA");
  m.noteKeptNameUsed("uA");
  m.runTimers();
  await m.settle();
  assertEquals(m.nameCache.get("uA"), "Alice");
  assertEquals(changed, []);
});

Deno.test("a pending confirmation timer is dropped across halt and immediate lift, while new work runs", async () => {
  const { m, changed } = await keptSession({
    uA: { name: "Alice", at: 1 },
    uB: { name: "Bob", at: 1 },
  });
  m.lineSays.set("uA", { name: "Alicia" });
  m.lineSays.set("uB", { name: "Robert" });
  m.noteKeptNameUsed("uA");
  assertEquals(m.timers(), 1);
  m.haltAndLift();
  assertEquals(m.timers(), 0);
  m.runTimers();
  await m.settle();
  assertEquals(m.asked.contacts, []);
  assertEquals(m.nameCache.get("uA"), "Alice");
  assertEquals(changed, []);

  await m.retireReader("uA");
  assertEquals(m.timers(), 0);
  // New confirmation after lift must still work and must not drag uA along.
  m.noteKeptNameUsed("uB");
  assertEquals(m.timers(), 1);
  m.runTimers();
  await m.settle();
  assertEquals(m.asked.contacts, [["uB"]]);
  assertEquals(m.nameCache.get("uB"), "Robert");
  assertEquals(changed, [["uB"]]);
});

Deno.test("an in-flight multi-batch confirmation neither publishes nor issues more requests after halt and lift", async () => {
  const rows: Record<string, Kept> = {
    cG: { name: "Old Group", at: 1 },
    uNew: { name: "Nora", at: 1 },
  };
  for (let i = 0; i < 101; i++) rows[`u${i}`] = { name: `User ${i}`, at: 1 };
  const { m, changed } = await keptSession(rows);
  for (let i = 0; i < 101; i++) {
    m.lineSays.set(`u${i}`, { name: `Renamed ${i}`, token: `tok-${i}` });
  }
  m.lineSays.set("cG", { name: "New Group" });
  m.lineSays.set("uNew", { name: "Nora Updated" });

  const held = m.holdAsk();
  for (let i = 0; i < 101; i++) m.noteKeptNameUsed(`u${i}`);
  m.noteKeptNameUsed("cG");
  m.runTimers();
  await held.reached;
  assertEquals(m.asked.contacts.length, 1);
  assertEquals(m.asked.chats.length, 0);

  m.haltAndLift();
  held.release();
  await m.settle();

  assertEquals(m.asked.contacts.length, 1);
  assertEquals(m.asked.chats.length, 0);
  assertEquals(m.nameCache.get("u0"), "User 0");
  assertEquals(m.avatarTokens.has("u0"), false);
  assertEquals(m.nameCache.get("cG"), "Old Group");
  assertEquals(changed, []);
  assertEquals(m.askGuardStates[0], { inPush: true, cancelled: false });

  // Post-lift confirmation on the same client remains usable.
  m.noteKeptNameUsed("uNew");
  m.runTimers();
  await m.settle();
  assertEquals(m.asked.contacts.length, 2);
  assertEquals(m.asked.contacts[1], ["uNew"]);
  assertEquals(m.nameCache.get("uNew"), "Nora Updated");
  assertEquals(changed, [["uNew"]]);
  m.noteKeptNameUsed("cG");
  m.runTimers();
  await m.settle();
  assertEquals(m.asked.chats, [["cG"]]);
});

Deno.test("an in-flight chat confirmation stops after halt and lift while preserving earlier user cache invalidation", async () => {
  const rows: Record<string, Kept> = { u0: { name: "Alice", at: 1 } };
  for (let i = 0; i < 101; i++) rows[`c${i}`] = { name: `Group ${i}`, at: 1 };
  const { m, changed } = await keptSession(rows);
  const changedGuards: Array<{ inPush: boolean; cancelled: boolean }> = [];
  m.onNameChanged((mids) => {
    changed.push(mids);
    changedGuards.push(m.guardState());
  });
  m.lineSays.set("u0", { name: "Alicia" });
  for (let i = 0; i < 101; i++) {
    m.lineSays.set(`c${i}`, { name: `Renamed Group ${i}` });
  }

  // Let users finish first, then hold the first getChats batch.
  m.noteKeptNameUsed("u0");
  for (let i = 0; i < 101; i++) m.noteKeptNameUsed(`c${i}`);
  const contactsDone = m.holdAsk();
  m.runTimers();
  await contactsDone.reached;
  const chatsHeld = m.holdAsk();
  contactsDone.release();
  await chatsHeld.reached;
  assertEquals(m.asked.contacts.length, 1);
  assertEquals(m.asked.chats.length, 1);

  // While getChats is active, repeating c0 or queued c100 dedupes.
  const timersBefore = m.timers();
  m.noteKeptNameUsed("c0");
  m.noteKeptNameUsed("c100");
  assertEquals(m.timers(), timersBefore);

  m.haltAndLift();
  // Earlier batch already applied u0, so cache invalidation runs without arming
  // automatic post-lift traffic even before the cancelled chat call settles.
  assertEquals(m.nameCache.get("u0"), "Alicia");
  assertEquals(changed, [["u0"]]);
  assertEquals(changedGuards, [{ inPush: true, cancelled: true }]);

  chatsHeld.release();
  await m.settle();

  assertEquals(m.asked.chats.length, 1);
  assertEquals(m.nameCache.get("c0"), "Group 0");
  assertEquals(changed, [["u0"]]);
  assertEquals(m.timers(), timersBefore);

  // Already-confirmed u0 is not asked again, while interrupted c0 confirms on
  // the next fresh display without automatic retry.
  m.noteKeptNameUsed("u0");
  assertEquals(m.timers(), timersBefore);
  m.noteKeptNameUsed("c0");
  assertEquals(m.timers(), timersBefore + 1);
  m.runTimers();
  await m.settle();
  assertEquals(m.asked.chats.length, 2);
  assertEquals(m.asked.chats[1], ["c0"]);
  assertEquals(m.nameCache.get("c0"), "Renamed Group 0");
  assertEquals(changed, [["u0"], ["c0"]]);
  assertEquals(changedGuards[1], { inPush: true, cancelled: false });
});

Deno.test("an interrupted contact batch stays confirmable on next fresh display, dedupes while active, and does not affect replacement account", async () => {
  const { m, changed } = await keptSession({
    u0: { name: "Alice", at: 1 },
    u1: { name: "Bob", at: 1 },
  });
  m.lineSays.set("u0", { name: "Alicia", token: "tok-0" });
  m.lineSays.set("u1", { name: "Robert" });

  const held = m.holdAsk();
  m.noteKeptNameUsed("u0");
  m.runTimers();
  await held.reached;
  assertEquals(m.asked.contacts, [["u0"]]);

  // Active batch dedupes repeated displays of u0.
  m.noteKeptNameUsed("u0");
  assertEquals(m.timers(), 0);

  // Halt and lift interrupts the batch without automatic retry.
  m.haltAndLift();
  assertEquals(m.timers(), 0);
  assertEquals(m.asked.contacts.length, 1);

  // Fresh display after lift confirms u0 even before the old request settles.
  const freshHeld = m.holdAsk();
  m.noteKeptNameUsed("u0");
  assertEquals(m.timers(), 1);
  m.runTimers();
  await freshHeld.reached;
  assertEquals(m.asked.contacts, [["u0"], ["u0"]]);

  // Old interrupted call resolving late must not drop active dedupe or mutate.
  held.release();
  await m.settle();
  m.noteKeptNameUsed("u0");
  assertEquals(m.timers(), 0);
  assertEquals(m.nameCache.get("u0"), "Alice");
  assertEquals(changed, []);

  // Fresh post-lift call succeeds and settles u0 once.
  freshHeld.release();
  await m.settle();
  assertEquals(m.nameCache.get("u0"), "Alicia");
  assertEquals(m.avatarTokens.get("u0"), "tok-0");
  assertEquals(changed, [["u0"]]);

  // Replacement account: an interrupted batch from account 1 must not touch
  // account 2's cache, dedupe, unconfirmed set, or change listener.
  const acc1Held = m.holdAsk();
  m.noteKeptNameUsed("u1");
  m.runTimers();
  await acc1Held.reached;
  await m.replaceAccount("ME2", { u1: { name: "Account2 Bob", at: 1 } });
  m.lineSays.set("u1", { name: "Account2 Robert" });
  const acc2Held = m.holdAsk();
  m.noteKeptNameUsed("u1");
  assertEquals(m.timers(), 1);
  m.runTimers();
  await acc2Held.reached;
  acc1Held.release();
  await m.settle();
  // Account 1's late settlement must not drop account 2's active dedupe or
  // publish stale names.
  m.noteKeptNameUsed("u1");
  assertEquals(m.timers(), 0);
  assertEquals(m.nameCache.get("u1"), "Account2 Bob");
  assertEquals(changed, [["u0"]]);
  acc2Held.release();
  await m.settle();
  assertEquals(m.nameCache.get("u1"), "Account2 Robert");
  assertEquals(changed, [["u0"], ["u1"]]);
  const timersAfterAcc2 = m.timers();
  m.noteKeptNameUsed("u1");
  assertEquals(m.timers(), timersAfterAcc2);
});

Deno.test("replacement account does not receive earlier batch change notifications from prior account", async () => {
  const { m, changed } = await keptSession({
    u0: { name: "Alice", at: 1 },
    c0: { name: "Group", at: 1 },
  });
  m.lineSays.set("u0", { name: "Alicia" });
  m.lineSays.set("c0", { name: "Renamed Group" });

  m.noteKeptNameUsed("u0");
  m.noteKeptNameUsed("c0");
  const contactsDone = m.holdAsk();
  m.runTimers();
  await contactsDone.reached;
  const chatsHeld = m.holdAsk();
  contactsDone.release();
  await chatsHeld.reached;

  await m.replaceAccount("ME2", { u0: { name: "ME2 Alice", at: 1 } });
  chatsHeld.release();
  await m.settle();

  assertEquals(changed, []);
  assertEquals(m.nameCache.get("u0"), "ME2 Alice");
});

Deno.test("a late restriction refusal during confirmation still halts and stops remaining batches", async () => {
  const rows: Record<string, Kept> = { cG: { name: "Group", at: 1 } };
  for (let i = 0; i < 101; i++) rows[`u${i}`] = { name: `User ${i}`, at: 1 };
  const { m, changed } = await keptSession(rows);
  const held = m.holdAsk();
  m.failNextAsk(new Error("ABUSE_BLOCK"));
  for (let i = 0; i < 101; i++) m.noteKeptNameUsed(`u${i}`);
  m.noteKeptNameUsed("cG");
  m.runTimers();
  await held.reached;

  m.haltAndLift();
  held.release();
  await m.settle();

  assertEquals(m.notedFailures.length, 1);
  assertEquals(m.asked.contacts.length, 1);
  assertEquals(m.asked.chats.length, 0);
  assertEquals(changed, []);
  // Restriction handling re-halted the account on the late refusal.
  assertEquals(m.restriction !== null, true);
});
