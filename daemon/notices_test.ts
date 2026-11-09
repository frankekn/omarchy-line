/**
 * The phone's notification ring (modules/notices.ts) and the two promises the
 * split in notify() makes: the desktop toast keeps its gates in the same
 * order, before anything awaits, and the phone hears every message the
 * desktop would have considered, window or not.
 *
 *   deno test -A notices_test.ts
 */
import { assert, assertEquals } from "@std/assert";
import { BOOT_ID } from "./modules/env.ts";
import {
  enableNotices,
  type Notice,
  noticesSince,
  publishNotice,
  resetNotices,
  subscribeNotices,
} from "./modules/notices.ts";

const CHAT = "c" + "0".repeat(32);

function quiet<T>(fn: () => T): T {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
}

function publish(n: number, start = 1): void {
  quiet(() => {
    for (let i = start; i < start + n; i++) {
      publishNotice({
        kind: "notice",
        chat: CHAT,
        msg: String(1000 + i),
        title: "room",
        body: `m${i}`,
      });
    }
  });
}

Deno.test("nothing is kept until the web page turns the stream on", () => {
  resetNotices();
  publish(3);
  assertEquals(noticesSince(`${BOOT_ID}.0`), []);
});

Deno.test("a reconnect gets what it missed from this boot, in order", () => {
  resetNotices();
  enableNotices();
  publish(5);
  const missed = noticesSince(`${BOOT_ID}.2`);
  assertEquals(
    missed.map((n) => n.id),
    [3, 4, 5].map((s) => `${BOOT_ID}.${s}`),
  );
  assertEquals(
    missed.map((n) => n.kind === "notice" ? n.msg : ""),
    ["1003", "1004", "1005"],
  );
  assertEquals(noticesSince(`${BOOT_ID}.5`), []);
});

Deno.test("another boot, no id or a malformed one replays nothing", () => {
  resetNotices();
  enableNotices();
  publish(3);
  for (
    const id of [
      null,
      "",
      "other-boot.1",
      `${BOOT_ID}`,
      `${BOOT_ID}.`,
      `${BOOT_ID}.-1`,
      `${BOOT_ID}.1e3`,
      `${BOOT_ID}.x`,
    ]
  ) {
    assertEquals(noticesSince(id), [], String(id));
  }
});

Deno.test("the ring keeps the newest 200", () => {
  resetNotices();
  enableNotices();
  publish(250);
  const all = noticesSince(`${BOOT_ID}.0`);
  assertEquals(all.length, 200);
  assertEquals(all[0].id, `${BOOT_ID}.51`);
  assertEquals(all.at(-1)?.id, `${BOOT_ID}.250`);
});

Deno.test("listeners hear each entry once; a throwing one stops no one", () => {
  resetNotices();
  enableNotices();
  const heard: Notice[] = [];
  subscribeNotices(() => {
    throw new Error("stalled");
  });
  const off = subscribeNotices((n) => heard.push(n));
  publish(2);
  quiet(() => publishNotice({ kind: "clear", chat: CHAT, upTo: "1002" }));
  off();
  publish(1, 3);
  assertEquals(heard.map((n) => n.kind), ["notice", "notice", "clear"]);
  const clear = heard[2];
  assert(clear.kind === "clear");
  assertEquals(clear.upTo, "1002");
});

Deno.test("the journal line carries ids and time, never a mid", () => {
  resetNotices();
  enableNotices();
  const lines: string[] = [];
  const log = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    publishNotice({
      kind: "notice",
      chat: CHAT,
      msg: "639838087379157166",
      title: "room",
      body: "secret text",
    });
  } finally {
    console.log = log;
  }
  assertEquals(lines.length, 1);
  assert(
    /^\[notices\] \S+\.1 notice 639838087379157166 \d+$/.test(lines[0]),
    lines[0],
  );
  assert(!lines[0].includes(CHAT) && !lines[0].includes("secret"));
});

Deno.test("notify(): the desktop gates run first, the phone hears more", async () => {
  const src = await Deno.readTextFile(
    new URL("./modules/notify.ts", import.meta.url),
  );
  const body = src.slice(src.indexOf("async function notify("));
  const at = (text: string) => {
    const i = body.indexOf(text);
    assert(i > 0, `notify() no longer has: ${text}`);
    return i;
  };
  const firstAwait = at("await ");
  // The toast's own gates and its 2 s window are decided synchronously,
  // before the first await, exactly where they were.
  const gates = [
    "let toast = panelConnections === 0 && !notifySendMissing;",
    "if (isHidden(chatMid)) return;",
    "if (isMuted(chatMid)) return;",
    "if (now - prev < NOTIFY_WINDOW_MS) toast = false;",
    "else lastNotified.set(chatMid, now);",
  ].map(at);
  assert(
    gates.every((i, n) => i < firstAwait && (n === 0 || i > gates[n - 1])),
    "the desktop gates moved past an await or out of order",
  );
  // The phone notice goes out after the names, before the toast-only work.
  const publish = at('publishNotice({\n        kind: "notice"');
  assert(publish > at("resolveName(chatMid"));
  assert(publish < at("if (!toast) return;"));
  assert(at("if (!toast) return;") < at("avatarSoon("));
});

Deno.test("our own reads clear the phone, wherever they happen", async () => {
  const read = (path: string) =>
    Deno.readTextFile(new URL(path, import.meta.url));
  const push = await read("./modules/push.ts");
  const socket = await read("./modules/socket.ts");
  const daemon = await read("./daemon.ts");
  assert(
    /if \(ev\.by === myMid && upTo !== null\) \{\s*publishNotice\(\{ kind: "clear"/
      .test(push),
    "op 40 no longer clears the phone",
  );
  assertEquals(
    socket.match(/publishNotice\(\{ kind: "clear"/g)?.length,
    2,
    "both markRead paths must clear the phone",
  );
  assert(
    /enableNotices\(\);\s*void startWeb\(\{/.test(daemon) &&
      daemon.includes(
        "notices: { since: noticesSince, subscribe: subscribeNotices },",
      ),
    "daemon.ts no longer hands the ring to the web page",
  );
});
