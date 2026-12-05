/**
 * The phone's notification ring (modules/notices.ts) and the two promises the
 * split in notify() makes: the desktop toast keeps its gates in the same
 * order, before anything awaits, and the phone hears every message the
 * desktop would have considered, window or not. That our own reads clear the
 * phone is markread_test.ts and refreshsession_test.ts.
 *
 *   deno test -A notices_test.ts
 */
import { assert, assertEquals } from "@std/assert";
import { BOOT_ID } from "./modules/env.ts";
import {
  enableNotices,
  flushNoticesFile,
  forgetNoticeHistory,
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
  assertEquals(noticesSince("other-boot.1"), { entries: [], gap: false });
});

const ids = (since: { entries: Notice[] }) => since.entries.map((n) => n.id);

Deno.test("a reconnect gets what it missed from this boot, in order", () => {
  resetNotices();
  enableNotices();
  publish(5);
  const missed = noticesSince(`${BOOT_ID}.2`);
  assertEquals(ids(missed), [3, 4, 5].map((s) => `${BOOT_ID}.${s}`));
  assertEquals(
    missed.entries.map((n) => n.kind === "notice" ? n.msg : ""),
    ["1003", "1004", "1005"],
  );
  assertEquals(missed.gap, false);
  assertEquals(noticesSince(`${BOOT_ID}.5`), { entries: [], gap: false });
});

Deno.test("a first connect replays nothing", () => {
  resetNotices();
  enableNotices();
  publish(3);
  for (const id of [null, ""]) {
    assertEquals(noticesSince(id), { entries: [], gap: false }, String(id));
  }
});

Deno.test("an earlier boot's id gets everything since this boot began", () => {
  // The daemon restarted, LINE handed it what came in meanwhile, and the
  // phone comes back with the old boot's id: all three must still reach it.
  resetNotices();
  enableNotices();
  publish(3);
  for (
    const id of [
      "other-boot.41",
      `${BOOT_ID}`,
      `${BOOT_ID}.`,
      `${BOOT_ID}.-1`,
      `${BOOT_ID}.1e3`,
      `${BOOT_ID}.x`,
    ]
  ) {
    const since = noticesSince(id);
    assertEquals(ids(since), [1, 2, 3].map((s) => `${BOOT_ID}.${s}`), id);
    assertEquals(since.gap, false, id);
  }
});

Deno.test("the ring keeps the newest 500 and says when that is not enough", () => {
  resetNotices();
  enableNotices();
  publish(550);
  const all = noticesSince(`${BOOT_ID}.0`);
  assertEquals(all.entries.length, 500);
  assertEquals(all.entries[0].id, `${BOOT_ID}.51`);
  assertEquals(all.entries.at(-1)?.id, `${BOOT_ID}.550`);
  assertEquals(all.gap, true);
  assertEquals(noticesSince(`${BOOT_ID}.49`).gap, true);
  assertEquals(noticesSince(`${BOOT_ID}.50`).gap, false);
  assertEquals(noticesSince("other-boot.9").gap, true);
});

Deno.test("a notice for a message already read is dropped", () => {
  // notify() awaits the names before it publishes, a clear does not wait:
  // the read can overtake the notice it covers.
  resetNotices();
  enableNotices();
  quiet(() => publishNotice({ kind: "clear", chat: CHAT, upTo: "1003" }));
  publish(4);
  quiet(() => publishNotice({ kind: "clear", chat: CHAT, upTo: "1001" }));
  publish(1, 5);
  assertEquals(
    noticesSince(`${BOOT_ID}.0`).entries.map((n) =>
      n.kind === "notice" ? n.msg : `clear ${n.upTo}`
    ),
    ["clear 1003", "1004", "clear 1001", "1005"],
  );
});

Deno.test("a call's notice is not a message id, so no clear drops it", () => {
  resetNotices();
  enableNotices();
  quiet(() => {
    publishNotice({ kind: "clear", chat: CHAT, upTo: "639895838113399201" });
    publishNotice({
      kind: "notice",
      chat: CHAT,
      msg: "call-1794238925334",
      title: "Alice",
      body: "來電",
    });
  });
  assertEquals(
    noticesSince(`${BOOT_ID}.0`).entries.map((n) => n.kind),
    ["clear", "notice"],
  );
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
  // A call's record ends its ringing even where every gate below returns.
  assert(at("callRecordLanded(msg?.raw") < at("if (!sessionIsCurrent"));
});

Deno.test("every talk op of a current session reaches notifyCall", async () => {
  const login = await Deno.readTextFile(
    new URL("./modules/login.ts", import.meta.url),
  );
  const listener = login.slice(login.indexOf('c.on("event", (op) => {'));
  const call = listener.indexOf("void notifyCall(op, c, generation);");
  assert(
    call > listener.indexOf("if (!sessionIsCurrent(c, generation)) return;"),
  );
  assert(call < listener.indexOf("});"));
});

