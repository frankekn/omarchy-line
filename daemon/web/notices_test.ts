/**
 * GET /api/notices: who may open it, what a frame looks like, the heartbeat
 * bounds, and the Last-Event-ID catch-up.
 *
 *   deno test -A web/notices_test.ts
 */
import { assert, assertEquals } from "@std/assert";
import {
  HEARTBEAT_DEFAULT_S,
  heartbeatSeconds,
  type NoticeEntry,
  type NoticeFeed,
  noticeFrame,
} from "./notices.ts";
import { createWeb } from "./server.ts";

const KEY = "test-key-0123456789abcdef";
const ADDR = "100.64.0.1:3440";

function fakeFeed() {
  const ring: NoticeEntry[] = [];
  const listeners = new Set<(entry: NoticeEntry) => void>();
  const feed: NoticeFeed = {
    since(lastId) {
      if (lastId === "gone") return { entries: ring.slice(), gap: true };
      const at = ring.findIndex((n) => n.id === lastId);
      return { entries: at < 0 ? [] : ring.slice(at + 1), gap: false };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const publish = (entry: NoticeEntry) => {
    ring.push(entry);
    for (const listener of listeners) listener(entry);
  };
  return { feed, publish, listeners };
}

async function fixture(notices?: NoticeFeed) {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-notices-" });
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const web = await createWeb({
    addr: ADDR,
    key: KEY,
    stateDir,
    log: () => {},
    notices,
  });
  const res = await web.handle(
    new Request(`http://${ADDR}/api/signin`, {
      method: "POST",
      body: JSON.stringify({ key: KEY }),
      headers: { origin: `http://${ADDR}`, host: ADDR },
    }),
  );
  const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
  return {
    web,
    cookie,
    async done() {
      web.close();
      await Deno.remove(stateDir, { recursive: true });
    },
  };
}

function open(
  web: Awaited<ReturnType<typeof createWeb>>,
  path: string,
  headers: Record<string, string>,
) {
  return web.handle(new Request(`http://${ADDR}${path}`, { headers }));
}

/** Reads until `want` frames (blank-line separated) have arrived. */
async function frames(res: Response, want: number): Promise<string[]> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (text.split("\n\n").length - 1 < want) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  reader.releaseLock();
  return text.split("\n\n").slice(0, want);
}

const NOTICE = {
  id: "boot.1",
  kind: "notice",
  chat: "c1",
  msg: "1001",
  title: "room",
  body: "hi",
};

Deno.test("a frame is id, event and one JSON line without the id", () => {
  assertEquals(
    noticeFrame(NOTICE),
    'id: boot.1\nevent: notice\ndata: {"chat":"c1","msg":"1001",' +
      '"title":"room","body":"hi"}\n\n',
  );
  // A newline in a message must not end the data line early.
  const frame = noticeFrame({ ...NOTICE, body: "a\nb\r\nc" });
  assertEquals(frame.split("\n").length, 5, frame);
});

Deno.test("the heartbeat is 15-600 s, whole seconds only", () => {
  assertEquals(heartbeatSeconds(null), HEARTBEAT_DEFAULT_S);
  assertEquals(heartbeatSeconds("15"), 15);
  assertEquals(heartbeatSeconds("600"), 600);
  for (const bad of ["14", "601", "", "1.5", "-20", "60s", "99999"]) {
    assertEquals(heartbeatSeconds(bad), null, bad);
  }
});

Deno.test("signed out is 401; no ring is 404; another origin is 403", async () => {
  const { feed } = fakeFeed();
  const on = await fixture(feed);
  try {
    assertEquals((await open(on.web, "/api/notices", {})).status, 401);
    const foreign = await open(on.web, "/api/notices", {
      cookie: on.cookie,
      origin: "http://evil.example",
    });
    assertEquals(foreign.status, 403);
    const badHb = await open(on.web, "/api/notices?hb=5", {
      cookie: on.cookie,
    });
    assertEquals(badHb.status, 400);
  } finally {
    await on.done();
  }
  const off = await fixture();
  try {
    const res = await open(off.web, "/api/notices", { cookie: off.cookie });
    assertEquals(res.status, 404);
  } finally {
    await off.done();
  }
});

Deno.test("catch-up first, then live entries; hanging up unsubscribes", async () => {
  const { feed, publish, listeners } = fakeFeed();
  publish(NOTICE);
  publish({ ...NOTICE, id: "boot.2", msg: "1002" });
  const { web, cookie, done } = await fixture(feed);
  try {
    const res = await open(web, "/api/notices", {
      cookie,
      "last-event-id": "boot.1",
    });
    assertEquals(res.status, 200);
    assertEquals(
      res.headers.get("content-type"),
      "text/event-stream; charset=utf-8",
    );
    assertEquals(res.headers.get("cache-control"), "no-store");
    publish({ id: "boot.3", kind: "clear", chat: "c1", upTo: "1002" });
    const got = await frames(res, 3);
    assertEquals(got[0], "retry: 5000");
    assert(got[1].startsWith("id: boot.2\nevent: notice\n"), got[1]);
    assertEquals(
      got[2],
      'id: boot.3\nevent: clear\ndata: {"chat":"c1","upTo":"1002"}',
    );
    assertEquals(listeners.size, 1);
    await res.body!.cancel();
    assertEquals(listeners.size, 0);
  } finally {
    await done();
  }
});

Deno.test("?kind=clear sends clears only, backlog and live; another kind is 400", async () => {
  const { feed, publish } = fakeFeed();
  publish(NOTICE);
  publish({ ...NOTICE, id: "boot.2", msg: "1002" });
  publish({ id: "boot.3", kind: "clear", chat: "c1", upTo: "1001" });
  const { web, cookie, done } = await fixture(feed);
  try {
    const bad = await open(web, "/api/notices?kind=read", { cookie });
    assertEquals(bad.status, 400);
    const res = await open(web, "/api/notices?kind=clear", {
      cookie,
      "last-event-id": "boot.1",
    });
    assertEquals(res.status, 200);
    publish({ ...NOTICE, id: "boot.4", msg: "1003" });
    publish({ id: "boot.5", kind: "clear", chat: "c1", upTo: "1003" });
    const got = await frames(res, 3);
    assertEquals(got.slice(1), [
      'id: boot.3\nevent: clear\ndata: {"chat":"c1","upTo":"1001"}',
      'id: boot.5\nevent: clear\ndata: {"chat":"c1","upTo":"1003"}',
    ]);
    await res.body!.cancel();
  } finally {
    await done();
  }
});

Deno.test("a client the ring outran hears reset before the replay", async () => {
  const { feed, publish } = fakeFeed();
  publish(NOTICE);
  const { web, cookie, done } = await fixture(feed);
  try {
    const res = await open(web, "/api/notices", {
      cookie,
      "last-event-id": "gone",
    });
    const got = await frames(res, 3);
    assertEquals(got[1], "event: reset\ndata: {}");
    assert(got[2].startsWith("id: boot.1\nevent: notice\n"), got[2]);
    await res.body!.cancel();
  } finally {
    await done();
  }
});

Deno.test("closing the page ends every stream", async () => {
  const { feed, listeners } = fakeFeed();
  const { web, cookie, done } = await fixture(feed);
  const res = await open(web, "/api/notices", { cookie });
  assertEquals(listeners.size, 1);
  await done();
  assertEquals(listeners.size, 0);
  const reader = res.body!.getReader();
  for (;;) if ((await reader.read()).done) break;
});

Deno.test("noticesResponse handles enqueue errors after stream close without leaking listener", async () => {
  const { feed, publish, listeners } = fakeFeed();
  const { web, cookie, done } = await fixture(feed);
  try {
    const res = await open(web, "/api/notices", { cookie });
    await res.body!.cancel();
    assertEquals(listeners.size, 0);
    // Publishing after stream cancel should not throw.
    publish({ ...NOTICE, id: "boot.2" });
  } finally {
    await done();
  }
});
