import { assertEquals, assertRejects } from "@std/assert";
import { BRIDGE_COMMAND_BUSY_TEXT } from "./bridge-contract.ts";
import { MemberLookup } from "./modules/members.ts";
import type { PluginMember } from "./modules/types.ts";
import { WorkLane } from "./runtime.ts";

const MEMBERS: PluginMember[] = [{ mid: "ustub-member", name: "Stub member" }];

function gate() {
  let release: (members: PluginMember[]) => void = () => {};
  const job = new Promise<PluginMember[]>((resolve) => release = resolve);
  return { job, release };
}

function context(load: (signal: AbortSignal) => Promise<PluginMember[]>) {
  return {
    owner: {},
    generation: 1,
    isCurrent: () => true,
    sessionSignal: new AbortController().signal,
    load,
  };
}

Deno.test("cached members bypass a full network lane until their TTL expires", async () => {
  let now = 0;
  let calls = 0;
  const lane = new WorkLane(1, 0);
  const members = new MemberLookup(100, lane, () => now);
  const request = context(() => {
    calls++;
    return Promise.resolve(MEMBERS);
  });
  assertEquals(await members.get("cstub-cached", request), MEMBERS);
  const stalled = gate();
  const other = members.get("cstub-other", {
    ...request,
    load: () => stalled.job,
  });
  try {
    assertEquals(lane.active, 1);
    assertEquals(await members.get("cstub-cached", request), MEMBERS);
    assertEquals(calls, 1);
    now = 100;
    await assertRejects(
      () => members.get("cstub-cached", request),
      Error,
      BRIDGE_COMMAND_BUSY_TEXT,
    );
  } finally {
    stalled.release(MEMBERS);
    await other;
  }
  assertEquals(await members.get("cstub-cached", request), MEMBERS);
  assertEquals(calls, 2);
});

Deno.test("panel and web requests for the same session and group share one fetch", async () => {
  let calls = 0;
  const pending = gate();
  const members = new MemberLookup(100);
  const request = context(() => {
    calls++;
    return pending.job;
  });
  const panel = members.get("cstub-group", request);
  const web = members.get("cstub-group", { ...request });
  assertEquals(calls, 1);
  pending.release(MEMBERS);
  assertEquals(await Promise.all([panel, web]), [MEMBERS, MEMBERS]);
  assertEquals(await members.get("cstub-group", request), MEMBERS);
  assertEquals(calls, 1);
});

Deno.test("closing one client keeps the other client's shared lookup alive", async () => {
  const members = new MemberLookup(100);
  const pending = gate();
  const request = context(() => pending.job);
  const closed = new AbortController();
  const panel = members.get("cstub-group", {
    ...request,
    signal: closed.signal,
  });
  const web = members.get("cstub-group", request);
  closed.abort();
  await assertRejects(() => panel, DOMException, "aborted");
  pending.release(MEMBERS);
  assertEquals(await web, MEMBERS);
});

Deno.test("a queued lookup with no clients never starts a network request", async () => {
  const lane = new WorkLane(1, 1);
  const members = new MemberLookup(100, lane);
  const pending = gate();
  const request = context(() => pending.job);
  const first = members.get("cstub-first", request);
  let calls = 0;
  const closed = new AbortController();
  const queued = members.get("cstub-left", {
    ...request,
    signal: closed.signal,
    load: () => {
      calls++;
      return Promise.resolve(MEMBERS);
    },
  });
  assertEquals(lane.pending, 1);
  closed.abort();
  await assertRejects(() => queued, DOMException, "aborted");
  pending.release(MEMBERS);
  await first;
  assertEquals(calls, 0);
  assertEquals(lane.active, 0);
  assertEquals(lane.pending, 0);
});

Deno.test("member cache and in-flight work are isolated by account and generation", async () => {
  const members = new MemberLookup(100);
  const a = gate();
  const b = gate();
  const first = context(() => a.job);
  const other = context(() => b.job);
  const old = members.get("cstub-group", first);
  const next = members.get("cstub-group", other);
  const otherMembers = [{ mid: "ustub-other", name: "Other stub member" }];
  a.release(MEMBERS);
  b.release(otherMembers);
  assertEquals(await old, MEMBERS);
  assertEquals(await next, otherMembers);
  let calls = 0;
  assertEquals(
    await members.get("cstub-group", {
      ...other,
      generation: 2,
      load: () => {
        calls++;
        return Promise.resolve(MEMBERS);
      },
    }),
    MEMBERS,
  );
  assertEquals(calls, 1);
});

Deno.test("invalidation prevents an older fetch from refilling the member cache", async () => {
  const members = new MemberLookup(100);
  const pending = gate();
  let calls = 0;
  const request = context(() => {
    calls++;
    return calls === 1 ? pending.job : Promise.resolve(MEMBERS);
  });
  const old = members.get("cstub-group", request);
  members.clear();
  await members.get("cstub-group", request);
  pending.release([{ mid: "ustub-old", name: "Old stub member" }]);
  await old;
  assertEquals(await members.get("cstub-group", request), MEMBERS);
  assertEquals(calls, 2);
});

Deno.test("session retirement refuses waiters and keeps active work accounted until it settles", async () => {
  const lane = new WorkLane(1, 1);
  const members = new MemberLookup(100, lane);
  const pending = gate();
  const retirement = new AbortController();
  const request = {
    ...context(() => pending.job),
    sessionSignal: retirement.signal,
  };
  const active = members.get("cstub-active", request);
  let queuedCalls = 0;
  const queued = members.get("cstub-queued", {
    ...request,
    load: () => {
      queuedCalls++;
      return Promise.resolve(MEMBERS);
    },
  });
  retirement.abort();
  await assertRejects(() => active, DOMException, "aborted");
  await assertRejects(() => queued, DOMException, "aborted");
  assertEquals(lane.active, 1);
  assertEquals(lane.pending, 0);
  pending.release(MEMBERS);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assertEquals(lane.active, 0);
  assertEquals(queuedCalls, 0);
});

Deno.test("failed lookups are shared but never cached or retried automatically", async () => {
  const members = new MemberLookup(100);
  let calls = 0;
  const refusal = new Error("ABUSE_BLOCK");
  const request = context(() => {
    calls++;
    return Promise.reject(refusal);
  });
  const first = members.get("cstub-group", request);
  const second = members.get("cstub-group", request);
  assertEquals(await Promise.allSettled([first, second]), [
    { status: "rejected", reason: refusal },
    { status: "rejected", reason: refusal },
  ]);
  assertEquals(calls, 1);
  await assertRejects(
    () => members.get("cstub-group", request),
    Error,
    "ABUSE_BLOCK",
  );
  assertEquals(calls, 2);
});
