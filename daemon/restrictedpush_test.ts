/**
 * The restriction halt against linejs' real pusher loop.
 *
 * Aborting listen() only closes the consumer streams; the producer is
 * Polling.initLegyPusher (vendor base/polling/mod.ts:158), a
 * `while (client.authToken)` loop that opens a new /PUSH connection every
 * ~4s, refused or not. The halt must leave that loop making zero requests,
 * and a lift must let the next listen() open one again.
 *
 * The vendored BaseClient runs with a counting fetch in place of the network;
 * the restriction and watchdog blocks are the daemon's own, sliced as in
 * restriction_test.ts, with the real client behind the stub session.
 *
 *   deno test -A restrictedpush_test.ts
 */
import { assert, assertEquals } from "@std/assert";
import { BaseClient, InternalError } from "@evex/linejs/base";
import { Client } from "@evex/linejs";
import type { Operation } from "@evex/linejs-types";
import { TCompactProtocol } from "thrift";
import { loadBlocks } from "./slice_helper.ts";
import { automaticWorkCancelled, inPushWork } from "./modules/session.ts";

interface Module {
  calls: { listen: number };
  lastPushAt: number;
  linkEdges: string[];
  link: { push: string } | null;
  onPushLog(type: string, data: unknown, loopAlive: boolean): void;
  restriction: { code: string; since: number } | null;
  haltForRestriction(error: unknown): void;
  liftRestriction(): void;
  reconnectPush(reason: "manual"): Promise<void>;
  setClient(client: Client | null): void;
  startListen(): AbortController;
}

/** One vendor pusher turn: connect (~0.3s), fail, sleep 4s, connect again. */
const PUSHER_TURN_MS = 4_500;

async function loadModule() {
  const prelude = `
type Json = Record<string, unknown>;
type LoginState = { status: string; reason?: string };
type LinkState = { push: string; since: number; reason?: string; code?: string };
type Client = import("@evex/linejs").Client;
export const calls = { listen: 0, refresh: 0, write: 0 };
const console = { error(..._a: unknown[]) {}, log(..._a: unknown[]) {} };
export const PUSH_STALE_MS = 180_000;
export const RECONNECT_BASE_MS = 1_000;
export const RECONNECT_CAP_MS = 60_000;
export const PUSH_REINIT_GRACE_MS = 5;
export let lastPushAt = 0;
let lastReconnectAt = 0;
let reconnectAttempts = 0;
let nextReconnectAt = 0;
let forceFullRefresh = true;
function setForceFullRefresh(value: boolean) { forceFullRefresh = value; }
export let login: LoginState = { status: "ok" };
export let link: LinkState | null = { push: "down", since: 1 };
export let listenAbort: AbortController | null = null;
export let restriction: { code: string; since: number } | null = null;
export const linkEdges: string[] = [];
function setLink(next: LinkState | null) {
  if (next) linkEdges.push(next.push);
  link = next;
}
import {
  automaticWorkSignal,
  cancelAutomaticWork,
  client,
  listenForPush,
  sessionGeneration,
  setClient,
  waitForAutomaticWork,
} from "${new URL("./modules/session.ts", import.meta.url).href}";
function setListenAbort(ctrl: AbortController) { listenAbort = ctrl; return ctrl; }
function abortListen() { listenAbort?.abort(); listenAbort = null; }
export function startListen() {
  const ctrl = setListenAbort(new AbortController());
  calls.listen++;
  listenForPush(client!, ctrl.signal);
  return ctrl;
}
export { setClient };
function writeState(): Promise<void> { calls.write++; return Promise.resolve(); }
function refreshChats(): Promise<void> { calls.refresh++; return Promise.resolve(); }
function errorLine(e: unknown) { return String((e as Error).message ?? e); }
// The file is restriction_test.ts's concern; this test is about the pusher.
function saveRestriction(_held: { code: string; since: number }) {}
function eraseRestriction() {}
export { haltForRestriction, liftRestriction, reconnectPush, onPushLog };
`;
  return await loadBlocks<Module>(
    ["loginerror", "restriction", "watchdog", "pushlog"],
    prelude,
  );
}

