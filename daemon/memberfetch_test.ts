import { assertEquals, assertRejects } from "@std/assert";
import { MemberLookup } from "./modules/members.ts";
import type { PluginMember } from "./modules/types.ts";
import { WorkLane } from "./runtime.ts";
import { loadBlocks } from "./slice_helper.ts";

interface FakeOwner {
  getChat(chat: string): Promise<unknown>;
}

interface FakeSession {
  readonly owner: FakeOwner;
  readonly generation: number;
  isCurrent(): boolean;
  commit<T>(apply: () => T): T | undefined;
}

interface FetchModule {
  owner: FakeOwner;
  session(generation?: number): FakeSession;
  calls: { chat: number; warm: number; names: number; halted: number };
  fetchMembers(
    chat: string,
    session: FakeSession,
    signal: AbortSignal,
  ): Promise<PluginMember[]>;
  fail(code: string, beforeFailure?: () => void): void;
  retire(): void;
  empty(): void;
}

const PRELUDE = `
type PluginMember = {mid: string; name: string};
export const calls = {chat: 0, warm: 0, names: 0, halted: 0};
let current = 1;
let failure = "";
let beforeFailure: (() => void) | undefined;
let mids: Record<string, number> = {"ustub-me": 1, "ustub-z": 2, "ustub-a": 3};
let restriction: {code: string} | null = null;
const RESTRICTED_TEXT = "LINE 限制了這個帳號，已暫停連線";
export const owner = {
  async getChat(_chat: string) {
    calls.chat++;
    if (failure) {
      beforeFailure?.();
      throw new Error(failure);
    }
    return {raw: {extra: {groupExtra: {memberMids: mids}}}};
  },
};
type Client = typeof owner;
interface CommandSession {
  readonly owner: Client;
  readonly generation: number;
  isCurrent(): boolean;
  commit<T>(apply: () => T): T | undefined;
}
function sessionIsCurrent(client: Client, generation: number) {
  return client === owner && generation === current;
}
export function session(generation = 1): CommandSession {
  return {
    owner,
    generation,
    isCurrent: () => sessionIsCurrent(owner, generation),
    commit<T>(apply: () => T) {
      if (sessionIsCurrent(owner, generation)) return apply();
    },
  };
}
function isMe(mid: string) { return mid === "ustub-me"; }
async function warmNames(_mids: string[]) { calls.warm++; }
async function resolveName(mid: string, _client: Client, _generation: number) {
  calls.names++;
  return mid === "ustub-a" ? "A stub member" : "Z stub member";
}
function haltForRestriction(error: unknown) {
  calls.halted++;
  restriction = {code: restrictionCode(error) || "RESTRICTED"};
}
export function fail(code: string, before?: () => void) { failure = code; beforeFailure = before; }
export function retire() { current++; }
export function empty() { mids = {}; }
export {fetchMembers};
`;

function load() {
  return loadBlocks<FetchModule>(["loginerror", "members-fetch"], PRELUDE);
}

Deno.test("members fetch batches names, excludes self, and sorts the result", async () => {
  const m = await load();
  assertEquals(
    await m.fetchMembers(
      "cstub-group",
      m.session(1),
      new AbortController().signal,
    ),
    [
      { mid: "ustub-a", name: "A stub member" },
      { mid: "ustub-z", name: "Z stub member" },
    ],
  );
  assertEquals(m.calls, { chat: 1, warm: 1, names: 2, halted: 0 });
});

Deno.test("a members restriction halts before the next queued lookup can contact LINE", async () => {
  for (const code of ["ABUSE_BLOCK", "BANNED", "EXCESSIVE_ACCESS"]) {
    const m = await load();
    m.fail(code);
    const members = new MemberLookup(100, new WorkLane(1, 1));
    const request = {
      owner: m.owner,
      generation: 1,
      sessionSignal: new AbortController().signal,
      isCurrent: () => true,
      load: (signal: AbortSignal) =>
        m.fetchMembers("cstub-one", m.session(1), signal),
    };
    const first = members.get("cstub-one", request);
    const second = members.get("cstub-two", {
      ...request,
      load: (signal) => m.fetchMembers("cstub-two", m.session(1), signal),
    });
    await Promise.allSettled([first, second]);
    assertEquals(m.calls.chat, 1, code);
    assertEquals(m.calls.halted, 1, code);
    assertEquals(m.calls.warm, 0, code);
  }
});

Deno.test("a restriction still halts when the requesting client has disconnected", async () => {
  const m = await load();
  const signal = new AbortController();
  m.fail("BANNED", () => signal.abort());
  await assertRejects(() =>
    m.fetchMembers("cstub-group", m.session(1), signal.signal)
  );
  assertEquals(m.calls.halted, 1);
});

Deno.test("a retired session cannot halt its replacement after an old lookup fails", async () => {
  const m = await load();
  m.fail("BANNED", () => m.retire());
  await assertRejects(
    () =>
      m.fetchMembers("cstub-group", m.session(1), new AbortController().signal),
    DOMException,
    "Aborted",
  );
  assertEquals(m.calls.halted, 0);
});

Deno.test("a room without members retains its existing refusal", async () => {
  const m = await load();
  m.empty();
  await assertRejects(
    () =>
      m.fetchMembers("rstub-room", m.session(1), new AbortController().signal),
    Error,
    "多人聊天室（room）拿不到成員名單",
  );
  assertEquals(m.calls.warm, 0);
});
