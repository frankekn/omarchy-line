import { assert, assertEquals } from "@std/assert";
import { createConnection } from "./public/js/connection.js";
import { createModel } from "./public/js/model.js";
import { StateFeed } from "./state-feed.ts";

const SERVER_START = 1_000_000_000;

/** A page whose clock differs from the daemon's by `skew` ms. */
function page(skew: number) {
  const sockets: Socket[] = [];
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    constructor() {
      super();
      sockets.push(this);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }
  let server = SERVER_START;
  const network = new EventTarget();
  const model = createModel();
  const conn = createConnection({
    model,
    url: "ws://test/api/ws",
    WebSocketClass: Socket as unknown as typeof WebSocket,
    schedule: () => 1,
    cancel: () => {},
    setTimer: () => 1,
    clearTimer: () => {},
    now: () => server + skew,
    network,
    visibility: Object.assign(new EventTarget(), {
      visibilityState: "visible",
    }),
  });
  conn.start();
  return {
    conn,
    sockets,
    /** Deliver a state the daemon wrote `ageMs` ago. */
    state(ageMs: number) {
      const socket = sockets.at(-1)!;
      socket.readyState = 1;
      socket.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            web: "state",
            ageMs,
            state: { updatedAt: server - ageMs },
          }),
        }),
      );
    },
    focus(afterMs: number) {
      server += afterMs;
      network.dispatchEvent(new Event("focus"));
    },
  };
}

Deno.test("a wrong browser clock does not drop a live socket or its send", async () => {
  for (const skew of [-600_000, 0, 130_000, 600_000]) {
    const p = page(skew);
    p.state(0);
    let outcome = "pending";
    p.conn.command("send", { chat: "c1", text: "x" }).catch(() => {
      outcome = "rejected";
    });
    for (let i = 0; i < 3; i++) p.focus(500);
    await Promise.resolve();
    await Promise.resolve();
    assertEquals([p.sockets.length, outcome], [1, "pending"], `skew ${skew}`);
    p.conn.stop();
  }
});

Deno.test("a stale state is still found under any clock", () => {
  for (const skew of [-600_000, 0, 600_000]) {
    // Already old when it arrived: the daemon behind the bridge has stopped.
    const old = page(skew);
    old.state(100_000);
    old.focus(10_000);
    assertEquals(old.sockets.length, 1);
    old.focus(11_000);
    assertEquals(old.sockets.length, 2, `skew ${skew}`);
    old.conn.stop();
  }
});

Deno.test("state frames carry their age by the server's clock", async () => {
  const chats = Array.from({ length: 200 }, (_, i) => ({
    mid: `u${i}`,
    name: "x".repeat(150),
  }));
  const at = (ageMs: number, heartbeatSeq: number) => {
    const state = {
      bootId: "b",
      me: { mid: "me" },
      updatedAt: Date.now() - ageMs,
      heartbeatSeq,
      chats,
    };
    return { text: JSON.stringify(state), state };
  };
  let current = at(50_000, 1);
  const feed = new StateFeed("/nonexistent/state.json", () => current);
  const frames: { web: string; ageMs: number }[] = [];
  const legacy: { web: string; ageMs: number }[] = [];
  const near = (value: number, want: number) =>
    assert(value >= want && value < want + 5_000, `${value} vs ${want}`);
  try {
    await feed.add((frame) => frames.push(JSON.parse(frame)), true);
    await feed.add((frame) => legacy.push(JSON.parse(frame)));
    near(frames[0].ageMs, 50_000);
    near(legacy[0].ageMs, 50_000);

    current = at(20_000, 2);
    await feed.snapshot();
    assertEquals(frames.at(-1)!.web, "state-delta");
    near(frames.at(-1)!.ageMs, 20_000);

    // A state stamped after a backwards clock step is new, not negative.
    current = at(-60_000, 3);
    await feed.snapshot();
    assertEquals(frames.at(-1)!.ageMs, 0);
  } finally {
    feed.close();
  }
});