/**
 * Count each /PUSH request, optionally deliver one frame, then end the
 * response so a running producer would retry after its four-second sleep.
 */
function countingTransport(frame?: Uint8Array) {
  const counts = { push: 0, other: 0 };
  const fetch = (req: Request): Response => {
    if (!req.url.includes("/PUSH/")) {
      counts.other++;
      throw new Error(`unexpected request ${req.url}`);
    }
    counts.push++;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        if (frame) c.enqueue(frame);
        c.close();
      },
    });
    return new Response(body, { status: 200 });
  };
  return { counts, fetch };
}

function refused(code: string) {
  return {
    name: "RequestError",
    message: `Request internal failed, x(/S4) -> {"code":"${code}"}`,
    data: { code },
  };
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await delay(50);
}

Deno.test("a ping read from the transport advances the watchdog clock", async () => {
  // Three-byte ping payload, ACK required, ping ID 1.
  const { counts, fetch } = countingTransport(
    new Uint8Array([0, 3, 1, 2, 0, 1]),
  );
  const base = new BaseClient({ device: "ANDROIDSECONDARY", fetch });
  const m = await loadModule();
  m.setClient(new Client(base));
  base.on("log", ({ type, data }) => m.onPushLog(type, data, true));
  await base.push.initializeConn();
  assertEquals(m.lastPushAt, 0);
  assertEquals(m.link?.push, "down");
  await base.push.InitAndRead([8]);
  assertEquals(counts, { push: 1, other: 0 });
  assertEquals(base.push.currPingId, 1);
  assert(m.lastPushAt > 0);
  assertEquals(m.link?.push, "up");
});

Deno.test("repeated maintenance backs off and pings cannot restore Talk before sync", async () => {
  const m = await loadModule();
  const replies: Uint8Array[] = [];
  const times: number[] = [];
  let attempts = 0;
  const base = new BaseClient({
    device: "ANDROIDSECONDARY",
    fetch: () => {
      times.push(performance.now());
      const reply = replies[attempts++];
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            // Leave the response open. Only the client can end the failed turn.
            if (reply) controller.enqueue(reply);
          },
        }),
      );
    },
  });
  const frame = (payload: Uint8Array) =>
    base.push.buildRequest(3, new Uint8Array([0x80, 1, ...payload]));
  // Two maintenance replies, then a full sync with nextRevision 42. Each
  // connection starts with id 1. The second one receives a ping first.
  const maintenance = frame(base.thrift.writeThrift(
    [[12, 1, [[8, 1, 33]]]],
    "sync",
    TCompactProtocol,
  ));
  const ping = base.push.buildRequest(1, new Uint8Array([2, 0, 1]));
  replies.push(
    maintenance,
    new Uint8Array([...ping, ...maintenance]),
    frame(
      base.thrift.writeThrift(
        [[12, 0, [[12, 2, [[10, 2, 42]]]]]],
        "sync",
        TCompactProtocol,
      ),
    ),
  );
  base.authToken = "fixture";
  base.poll.listenTarget = [8];
  m.setClient(new Client(base));
  base.on(
    "log",
    ({ type, data }) => m.onPushLog(type, data, base.poll.islisten),
  );
  const loop = base.poll.initLegyPusher();
  try {
    await until(() => m.lastPushAt > 0 && !base.push.conns.length, 2_000);
    assertEquals(m.restriction, null);
    assertEquals(m.link?.push, "down");
    assertEquals(attempts, 1);
    assertEquals(base.push.maintenanceRetryMs, 4_000);
    await until(() => attempts === 2 && !base.push.conns.length, 6_000);
    assertEquals(base.push.currPingId, 1);
    assertEquals(base.push.maintenanceRetryMs, 8_000);
    assertEquals(m.linkEdges, ["up", "down"]);
    await until(() => Number(base.poll.sync.talk.revision) === 42, 10_000);
    assertEquals(Number(base.poll.sync.talk.revision), 42);
    assertEquals(attempts, 3);
    assert(times[1] - times[0] >= 3_900);
    assert(times[2] - times[1] >= 7_900);
    assertEquals(base.push.maintenanceRetryMs, 0);
    assertEquals(m.linkEdges, ["up", "down", "up"]);
    assertEquals(m.link?.push, "up");
    assertEquals(Object.keys(base.push.signOnRequests), ["2"]);
  } finally {
    base.authToken = undefined;
    await base.push.conns[0]?.close();
    await loop;
  }
});

