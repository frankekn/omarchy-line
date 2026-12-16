import { assertEquals } from "@std/assert";
import { createStateController } from "./public/js/controller-state.js";
import { createModel } from "./public/js/model.js";
import { createChatController } from "./public/js/controller-chat.js";
import { makeHistoryStore } from "./public/js/history-store.js";
import { mergeHistory, mergeMessage } from "./public/js/protocol.js";

Deno.test("heartbeats skip unchanged lists but preserve metadata edits and deletions", () => {
  const model = createModel();
  let lists = 0;
  const saved: number[] = [];
  const controller = createStateController({
    model,
    clearOtherAccountCaches: () => Promise.resolve(false),
    clearHistoryCache() {},
    setLastAccount() {},
    flushSendQueue() {},
    renderLogin() {},
    renderAccount() {},
    renderNotices() {},
    renderChats: () => lists++,
    saveCachedSnapshot: () => saved.push(model.chats.length),
  });
  function snapshot(heartbeatSeq: number, pinned = false, category = "A") {
    controller.onFrame({
      web: "state",
      state: {
        bootId: "boot",
        heartbeatSeq,
        login: { status: "ok" },
        me: { mid: "me" },
        categories: [category],
        chatsRevision: 1,
        chats: [{ mid: "c", pinned }],
      },
    });
  }
  snapshot(1);
  snapshot(2);
  assertEquals(lists, 1);
  assertEquals(saved, [1]);
  snapshot(3, true);
  snapshot(4, true, "B");
  assertEquals(lists, 3);
  assertEquals(saved, [1, 1]);
  controller.onFrame({
    boot: "boot",
    event: { kind: "deleteChat", chat: "c", seq: 1 },
  });
  assertEquals(saved, [1, 1, 0]);
});

Deno.test("live bursts apply in order, share a trailing paint and cannot repaint a replacement chat", () => {
  const frames: (() => void)[] = [];
  const original = Object.getOwnPropertyDescriptor(
    globalThis,
    "requestAnimationFrame",
  );
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value: (cb: () => void) => frames.push(cb),
  });
  try {
    const model = createModel();
    Object.assign(model, {
      active: "c",
      account: "me",
      chatBoot: "boot",
      boot: "boot",
    });
    const painted: string[] = [], cached: number[] = [];
    let lists = 0;
    const state = createStateController({
      model,
      messageSound() {},
      pendingFor: () => [],
      isViewingChat: () => false,
      renderActiveHeader() {},
      renderChats: () => lists++,
      renderMessages: (mode: string) =>
        painted.push(`${model.active}:${mode}:${model.messages.length}`),
      cacheHistoryEvent: (_chat: string, event: { seq: number }) =>
        cached.push(event.seq),
    });
    const send = (seq: number) =>
      state.onFrame({
        boot: "boot",
        event: {
          kind: "message",
          chat: model.active,
          seq,
          message: { id: String(seq), time: seq, from: "peer" },
        },
      });
    for (let seq = 1; seq <= 20; seq++) {
      send(seq);
      state.onFrame({
        boot: "boot",
        chat: { mid: "c", lastTime: seq },
        chatsRevision: seq,
      });
    }
    assertEquals(model.seq, 20);
    assertEquals(cached, Array.from({ length: 20 }, (_, i) => i + 1));
    assertEquals(frames.length, 1);
    assertEquals(painted, ["c:follow:1"]);
    frames.shift()!();
    assertEquals(painted, ["c:follow:1", "c:follow:20"]);
    assertEquals(lists, 1);
    send(21);
    send(22);
    model.active = "new-chat";
    model.historyGeneration++;
    frames.shift()!();
    assertEquals(painted.at(-1), "c:follow:21");
    send(23);
    state.onFrame({
      boot: "boot",
      event: {
        chat: model.active,
        kind: "history",
        seq: 24,
        messages: [{ id: "0", time: 0 }],
      },
    });
    send(25);
    frames.shift()!();
    assertEquals(painted.at(-1), "new-chat:history:25");
  } finally {
    if (original) {
      Object.defineProperty(globalThis, "requestAnimationFrame", original);
    } else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
  }
});

Deno.test("trailing receipts wait for layout and cannot cross a chat switch or restriction", () => {
  const frames: (() => void)[] = [];
  const original = Object.getOwnPropertyDescriptor(
    globalThis,
    "requestAnimationFrame",
  );
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    value: (cb: () => void) => frames.push(cb),
  });
  try {
    const model = createModel();
    Object.assign(model, { active: "c", account: "me", boot: "boot" });
    let bottom = true, afterPaint = true;
    const seen: string[] = [];
    const ctx = {
      model,
      messageSound() {},
      cacheHistoryEvent() {},
      isViewingChat: () => true,
      isAtBottom: () => bottom,
      renderMessages() {
        bottom = afterPaint;
      },
      command(_cmd: string, args: { upTo: string }) {
        seen.push(args.upTo);
        return Promise.resolve();
      },
    };
    const state = createStateController(ctx);
    const chat = createChatController(ctx);
    Object.assign(ctx, {
      deferReadUntilPaint: state.deferReadUntilPaint,
      markCurrentRead: chat.markCurrentRead,
    });
    const send = (seq: number) =>
      state.onFrame({
        boot: "boot",
        event: {
          seq,
          kind: "message",
          chat: model.active,
          message: { id: String(seq), time: seq, from: "peer" },
        },
      });
    send(1);
    bottom = false;
    send(2);
    send(3);
    bottom = true;
    chat.markCurrentRead(); // Scrolled to the old DOM tail before the next frame.
    assertEquals(seen, ["1"]);
    afterPaint = false;
    frames.shift()!();
    assertEquals(seen, ["1"]);
    bottom = afterPaint = true;
    send(4);
    send(5);
    send(6);
    chat.markCurrentRead();
    assertEquals(seen, ["1", "4"]);
    frames.shift()!();
    assertEquals(seen, ["1", "4", "6"]);
    send(7);
    send(8);
    model.active = "other";
    frames.shift()!();
    send(9);
    send(10);
    Object.assign(model, {
      state: { link: { reason: "restricted", push: "down" } },
    });
    frames.shift()!();
    assertEquals(seen, ["1", "4", "6", "7", "9"]);
  } finally {
    if (original) {
      Object.defineProperty(globalThis, "requestAnimationFrame", original);
    } else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
  }
});

