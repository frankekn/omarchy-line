import "./statehome_helper.ts";
import { assert, assertEquals, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import {
  createEventLog,
  type EventLog,
  isRecoverableDbCorruption,
} from "./modules/eventlog.ts";
import { parseEventRow } from "./modules/eventlog-row.ts";
import { toPluginMessage } from "./modules/messages.ts";
import {
  eventSeq,
  flushStateFiles,
  hydrateEventLog,
  pushEvent,
  setLiveEventSink,
} from "./modules/state.ts";
import type { PluginEvent, TalkMsg } from "./modules/types.ts";
import { bridge, type LocalBridgeBus, StateFeed } from "./web/bridge.ts";
import {
  BRIDGE_COMMAND_BUSY_TEXT,
  BRIDGE_MEMBERS_QUEUE_MAX,
} from "./bridge-contract.ts";

Deno.test("persisted messages, edits and history accept the daemon's converted payloads", async () => {
  for (
    const [contentType, contentMetadata] of [
      ["NONE", {
        MENTION: JSON.stringify({ MENTIONEES: [{ S: "0", E: "2", A: "1" }] }),
        REPLACE: JSON.stringify({
          sticon: {
            resources: [{ S: "2", E: "5", productId: "123", sticonId: "001" }],
          },
        }),
      }],
      ["IMAGE", { GID: "123", GSEQ: "1", GTOTAL: "2" }],
      ["AUDIO", { AUDLEN: "1000" }],
      ["FILE", { FILE_NAME: "sample", FILE_SIZE: "42" }],
      ["VIDEO", { UNSENT: "true" }],
      ["LOCATION", {}],
      ["STICKER", { STKID: "1" }],
      ["STICKER", { STKID: "1", STKPKGID: "11537" }],
      ["STICKER", { STKID: "1", STKPKGID: "../11537" }],
      ["STICKER", { STKID: "13", STKPKGID: "11537", STKOPT: "AS" }],
      ["FLEX", {}],
      ["RICH", {
        ALT_TEXT: "sample",
        DOWNLOAD_URL: "https://example.org/rich",
        MARKUP_JSON: JSON.stringify({
          canvas: { width: 1040, height: 520, initialScene: "one" },
          actions: {
            open: {
              type: "web",
              text: "Open",
              params: { linkUri: "https://example.org/page" },
            },
          },
          scenes: {
            one: {
              listeners: [
                { type: "touch", params: [0, 0, 1040, 520], action: "open" },
              ],
            },
          },
        }),
      }],
    ] as const
  ) {
    const tm = {
      raw: {
        id: "42",
        from: "peer",
        createdTime: 1,
        contentType,
        contentMetadata,
        location: { latitude: 1, longitude: 2 },
      },
      text: contentType === "NONE" ? "@a(x)" : "",
      isEdited: true,
      getStickerURL: () => "https://example.org/sticker",
      getFlex: () => ({ altText: "sample" }),
    } as unknown as TalkMsg;
    const message = await toPluginMessage(tm, "c1", false, null);
    if (contentType === "NONE") {
      assertEquals(message.mentions?.length, 1);
      assertEquals(message.sticons?.length, 1);
    }
    if (contentType === "IMAGE") assertEquals(message.photoGroup?.total, 2);
    if (contentType === "STICKER") {
      // Clients open the shop with it, so anything but a number is left out.
      assertEquals(
        message.stickerPackageId,
        "STKPKGID" in contentMetadata && contentMetadata.STKPKGID === "11537"
          ? "11537"
          : undefined,
      );
      message.replyTo = {
        id: "41",
        fromName: "Peer",
        text: "",
        contentType: "STICKER",
        stickerUrl: "https://example.org/sticker",
      };
    }
    if (contentType === "RICH") {
      assertEquals(message.richImage?.areas.length, 1);
    }
    for (const kind of ["message", "edit", "history"] as const) {
      const event = {
        ...ev(1, kind),
        ...(kind === "history" ? { messages: [message] } : { message }),
      };
      const payload = JSON.stringify(event);
      assertEquals(parseEventRow({ ...event, payload }), JSON.parse(payload));
    }
  }
});

Deno.test("a sound sticker carries its sound, and only then", async () => {
  const sound = async (
    meta: Record<string, unknown>,
    contentType = "STICKER",
  ) =>
    (await toPluginMessage(
      {
        raw: {
          id: "42",
          from: "peer",
          createdTime: 1,
          contentType,
          contentMetadata: meta,
        },
        text: "",
        getStickerURL: () => "https://example.org/sticker",
      } as unknown as TalkMsg,
      "c1",
      false,
      null,
    )).stickerSoundUrl;
  const url =
    "https://stickershop.line-scdn.net/stickershop/v1/sticker/13/android/sticker_sound.m4a";
  assertEquals(await sound({ STKID: "13", STKOPT: "S" }), url);
  assertEquals(await sound({ STKID: "13", STKOPT: "AS" }), url);
  for (const STKOPT of [undefined, "", "A", "P", "T"]) {
    assertEquals(await sound({ STKID: "13", STKOPT }), undefined);
  }
  for (const STKID of ["", "013", "1/../2", "x"]) {
    assertEquals(await sound({ STKID, STKOPT: "AS" }), undefined);
  }
  assertEquals(
    await sound({ STKID: "13", STKOPT: "AS", UNSENT: "true" }),
    undefined,
  );
  assertEquals(await sound({ STKID: "13", STKOPT: "AS" }, "NONE"), undefined);
});

function ev(seq: number, kind: PluginEvent["kind"], chat = "c1"): PluginEvent {
  return {
    seq,
    at: 1_700_000_000_000 + seq,
    kind,
    chat,
    ...(kind === "unsend" ? { messageId: String(seq) } : {}),
    ...(kind === "read" ? { by: "u2", upTo: String(seq) } : {}),
    ...(kind === "message"
      ? {
        message: {
          id: String(seq),
          chat,
          from: "u2",
          fromName: "fixture",
          text: "example",
          time: seq,
          contentType: "NONE",
          decryptFailed: false,
          hasMedia: false,
          unsent: false,
          mediaState: "ok" as const,
        },
      }
      : {}),
  };
}

Deno.test("createEventLog persists streamId and monotonic seq across restarts, filters, prunes, and recovers", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-eventlog-" });
  const dbPath = `${dir}/eventlog.db`;
  try {
    let firstStream = "";
    const log1 = createEventLog(dbPath, { maxEvents: 5 });
    try {
      firstStream = log1.streamId();
      assert(firstStream.length > 0);
      for (let i = 1; i <= 7; i++) {
        log1.record(
          ev(i, i % 2 === 0 ? "read" : "message", i === 6 ? "c2" : "c1"),
        );
      }
      assertEquals(log1.lastSeq(), 7);
      const filtered = log1.since(0, {
        chat: "c1",
        kinds: ["message"],
        limit: 10,
      });
      assertEquals(filtered.events.map((e) => e.seq), [3, 5, 7]);
      const truncated = log1.since(1, { limit: 10 });
      assertEquals(truncated.truncated, true);
      assertEquals(truncated.oldestSeq, 3);
      assertEquals(truncated.events.map((e) => e.seq), [3, 4, 5, 6, 7]);
    } finally {
      log1.close();
    }

    // Reopen retains streamId & lastSeq, and clear() keeps watermark monotonic.
    const log2 = createEventLog(dbPath, { maxEvents: 5 });
    try {
      assertEquals(log2.streamId(), firstStream);
      assertEquals(log2.lastSeq(), 7);
      log2.clear();
      assertEquals(log2.streamId(), firstStream);
      assertEquals(log2.lastSeq(), 7);
      assertEquals(log2.since(0).events.length, 0);
      log2.record(ev(8, "unsend", "c1"));
      assertEquals(log2.since(7).events.map((e) => e.seq), [8]);
    } finally {
      log2.close();
    }

    // Corrupt database rebuilds cleanly.
    await Deno.writeTextFile(dbPath, "corrupt sqlite bytes");
    const log3 = createEventLog(dbPath);
    try {
      assert(log3.streamId().length > 0);
      assertEquals(log3.lastSeq(), 0);
      log3.record(ev(1, "message"));
      assertEquals(log3.since(0).events.length, 1);
    } finally {
      log3.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a durable event identity cannot be overwritten or recreated after clear", () => {
  const log = createEventLog(":memory:");
  try {
    const first = ev(1, "message");
    log.record(first);
    assertThrows(() => log.record(ev(1, "read")));
    assertEquals(log.since(0).events, [first]);
    assert(log.since(2).truncated);
    log.clear();
    assertThrows(() => log.record(first));
    assertEquals(log.since(0).events, []);
  } finally {
    log.close();
  }
});

Deno.test("replay detects failed inserts after restart independently of filters and page size", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/eventlog.db`;
  const log = createEventLog(path, { busyTimeoutMs: 1, maxEvents: 5 });
  try {
    log.record(ev(1, "message"));
    assert(!log.since(0).truncated);
    const lock = new DatabaseSync(path);
    try {
      lock.exec("BEGIN IMMEDIATE");
      assertThrows(() => log.record(ev(2, "message")));
    } finally {
      lock.close();
    }
    log.record(ev(3, "message"));
    log.record(ev(4, "read", "c2"));
    for (const restart of [false, true]) {
      if (restart) log.close();
      assert(log.since(1).truncated);
      assert(log.since(1, { chat: "absent" }).truncated);
      assert(log.since(0, { kinds: ["read"], limit: 1 }).truncated);
      assert(!log.since(2, { chat: "c2" }).truncated);
      assert(!log.since(3).truncated);
      assertEquals(log.since(1).events.map((e) => e.seq), [3, 4]);
    }
    log.record(ev(2, "message"));
    assert(!log.since(1, { limit: 1 }).truncated);
    const db = new DatabaseSync(path);
    try {
      db.exec("DELETE FROM events WHERE seq=3");
      assert(log.since(2).truncated);
      assert(!log.since(3).truncated);
    } finally {
      db.close();
    }
    for (let i = 5; i <= 8; i++) log.record(ev(i, "read"));
    assert(!log.since(0).truncated);
    assert(log.since(1).truncated);
    log.clear();
    assert(log.since(7).truncated);
    assert(!log.since(8).truncated);
    assert(!log.since(0).truncated);
  } finally {
    log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("replay omits malformed or mismatched payloads and flags the affected page", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/eventlog.db`;
  const log = createEventLog(path);
  try {
    for (let i = 1; i <= 3; i++) log.record(ev(i, "read"));
    const db = new DatabaseSync(path);
    try {
      const valid = ev(2, "read");
      for (
        const payload of [
          "{",
          "[]",
          '{"seq":2}',
          ...[
            { seq: 9 },
            { seq: "2" },
            { chat: "c2" },
            { kind: "message" },
            { at: 0 },
            { at: undefined },
            { chat: undefined },
            { kind: undefined },
            { by: undefined },
            { upTo: 2 },
          ].map((patch) => JSON.stringify({ ...valid, ...patch })),
        ]
      ) {
        db.prepare("UPDATE events SET payload=? WHERE seq=2").run(payload);
        const page = log.since(0);
        assert(page.truncated);
        assertEquals(page.events.map((e) => e.seq), [1, 3]);
        assert(!log.since(2).truncated);
      }
      const message = ev(2, "message").message!;
      const reaction = { type: "LOVE", count: 1, mine: true };
      const area = {
        label: "Open",
        url: "https://example.org/page",
        x: 0,
        y: 0,
        width: 10,
        height: 10,
      };
      const rich = {
        image: "https://example.org/rich/1040",
        width: 1040,
        height: 520,
        areas: [area],
      };
      const partial = { chat: "c1", id: "2" };
      for (
        const patch of [
          { kind: "bad-kind" },
          { kind: "edit", message: partial },
          { kind: "history", messages: [message, partial] },
          { kind: "reaction", messageId: "2", reactions: [null] },
          { kind: "draft", draftAction: "suggest", suggestion: partial },
          ...[
            { mediaState: "invalid" },
            { time: "2" },
            { reactions: [null] },
            { reactions: [{ ...reaction, count: -1 }] },
            { reactions: [{ ...reaction, url: "" }] },
            { mentions: [{ start: 2, end: 2, all: true, name: "all" }] },
            { sticons: [{ start: 0, end: 3, url: "" }] },
            { sticons: [{ start: 0, end: 99, url: "image" }] },
            { mentions: [{ start: 0, end: 1, mid: "invalid", name: "test" }] },
            { mentions: [{ start: 0, end: 99, all: true, name: "all" }] },
            { replyTo: {} },
            { replyTo: { id: "1", contentType: 1 } },
            { replyTo: { id: "1", stickerUrl: 1 } },
            { stickerPackageId: "1/../2" },
            { stickerSoundUrl: "" },
            { readBy: { count: -1, all: false } },
            { postEvent: { kind: "album", album: "", count: 1 } },
            { chatEvent: { kind: "unknown", actor: "" } },
            { chatEvent: { kind: "join" } },
            { chatEvent: { kind: "invite", actor: "", members: [""] } },
            {
              chatEvent: { kind: "remove", actor: "", members: [1], count: 1 },
            },
            { chatEvent: { kind: "rename", actor: "", name: "" } },
            { photoGroup: { id: "", index: 1, total: 2 } },
            { photoGroup: { id: "a", index: "1", total: 2 } },
            { richImage: { ...rich, image: "" } },
            { richImage: { ...rich, width: "1040" } },
            { richImage: { ...rich, areas: undefined } },
            { richImage: { ...rich, areas: [{ ...area, url: "" }] } },
            { richImage: { ...rich, areas: [{ ...area, x: null }] } },
            { flexImages: [null] },
            {
              location: { title: "", address: "", latitude: 91, longitude: 0 },
            },
          ].map((fields) => ({
            kind: "message",
            message: { ...message, ...fields },
          })),
          { kind: "message" },
          { kind: "history", messages: [{ chat: "other", id: "1" }] },
          {
            kind: "draft",
            draftAction: "set",
            draft: { chat: "other", text: "wrong" },
          },
          { kind: "reaction", messageId: "2" },
          { kind: "unsend" },
        ]
      ) {
        db.prepare("UPDATE events SET kind=?, payload=? WHERE seq=2").run(
          patch.kind,
          JSON.stringify({ ...valid, ...patch }),
        );
        assert(log.since(1, { limit: 1 }).truncated);
        assertEquals(log.since(1, { limit: 1 }).events, []);
      }
      // Sparse optional metadata and removing the last reaction are valid.
      for (
        const event of [
          { kind: "edit", message: { ...message, replyTo: { id: "1" } } },
          { kind: "reaction", messageId: "2", reactions: [] },
          {
            kind: "history",
            messages: [
              {
                ...message,
                reactions: [reaction, {
                  type: "sticon:670e0cce840a8236ddd4ee4c:001",
                  url: "https://example.org/001.png",
                  count: 2,
                  mine: false,
                }],
              },
              { ...message, richImage: rich },
              { ...message, photoGroup: { id: "a", index: 1, total: 2 } },
              ...[
                { kind: "announcement", actor: "" },
                { kind: "join", actor: "A" },
                { kind: "leave", actor: "A" },
                { kind: "invite", actor: "A", members: ["", "B"], count: 7 },
                { kind: "cancelInvite", actor: "A", members: [], count: 1 },
                { kind: "remove", actor: "A", members: ["B"], count: 1 },
                { kind: "rename", actor: "A", name: "N" },
              ].map((chatEvent) => ({ ...message, chatEvent })),
            ],
          },
          {
            kind: "draft",
            draftAction: "suggest",
            suggestion: { ...partial, text: "ok", createdAt: 0 },
          },
        ]
      ) {
        db.prepare("UPDATE events SET kind=?, payload=? WHERE seq=2").run(
          event.kind,
          JSON.stringify({ ...valid, ...event }),
        );
        const page = log.since(1);
        assert(!page.truncated);
        assertEquals(page.events.map((row) => row.seq), [2, 3]);
      }
    } finally {
      db.close();
    }
  } finally {
    log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("isRecoverableDbCorruption distinguishes corruption/schema errors from transient errors", () => {
  for (
    const err of [
      { errcode: 11, message: "database disk image is malformed" },
      { errcode: 267, message: "vtab corrupt" },
      { errcode: 17, message: "database schema has changed" },
      { errcode: 26, message: "file is not a database" },
      { errcode: 1, message: "no such table: events" },
      { errcode: 1, message: "no such column: payload" },
      new Error("database disk image is malformed"),
      new Error("file is not a database"),
      new Error("malformed database schema (idx)"),
    ]
  ) {
    assertEquals(isRecoverableDbCorruption(err), true);
  }

  for (
    const err of [
      { errcode: 5, message: "database is locked" },
      { errcode: 5, message: "database disk image is malformed" },
      { errcode: 6, message: "database table is locked" },
      { errcode: 3, message: "access permission denied" },
      { errcode: 8, message: "attempt to write a readonly database" },
      { errcode: 10, message: "disk I/O error" },
      { errcode: 13, message: "database or disk is full" },
      { errcode: 14, message: "unable to open database file" },
      new Error("database is locked"),
      new Error("attempt to write a readonly database"),
      new Error("database or disk is full"),
      new Deno.errors.PermissionDenied("permission denied"),
      null,
      "string error",
    ]
  ) {
    assertEquals(isRecoverableDbCorruption(err), false);
  }
});

Deno.test("createEventLog preserves durable data across readonly, lock, and broken-schema failures", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-eventlog-err-" });
  const dbPath = `${dir}/eventlog.db`;
  try {
    const seed = createEventLog(dbPath);
    let sid = "";
    try {
      sid = seed.streamId();
      seed.record(ev(1, "message"));
      seed.record(ev(2, "read"));
    } finally {
      seed.close();
    }

    // 1. Read-only file fails open without deleting durable eventlog.db.
    await Deno.chmod(dbPath, 0o400);
    const ro = createEventLog(dbPath);
    try {
      assertThrows(() => ro.streamId());
    } finally {
      ro.close();
    }
    for (const suffix of ["", "-wal", "-shm"]) {
      await Deno.chmod(`${dbPath}${suffix}`, 0o600).catch(() => {});
    }
    const afterRo = createEventLog(dbPath);
    try {
      assertEquals(afterRo.streamId(), sid);
      assertEquals(afterRo.lastSeq(), 2);
      assertEquals(afterRo.since(0).events.map((e) => e.seq), [1, 2]);
    } finally {
      afterRo.close();
    }

    // 2. Active exclusive lock fails both open and record() without deleting DB.
    const blocker = new DatabaseSync(dbPath);
    const duringLock = createEventLog(dbPath, { busyTimeoutMs: 20 });
    const openOnLocked = createEventLog(dbPath, { busyTimeoutMs: 20 });
    // Initialize handle before acquiring lock so we also exercise record().
    assertEquals(duringLock.streamId(), sid);
    try {
      blocker.exec("BEGIN EXCLUSIVE");
      try {
        assertThrows(() => openOnLocked.streamId());
        assertThrows(() => duringLock.record(ev(3, "message")));
      } finally {
        blocker.exec("ROLLBACK");
      }
    } finally {
      openOnLocked.close();
      duringLock.close();
      blocker.close();
    }

    const afterLock = createEventLog(dbPath);
    try {
      assertEquals(afterLock.streamId(), sid);
      assertEquals(afterLock.lastSeq(), 2);
      assertEquals(afterLock.since(0).events.map((e) => e.seq), [1, 2]);
    } finally {
      afterLock.close();
    }

    // 3. Schema-broken DB with matching user_version rebuilds cleanly.
    for (const suffix of ["", "-wal", "-shm"]) {
      await Deno.remove(`${dbPath}${suffix}`).catch(() => {});
    }
    const broken = new DatabaseSync(dbPath);
    try {
      broken.exec(
        "CREATE TABLE event_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); " +
          "CREATE TABLE events (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL); " +
          "PRAGMA user_version = 1;",
      );
    } finally {
      broken.close();
    }
    const rebuilt = createEventLog(dbPath);
    try {
      assert(rebuilt.streamId().length > 0);
      rebuilt.record(ev(1, "message"));
      assertEquals(rebuilt.since(0).events.map((e) => e.seq), [1]);
    } finally {
      rebuilt.close();
    }
  } finally {
    await Deno.chmod(dbPath, 0o600).catch(() => {});
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("StateFeed reads in-memory snapshots without disk polling and suppresses diagnosticsOnly writes", async () => {
  let current: { text: string; state: unknown } | null = null;
  const feed = new StateFeed(
    "/nonexistent/enil/state.json",
    () => current,
  );
  const frames: Record<string, unknown>[] = [];
  const send = (frame: string) => frames.push(JSON.parse(frame));

  const state1 = {
    bootId: "boot-mem",
    me: { mid: "u1" },
    chats: [{ mid: "c1", lastText: "hi" }],
    chatsRevision: 1,
    updatedAt: 1_000,
  };
  current = { text: JSON.stringify(state1), state: state1 };
  await feed.add(send, true);
  assertEquals(frames.length, 1);
  assertEquals(frames[0].web, "state");

  // Diagnostics-only change (within 90s heartbeat) is suppressed.
  const diag = { ...state1, updatedAt: 2_000, timings: { x: 1 } };
  current = { text: JSON.stringify(diag), state: diag };
  feed.notify();
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(frames.length, 1);

  // Real chat change emits frame.
  const state2 = {
    ...state1,
    chats: [{ mid: "c1", lastText: "updated" }],
    chatsRevision: 2,
    updatedAt: 3_000,
  };
  current = { text: JSON.stringify(state2), state: state2 };
  feed.notify();
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(frames.length, 2);
  feed.close();
});

Deno.test("bridge() runs over in-process localBus without opening a Unix socket", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-local-bridge-" });
  const origUpgrade = Deno.upgradeWebSocket;
  try {
    const fakeWs = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      sent: [] as string[],
      send(data: string) {
        this.sent.push(data);
      },
      close() {
        this.readyState = WebSocket.CLOSED;
      },
      onopen: null as (() => void | Promise<void>) | null,
      onmessage: null as ((ev: { data: unknown }) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
    };
    Deno.upgradeWebSocket = (() => ({
      socket: fakeWs as unknown as WebSocket,
      response: new Response("ok"),
    })) as unknown as typeof Deno.upgradeWebSocket;

    const stateObj = {
      bootId: "boot-1",
      me: { mid: "u1" },
      chats: [],
      chatsRevision: 1,
      updatedAt: 1_000,
    };
    const feed = new StateFeed(`${dir}/missing-state.json`, () => ({
      text: JSON.stringify(stateObj),
      state: stateObj,
    }));

    const dispatched: Record<string, unknown>[] = [];
    const capturedValidity: Array<(() => boolean) | undefined> = [];
    const validityAtDispatch: boolean[] = [];
    const mediaReleases: Array<() => void> = [];
    const membersReleases: Array<() => void> = [];
    const liveSinks = new Set<(line: string) => void>();
    let released = false;
    let aborted = false;
    let session = 1;
    let releaseFirst: (() => void) | undefined;

    const localBus: LocalBridgeBus = {
      dispatch(req, signal, requestValid) {
        signal?.addEventListener("abort", () => {
          aborted = true;
        });
        capturedValidity.push(requestValid);
        dispatched.push(req);
        validityAtDispatch.push(requestValid?.() ?? false);
        const reply = {
          id: req.id,
          ok: true,
          data: { hits: [] },
        };
        if (req.id === "late-members") {
          queueMicrotask(() => session++);
          return Promise.resolve(reply);
        }
        if (req.id === "r1") {
          return new Promise((resolve) => {
            releaseFirst = () => resolve(reply);
          });
        }
        if (req.cmd === "albumPhoto") {
          return new Promise((resolve) => {
            mediaReleases.push(() => resolve(reply));
          });
        }
        if (
          (req.cmd === "members" && req.id !== "cached-members") ||
          req.cmd === "reactions"
        ) {
          return new Promise((resolve) => {
            membersReleases.push(() => resolve(reply));
          });
        }
        return Promise.resolve(reply);
      },
      captureValidity() {
        const acceptedSession = session;
        return () => acceptedSession === session;
      },
      subscribe(send) {
        liveSinks.add(send);
        return () => {
          liveSinks.delete(send);
        };
      },
      eventsFrame() {
        return JSON.stringify({
          web: "events",
          events: { bootId: "boot-1", seq: 5, events: [] },
        });
      },
      onConnect() {
        return () => {
          released = true;
        };
      },
    };

    const { Uploads } = await import("./web/files.ts");
    const uploads = await Uploads.open(dir);
    const connections = new Set<() => void>();

    bridge(
      new Request("http://127.0.0.1/api/ws", {
        headers: {
          "sec-websocket-protocol":
            "enil-state-delta-v1, enil-events-v1.boot-1.5",
        },
      }),
      {
        sockPath: "/nonexistent/enil.sock",
        eventsPath: "/nonexistent/events.json",
        feed,
        uploads,
        connections,
        assetsVersion: "v1",
        localBus,
      },
    );

    await fakeWs.onopen?.();
    const initial = fakeWs.sent.map((s) => JSON.parse(s));
    assertEquals(initial[0], { web: "version", version: "v1", probeIds: true });
    assertEquals(initial[1].web, "state");
    assertEquals(initial[2].web, "events");

    // Live push reaches browser.
    for (const send of liveSinks) {
      send(JSON.stringify({ event: ev(6, "message"), boot: "boot-1" }));
    }
    assertEquals(JSON.parse(fakeWs.sent.at(-1)!).event.seq, 6);

    // Allowed command dispatches over localBus; subscribe, disallowed & clipboard rejected.
    fakeWs.onmessage?.({
      data: JSON.stringify({ id: "r1", cmd: "draftsList" }),
    });
    fakeWs.onmessage?.({
      data: JSON.stringify({
        id: "r2",
        cmd: "probeClipboardImage",
        chat: "c1",
      }),
    });
    fakeWs.onmessage?.({
      data: JSON.stringify({ id: "r3", cmd: "subscribe", sinceSeq: 0 }),
    });
    fakeWs.onmessage?.({
      data: JSON.stringify({ id: "r4", cmd: "profilesList" }),
    });
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(dispatched.length, 1);
    fakeWs.onmessage?.({
      data: JSON.stringify({ id: "r6", cmd: "draftsList" }),
    });
    session = 2;
    releaseFirst?.();
    await new Promise((r) => setTimeout(r, 20));
    assertEquals(dispatched.length, 2);
    assertEquals(dispatched[0].cmd, "draftsList");
    assertEquals(dispatched[1].cmd, "draftsList");
    assertEquals(capturedValidity.length, 2);
    assertEquals(validityAtDispatch, [true, false]);
    for (
      const [idx, payload] of [
        { id: "r7", cmd: "draftSuggest", chat: "c1", text: "x" },
        { id: "r8", cmd: "recalled" },
        { id: "r9", cmd: "events", sinceSeq: 0 },
        { id: "r10", cmd: "categories" },
      ].entries()
    ) {
      fakeWs.onmessage?.({ data: JSON.stringify(payload) });
      await new Promise((r) => setTimeout(r, 0));
      assertEquals(dispatched.length, 3 + idx);
    }
    assertEquals(
      dispatched.slice(2).map((d) => d.cmd),
      ["draftSuggest", "recalled", "events", "categories"],
    );
    for (let i = 0; i < 16; i++) {
      fakeWs.onmessage?.({
        data: JSON.stringify({ id: `a${i}`, cmd: "albumPhoto" }),
      });
    }
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(mediaReleases.length, 16);
    fakeWs.onmessage?.({
      data: JSON.stringify({ id: "a16", cmd: "albumPhoto" }),
    });
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(
      fakeWs.sent.some((s) =>
        s.includes('"id":"a16"') && s.includes("媒體請求過多")
      ),
      true,
    );
    // A full media budget still admits cached members, then history and send.
    for (
      const [id, cmd] of [
        ["cached-members", "members"],
        ["history-after-members", "history"],
        ["send-after-members", "send"],
      ]
    ) {
      fakeWs.onmessage?.({ data: JSON.stringify({ id, cmd }) });
      await new Promise((r) => setTimeout(r, 0));
      assertEquals(
        fakeWs.sent.map((s) => JSON.parse(s))
          .find((reply) => reply.id === id)?.ok,
        true,
        `${cmd} was blocked by media`,
      );
    }
    // The web page's send does not wait for a slow list of who reacted.
    for (const [id, cmd] of [["who", "reactions"], ["send-past", "send"]]) {
      fakeWs.onmessage?.({ data: JSON.stringify({ id, cmd }) });
    }
    await new Promise((r) => setTimeout(r, 0));
    const answered = fakeWs.sent.map((s) => JSON.parse(s).id);
    assertEquals(
      [answered.includes("who"), answered.includes("send-past")],
      [false, true],
    );
    membersReleases.pop()?.();
    await new Promise((r) => setTimeout(r, 0));
    for (let i = 0; i < BRIDGE_MEMBERS_QUEUE_MAX + 1; i++) {
      fakeWs.onmessage?.({
        data: JSON.stringify({ id: `m${i}`, cmd: "members" }),
      });
    }
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(membersReleases.length, BRIDGE_MEMBERS_QUEUE_MAX);
    assertEquals(
      fakeWs.sent.map((s) => JSON.parse(s))
        .find((reply) => reply.id === `m${BRIDGE_MEMBERS_QUEUE_MAX}`),
      {
        id: `m${BRIDGE_MEMBERS_QUEUE_MAX}`,
        ok: false,
        code: "COMMAND_BUSY",
        error: BRIDGE_COMMAND_BUSY_TEXT,
      },
    );
    for (const release of mediaReleases) release();
    await new Promise((r) => setTimeout(r, 0));
    // Saturated members do not take a media slot either.
    fakeWs.onmessage?.({
      data: JSON.stringify({ id: "a17", cmd: "albumPhoto" }),
    });
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(mediaReleases.length, 17);
    mediaReleases.at(-1)?.();
    for (const release of membersReleases) release();
    await new Promise((r) => setTimeout(r, 0));
    fakeWs.onmessage?.({
      data: JSON.stringify({ id: "members-after-release", cmd: "members" }),
    });
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(membersReleases.length, BRIDGE_MEMBERS_QUEUE_MAX + 1);
    membersReleases.at(-1)?.();
    await new Promise((r) => setTimeout(r, 0));
    for (const id of ["r2", "r3", "r4"]) {
      assertEquals(
        fakeWs.sent.some((s) =>
          s.includes(`"id":"${id}"`) && s.includes('"ok":false')
        ),
        true,
        `expected ${id} to be refused`,
      );
    }

    fakeWs.onmessage?.({
      data: JSON.stringify({ id: "late-members", cmd: "members" }),
    });
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(
      fakeWs.sent.map((s) => JSON.parse(s))
        .find((reply) => reply.id === "late-members"),
      {
        id: "late-members",
        ok: false,
        code: "NOT_LOGGED_IN",
        error: "尚未登入",
      },
    );
    fakeWs.onclose?.();
    assertEquals(released, true);
    assertEquals(aborted, true);
    assertEquals(liveSinks.size, 0);
    feed.close();
    uploads.close();
  } finally {
    Deno.upgradeWebSocket = origUpgrade;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("createEventLog checkpoints and truncates oversized WAL on close", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-eventlog-wal-" });
  const dbPath = `${dir}/eventlog.db`;
  try {
    const log = createEventLog(dbPath);
    const bigText = "w".repeat(16_000);
    for (let i = 1; i <= 120; i++) {
      log.record({
        seq: i,
        at: 1_700_000_000_000 + i,
        kind: "message",
        chat: "c1",
        message: {
          id: String(i),
          chat: "c1",
          from: "u2",
          fromName: "Mei",
          text: bigText,
          time: 1_700_000_000_000 + i,
          contentType: "NONE",
          decryptFailed: false,
          hasMedia: false,
          unsent: false,
          mediaState: "ok",
        },
      });
    }
    log.close();
    const walStat = await Deno.stat(`${dbPath}-wal`).catch(() => null);
    assert(walStat === null || walStat.size === 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("createEventLog configures incremental auto_vacuum, migrates legacy DBs once, and reclaims pruned pages", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-eventlog-vacuum-" });
  const freshPath = `${dir}/fresh.db`;
  const legacyPath = `${dir}/legacy.db`;
  try {
    const freshLog = createEventLog(freshPath);
    try {
      assertEquals(freshLog.lastSeq(), 0);
    } finally {
      freshLog.close();
    }
    const freshInspect = new DatabaseSync(freshPath, { readOnly: true });
    try {
      assertEquals(
        (freshInspect.prepare("PRAGMA auto_vacuum").get() as {
          auto_vacuum: number;
        }).auto_vacuum,
        2,
      );
    } finally {
      freshInspect.close();
    }

    // Legacy auto_vacuum=0 DB with dead freelist pages migrates on first open.
    const legacy = new DatabaseSync(legacyPath);
    try {
      legacy.exec(`
        PRAGMA auto_vacuum = NONE;
        PRAGMA journal_mode = WAL;
        CREATE TABLE event_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE events (
          seq INTEGER PRIMARY KEY,
          at INTEGER NOT NULL,
          kind TEXT NOT NULL,
          chat TEXT NOT NULL,
          payload TEXT NOT NULL
        );
        CREATE INDEX idx_events_chat_seq ON events (chat, seq);
        INSERT INTO event_meta (key, value) VALUES ('stream_id', 's-1'), ('last_seq', '200');
        PRAGMA user_version = 1;
      `);
      const ins = legacy.prepare(
        "INSERT INTO events (seq, at, kind, chat, payload) VALUES (?, ?, 'message', 'c1', ?)",
      );
      const pad = "p".repeat(1500);
      for (let i = 1; i <= 200; i++) {
        ins.run(i, i, JSON.stringify({ seq: i, pad }));
      }
      legacy.exec("DELETE FROM events WHERE seq <= 190;");
    } finally {
      legacy.close();
    }

    const migrated = createEventLog(legacyPath, { maxEvents: 10 });
    try {
      assertEquals(migrated.streamId(), "s-1");
      assertEquals(migrated.lastSeq(), 200);
      for (let i = 201; i <= 215; i++) {
        migrated.record({ seq: i, at: i, kind: "read", chat: "c1", by: "u2" });
      }
      migrated.clear();
    } finally {
      migrated.close();
    }

    const inspect = new DatabaseSync(legacyPath, { readOnly: true });
    try {
      assertEquals(
        (inspect.prepare("PRAGMA auto_vacuum").get() as {
          auto_vacuum: number;
        }).auto_vacuum,
        2,
      );
      assertEquals(
        (inspect.prepare("PRAGMA freelist_count").get() as {
          freelist_count: number;
        }).freelist_count,
        0,
      );
    } finally {
      inspect.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("createEventLog defers migration on a busy WAL checkpoint and retries after the reader closes", () => {
  const dir = Deno.makeTempDirSync({ prefix: "enil-eventlog-busy-" });
  const dbPath = `${dir}/eventlog.db`;
  try {
    const writer = new DatabaseSync(dbPath);
    const reader = new DatabaseSync(dbPath);
    const log = createEventLog(dbPath, { busyTimeoutMs: 10 });
    try {
      writer.exec(`
        PRAGMA auto_vacuum = NONE;
        PRAGMA journal_mode = WAL;
        CREATE TABLE event_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE events (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL,
          kind TEXT NOT NULL, chat TEXT NOT NULL, payload TEXT NOT NULL);
        INSERT INTO event_meta VALUES ('stream_id', 's-busy'), ('last_seq', '1');
        INSERT INTO events VALUES (1, 1, 'read', 'c1', '{"seq":1,"at":1,"kind":"read","chat":"c1","by":"u2","upTo":"1"}');
        PRAGMA user_version = 1;
      `);
      // Pin an older WAL snapshot before committing a newer event.
      reader.exec("BEGIN");
      const latest = reader.prepare("SELECT MAX(seq) AS seq FROM events");
      assertEquals(latest.get()?.seq, 1);
      writer.exec(`
        BEGIN;
        INSERT INTO events VALUES (2, 2, 'read', 'c1', '{"seq":2,"at":2,"kind":"read","chat":"c1","by":"u2","upTo":"2"}');
        UPDATE event_meta SET value = '2' WHERE key = 'last_seq';
        COMMIT;
      `);
      writer.exec("PRAGMA busy_timeout = 0");
      const checkpoint = writer.prepare("PRAGMA wal_checkpoint(TRUNCATE)")
        .get();
      assertEquals(checkpoint?.busy, 1);
      const inode = Deno.statSync(dbPath).ino;
      assertEquals(log.streamId(), "s-busy");
      assertEquals(log.lastSeq(), 2);
      assertEquals(log.since(0).events.map((e) => e.seq), [1, 2]);
      assertEquals(Deno.statSync(dbPath).ino, inode);
      assert(Deno.statSync(`${dbPath}-wal`).size > 0);
      assert(Deno.statSync(`${dbPath}-shm`).isFile);
      assertEquals(latest.get()?.seq, 1);
      reader.exec("ROLLBACK");
      assertEquals(latest.get()?.seq, 2);
      assertEquals(reader.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum, 0);
      assert(
        ![...Deno.readDirSync(dir)].some((e) => e.name.includes(".migrate-")),
      );
    } finally {
      log.close();
      reader.close();
      writer.close();
    }

    const retry = createEventLog(dbPath);
    try {
      assertEquals(retry.streamId(), "s-busy");
      assertEquals(retry.lastSeq(), 2);
      assertEquals(retry.since(0).events.map((e) => e.seq), [1, 2]);
    } finally {
      retry.close();
    }
    const inspect = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assertEquals(inspect.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum, 2);
    } finally {
      inspect.close();
    }
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("createEventLog preserves legacy auto_vacuum=0 DB on readonly, lock, and unwritable staging dir", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-eventlog-legacy-err-" });
  const dbPath = `${dir}/eventlog.db`;
  try {
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        PRAGMA auto_vacuum = NONE;
        PRAGMA journal_mode = WAL;
        CREATE TABLE event_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE events (
          seq INTEGER PRIMARY KEY,
          at INTEGER NOT NULL,
          kind TEXT NOT NULL,
          chat TEXT NOT NULL,
          payload TEXT NOT NULL
        );
        CREATE INDEX idx_events_chat_seq ON events (chat, seq);
        INSERT INTO event_meta (key, value) VALUES ('stream_id', 's-err'), ('last_seq', '5');
        INSERT INTO events (seq, at, kind, chat, payload)
          VALUES (5, 5, 'read', 'c1', '{"seq":5,"at":5,"kind":"read","chat":"c1","by":"u2","upTo":"5"}');
        PRAGMA user_version = 1;
      `);
    } finally {
      legacy.close();
    }

    // 1. Readonly legacy DB refuses open without wiping or migrating.
    await Deno.chmod(dbPath, 0o400);
    const ro = createEventLog(dbPath);
    try {
      assertThrows(() => ro.streamId());
    } finally {
      ro.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        await Deno.chmod(`${dbPath}${suffix}`, 0o600).catch(() => {});
      }
    }

    // 2. Exclusive lock preserves legacy DB untouched.
    const blocker = new DatabaseSync(dbPath);
    const locked = createEventLog(dbPath, { busyTimeoutMs: 20 });
    try {
      blocker.exec("BEGIN EXCLUSIVE");
      try {
        assertThrows(() => locked.streamId());
      } finally {
        blocker.exec("ROLLBACK");
      }
    } finally {
      locked.close();
      blocker.close();
    }

    // 3. Unwritable parent dir blocks staging creation -> falls back cleanly.
    // Hold an idle handle so existing WAL/SHM sidecars stay present on disk.
    const walKeeper = new DatabaseSync(dbPath);
    walKeeper.prepare("SELECT key FROM event_meta LIMIT 1").get();
    await Deno.chmod(dir, 0o500);
    const fallback = createEventLog(dbPath);
    try {
      assertEquals(fallback.streamId(), "s-err");
      assertEquals(fallback.lastSeq(), 5);
      assertEquals(fallback.since(0).events.length, 1);
    } finally {
      fallback.close();
      walKeeper.close();
      await Deno.chmod(dir, 0o700).catch(() => {});
    }

    // A close can invalidate the source handle before reporting an error.
    const close = DatabaseSync.prototype.close;
    const interrupted = createEventLog(dbPath);
    let injected = false;
    try {
      DatabaseSync.prototype.close = function () {
        const source = !injected &&
          this.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum === 0;
        close.call(this);
        if (source) {
          injected = true;
          throw new Error("source closed with an error");
        }
      };
      assertEquals(interrupted.streamId(), "s-err");
      assert(injected);
      assertEquals(interrupted.lastSeq(), 5);
      assertEquals(interrupted.since(0).events.length, 1);
    } finally {
      DatabaseSync.prototype.close = close;
      interrupted.close();
    }

    const leftovers: string[] = [];
    for await (const e of Deno.readDir(dir)) {
      if (e.name.includes(".migrate-")) leftovers.push(e.name);
    }
    assertEquals(leftovers, []);
  } finally {
    await Deno.chmod(dir, 0o700).catch(() => {});
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("createEventLog rejects invalid seq and preserves prune cadence after rolled-back delete", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-eventlog-commit-" });
  const dbPath = `${dir}/eventlog.db`;
  const log = createEventLog(dbPath, { maxEvents: 500, busyTimeoutMs: 20 });
  try {
    assertThrows(() => log.record(ev(0, "read")), RangeError);
    assertThrows(() => log.record(ev(-1, "read")), RangeError);
    assertThrows(() => log.record(ev(1.5, "read")), RangeError);
    assertEquals(log.lastSeq(), 0);

    for (let i = 1; i <= 499; i++) {
      log.record(ev(i, "read"));
    }
    assertEquals(log.oldestSeq(), 1);
    assertEquals(log.lastSeq(), 499);

    // Trigger a prune failure on the 500th insert (pruneThreshold === 500).
    // The rollback must preserve insertsSincePrune so the next committed write
    // still prunes instead of skipping another 500 inserts.
    const fault = new DatabaseSync(dbPath);
    try {
      fault.exec(
        "CREATE TRIGGER block_prune BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'prune-fail'); END;",
      );
      log.record(ev(500, "read"));
      assertEquals(log.lastSeq(), 500);
      // 500 rows fit within maxEvents=500, so DELETE matched 0 rows and did not
      // fire the trigger yet. Seed 499 more committed inserts to reach the next
      // prune boundary with >500 rows present.
      for (let i = 501; i <= 999; i++) {
        log.record(ev(i, "read"));
      }
      assertThrows(() => log.record(ev(1000, "read")));
      assertEquals(log.lastSeq(), 999);
      assertEquals(log.oldestSeq(), 1);
      fault.exec("DROP TRIGGER block_prune");
    } finally {
      fault.close();
    }

    log.record(ev(1001, "read"));
    assertEquals(log.lastSeq(), 1001);
    assert(
      log.oldestSeq() > 500,
      `expected prune after rollback recovery, got oldestSeq=${log.oldestSeq()}`,
    );
    assert(log.since(999).truncated);
    assert(!log.since(1000).truncated);
  } finally {
    log.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pushEvent unifies durable commit and live cursor publication across lock, non-commit, and rebuild", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-state-cursor-" });
  const dbPath = `${dir}/eventlog.db`;
  const log = createEventLog(dbPath, { busyTimeoutMs: 1 });
  const delivered: Array<{ seq: number; streamId: string }> = [];
  setLiveEventSink((event, streamId) => {
    delivered.push({ seq: event.seq, streamId });
  });
  try {
    const sid = log.streamId();
    hydrateEventLog(log);
    const first = pushEvent({ kind: "read", chat: "c1", by: "u2", upTo: "1" });
    assertEquals(log.lastSeq(), first.seq);
    assertEquals(delivered.at(-1), { seq: first.seq, streamId: sid });

    // Lock SQLite so durable insert fails: live delivery continues streamless
    // and SQLite watermark stays behind live eventSeq.
    const lock = new DatabaseSync(dbPath);
    let failedSeq = 0;
    try {
      lock.exec("BEGIN IMMEDIATE");
      const failed = pushEvent({
        kind: "read",
        chat: "c1",
        by: "u2",
        upTo: "2",
      });
      failedSeq = failed.seq;
      assertEquals(failedSeq, first.seq + 1);
      assertEquals(eventSeq, failedSeq);
      assertEquals(log.lastSeq(), first.seq);
      assertEquals(delivered.at(-1), { seq: failedSeq, streamId: "" });
    } finally {
      lock.close();
    }

    // Reopening before a subsequent commit still sees the pre-failure watermark.
    const reopened = createEventLog(dbPath, { busyTimeoutMs: 1 });
    try {
      assertEquals(reopened.streamId(), sid);
      assertEquals(reopened.lastSeq(), first.seq);
    } finally {
      reopened.close();
    }

    // Next committed event resumes durable streamId and leaves a durable gap.
    const recovered = pushEvent({
      kind: "read",
      chat: "c1",
      by: "u2",
      upTo: "3",
    });
    assertEquals(recovered.seq, failedSeq + 1);
    assertEquals(log.lastSeq(), recovered.seq);
    assertEquals(delivered.at(-1), { seq: recovered.seq, streamId: sid });
    assert(log.since(first.seq).truncated);
    assert(!log.since(failedSeq).truncated);

    // Corruption rebuild during record() publishes the rebuilt streamId.
    log.close();
    await Deno.writeTextFile(dbPath, "corrupt sqlite bytes");
    const rebuilt = pushEvent({
      kind: "read",
      chat: "c1",
      by: "u2",
      upTo: "4",
    });
    const rebuiltSid = log.streamId();
    assert(rebuiltSid.length > 0 && rebuiltSid !== sid);
    assertEquals(log.lastSeq(), rebuilt.seq);
    assertEquals(delivered.at(-1), { seq: rebuilt.seq, streamId: rebuiltSid });

    // A non-committing EventLog that returns without advancing lastSeq must
    // never certify a durable streamId on live publication.
    const staleLog: EventLog = {
      streamId: () => rebuiltSid,
      lastSeq: () => log.lastSeq(),
      oldestSeq: () => log.oldestSeq(),
      record: () => ({ seq: 0, streamId: rebuiltSid }),
      since: (afterSeq, opts) => log.since(afterSeq, opts),
      clear: () => {},
      close: () => {},
    };
    hydrateEventLog(staleLog);
    const unverified = pushEvent({
      kind: "read",
      chat: "c1",
      by: "u2",
      upTo: "5",
    });
    assertEquals(delivered.at(-1), { seq: unverified.seq, streamId: "" });
  } finally {
    setLiveEventSink(null);
    await flushStateFiles();
    log.close();
    await Deno.remove(dir, { recursive: true });
  }
});