Deno.test("push sync refusals halt before another connection can open", async () => {
  const codes = { ABUSE_BLOCK: 35, EXCESSIVE_ACCESS: 4, BANNED: 107 };
  for (const [code, value] of Object.entries(codes)) {
    const { counts, fetch } = countingTransport();
    const base = new BaseClient({ device: "ANDROIDSECONDARY", fetch });
    const m = await loadModule();
    m.setClient(new Client(base));
    base.on("log", ({ type, data }) => m.onPushLog(type, data, true));
    const conn = await base.push.initializeConn();
    base.push.signOnRequests[1] = [8, "sync", null];
    const response = base.thrift.writeThrift(
      [[12, 1, [[8, 1, value]]]],
      "sync",
      TCompactProtocol,
    );
    // The final response and a ping requiring an ack arrive in one read.
    const refusal = base.push.buildRequest(
      3,
      new Uint8Array([0x80, 1, ...response]),
    );
    const ping = base.push.buildRequest(1, new Uint8Array([2, 0, 3]));
    conn.onDataReceived(new Uint8Array([...refusal, ...ping]));
    assertEquals(m.restriction?.code, code);
    assertEquals(base.push.maintenanceRetryMs, 0);
    assertEquals(base.push.currPingId, 0, "the halt also stops queued frames");
    assertEquals(conn.reqStream?.abort.signal.aborted, true);
    await base.push.initializeConn().catch(() => {});
    assertEquals(counts.push, 1);
  }
});

for (const lift of [false, true]) {
  Deno.test(`reconnect delivers events during grace, restriction lifted = ${lift}`, async () => {
    const { counts, fetch } = countingTransport();
    const base = new BaseClient({ device: "ANDROIDSECONDARY", fetch });
    base.authToken = "fixture";
    const c = new Client(base);
    const m = await loadModule();
    m.setClient(c);
    const delivered: string[] = [];
    const cancelledByEvent: Array<
      { kind: string; inPush: boolean; cancelled: boolean }
    > = [];
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const edited = Promise.withResolvers<void>();
    let original = true;
    base.e2ee.decryptE2EEMessage = async (message) => {
      if (original) {
        original = false;
        started.resolve();
        await release.promise;
        cancelledByEvent.push({
          kind: "original",
          inPush: inPushWork(),
          cancelled: automaticWorkCancelled(),
        });
      } else {
        cancelledByEvent.push({
          kind: "edit",
          inPush: inPushWork(),
          cancelled: automaticWorkCancelled(),
        });
      }
      return message;
    };
    c.on("message", () => delivered.push("original"));
    c.on("message:edit", () => {
      delivered.push("edit");
      edited.resolve();
    });
    const reader = m.startListen();
    const message = { id: "1" };
    base.push.opStream.enqueue(
      { type: "RECEIVE_MESSAGE", message } as Operation,
    );
    await started.promise;
    const reconnect = m.reconnectPush("manual");
    let resumed: Promise<void> | undefined;
    assertEquals(
      reader.signal.aborted,
      false,
      "keep the reader and its in-flight decryption",
    );
    if (lift) {
      m.haltForRestriction(refused("ABUSE_BLOCK"));
      assertEquals(reader.signal.aborted, true);
      m.liftRestriction();
      resumed = m.reconnectPush("manual");
    }
    base.push.opStream.enqueue(
      { type: "NOTIFIED_EDIT_MESSAGE", message } as Operation,
    );
    // End the fake producer after its first attempt, without waiting for retry.
    base.authToken = undefined;
    await reconnect;
    await resumed;
    assertEquals(delivered, []);
    release.resolve();
    await edited.promise;
    assertEquals(delivered, ["original", "edit"]);
    assertEquals(cancelledByEvent, [
      { kind: "original", inPush: true, cancelled: lift },
      { kind: "edit", inPush: true, cancelled: false },
    ]);
    assertEquals(counts.push, 1);
    assertEquals(base.push.conns.length, 0);
    m.setClient(null);
  });
}

