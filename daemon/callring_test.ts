/**
 * notifyCall() / callRecordLanded(): an incoming 1:1 call rings on the page
 * and lands one notice on the phone stream; its record stops the ringing.
 *
 *   deno test -A callring_test.ts
 */
import { assertEquals } from "@std/assert";
import { loadBlock } from "./slice_helper.ts";

type Op = Record<string, unknown>;
interface RingModule {
  notifyCall(op: Op, owner: unknown, generation: number): Promise<void>;
  callRecordLanded(raw: Op): void;
  ringingNow(): { chat: string; at: number } | null;
  notices: Record<string, unknown>[];
  reset(): void;
  writes(): number;
}

const ME = "u" + "0".repeat(32);
const CALLER = "u" + "a".repeat(32);
const HIDDEN = "u" + "b".repeat(32);

const PRELUDE = `
type Json = Record<string, unknown>;
type Client = unknown;
type RawOperationFields = Record<string, unknown>;
let ringing: { chat: string; at: number } | null = null;
let stateWrites = 0;
function setRinging(next: typeof ringing) { ringing = next; }
function writeState() { stateWrites++; return Promise.resolve(); }
function isMe(mid: string) { return mid === "${ME}"; }
function isHidden(mid: string) { return mid === "${HIDDEN}"; }
function sessionIsCurrent() { return true; }
async function resolveName(mid: string) { return mid === "${CALLER}" ? "Alice" : mid; }
function errorLine(e: unknown) { return String(e); }
export const notices: Json[] = [];
function publishNotice(n: Json) { notices.push(n); }
export function ringingNow() { return ringing; }
export function writes() { return stateWrites; }
export function reset() {
  stopRinging();
  ringing = null;
  stateWrites = 0;
  notices.length = 0;
}
export { callRecordLanded, notifyCall };
`;

let M: RingModule | undefined;
async function mod(): Promise<RingModule> {
  M ??= await loadBlock<RingModule>("callring", PRELUDE);
  M.reset();
  return M;
}

/** The fields LINE's op 50 carried for a 1:1 voice call (2026-11-09). */
function op50(param1: string, detail: Op = { k: "CA" }): Op {
  return {
    type: "NOTIFIED_RECEIVED_CALL",
    param1,
    param2: "token",
    param3: JSON.stringify(detail),
    createdTime: BigInt(Date.now()),
  };
}

Deno.test("a 1:1 call rings in the caller's chat and notices the phone", async () => {
  const m = await mod();
  const op = op50(CALLER);
  await m.notifyCall(op, null, 1);
  assertEquals(m.ringingNow()?.chat, CALLER);
  assertEquals(m.writes(), 1);
  assertEquals(m.notices, [{
    kind: "notice",
    chat: CALLER,
    msg: `call-${op.createdTime}`,
    title: "Alice",
    body: "來電",
  }]);
  m.reset();
});

Deno.test("the call's record stops the ringing; another chat's does not", async () => {
  const m = await mod();
  await m.notifyCall(op50(CALLER), null, 1);
  m.callRecordLanded({ contentType: "CALL", from: HIDDEN });
  m.callRecordLanded({ contentType: "NONE", from: CALLER });
  assertEquals(m.ringingNow()?.chat, CALLER);
  m.callRecordLanded({ contentType: "CALL", from: CALLER });
  assertEquals(m.ringingNow(), null);
  assertEquals(m.writes(), 2);
  // Nothing ringing: a record writes nothing.
  m.callRecordLanded({ contentType: "CALL", from: CALLER });
  assertEquals(m.writes(), 2);
});

Deno.test("group calls, our own, hidden chats and other ops stay quiet", async () => {
  const m = await mod();
  await m.notifyCall(
    op50(CALLER, { k: "CA", g: "c" + "1".repeat(32) }),
    null,
    1,
  );
  await m.notifyCall(op50(ME), null, 1);
  await m.notifyCall(op50(HIDDEN), null, 1);
  await m.notifyCall(op50("c" + "1".repeat(32)), null, 1);
  await m.notifyCall({ ...op50(CALLER), type: "CANCEL_CALL" }, null, 1);
  assertEquals(m.ringingNow(), null);
  assertEquals(m.notices, []);
  // param3 that is not JSON still rings: only a `g` says group.
  await m.notifyCall({ ...op50(CALLER), param3: "x" }, null, 1);
  assertEquals(m.ringingNow()?.chat, CALLER);
  m.reset();
});

Deno.test("an op handed over late, after the call stopped, stays quiet", async () => {
  const m = await mod();
  await m.notifyCall(
    { ...op50(CALLER), createdTime: BigInt(Date.now() - 61_000) },
    null,
    1,
  );
  assertEquals(m.ringingNow(), null);
  assertEquals(m.notices, []);
});
