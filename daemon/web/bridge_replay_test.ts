// Exercise the standalone / named-profile path with real local sockets only.
import { assert, assertEquals } from "@std/assert";
import { TextLineStream } from "@std/streams/text-line-stream";
import { bridge, StateFeed } from "./bridge.ts";
import { loadBlock } from "../slice_helper.ts";
import type { LocalBridgeBus } from "../bridge-contract.ts";
import { Uploads } from "./uploads.ts";

type Frame = Record<string, unknown>;
const state = { bootId: "new", me: { mid: "a" }, login: { status: "ok" } };
const page = {
  bootId: "new",
  streamId: "stable",
  lastSeq: 7,
  oldestSeq: 1,
  truncated: false,
  events: [{ seq: 6 }, { seq: 7 }],
};
const reply = { id: 1, ok: true, data: "browser reply" };

async function write(conn: Deno.UnixConn, frame: Frame) {
  const bytes = new TextEncoder().encode(JSON.stringify(frame) + "\n");
  let offset = 0;
  while (offset < bytes.length) {
    offset += await conn.write(bytes.subarray(offset));
  }
}

async function request(conn: Deno.UnixConn) {
  const lines = conn.readable.pipeThrough(new TextDecoderStream())
    .pipeThrough(new TextLineStream());
  const reader = lines.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  assert(value);
  return JSON.parse(value) as Frame;
}