Deno.test({
  name: "the pusher loop opens no /PUSH connection while restricted",
  // The vendor loop sleeps between turns and nothing can await it; the token
  // is cleared at the end so it winds down on its own after the test.
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const { counts, fetch } = countingTransport();
    const base = new BaseClient({ device: "ANDROIDSECONDARY", fetch });
    base.authToken = "token-under-test";
    const c = new Client(base);
    const m = await loadModule();
    m.setClient(c);
    m.startListen();
    await until(() => counts.push >= 1, 2_000);
    assertEquals(counts.push, 1, "listen() opened the push connection");

    m.haltForRestriction(refused("ABUSE_BLOCK"));
    const atHalt = counts.push;
    // Two full turns: a loop still running would have reconnected twice.
    await delay(2 * PUSHER_TURN_MS + 500);
    assertEquals(
      counts.push - atHalt,
      0,
      "no /PUSH connect while restricted",
    );
    assertEquals(base.poll.islisten, false, "the vendor loop has ended");

    m.liftRestriction();
    const atLift = counts.push;
    await m.reconnectPush("manual");
    await until(() => counts.push > atLift, PUSHER_TURN_MS);
    assertEquals(counts.push - atLift, 1, "the lift let listen() reconnect");
    assertEquals(counts.other, 0, "only the push path ever went out");

    base.authToken = undefined;
    base.push.conns[0]?.close();
    await delay(PUSHER_TURN_MS);
    assertEquals(base.poll.islisten, false, "the loop wound down for exit");
  },
});

Deno.test("non-maintenance Talk sync refusals back off and recover on resume", async () => {
  const m = await loadModule();
  const replies: Uint8Array[] = [];
  const times: number[] = [];
  let attempts = 0;
  const base = new BaseClient({
    device: "ANDROIDSECONDARY",
    fetch: () => {
      times.push(performance.now());
      const reply = replies[attempts++];
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (reply) controller.enqueue(reply);
          },
        }),
      );
    },
  });
  const frame = (payload: Uint8Array) =>
    base.push.buildRequest(3, new Uint8Array([0x80, 1, ...payload]));
  const internalError = frame(base.thrift.writeThrift(
    [[12, 1, [[8, 1, 20]]]], // INTERNAL_ERROR
    "sync",
    TCompactProtocol,
  ));
  replies.push(
    internalError,
    internalError,
    frame(
      base.thrift.writeThrift(
        [[12, 0, [[12, 2, [[10, 2, 77]]]]]],
        "sync",
        TCompactProtocol,
      ),
    ),
  );
  base.authToken = "fixture";
  base.poll.listenTarget = [8];
  m.setClient(new Client(base));
  base.on(
    "log",
    ({ type, data }) => m.onPushLog(type, data, base.poll.islisten),
  );
  const loop = base.poll.initLegyPusher();
  try {
    await until(() => attempts === 1 && !base.push.conns.length, 2_000);
    assertEquals(m.restriction, null);
    assertEquals(m.link?.push, "down");
    assertEquals(base.push.maintenanceRetryMs, 4_000);
    await until(() => attempts === 2 && !base.push.conns.length, 6_000);
    assertEquals(base.push.maintenanceRetryMs, 8_000);
    await until(() => Number(base.poll.sync.talk.revision) === 77, 10_000);
    assertEquals(attempts, 3);
    assert(times[1] - times[0] >= 3_900);
    assert(times[2] - times[1] >= 7_900);
    assertEquals(base.push.maintenanceRetryMs, 0);
    assertEquals(m.link?.push, "up");
  } finally {
    base.authToken = undefined;
    await base.push.conns[0]?.close();
    await loop;
  }
});

