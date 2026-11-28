import { assertEquals } from "@std/assert";
import type { Client } from "@evex/linejs";
import {
  type DeleteCommandDeps,
  handleDeleteCommand,
} from "./deletecommands.ts";
import type { PluginChat, PluginEvent } from "./types.ts";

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
