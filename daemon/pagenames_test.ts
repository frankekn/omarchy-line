/**
 * warmPageNames(): a page's sender names in one batch, not one round trip each.
 *
 *   deno test -A pagenames_test.ts
 *
 * A cold daemon converting a busy group's page asked LINE for each sender's
 * name in sequence -- six seconds before the page could go out. The block is
 * the daemon's own, sliced verbatim from modules/socket.ts.
 */
import { assertEquals } from "@std/assert";
import { loadBlock } from "./slice_helper.ts";

interface Module {
  warmPageNames(
    page: Array<
      { raw: { from?: string; contentType?: string; contentMetadata?: object } }
    >,
    owner: object,
    generation: number,
  ): Promise<void>;
  owner: object;
  calls: { batches: string[][]; single: string[] };
  nameCache: Map<string, string>;
  v2Knows(mids: string[]): void;
  retire(): void;
  restrict(): void;
  batchGetsRefused(): void;
  batchFailsFor(mids: string[]): void;
}

const PRELUDE = `
type Client = object;
type Json = Record<string, unknown>;
type TalkMsg = {
  raw: { from?: string; contentType?: string; contentMetadata?: Json };
};
import { chatEventPeople } from ${
  JSON.stringify(new URL("./modules/chatevent.ts", import.meta.url).href)
};
export const calls = { batches: [] as string[][], single: [] as string[] };
export const nameCache = new Map<string, string>();
export const owner = {};
let known = new Set<string>();
let current = 1;
let restriction: unknown = null;
export function restrict() { restriction = { code: "ABUSE_BLOCK" }; }
let restrictOnBatch = false;
export function batchGetsRefused() { restrictOnBatch = true; }
let failing = new Set<string>();
export function batchFailsFor(mids: string[]) { failing = new Set(mids); }
export function v2Knows(mids: string[]) { known = new Set(mids); }
export function retire() { current++; }
function sessionIsCurrent(c: unknown, g: number) { return c === owner && g === current; }
const DECRYPT_WIDTH = 8;
async function warmNames(mids: string[]) {
  calls.batches.push(mids);
  // names.ts halts on a refusal; that is all this needs to see.
  if (restrictOnBatch) { restriction = { code: "ABUSE_BLOCK" }; return new Set<string>(); }
  const answered = mids.filter((mid) => !failing.has(mid));
  for (const mid of answered) if (known.has(mid)) nameCache.set(mid, "name-" + mid);
  return new Set(answered);
}
async function resolveName(mid: string) {
  calls.single.push(mid);
  nameCache.set(mid, "v3-" + mid);
  return "v3-" + mid;
}
async function pooledMap<T, R>(items: T[], _w: number, fn: (t: T) => Promise<R>, live: () => boolean) {
  const out: R[] = [];
  for (const item of items) { if (!live()) return null; out.push(await fn(item)); }
  return out;
}
export { warmPageNames };
`;

const load = () => loadBlock<Module>("pagenames", PRELUDE);
const page = (...from: string[]) => from.map((f) => ({ raw: { from: f } }));

Deno.test("a page's senders are asked for in one batch", async () => {
  const m = await load();
  m.v2Knows(["a", "b", "c"]);
  await m.warmPageNames(page("a", "b", "a", "c", "b"), m.owner, 1);
  assertEquals(m.calls.batches, [["a", "b", "c"]]);
  assertEquals(m.calls.single, []);
});

Deno.test("only the senders the batch could not name go one by one", async () => {
  const m = await load();
  m.v2Knows(["a"]);
  await m.warmPageNames(page("a", "b"), m.owner, 1);
  assertEquals(m.calls.single, ["b"]);
  assertEquals(m.nameCache.get("b"), "v3-b");
});

Deno.test("cached names cost nothing", async () => {
  const m = await load();
  m.nameCache.set("a", "A");
  await m.warmPageNames(page("a", "a"), m.owner, 1);
  assertEquals(m.calls.batches, []);
});

Deno.test("a retired session asks LINE for nothing", async () => {
  const m = await load();
  m.retire();
  await m.warmPageNames(page("a"), m.owner, 1);
  assertEquals(m.calls.batches, []);
});

Deno.test("a restricted account asks LINE for no names", async () => {
  const m = await load();
  m.restrict();
  await m.warmPageNames(page("a", "b"), m.owner, 1);
  assertEquals(m.calls.batches, []);
  assertEquals(m.calls.single, []);
});

Deno.test("a refusal on the batch stops the per-mid lookups", async () => {
  const m = await load();
  m.batchGetsRefused();
  await m.warmPageNames(page("a", "b", "c"), m.owner, 1);
  assertEquals(m.calls.batches.length, 1);
  assertEquals(m.calls.single, []);
});

const mid = (n: number) => "u" + String(n).padStart(32, "0");
const invitation = (from: string, members: string[]) => ({
  raw: {
    from,
    contentType: "CHATEVENT",
    contentMetadata: {
      LOC_KEY: "C_MI",
      LOC_ARGS: `${from}\x1e${members.join("\x1f")}`,
    },
  },
});

Deno.test("a page of invitations asks for its people in the same batch, never one by one", async () => {
  const m = await load();
  const inviter = mid(1);
  const events = Array.from(
    { length: 50 },
    (_, i) =>
      invitation(
        inviter,
        Array.from({ length: 5 }, (_, k) => mid(100 + i * 5 + k)),
      ),
  );
  m.v2Knows([inviter, mid(100)]);
  await m.warmPageNames(events, m.owner, 1);
  assertEquals(m.calls.batches.length, 1);
  assertEquals(m.calls.batches[0].length, 251);
  assertEquals(m.calls.single, []);
  // Those LINE has no name for are not asked for on the next open.
  await m.warmPageNames(events, m.owner, 1);
  assertEquals(m.calls.batches.length, 1);
});

Deno.test("a failed batch asks for the people in events again", async () => {
  const m = await load();
  const inviter = mid(1);
  m.nameCache.set(inviter, "Ann");
  const events = [invitation(inviter, [mid(2)])];
  m.batchFailsFor([mid(2)]);
  await m.warmPageNames(events, m.owner, 1);
  m.batchFailsFor([]);
  m.v2Knows([mid(2)]);
  await m.warmPageNames(events, m.owner, 1);
  assertEquals(m.calls.batches, [[mid(2)], [mid(2)]]);
  assertEquals(m.calls.single, []);
  assertEquals(m.nameCache.has(mid(2)), true);
});

Deno.test("one failed batch of several leaves only its own people to ask again", async () => {
  const m = await load();
  const inviter = mid(1);
  m.nameCache.set(inviter, "Ann");
  const events = [invitation(inviter, [mid(2), mid(3), mid(4)])];
  // LINE names 2, has no name for 3, and never answers for 4.
  m.v2Knows([mid(2)]);
  m.batchFailsFor([mid(4)]);
  await m.warmPageNames(events, m.owner, 1);
  m.batchFailsFor([]);
  m.v2Knows([mid(4)]);
  await m.warmPageNames(events, m.owner, 1);
  assertEquals(m.calls.batches, [[mid(2), mid(3), mid(4)], [mid(4)]]);
  assertEquals(m.nameCache.has(mid(4)), true);
  assertEquals(m.calls.single, []);
});