Deno.test("MUST_REFRESH_V3_TOKEN refreshes authToken before reconnecting /PUSH", async () => {
  const m = await loadModule();
  const seenTokens: Array<string | null> = [];
  const replies: Uint8Array[] = [];
  let attempts = 0;
  let refreshCalls = 0;
  const base = new BaseClient({
    device: "ANDROIDSECONDARY",
    fetch: (req) => {
      seenTokens.push(req.headers.get("x-line-access"));
      const reply = replies[attempts++];
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (reply) controller.enqueue(reply);
          },
        }),
      );
    },
  });
  const frame = (payload: Uint8Array) =>
    base.push.buildRequest(3, new Uint8Array([0x80, 1, ...payload]));
  replies.push(
    frame(base.thrift.writeThrift(
      [[12, 1, [[8, 1, 119]]]], // MUST_REFRESH_V3_TOKEN
      "sync",
      TCompactProtocol,
    )),
    frame(
      base.thrift.writeThrift(
        [[12, 0, [[12, 2, [[10, 2, 88]]]]]],
        "sync",
        TCompactProtocol,
      ),
    ),
  );
  base.authToken = "initial-token";
  base.auth.tryRefreshToken = () => {
    refreshCalls++;
    base.authToken = "refreshed-token";
    return Promise.resolve();
  };
  base.poll.listenTarget = [8];
  m.setClient(new Client(base));
  base.on(
    "log",
    ({ type, data }) => m.onPushLog(type, data, base.poll.islisten),
  );
  const loop = base.poll.initLegyPusher();
  try {
    await until(() => Number(base.poll.sync.talk.revision) === 88, 7_000);
    assertEquals(attempts, 2);
    assertEquals(refreshCalls, 1);
    assertEquals(seenTokens, ["initial-token", "refreshed-token"]);
    assertEquals(base.push.maintenanceRetryMs, 0);
    assertEquals(m.link?.push, "up");
  } finally {
    base.authToken = undefined;
    await base.push.conns[0]?.close();
    await loop;
  }
});

Deno.test("MUST_REFRESH_V3_TOKEN refresh failure ends pusher without reconnecting", async () => {
  const m = await loadModule();
  let attempts = 0;
  const base = new BaseClient({
    device: "ANDROIDSECONDARY",
    fetch: () => {
      attempts++;
      const reply = base.push.buildRequest(
        3,
        new Uint8Array([
          0x80,
          1,
          ...base.thrift.writeThrift(
            [[12, 1, [[8, 1, 119]]]],
            "sync",
            TCompactProtocol,
          ),
        ]),
      );
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(reply);
          },
        }),
      );
    },
  });
  base.authToken = "expired-token";
  base.auth.tryRefreshToken = () =>
    Promise.reject(new InternalError("RefreshError", "refreshToken not found"));
  base.poll.listenTarget = [8];
  m.setClient(new Client(base));
  base.on(
    "log",
    ({ type, data }) => m.onPushLog(type, data, base.poll.islisten),
  );
  await base.poll.initLegyPusher();
  assertEquals(attempts, 1);
  assertEquals(base.authToken, undefined);
  assertEquals(base.poll.islisten, false);
  assertEquals(m.link?.push, "down");
  assertEquals(m.calls.listen, 0);
});

Deno.test("permanent auth sign-on refusals stop /PUSH immediately without backoff", async () => {
  for (const code of [8, 1]) { // NOT_AUTHORIZED_DEVICE, AUTHENTICATION_FAILED
    const m = await loadModule();
    let attempts = 0;
    const base = new BaseClient({
      device: "ANDROIDSECONDARY",
      fetch: () => {
        attempts++;
        const reply = base.push.buildRequest(
          3,
          new Uint8Array([
            0x80,
            1,
            ...base.thrift.writeThrift(
              [[12, 1, [[8, 1, code]]]],
              "sync",
              TCompactProtocol,
            ),
          ]),
        );
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(reply);
            },
          }),
        );
      },
    });
    base.authToken = "dead-token";
    base.poll.listenTarget = [8];
    m.setClient(new Client(base));
    base.on(
      "log",
      ({ type, data }) => m.onPushLog(type, data, base.poll.islisten),
    );
    await base.poll.initLegyPusher();
    assertEquals(attempts, 1);
    assertEquals(base.push.maintenanceRetryMs, 0);
    assertEquals(base.authToken, undefined);
    assertEquals(base.poll.islisten, false);
    assertEquals(m.link?.push, "down");
    assertEquals(m.calls.listen, 0);
  }
});