Deno.test("peer read advances replay without repainting or rewriting unchanged windows", async () => {
  const model = createModel();
  const mine = { id: "1", from: "me" };
  const incoming = { id: "2", from: "other" };
  Object.assign(model, {
    active: "c",
    account: "me",
    boot: "boot",
    readerCount: 2,
    messages: [incoming],
    loadingOlder: true,
  });
  let writes = 0, paints = 0;
  const store = makeHistoryStore({
    loadCachedHistory: () => Promise.resolve([mine, incoming]),
    saveCachedHistory: () => {
      writes++;
      return Promise.resolve();
    },
  });
  store.setReaderCount("me", "c", 2);
  let saved = Promise.resolve();
  const state = createStateController({
    model,
    renderMessages: () => paints++,
    cacheHistoryEvent(chat: string, event: object) {
      saved = store.applyEvent("me", chat, event);
    },
  });
  async function read(seq: number, by: string, upTo: string) {
    state.onFrame({
      boot: "boot",
      event: { kind: "read", seq, by, chat: "c", upTo },
    });
    await saved;
  }
  // Only the cold cache contains the outgoing message.
  await read(1, "a", "1");
  assertEquals([paints, writes], [0, 1]);
  assertEquals(store.getSync("me", "c")[0].readBy, { count: 1, all: false });
  await read(2, "a", "2");
  assertEquals([paints, writes], [0, 1]);
  assertEquals(model.historyEvents.length, 2);
  // The visible window now includes a new send absent from the cache.
  Object.assign(model, {
    loadingOlder: false,
    messages: [...store.getSync("me", "c"), { id: "3", from: "me" }],
  });
  await read(3, "a", "3");
  assertEquals([paints, writes], [1, 1]);
  await read(4, "b", "2");
  await read(5, "b", "2");
  assertEquals([paints, writes], [2, 2]);
  const visible: { readBy?: { count: number; all: boolean } }[] =
    model.messages;
  assertEquals(visible[0].readBy, { count: 2, all: true });
  assertEquals(visible[2].readBy, { count: 1, all: false });
  assertEquals(model.seq, 5);
});

Deno.test("warm bursts save only the latest queued snapshot, including recalls", async () => {
  const first = Promise.withResolvers<void>();
  const writes: { id: string; text: string; unsent?: boolean }[][] = [];
  const store = makeHistoryStore({
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory(
      _account: string,
      _chat: string,
      rows: { id: string; text: string }[],
    ) {
      writes.push(structuredClone(rows));
      return writes.length === 1 ? first.promise : Promise.resolve();
    },
  });
  const initial = store.replace("me", "c", [{ id: "1", text: "old" }]);
  const jobs = Array.from(
    { length: 20 },
    (_, i) =>
      store.applyEvent("me", "c", {
        kind: "message",
        message: { id: String(i + 2), text: "new" },
      }),
  );
  jobs.push(store.applyEvent("me", "c", { kind: "unsend", messageId: "1" }));
  assertEquals(writes.length, 1);
  first.resolve();
  await Promise.all([initial, ...jobs]);
  assertEquals(writes.length, 2);
  assertEquals(writes[1].length, 21);
  assertEquals(writes[1][0].unsent, true);
  assertEquals(writes[1][0].text, "");
});

Deno.test("one history sort preserves duplicate, pending echo and out-of-order semantics", () => {
  const rows = [
    { id: "p", from: "me", pending: true, requestId: "r", time: 8 },
    { id: "9", time: 7 },
    { id: "4", time: 1 },
  ];
  const page = [
    { id: "13", time: 8, from: "me", requestId: "r" },
    { id: "9", time: 6, text: "first" },
    { id: "2", time: 6 },
    { id: "9", time: 5, text: "latest" },
    { id: "pending", time: 8, pending: true, from: "me", requestId: "b" },
    { id: "14", time: 8, from: "me", requestId: "b" },
  ];
  let expected = rows.slice();
  for (const message of page) expected = mergeMessage(expected, message, "me");
  assertEquals(mergeHistory(rows, page, "me"), expected);
  assertEquals(expected.map((r) => r.id), ["4", "9", "2", "13", "14"]);
});
