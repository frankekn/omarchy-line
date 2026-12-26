import { assertEquals } from "@std/assert";
import { createConnection } from "./public/js/connection.js";
import { createModel } from "./public/js/model.js";
import { createPresence } from "./public/js/presence.js";

/** A signed-in HTTPS page with chat `c1` open, on a fake clock. */
function openPage() {
  let clock = 1_000_000, focused = true, reads = 0, nextTimer = 1;
  const timers = new Map<number, { fn: () => void; at: number }>();
  const chats: string[] = [];
  let socket: Socket | undefined;
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      super();
      socket = this;
    }
    send(data: string) {
      const frame = JSON.parse(data);
      if (frame.web === "focus") chats.push(frame.chat);
    }
    close() {
      this.readyState = 3;
    }
  }
  const page = Object.assign(new EventTarget(), {
    hidden: false,
    visibilityState: "visible",
    hasFocus: () => focused,
  });
  const view = new EventTarget();
  const model = createModel();
  model.active = "c1";
  model.chatOpen = true;
  const now = () => clock;
  const presence = createPresence({
    markCurrentRead: () => reads++,
    reportFocus: () => conn.reportFocus(),
  }, { page, view, now });
  const conn = createConnection({
    model,
    url: "wss://box/api/ws",
    WebSocketClass: Socket as unknown as typeof WebSocket,
    schedule: (fn: () => void, delay: number) => {
      timers.set(nextTimer, { fn, at: clock + delay });
      return nextTimer++;
    },
    cancel: (id: number) => timers.delete(id),
    setTimer: () => 1,
    clearTimer: () => {},
    now,
    network: view,
    visibility: page,
    presenceLeft: presence.presenceLeft,
  });
  conn.start();
  socket!.dispatchEvent(
    new MessageEvent("message", {
      data: JSON.stringify({ web: "state", state: {} }),
    }),
  );
  return {
    chats,
    conn,
    presence,
    reads: () => reads,
    advance(ms: number) {
      const end = clock + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        clock = due[1].at;
        due[1].fn();
      }
      clock = end;
    },
    input: () => page.dispatchEvent(new Event("pointermove")),
    setFocus(value: boolean) {
      focused = value;
      view.dispatchEvent(new Event(value ? "focus" : "blur"));
    },
  };
}

Deno.test("an unfocused window stops claiming its open chat until it is focused again", () => {
  const p = openPage();
  assertEquals(p.chats, ["c1"]);
  p.setFocus(false);
  assertEquals(p.chats, ["c1", ""]);
  // The mouse can cross a visible window that does not have the focus.
  p.advance(60_000);
  p.input();
  assertEquals(p.chats, ["c1", ""]);
  p.setFocus(true);
  assertEquals(p.chats, ["c1", "", "c1"]);
  p.conn.stop();
});

Deno.test("an idle page releases its chat after 30 seconds and input claims it again", () => {
  const p = openPage();
  p.advance(29_999);
  assertEquals(p.chats.at(-1), "c1");
  p.advance(1);
  assertEquals(p.chats.at(-1), "");
  assertEquals(p.presence.presenceLeft(), 0);
  const sent = p.chats.length;
  p.advance(120_000);
  assertEquals(p.chats.length, sent, "nothing more to say while idle");

  const reads = p.reads();
  p.input();
  assertEquals(p.chats.at(-1), "c1");
  assertEquals(p.reads(), reads + 1);

  // Steady use renews the claim well inside the server's 45 s limit.
  const before = p.chats.length;
  for (let i = 0; i < 12; i++) {
    p.advance(5_000);
    p.input();
  }
  assertEquals(p.chats.slice(before).every((chat) => chat === "c1"), true);
  assertEquals(p.chats.length - before >= 2, true);
  p.conn.stop();
});