Deno.test("MUST_REFRESH_V3_TOKEN failing with EXCESSIVE_ACCESS halts while preserving authToken for manual recovery", async () => {
  const m = await loadModule();
  let attempts = 0;
  let restrictedOnce = true;
  const replies: Uint8Array[] = [];
  const base = new BaseClient({
    device: "ANDROIDSECONDARY",
    fetch: () => {
      attempts++;
      const reply = replies.shift();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (reply) controller.enqueue(reply);
          },
        }),
      );
    },
  });
  const frame = (payload: Uint8Array) =>
    base.push.buildRequest(3, new Uint8Array([0x80, 1, ...payload]));
  replies.push(
    frame(base.thrift.writeThrift(
      [[12, 1, [[8, 1, 119]]]], // MUST_REFRESH_V3_TOKEN
      "sync",
      TCompactProtocol,
    )),
    frame(base.thrift.writeThrift(
      [[12, 0, [[12, 2, [[10, 2, 99]]]]]],
      "sync",
      TCompactProtocol,
    )),
  );
  base.authToken = "live-token";
  base.auth.tryRefreshToken = () => {
    if (restrictedOnce) {
      restrictedOnce = false;
      return Promise.reject(
        new InternalError(
          "RequestError",
          'Request internal failed -> {"code":"EXCESSIVE_ACCESS"}',
          { code: "EXCESSIVE_ACCESS" },
        ),
      );
    }
    return Promise.resolve();
  };
  base.poll.listenTarget = [8];
  m.setClient(new Client(base));
  base.on(
    "log",
    ({ type, data }) => m.onPushLog(type, data, base.poll.islisten),
  );
  await base.poll.initLegyPusher();
  assertEquals(attempts, 1);
  assertEquals(m.restriction?.code, "EXCESSIVE_ACCESS");
  assertEquals(base.authToken, "live-token");
  assertEquals(base.poll.islisten, false);
  assertEquals(m.calls.listen, 0);

  m.liftRestriction();
  await m.reconnectPush("manual");
  try {
    await until(() => Number(base.poll.sync.talk.revision) === 99, 3_000);
    assertEquals(Number(base.poll.sync.talk.revision), 99);
    assertEquals(attempts, 2);
  } finally {
    base.authToken = undefined;
    await base.push.conns[0]?.close();
  }
});

Deno.test("MUST_REFRESH_V3_TOKEN skips duplicate refresh when authToken already rotated", async () => {
  const m = await loadModule();
  const seenTokens: Array<string | null> = [];
  let attempts = 0;
  let refreshRpcCalls = 0;
  const replies: Uint8Array[] = [];
  const base = new BaseClient({
    device: "ANDROIDSECONDARY",
    fetch: (req) => {
      seenTokens.push(req.headers.get("x-line-access"));
      attempts++;
      const reply = replies.shift();
      if (attempts === 1) {
        // Concurrent Talk RPC already rotated authToken while /PUSH held initial-token.
        base.authToken = "already-rotated";
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (reply) controller.enqueue(reply);
          },
        }),
      );
    },
  });
  const frame = (payload: Uint8Array) =>
    base.push.buildRequest(3, new Uint8Array([0x80, 1, ...payload]));
  replies.push(
    frame(base.thrift.writeThrift(
      [[12, 1, [[8, 1, 119]]]], // MUST_REFRESH_V3_TOKEN
      "sync",
      TCompactProtocol,
    )),
    frame(base.thrift.writeThrift(
      [[12, 0, [[12, 2, [[10, 2, 101]]]]]],
      "sync",
      TCompactProtocol,
    )),
  );
  base.authToken = "initial-token";
  base.auth.refresh = () => {
    refreshRpcCalls++;
    return Promise.reject(new Error("duplicate refresh should not run"));
  };
  base.poll.listenTarget = [8];
  m.setClient(new Client(base));
  base.on(
    "log",
    ({ type, data }) => m.onPushLog(type, data, base.poll.islisten),
  );
  const loop = base.poll.initLegyPusher();
  try {
    await until(() => Number(base.poll.sync.talk.revision) === 101, 7_000);
    assertEquals(attempts, 2);
    assertEquals(refreshRpcCalls, 0);
    assertEquals(seenTokens, ["initial-token", "already-rotated"]);
    assertEquals(m.link?.push, "up");
  } finally {
    base.authToken = undefined;
    await base.push.conns[0]?.close();
    await loop;
  }
});

