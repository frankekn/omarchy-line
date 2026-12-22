// Regressions in opening a chat: interrupted first loads, saved unread counts,
// failed paging, and the chat list while a send is under way.
import { assertEquals } from "@std/assert";
import { createChatController } from "./public/js/controller-chat.js";
import { createStateController } from "./public/js/controller-state.js";
import { createModel } from "./public/js/model.js";
import { projectOutgoing } from "./public/js/protocol.js";
import { outgoingMessages } from "./public/js/send-reconcile.js";

type Row = { id: string; from: string; time: number; text: string };
type Reply = PromiseWithResolvers<Row[]> & { req: Record<string, unknown> };

const rows = (from: number, to: number): Row[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({
    id: String(from + i),
    from: "peer",
    time: from + i,
    text: `m${from + i}`,
  }));
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function page(cached: Row[] | null = null) {
  const model = Object.assign(createModel(), {
    account: "me",
    boot: "boot",
    connected: true,
    everConnected: true,
    chatOpen: true,
  });
  const history: Reply[] = [];
  const sounds: string[] = [];
  const errors: unknown[] = [];
  const noop = () => {};
  const ctx: Record<string, unknown> = {
    model,
    t: (key: string) => key,
    command(cmd: string, req: Record<string, unknown>) {
      if (cmd !== "history") return Promise.resolve([]);
      const reply = { ...Promise.withResolvers<Row[]>(), req };
      history.push(reply);
      return reply.promise;
    },
    isViewingChat: () => false,
    messageSound: (_chat: string, m: Row) => sounds.push(m.id),
    displayError: (error: unknown) => errors.push(error),
    loadCachedHistory: () => Promise.resolve(cached && { messages: cached }),
    applyEvent: (event: object, render: boolean) =>
      state.applyEvent(event, render),
    cacheHistoryEvent: (chat: string, event: object) =>
      controller.cacheHistoryEvent(chat, event),
    clearHistoryCache: () => controller.clearHistoryCache(),
  };
  for (
    const name of [
      "saveComposer",
      "closeStickerPicker",
      "setMentionOpen",
      "hideChat",
      "showChat",
      "showChatList",
      "reportFocus",
      "restoreComposer",
      "renderActiveHeader",
      "renderChats",
      "renderMessages",
      "focusComposer",
      "updateMentionPicker",
      "reconcilePending",
      "saveCachedHistory",
      "saveCachedSnapshot",
    ]
  ) ctx[name] = noop;
  const state = createStateController(ctx);
  const controller = createChatController(ctx);
  return { model, controller, state, history, sounds, errors };
}
const ids = (model: { messages: { id: string }[] }) =>
  model.messages.map((m) => Number(m.id));

async function seedThenReopen(p: ReturnType<typeof page>, seed: Row[]) {
  p.controller.openChat("u1");
  p.history.shift()!.resolve(seed);
  await flush();
  p.controller.openChat("u2");
  p.history.shift()!.resolve([]);
  await flush();
  p.controller.openChat("u1");
}

Deno.test("an interrupted first load does not join saved rows across missing messages", async () => {
  const p = page();
  await seedThenReopen(p, rows(1, 50));
  p.history.shift()!.reject(new Error("dropped"));
  await flush();
  assertEquals(ids(p.model).at(0), 1);

  // Reading further back from the saved rows stays part of that stale block.
  const older = p.controller.loadOlder();
  p.history.shift()!.resolve(rows(-9, 0));
  await older;

  const resync = p.controller.loadHistory("u1", false);
  p.history.shift()!.resolve(rows(201, 250));
  await resync;
  assertEquals(ids(p.model), rows(201, 250).map((m) => Number(m.id)));
  void p.controller.loadOlder();
  assertEquals(p.history[0].req.before, "201");
});

Deno.test("the unread divider follows the live count, not the one in a saved list", async () => {
  for (
    const { saved, live, expected } of [
      { saved: 0, live: 5, expected: "46" },
      { saved: 7, live: 0, expected: "" },
    ]
  ) {
    const p = page();
    const chats = (unread: number) =>
      [{ mid: "u1", unread }] as unknown as typeof p.model.chats;
    p.model.chats = chats(saved);
    p.model.hydrated = true;
    p.controller.openChat("u1");
    assertEquals(p.history.length, 0);
    p.model.hydrated = false;
    p.model.chats = chats(live);
    const load = p.controller.loadHistory("u1", false);
    p.history.shift()!.resolve(rows(1, 50));
    await load;
    assertEquals(p.model.unreadMarkId, expected);
  }
});

Deno.test("loadOlder tells its caller when the page could not be read", async () => {
  const p = page();
  p.controller.openChat("u1");
  p.history.shift()!.resolve(rows(1, 50));
  await flush();
  const failed = p.controller.loadOlder();
  p.history.shift()!.reject(new Error("LINE_UNREACHABLE"));
  assertEquals(await failed, false);
  assertEquals(p.errors.length, 1);
  const fine = p.controller.loadOlder();
  p.history.shift()!.resolve(rows(-9, 0));
  assertEquals(await fine, undefined);
});

Deno.test("messages replayed after a reconnect are silent; live ones are not", () => {
  const p = page();
  const event = (seq: number) => ({
    seq,
    kind: "message",
    chat: `u${seq}`,
    message: { id: String(seq), from: "peer", time: seq, text: "x" },
  });
  p.state.onFrame({ boot: "boot", event: event(1) });
  p.state.onFrame({
    web: "events",
    events: { bootId: "boot", events: [event(2), event(3)], seq: 3 },
  });
  p.state.onFrame({ boot: "boot", event: event(4) });
  assertEquals(p.sounds, ["1", "4"]);
});

Deno.test("the chat list shows a send at once and drops it when LINE refuses", () => {
  const model = Object.assign(createModel(), { account: "me" });
  const chats = [
    { mid: "a", lastTime: 100, lastText: "newest", lastFrom: "A", unread: 2 },
    { mid: "b", lastTime: 50, lastText: "older", lastFrom: "B", unread: 0 },
  ];
  assertEquals(projectOutgoing(chats, outgoingMessages(model)), chats);
  const message = {
    chat: "b",
    from: "me",
    time: 200,
    text: "hi",
    contentType: "NONE",
  };
  const other = { ...message, from: "someone-else", chat: "a", time: 300 };
  model.sending = new Map([["r", { message }], ["x", { message: other }]]);
  assertEquals(projectOutgoing(chats, outgoingMessages(model)), [
    { ...chats[1], lastTime: 200, lastText: "hi", lastFrom: "我" },
    chats[0],
  ]);
  assertEquals(chats[1].lastText, "older");
  // A newer reply in that chat wins over the send.
  const replied = [{ ...chats[1], lastTime: 201 }, chats[0]];
  assertEquals(projectOutgoing(replied, outgoingMessages(model)), replied);
  const sticker = { ...message, contentType: "STICKER", text: "" };
  assertEquals(projectOutgoing(chats, [sticker])[0].lastText, "[貼圖]");
  model.sending.clear();
  assertEquals(projectOutgoing(chats, outgoingMessages(model)), chats);
});
