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
      events: { bootId: "new", events: [], seq: 5, truncated: true },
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
    });
  }
});

Deno.test("embedded replay also discards a partial prefix at the high watermark", async () => {
  const mod = await loadBlock<
    {
      createLocalBridgeBus(): LocalBridgeBus;
      missWrite(): void;
      logout(): void;
    }
  >(
    "localbridge",
    `
    const BOOT_ID = "new";
    let client = {};
    const login = {status: "ok"};
    export function logout() { client = null; }
    let eventSeq = 1006;
    export function missWrite() { eventSeq++; }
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
  assertEquals(bus.eventsCurrent?.(cursor), true);
  assertEquals(bus.eventsCurrent?.({ ...cursor, boot: "old" }), false);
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
    bootId: "new",
    streamId: "stable",
    seq: 1006,
    events: [],
    truncated: true,
  });
  mod.missWrite();
  assertEquals(bus.eventsCurrent?.(cursor), false);
  const missed = bus.eventsFrame(cursor);
  assert(missed);
  assertEquals(JSON.parse(missed).events, {
    bootId: "new",
    streamId: "stable",
    seq: 1006,
    events: [],
    truncated: true,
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
    events: { bootId: "new", seq: 5, events: [], truncated: true },
  });
});

Deno.test("a silent daemon times out without losing live pushes or wedging commands", async () => {
  const live = [{ event: { seq: 7 }, boot: "new", streamId: "stable" }];
  const frames = await reconnect({ response: null, boot: "new", ring, live });
  assertEquals(frames.slice(1), [
    {
      web: "events",
      events: { bootId: "new", seq: 5, events: [], truncated: true },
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