Deno.test("MUST_REFRESH_V3_TOKEN failing with AccessTokenRefreshException INVALID_REQUEST stops /PUSH and clears authToken", async () => {
  const m = await loadModule();
  let attempts = 0;
  const base = new BaseClient({
    device: "ANDROIDSECONDARY",
    fetch: () => {
      attempts++;
      const reply = base.push.buildRequest(
        3,
        new Uint8Array([
          0x80,
          1,
          ...base.thrift.writeThrift(
            [[12, 1, [[8, 1, 119]]]], // MUST_REFRESH_V3_TOKEN
            "sync",
            TCompactProtocol,
          ),
        ]),
      );
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(reply);
          },
        }),
      );
    },
  });
  base.authToken = "expired-token";
  base.auth.tryRefreshToken = () =>
    Promise.reject(
      new InternalError(
        "RequestError",
        'Request internal failed, refresh(/EXT/auth/tokenrefresh/v1) -> {"accessTokenRefreshException":{"errorCode":"INVALID_REQUEST"}}',
        { accessTokenRefreshException: { errorCode: "INVALID_REQUEST" } },
      ),
    );
  base.poll.listenTarget = [8];
  m.setClient(new Client(base));
  base.on(
    "log",
    ({ type, data }) => m.onPushLog(type, data, base.poll.islisten),
  );
  await base.poll.initLegyPusher();
  assertEquals(attempts, 1);
  assertEquals(base.authToken, undefined);
  assertEquals(base.poll.islisten, false);
  assertEquals(m.link?.push, "down");
  assertEquals(m.calls.listen, 0);
});

Deno.test("MUST_REFRESH_V3_TOKEN failing with AccessTokenRefreshException RETRY_REQUIRED preserves authToken and retries", async () => {
  const m = await loadModule();
  let attempts = 0;
  let transientOnce = true;
  const replies: Uint8Array[] = [];
  const base = new BaseClient({
    device: "ANDROIDSECONDARY",
    fetch: () => {
      attempts++;
      const reply = replies.shift();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (reply) controller.enqueue(reply);
          },
        }),
      );
    },
  });
  const frame = (payload: Uint8Array) =>
    base.push.buildRequest(3, new Uint8Array([0x80, 1, ...payload]));
  replies.push(
    frame(base.thrift.writeThrift(
      [[12, 1, [[8, 1, 119]]]], // MUST_REFRESH_V3_TOKEN
      "sync",
      TCompactProtocol,
    )),
    frame(base.thrift.writeThrift(
      [[12, 0, [[12, 2, [[10, 2, 103]]]]]],
      "sync",
      TCompactProtocol,
    )),
  );
  base.authToken = "live-token";
  base.auth.tryRefreshToken = () => {
    if (transientOnce) {
      transientOnce = false;
      return Promise.reject(
        new InternalError(
          "RequestError",
          'Request internal failed, refresh(/EXT/auth/tokenrefresh/v1) -> {"accessTokenRefreshException":{"errorCode":"RETRY_REQUIRED"}}',
          { accessTokenRefreshException: { errorCode: "RETRY_REQUIRED" } },
        ),
      );
    }
    return Promise.resolve();
  };
  base.poll.listenTarget = [8];
  m.setClient(new Client(base));
  base.on(
    "log",
    ({ type, data }) => m.onPushLog(type, data, base.poll.islisten),
  );
  const loop = base.poll.initLegyPusher();
  try {
    await until(() => Number(base.poll.sync.talk.revision) === 103, 7_000);
    assertEquals(attempts, 2);
    assertEquals(base.authToken, "live-token");
    assertEquals(m.restriction, null);
    assertEquals(m.link?.push, "up");
  } finally {
    base.authToken = undefined;
    await base.push.conns[0]?.close();
    await loop;
  }
});