async function reconnect(options: {
  response: Frame | null;
  live?: Frame[];
  switchAccount?: boolean;
  starting?: boolean;
  ring?: Frame;
  boot?: string;
}) {
  const dir = await Deno.makeTempDir({ prefix: "replay-" });
  const sockPath = `${dir}/sock`, statePath = `${dir}/state.json`;
  const eventsPath = `${dir}/events.json`;
  const daemon = Deno.listen({ transport: "unix", path: sockPath });
  const connections = new Set<() => void>();
  const feed = new StateFeed(statePath);
  const uploads = await Uploads.open(dir);
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (req) => bridge(req, { sockPath, eventsPath, connections, feed, uploads }),
  );
  const frames: Frame[] = [];
  const peers: Deno.UnixConn[] = [];
  const timeout = setTimeout(() => {
    daemon.close();
    for (const close of connections) close();
  }, 5_000);
  let ws: WebSocket | undefined;
  try {
    await Deno.writeTextFile(
      statePath,
      JSON.stringify(
        options.starting ? { ...state, login: { status: "starting" } } : state,
      ),
    );
    if (options.ring) {
      await Deno.writeTextFile(eventsPath, JSON.stringify(options.ring));
    }
    ws = new WebSocket(`ws://127.0.0.1:${server.addr.port}/`, [
      "enil-state-delta-v1",
      `enil-events-v1.${options.boot ?? "old"}.5`,
      "enil-events-v2.stable.5",
    ]);
    const closed = Promise.withResolvers<number>();
    ws.onclose = (event) => closed.resolve(event.code);
    // The page may already have a queued command with the query's id.
    const command = { id: 1, cmd: "categories" };
    ws.onopen = () => ws?.send(JSON.stringify(command));
    ws.onmessage = ({ data }) => {
      const frame = JSON.parse(data);
      frames.push(frame);
      if (frame.data === reply.data) ws?.close();
    };
    const live = await daemon.accept();
    peers.push(live);
    const query = await daemon.accept();
    peers.push(query);
    const req = await request(query);
    assertEquals(req, { id: 1, cmd: "events", sinceSeq: 5, limit: 1_000 });
    for (const frame of options.live ?? []) {
      await write(live, frame);
      await write(query, frame); // Every daemon socket receives the push.
    }
    if (options.switchAccount) {
      await Deno.writeTextFile(
        statePath,
        JSON.stringify({ ...state, me: { mid: "other" } }),
      );
    }
    if (options.response) {
      await write(query, { id: req.id, ...options.response });
    }
    if (options.switchAccount || options.starting) {
      assertEquals(await closed.promise, 4001);
    } else {
      assertEquals(await request(live), command);
      await write(live, reply);
      await closed.promise;
      assertEquals(frames.filter((frame) => "id" in frame), [reply]);
    }
    return frames;
  } finally {
    clearTimeout(timeout);
    for (const close of connections) close();
    ws?.close();
    for (const peer of peers) {
      try {
        peer.close();
      } catch { /* already closed */ }
    }
    daemon.close();
    feed.close();
    uploads.close();
    await server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("only an exact same-boot replay cursor confirms no missed events", async () => {
  const data = { ...page, lastSeq: 5, events: [] };
  const current = await reconnect({
    boot: "new",
    response: { ok: true, data },
  });
  assertEquals(current[0], {
    web: "stream",
    streamId: "stable",
    current: true,
  });
  for (
    const stale of [page, { ...data, truncated: true }, {
      ...data,
      streamId: "other",
    }]
  ) {
    const frames = await reconnect({
      boot: "new",
      response: { ok: true, data: stale },
    });
    assertEquals(frames[0].current, undefined);
  }
});

Deno.test("socket replay distinguishes a restarted head from a lagging same-boot cursor", async () => {
  for (const boot of ["old", "new"]) {
    const data = { ...page, lastSeq: 4, events: [] };
    const frames = await reconnect({ boot, response: { ok: true, data } });
    assertEquals(frames[2].events, {
      bootId: "new",
      streamId: "stable",
      seq: 4,
      events: [],
      truncated: true,
      reason: boot === "old" ? "head-regressed" : "gap",
    });
  }
});

Deno.test("a malformed replay flag cannot confirm the cursor or publish unverified rows", async () => {
  for (
    const data of [
      { ...page, lastSeq: 5, events: [], truncated: "true" },
      { ...page, truncated: 1 },
    ]
  ) {
    const frames = await reconnect({
      boot: "new",
      response: { ok: true, data },
    });
    assertEquals(frames[0].state, state);
    assertEquals(frames[1], {
      web: "events",
      events: {
        bootId: "new",
        events: [],
        seq: 5,
        truncated: true,
        reason: "query-failed",
      },
    });
  }
});

Deno.test("socket v2 replays across boots before live events, chat pushes and browser replies", async () => {
  const live = [
    { event: { seq: 8 }, boot: "new", streamId: "stable" },
    { chat: { mid: "c" }, boot: "new", chatsRevision: 3 },
  ];
  const frames = await reconnect({ response: { ok: true, data: page }, live });
  assertEquals(frames[0], { web: "stream", streamId: "stable" });
  assertEquals(frames[1].state, state);
  assertEquals(frames.slice(2), [
    {
      web: "events",
      events: {
        bootId: "new",
        streamId: "stable",
        seq: 7,
        events: page.events,
      },
    },
    ...live,
    reply,
  ]);
});

Deno.test("concurrent socket replays keep each profile's watermark and rows separate", async () => {
  const [caughtUp, behind] = await Promise.all([
    reconnect({
      response: { ok: true, data: { ...page, lastSeq: 5, events: [] } },
      ring,
    }),
    reconnect({ response: { ok: true, data: page }, ring }),
  ]);
  assertEquals(caughtUp[2].events, {
    bootId: "new",
    streamId: "stable",
    seq: 5,
    events: [],
  });
  assertEquals(behind[2].events, {
    bootId: "new",
    streamId: "stable",
    seq: 7,
    events: page.events,
  });
});

Deno.test("socket v2 flags retention gaps, internal holes and pages short of the log head", async () => {
  for (
    const data of [
      { ...page, truncated: true },
      { ...page, events: [{ seq: 7 }], oldestSeq: 7 },
      { ...page, events: [{ seq: 6 }, { seq: 8 }], lastSeq: 8 },
      {
        ...page,
        lastSeq: 1_006,
        events: Array.from({ length: 1_000 }, (_, i) => ({ seq: i + 6 })),
      },
    ]
  ) {
    const frames = await reconnect({ response: { ok: true, data } });
    assertEquals(frames.find((frame) => frame.web === "events")?.events, {
      bootId: "new",
      streamId: "stable",
      seq: data.lastSeq,
      events: [],
      truncated: true,
      reason: "gap",
    });
  }
});

Deno.test("embedded replay also discards a partial prefix at the high watermark", async () => {
  const mod = await loadBlock<
    {
      createLocalBridgeBus(): LocalBridgeBus;
      failQuery(): void;
      failPage(): void;
      missWrite(): void;
      logout(): void;
    }
  >(
    "localbridge",
    `
    import { replayGap } from "${
      new URL("../bridge-contract.ts", import.meta.url).href
    }";
    const BOOT_ID = "new";
    let client = {};
    const login = {status: "ok"};
    export function logout() { client = null; }
    let eventSeq = 1006;
    function liveEventHead() { return eventSeq; }
    export function missWrite() { eventSeq++; }
    export function failPage() { eventLog.since = () => { throw new Error("busy"); }; }
    export function failQuery() { eventLog.lastSeq = () => { throw new Error("busy"); }; }
    function captureSessionValidity() {return () => true;}
    const eventLog = {
      lastSeq: () => 1006,
      streamId: () => "stable",
      since: (seq) => ({ events: seq === 1006 ? [] : Array.from({ length: 1000 }, (_, i) => ({seq: i + 6})), truncated: false }),
    };
  `,
  );
  const bus = mod.createLocalBridgeBus();
  const cursor = { boot: "new", streamId: "stable", seq: 1006 };
  function confirmed(offered = cursor) {
    let current = false;
    bus.eventsFrame(offered, () => {
      current = true;
    });
    return current;
  }
  assertEquals(confirmed(), true);
  assertEquals(confirmed({ ...cursor, boot: "old" }), false);
  const current = bus.eventsFrame(cursor);
  assert(current);
  assertEquals(JSON.parse(current).events.truncated, undefined);
  const frame = bus.eventsFrame({
    boot: "old",
    streamId: "stable",
    seq: 5,
  });
  assert(frame);
  assertEquals(JSON.parse(frame).events, {
    reason: "gap",
    bootId: "new",
    streamId: "stable",
    seq: 1006,
    events: [],
    truncated: true,
  });
  const lower = bus.eventsFrame({ ...cursor, boot: "old", seq: 1007 });
  assert(lower);
  assertEquals(JSON.parse(lower).events.reason, "head-regressed");
  mod.failPage();
  assertEquals(confirmed(), false);
  mod.missWrite();
  assertEquals(confirmed(), false);
  const missed = bus.eventsFrame(cursor);
  assert(missed);
  assertEquals(JSON.parse(missed).events, {
    reason: "gap",
    bootId: "new",
    streamId: "stable",
    seq: 1006,
    events: [],
    truncated: true,
  });
  mod.failQuery();
  const failure = bus.eventsFrame(cursor);
  assert(failure);
  assertEquals(JSON.parse(failure).events, {
    bootId: "new",
    events: [],
    seq: 1006,
    truncated: true,
    reason: "query-failed",
  });
  mod.logout();
  assertEquals(bus.eventsFrame(cursor), null);
});

const ring = { bootId: "new", events: [{ seq: 5 }, { seq: 6 }] };

Deno.test("a changed stream resets without replaying rows or the ring, even on the same boot", async () => {
  const frames = await reconnect({
    response: { ok: true, data: { ...page, streamId: "other" } },
    boot: "new",
    ring,
  });
  assertEquals(frames[0], { web: "stream", streamId: "other" });
  assertEquals(frames[2], {
    web: "events",
    events: {
      bootId: "new",
      streamId: "other",
      reason: "gap",
      events: [],
      seq: 7,
      truncated: true,
    },
  });
});

Deno.test("socket v2 reloads instead of trusting a leftover same-boot ring", async () => {
  const frames = await reconnect({
    response: { ok: false, error: "unknown cmd: events" },
    boot: "new",
    ring,
  });
  assertEquals(frames[0].state, state);
  assertEquals(frames[1], {
    web: "events",
    events: {
      bootId: "new",
      seq: 5,
      events: [],
      truncated: true,
      reason: "query-failed",
    },
  });
});

Deno.test("a silent daemon times out without losing live pushes or wedging commands", async () => {
  const live = [{ event: { seq: 7 }, boot: "new", streamId: "stable" }];
  const frames = await reconnect({ response: null, boot: "new", ring, live });
  assertEquals(frames.slice(1), [
    {
      web: "events",
      events: {
        bootId: "new",
        seq: 5,
        events: [],
        truncated: true,
        reason: "query-failed",
      },
    },
    ...live,
    reply,
  ]);
});

Deno.test("socket replay cannot bypass logout or cross an account change on one stream", async () => {
  for (
    const response of [
      { ok: false, error: "尚未登入" },
      { ok: false, code: "NOT_LOGGED_IN" },
    ]
  ) {
    const refused = await reconnect({ response, ring });
    assertEquals(refused.map((frame) => frame.web), ["state", undefined]);
  }
  for (
    const staleRing of [
      { ...ring, bootId: "old" },
      { ...ring, streamId: "other" },
    ]
  ) {
    const stale = await reconnect({
      response: { ok: true, data: {} },
      ring: staleRing,
    });
    assertEquals(stale[1].events, {
      reason: "query-failed",
      bootId: "new",
      seq: 5,
      events: [],
      truncated: true,
    });
  }
  const starting = await reconnect({
    starting: true,
    response: { ok: false, code: "NOT_LOGGED_IN" },
    ring,
  });
  assertEquals(starting, []);
  const switched = await reconnect({
    response: { ok: true, data: page },
    switchAccount: true,
    ring,
    live: [{ event: { seq: 8 }, boot: "new", streamId: "stable" }],
  });
  assertEquals(switched, []);
});

class DelayedFeed extends StateFeed {
  readonly entered = Promise.withResolvers<void>();
  readonly gate = Promise.withResolvers<void>();
  readonly postEntered = Promise.withResolvers<void>();
  readonly postGate = Promise.withResolvers<void>();
  readonly #delayPost: boolean;
  readonly #fail: Error | null;

  constructor(
    path: string,
    options?: { delayPost?: boolean; fail?: Error },
  ) {
    super(path);
    this.#delayPost = options?.delayPost ?? false;
    this.#fail = options?.fail ?? null;
  }

  override async add(...args: Parameters<StateFeed["add"]>): Promise<void> {
    this.entered.resolve();
    await this.gate.promise;
    if (this.#fail) throw this.#fail;
    await super.add(...args);
    if (this.#delayPost) {
      this.postEntered.resolve();
      await this.postGate.promise;
    }
  }
}

async function reconnectLocal(options: {
  boot?: string;
  current?: boolean;
  replay?: Frame | null;
  live?: Frame[];
  postLive?: Frame[];
  afterReplyLive?: Frame[];
  switchAccount?: "validity" | "state-only" | "post-seed" | "stream";
  failFeed?: boolean;
  failEventsFrame?: boolean;
  expectClose?: number;
}) {
  const dir = await Deno.makeTempDir({ prefix: "local-replay-" });
  const sockPath = `${dir}/sock`, statePath = `${dir}/state.json`;
  const eventsPath = `${dir}/events.json`;
  const connections = new Set<() => void>();
  const feed = new DelayedFeed(statePath, {
    delayPost: options.switchAccount === "post-seed",
    fail: options.failFeed ? new Error("feed failed") : undefined,
  });
  const uploads = await Uploads.open(dir);
  const liveSinks = new Set<(line: string) => void>();
  let session = 1;
  let streamId = "stable";
  let subscribedCount = 0;
  let unsubscribedCount = 0;
  let connectedCount = 0;
  let releasedCount = 0;
  const emit = (frame: Frame) => {
    const line = JSON.stringify(frame);
    for (const sink of [...liveSinks]) sink(line);
  };
  const replayData = options.replay === undefined
    ? {
      bootId: "new",
      streamId: "stable",
      seq: 7,
      events: page.events,
    }
    : options.replay;
  const localBus: LocalBridgeBus = {
    dispatch(req) {
      return Promise.resolve({ id: req.id, ok: true, data: reply.data });
    },
    ...(options.switchAccount === "state-only" ||
        options.switchAccount === "stream"
      ? {}
      : {
        captureValidity() {
          const accepted = session;
          return () => accepted === session;
        },
      }),
    subscribe(send) {
      subscribedCount++;
      liveSinks.add(send);
      return () => {
        unsubscribedCount++;
        liveSinks.delete(send);
      };
    },
    streamId() {
      return streamId;
    },
    eventsFrame(_cursor, confirmCurrent) {
      if (options.failEventsFrame) throw new Error("eventsFrame failed");
      if (options.current) confirmCurrent?.();
      return replayData
        ? JSON.stringify({ web: "events", events: replayData })
        : null;
    },
    onConnect() {
      connectedCount++;
      return () => {
        releasedCount++;
      };
    },
  };
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (req) =>
      bridge(req, {
        sockPath,
        eventsPath,
        connections,
        feed,
        uploads,
        localBus,
      }),
  );
  const frames: Frame[] = [];
  const timeout = setTimeout(() => {
    feed.gate.resolve();
    feed.postGate.resolve();
    for (const close of connections) close();
  }, 5_000);
  let ws: WebSocket | undefined;
  try {
    await Deno.writeTextFile(statePath, JSON.stringify(state));
    ws = new WebSocket(`ws://127.0.0.1:${server.addr.port}/`, [
      "enil-state-delta-v1",
      `enil-events-v1.${options.boot ?? "old"}.5`,
      "enil-events-v2.stable.5",
    ]);
    const closed = Promise.withResolvers<number>();
    ws.onclose = (event) => closed.resolve(event.code);
    const command = { id: 1, cmd: "categories" };
    ws.onopen = () => ws?.send(JSON.stringify(command));
    let afterSent = false;
    const expectedAfter = options.afterReplyLive?.length ?? 0;
    let afterReceived = 0;
    ws.onmessage = ({ data }) => {
      const frame = JSON.parse(data);
      frames.push(frame);
      if (frame.data === reply.data) {
        if (expectedAfter > 0 && !afterSent) {
          afterSent = true;
          for (const extra of options.afterReplyLive ?? []) emit(extra);
        } else {
          ws?.close();
        }
      } else if (afterSent) {
        afterReceived++;
        if (afterReceived >= expectedAfter) ws?.close();
      }
    };
    await feed.entered.promise;
    for (const frame of options.live ?? []) emit(frame);
    const unsubscribedBeforeRelease = unsubscribedCount;
    const releasedBeforeRelease = releasedCount;
    if (options.switchAccount === "validity") {
      session++;
      await Deno.writeTextFile(
        statePath,
        JSON.stringify({ ...state, me: { mid: "other" } }),
      );
    } else if (options.switchAccount === "state-only") {
      await Deno.writeTextFile(
        statePath,
        JSON.stringify({ ...state, me: { mid: "other" } }),
      );
    } else if (options.switchAccount === "stream") {
      streamId = "other";
    }
    feed.gate.resolve();
    if (options.switchAccount === "post-seed") {
      await feed.postEntered.promise;
      for (const frame of options.postLive ?? []) emit(frame);
      session++;
      feed.postGate.resolve();
    }
    const code = await closed.promise;
    if (options.expectClose !== undefined) {
      assertEquals(code, options.expectClose);
    }
    // Let server-side onclose/cleanup finish before checking counts.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return {
      frames,
      code,
      subscribedCount,
      unsubscribedCount,
      connectedCount,
      releasedCount,
      unsubscribedBeforeRelease,
      releasedBeforeRelease,
    };
  } finally {
    clearTimeout(timeout);
    feed.gate.resolve();
    feed.postGate.resolve();
    for (const close of connections) close();
    ws?.close();
    feed.close();
    uploads.close();
    await server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("localBus delayed feed orders stream, snapshot, replay, buffered live and browser replies", async () => {
  const live = [
    { event: { seq: 8 }, boot: "new", streamId: "stable" },
    { chat: { mid: "c" }, boot: "new", chatsRevision: 3 },
  ];
  const replayed = await reconnectLocal({ live });
  assertEquals(replayed.frames[0], { web: "stream", streamId: "stable" });
  assertEquals(replayed.frames[1].web, "state");
  assertEquals(replayed.frames[1].state, state);
  assertEquals(replayed.frames.slice(2), [
    {
      web: "events",
      events: {
        bootId: "new",
        streamId: "stable",
        seq: 7,
        events: page.events,
      },
    },
    ...live,
    reply,
  ]);
  assertEquals(replayed.unsubscribedCount, replayed.subscribedCount);
  assertEquals(replayed.releasedCount, replayed.connectedCount);

  const liveInvalidatesCurrent = await reconnectLocal({
    boot: "new",
    current: true,
    live: [live[0]],
  });
  assertEquals(liveInvalidatesCurrent.frames[0], {
    web: "stream",
    streamId: "stable",
  });
  assertEquals(liveInvalidatesCurrent.frames[1].web, "state");

  const afterReply = [{ event: { seq: 6 }, boot: "new", streamId: "stable" }];
  const caughtUp = await reconnectLocal({
    boot: "new",
    current: true,
    replay: { bootId: "new", streamId: "stable", seq: 5, events: [] },
    afterReplyLive: afterReply,
  });
  assertEquals(caughtUp.frames[0], {
    web: "stream",
    streamId: "stable",
    current: true,
  });
  assertEquals(caughtUp.frames[1].web, "state");
  assertEquals(caughtUp.frames[1].state, state);
  assertEquals(caughtUp.frames.slice(2), [
    {
      web: "events",
      events: {
        bootId: "new",
        streamId: "stable",
        seq: 5,
        events: [],
      },
    },
    reply,
    ...afterReply,
  ]);
});

Deno.test("localBus guards buffered live pushes across account changes", async () => {
  const live = [{ event: { seq: 8 }, boot: "new", streamId: "stable" }];
  for (
    const switchAccount of ["validity", "state-only", "stream"] as const
  ) {
    const res = await reconnectLocal({
      live,
      switchAccount,
      expectClose: 4001,
    });
    assertEquals(res.frames, [], switchAccount);
    assertEquals(res.unsubscribedCount, res.subscribedCount, switchAccount);
    assertEquals(res.releasedCount, res.connectedCount, switchAccount);
  }
  const postSeed = await reconnectLocal({
    switchAccount: "post-seed",
    postLive: live,
    expectClose: 4001,
  });
  assertEquals(
    postSeed.frames.some((frame) =>
      frame.web === "events" || "event" in frame || "id" in frame
    ),
    false,
  );
  assertEquals(postSeed.unsubscribedCount, postSeed.subscribedCount);
  assertEquals(postSeed.releasedCount, postSeed.connectedCount);
});

Deno.test("localBus bounds buffered live pushes and cleans up on overflow or handshake errors", async () => {
  const many = Array.from({ length: 1_001 }, (_, i) => ({
    event: { seq: i + 8 },
    boot: "new",
    streamId: "stable",
  }));
  const countOverflow = await reconnectLocal({
    live: many,
    expectClose: 4002,
  });
  assertEquals(countOverflow.frames, []);
  assertEquals(countOverflow.unsubscribedBeforeRelease, 1);
  assertEquals(countOverflow.releasedBeforeRelease, 1);
  assertEquals(countOverflow.unsubscribedCount, countOverflow.subscribedCount);
  assertEquals(countOverflow.releasedCount, countOverflow.connectedCount);

  const big = "x".repeat(1024 * 1024);
  const byteOverflow = await reconnectLocal({
    live: Array.from({ length: 5 }, (_, i) => ({
      event: { seq: i + 8, text: big },
      boot: "new",
      streamId: "stable",
    })),
    expectClose: 4002,
  });
  assertEquals(byteOverflow.frames, []);
  assertEquals(byteOverflow.unsubscribedBeforeRelease, 1);
  assertEquals(byteOverflow.releasedBeforeRelease, 1);

  const feedErr = await reconnectLocal({
    failFeed: true,
    expectClose: 4001,
  });
  assertEquals(feedErr.frames, []);
  assertEquals(feedErr.unsubscribedCount, feedErr.subscribedCount);
  assertEquals(feedErr.releasedCount, feedErr.connectedCount);

  const replayErr = await reconnectLocal({
    failEventsFrame: true,
    expectClose: 4001,
  });
  assertEquals(replayErr.frames, []);
  assertEquals(replayErr.unsubscribedCount, replayErr.subscribedCount);
  assertEquals(replayErr.releasedCount, replayErr.connectedCount);
});
