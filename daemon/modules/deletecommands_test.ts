import { assertEquals } from "@std/assert";
import type { Client } from "@evex/linejs";
import {
  type DeleteCommandDeps,
  handleDeleteCommand,
} from "./deletecommands.ts";
import type {
  PluginChat,
  PluginEvent,
  PluginMessage,
  TalkMsg,
} from "./types.ts";

const CHAT = "c" + "a".repeat(32);

function fakeDeps(
  overrides: Partial<DeleteCommandDeps> = {},
): DeleteCommandDeps & { events: Array<Omit<PluginEvent, "seq" | "at">> } {
  let chatList: PluginChat[] = [{
    mid: CHAT,
    name: "Family",
    unread: 0,
    lastTime: 1000,
    lastText: "hi",
    lastFrom: "Alice",
  }];
  const events: Array<Omit<PluginEvent, "seq" | "at">> = [];
  return {
    events,
    owner: {} as Client,
    generation: 1,
    mediaDir: "/nonexistent-enil-delete-test",
    myMid: () => "u" + "0".repeat(32),
    isChatMid: (mid) => /^[ucr][0-9a-f]{32}$/.test(mid),
    sessionIsCurrent: () => true,
    chats: () => chatList,
    setChats: (next) => {
      chatList = next;
    },
    bumpChatsRevision: () => {},
    writeState: () => Promise.resolve(),
    pushEvent: (ev) => {
      events.push(ev);
      return { seq: events.length, at: 1, ...ev };
    },
    localDeletes: {
      deleteChat: () => {},
      deleteMessage: () => true,
      isMessageHidden: () => false,
      save: () => Promise.resolve(),
    },
    messageStore: {
      tail: () => Promise.resolve([]),
      deleteChat: () => Promise.resolve([]),
      deleteMessage: () => {},
    },
    draftStore: {
      list: () => ({ suggestions: [] }),
      clearDraft: () => false,
      dismiss: () => false,
      save: () => Promise.resolve(),
    },
    setHidden: () => false,
    saveHidden: () => Promise.resolve(),
    pinnedChats: { set: () => false, save: () => Promise.resolve() },
    mutedChats: { set: () => false, save: () => Promise.resolve() },
    categoryStore: { forget: () => false, save: () => Promise.resolve() },
    cursors: new Map(),
    unsentBeforePublication: new Map(),
    readRanges: new Map(),
    chatSummaryStore: {
      summaryCache: new Map(),
      chatSummaryMessageIds: new Map(),
    },
    dirtyMids: new Set(),
    publishedHistory: new Map(),
    rawsById: new Map(),
    replySources: new Map(),
    reactionsByMessage: new Map(),
    isMe: () => false,
    wrap: () => Promise.reject(new Error("unused")),
    toPluginMessage: () => Promise.reject(new Error("unused")),
    pushedPreviewText: () => "",
    ...overrides,
  };
}

Deno.test("delete handler ignores unrelated commands and validates chat/messageId", async () => {
  const deps = fakeDeps();
  assertEquals(await handleDeleteCommand({ cmd: "ping" }, deps), null);
  assertEquals(
    await handleDeleteCommand({ cmd: "deleteChat", chat: "bad" }, deps),
    { ok: false, error: "不支援的聊天室" },
  );
  assertEquals(
    await handleDeleteCommand(
      { cmd: "deleteMessage", chat: CHAT, messageId: "../bad" },
      deps,
    ),
    { ok: false, error: "訊息 id 不對" },
  );
});

Deno.test("deleteMessage publishes the previous ID and preview together, without rolling back a newer push", async () => {
  for (const pushed of [false, true]) {
    const deps = fakeDeps();
    const ids = deps.chatSummaryStore.chatSummaryMessageIds;
    ids.set(CHAT, "10");
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<TalkMsg>();
    deps.messageStore.tail = () => Promise.resolve([{ id: "9" }]);
    deps.wrap = () => {
      started.resolve();
      return held.promise;
    };
    deps.toPluginMessage = () =>
      Promise.resolve({
        time: 900,
        from: "peer",
        fromName: "peer",
      } as PluginMessage);
    deps.pushedPreviewText = () => "previous";
    const deleting = handleDeleteCommand({
      cmd: "deleteMessage",
      chat: CHAT,
      messageId: "10",
    }, deps);
    await started.promise;
    const before = ids.get(CHAT);
    if (pushed) {
      ids.set(CHAT, "11");
      deps.setChats([{ ...deps.chats()[0], lastText: "new", lastTime: 1100 }]);
    }
    held.resolve({} as TalkMsg);
    await deleting;
    assertEquals(before, "10");
    assertEquals([
      ids.get(CHAT),
      deps.chats()[0].lastText,
      deps.chats()[0].lastTime,
    ], pushed ? ["11", "new", 1100] : ["9", "previous", 900]);
  }
});

Deno.test("a hidden predecessor clears the preview but preserves chat order", async () => {
  const deps = fakeDeps();
  const ids = deps.chatSummaryStore.chatSummaryMessageIds;
  ids.set(CHAT, "10");
  deps.messageStore.tail = () =>
    Promise.resolve([{ id: "9", createdTime: 900 }]);
  deps.localDeletes.isMessageHidden = () => true;
  await handleDeleteCommand({
    cmd: "deleteMessage",
    chat: CHAT,
    messageId: "10",
  }, deps);
  const row = deps.chats()[0];
  assertEquals([ids.get(CHAT), row.lastTime, row.lastText, row.lastFrom], [
    undefined,
    1000,
    "",
    "",
  ]);
});

Deno.test("a previous message recalled during conversion cannot republish its body", async () => {
  const deps = fakeDeps();
  const ids = deps.chatSummaryStore.chatSummaryMessageIds;
  ids.set(CHAT, "10");
  deps.messageStore.tail = () =>
    Promise.resolve([{ id: "9", createdTime: 900 }]);
  deps.wrap = () => {
    deps.cursors.set("9", {
      chat: CHAT,
      unsent: true,
      messageId: 9n,
      deliveredTime: 900n,
    });
    return Promise.resolve({} as TalkMsg);
  };
  deps.toPluginMessage = () =>
    Promise.resolve(
      { time: 900, from: "peer", fromName: "peer" } as PluginMessage,
    );
  deps.pushedPreviewText = () => "removed";
  await handleDeleteCommand({
    cmd: "deleteMessage",
    chat: CHAT,
    messageId: "10",
  }, deps);
  assertEquals(deps.chats()[0].lastText, "已收回訊息");
});

Deno.test("deleteChat removes chat row, clears caches, and emits deleteChat event", async () => {
  const deps = fakeDeps();
  deps.publishedHistory.set(CHAT, []);
  deps.rawsById.set("101", {});
  const res = await handleDeleteCommand({ cmd: "deleteChat", chat: CHAT }, {
    ...deps,
    messageStore: {
      ...deps.messageStore,
      deleteChat: () => Promise.resolve(["101"]),
    },
  });
  assertEquals(res, { ok: true });
  assertEquals(deps.chats().length, 0);
  assertEquals(deps.publishedHistory.has(CHAT), false);
  assertEquals(deps.rawsById.has("101"), false);
  assertEquals(deps.events, [{ kind: "deleteChat", chat: CHAT }]);
});