Deno.test("daemon.ts hands the ring to the web page", async () => {
  const daemon = await Deno.readTextFile(
    new URL("./daemon.ts", import.meta.url),
  );
  assert(
    /enableNotices\(\);\s*void startWeb\(\{/.test(daemon) &&
      daemon.includes(
        "notices: { since: noticesSince, subscribe: subscribeNotices },",
      ),
  );
  assert(daemon.includes("enableNotices(NOTICES_PATH);"));
  assert(daemon.includes("onLogoutCleanup(forgetNoticeHistory);"));
  // A start with no session empties the last boot's file, and a stop writes
  // the debounced one a logout just scheduled.
  assert(
    /if \(resumed === "none"\) \{[^}]*forgetNoticeHistory\(\);/.test(daemon),
  );
  // Settled: a failed store flush must not exit before the notices write.
  // Once more after the logouts, whose cleanup schedules the emptying write.
  assert(
    /const stop = \(\) => \{[\s\S]*?Promise\.allSettled\(\[[^\]]*flushNoticesFile\(\),[^\]]*\]\)[\s\S]*?do \{\s*await logoutsSettled\(\);\s*await flushNoticesFile\(\);\s*\} while \(logoutRunning\(\)\);/
      .test(daemon),
  );
  // Listening before the resume, so a signal during the no-session write
  // flushes it.
  const resume = daemon.indexOf("await tryResume();");
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const at = daemon.indexOf(`Deno.addSignalListener("${signal}", stop);`);
    assert(at > 0 && at < resume, signal);
  }
  // A stop under way starts nothing after the resume (no LINE retry inside
  // the exit cap, no dbus-monitor it cannot kill), checked right after each
  // await, and a second signal runs no second stop.
  const after = daemon.slice(resume);
  assert(
    /^await tryResume\(\);\s*(\/\/.*\s*)*if \(stopping\) return;/.test(after),
  );
  assert(/if \(stopping\) return;\s*setInterval\(writeState/.test(after));
  assert(/const stop = \(\) => \{\s*if \(stopping\) return;/.test(daemon));
});

Deno.test("a LINE logout forgets the account's notices and reads; ids go on", () => {
  resetNotices();
  enableNotices();
  publish(3);
  quiet(() => publishNotice({ kind: "clear", chat: CHAT, upTo: "1003" }));
  forgetNoticeHistory();
  assertEquals(noticesSince("earlier-boot.9"), { entries: [], gap: true });
  assertEquals(noticesSince(`${BOOT_ID}.2`), { entries: [], gap: true });
  assertEquals(noticesSince(`${BOOT_ID}.4`), { entries: [], gap: false });
  // The next account in the same group: its message 1002 is not "read".
  publish(1, 2);
  const after = noticesSince(`${BOOT_ID}.4`);
  assertEquals(ids(after), [`${BOOT_ID}.5`]);
  assertEquals(after.gap, false);
  resetNotices();
});

Deno.test("enableNotices(persistPath) persists the notice ring atomically for child profiles", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-notices-" });
  const file = `${dir}/notices.json`;
  try {
    resetNotices();
    enableNotices(file);
    quiet(() => {
      publishNotice({
        kind: "notice",
        chat: CHAT,
        msg: "2001",
        title: "Alice",
        body: "hello",
      });
      publishNotice({
        kind: "notice",
        chat: CHAT,
        msg: "call-1750000000000",
        title: "Alice",
        body: "來電",
      });
      publishNotice({ kind: "clear", chat: CHAT, upTo: "2001" });
    });
    await flushNoticesFile();
    const saved = JSON.parse(await Deno.readTextFile(file));
    assertEquals(saved.bootId, BOOT_ID);
    assertEquals(saved.notices.length, 3);
    assertEquals(saved.notices.map((n: Notice) => n.kind), [
      "notice",
      "notice",
      "clear",
    ]);
    assertEquals(saved.notices[0].msg, "2001");
    assertEquals(saved.notices[1].msg, "call-1750000000000");
    // Logout leaves no title or preview behind on disk.
    forgetNoticeHistory();
    await flushNoticesFile();
    const forgotten = JSON.parse(await Deno.readTextFile(file));
    assertEquals(forgotten.notices, []);

    // A restart starts an empty ring and leaves the last boot's file as it
    // was; a logout before the next notice still empties it.
    const lastBoot = JSON.stringify({
      bootId: "earlier-boot",
      notices: [{ id: "earlier-boot.1", kind: "notice", title: "Alice" }],
    });
    resetNotices();
    await Deno.writeTextFile(file, lastBoot);
    enableNotices(file);
    forgetNoticeHistory();
    await flushNoticesFile();
    const afterRestart = JSON.parse(await Deno.readTextFile(file));
    assertEquals(afterRestart.notices, []);
  } finally {
    resetNotices();
    await Deno.remove(dir, { recursive: true });
  }
});
