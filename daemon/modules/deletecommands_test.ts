import "../statehome_helper.ts";
import { assertEquals, assertRejects } from "@std/assert";
import type { Client } from "@evex/linejs";
import {
  capUnsentBeforePublication,
  clearSessionCaches,
  finishIncomingMessage,
  pendingIncomingMessages,
  protectUnsentBeforePublication,
  REACTION_CACHE_MAX,
  trackIncomingMessage,
  unsentBeforePublication,
} from "./caches.ts";
import {
  bumpSessionGeneration,
  sessionGeneration,
  sessionIsCurrent,
  setClient,
} from "./session.ts";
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
      deleteChat: () => ({ undo() {}, cleaned() {} }),
      deleteMessage: () => true,
      undoDeleteMessage: () => {},
      isMessageHidden: () => false,
      save: () => Promise.resolve(true),
    },
    messageStore: {
      tail: () => Promise.resolve([]),
      deleteChat: () => Promise.resolve({ ids: [], removed: true }),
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
    protectUnsentBeforePublication: () => () => {},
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

for (const cmd of ["deleteChat", "deleteMessage"]) {
  for (
    const stage of cmd === "deleteChat"
      ? [
        "marker",
        "identity",
        "draft",
        "hidden",
        "pinned",
        "muted",
        "category",
        "state",
      ]
      : ["marker", "identity", "state"]
  ) {
    Deno.test(`${cmd} stops when account changes during ${stage} persistence`, async () => {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const pause = () => {
        entered.resolve();
        return resume.promise;
      };
      let current = true;
      const deps = fakeDeps({
        sessionIsCurrent: () => stage === "identity" || current,
        myMid: () =>
          stage === "identity" && !current ? "replacement" : "original",
      });
      const writes: string[] = [];
      const touch = (name: string) => {
        if (!current) writes.push(name);
        return true;
      };
      const persist = (name: string) => () =>
        name === stage ? pause() : Promise.resolve();
      deps.messageStore.deleteChat = () => {
        if (!current) writes.push("archive");
        return Promise.resolve({ ids: [], removed: true });
      };
      deps.messageStore.deleteMessage = () => {
        if (!current) writes.push("archive");
      };
      deps.setHidden = () => touch("hidden");
      deps.saveHidden = persist("hidden");
      deps.draftStore.clearDraft = () => touch("draft");
      deps.draftStore.save = persist("draft");
      deps.pinnedChats = {
        set: () => touch("pinned"),
        save: persist("pinned"),
      };
      deps.mutedChats = { set: () => touch("muted"), save: persist("muted") };
      deps.categoryStore = {
        forget: () => touch("category"),
        save: persist("category"),
      };
      if (stage === "marker" || stage === "identity") {
        deps.localDeletes.save = () => pause().then(() => true);
      }
      if (stage === "state") deps.writeState = pause;
      const result = handleDeleteCommand(
        { cmd, chat: CHAT, messageId: "10" },
        deps,
      );
      await entered.promise;
      current = false;
      const replacement = {
        mid: CHAT,
        name: "replacement",
        lastTime: 2000,
        unread: 1,
        lastText: "new",
        lastFrom: "peer",
      };
      deps.setChats([replacement]);
      deps.cursors.set("10", {
        chat: CHAT,
        messageId: 10n,
        deliveredTime: 2000n,
      });
      deps.chatSummaryStore.summaryCache.set(CHAT, replacement);
      resume.resolve();
      const reply = await result;
      assertEquals(writes, []);
      assertEquals(deps.chats(), [replacement]);
      assertEquals(deps.cursors.get("10"), {
        chat: CHAT,
        messageId: 10n,
        deliveredTime: 2000n,
      });
      assertEquals(deps.chatSummaryStore.summaryCache.get(CHAT), replacement);
      assertEquals(deps.events, []);
      assertEquals(reply?.ok, false);
    });
  }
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
      deleteChat: () => Promise.resolve({ ids: ["101"], removed: true }),
    },
  });
  assertEquals(res, { ok: true });
  assertEquals(deps.chats().length, 0);
  assertEquals(deps.publishedHistory.has(CHAT), false);
  assertEquals(deps.rawsById.has("101"), false);
  assertEquals(deps.events, [{ kind: "deleteChat", chat: CHAT }]);
});

function recallUnsent(id: string): void {
  unsentBeforePublication.delete(id);
  unsentBeforePublication.set(id, true);
  capUnsentBeforePublication();
}

function floodRecalls(start: number, count = REACTION_CACHE_MAX): void {
  for (let i = 0; i < count; i++) recallUnsent(String(start + i));
}

function liveCacheDeps(
  owner: Client,
  overrides: Partial<DeleteCommandDeps> = {},
) {
  return fakeDeps({
    owner,
    generation: sessionGeneration,
    sessionIsCurrent,
    unsentBeforePublication,
    protectUnsentBeforePublication,
    ...overrides,
  });
}

Deno.test("a previous message recalled during wrap or toPluginMessage survives 1000 other recalls without a cursor", async () => {
  for (const stage of ["wrap", "toPluginMessage"] as const) {
    const owner = {} as Client;
    setClient(owner);
    bumpSessionGeneration();
    clearSessionCaches();
    try {
      const deps = liveCacheDeps(owner);
      deps.chatSummaryStore.chatSummaryMessageIds.set(CHAT, "10");
      deps.messageStore.tail = () =>
        Promise.resolve([{ id: "9", createdTime: 900 }]);
      const started = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      deps.wrap = async () => {
        if (stage === "wrap") {
          started.resolve();
          await held.promise;
        }
        return {} as TalkMsg;
      };
      deps.toPluginMessage = async () => {
        if (stage === "toPluginMessage") {
          started.resolve();
          await held.promise;
        }
        return { time: 900, from: "peer", fromName: "peer" } as PluginMessage;
      };
      deps.pushedPreviewText = () => "leaked body";
      const deleting = handleDeleteCommand({
        cmd: "deleteMessage",
        chat: CHAT,
        messageId: "10",
      }, deps);
      await started.promise;
      recallUnsent("9");
      floodRecalls(1000);
      held.resolve();
      await deleting;
      assertEquals(deps.chats()[0].lastText, "已收回訊息");
      assertEquals(pendingIncomingMessages.has("9"), false);
      floodRecalls(3000);
      assertEquals(unsentBeforePublication.has("9"), false);
    } finally {
      setClient(null);
      clearSessionCaches();
    }
  }
});

Deno.test("concurrent work on the same previous message keeps protection until all finish", async () => {
  const owner = {} as Client;
  setClient(owner);
  bumpSessionGeneration();
  clearSessionCaches();
  try {
    const gen = sessionGeneration;
    trackIncomingMessage("9");
    const deps = liveCacheDeps(owner);
    deps.chatSummaryStore.chatSummaryMessageIds.set(CHAT, "10");
    deps.messageStore.tail = () =>
      Promise.resolve([{ id: "9", createdTime: 900 }]);
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<TalkMsg>();
    deps.wrap = () => {
      started.resolve();
      return held.promise;
    };
    deps.toPluginMessage = () =>
      Promise.resolve(
        { time: 900, from: "peer", fromName: "peer" } as PluginMessage,
      );
    deps.pushedPreviewText = () => "leaked body";
    const deleting = handleDeleteCommand({
      cmd: "deleteMessage",
      chat: CHAT,
      messageId: "10",
    }, deps);
    await started.promise;
    assertEquals(pendingIncomingMessages.get("9"), 2);
    recallUnsent("9");
    floodRecalls(1000);
    // Incoming publication ends first; deleteMessage still holds refcount 1.
    finishIncomingMessage("9", owner, gen);
    capUnsentBeforePublication();
    assertEquals(pendingIncomingMessages.get("9"), 1);
    floodRecalls(3000);
    assertEquals(unsentBeforePublication.has("9"), true);
    held.resolve({} as TalkMsg);
    await deleting;
    assertEquals(deps.chats()[0].lastText, "已收回訊息");
    assertEquals(pendingIncomingMessages.has("9"), false);
  } finally {
    setClient(null);
    clearSessionCaches();
  }
});

Deno.test("protection cleans up and caps when conversion or publish fails", async () => {
  const owner = {} as Client;
  setClient(owner);
  bumpSessionGeneration();
  clearSessionCaches();
  try {
    // Caught conversion failure still preserves recall and releases protection.
    const deps1 = liveCacheDeps(owner);
    deps1.chatSummaryStore.chatSummaryMessageIds.set(CHAT, "10");
    deps1.messageStore.tail = () =>
      Promise.resolve([{ id: "9", createdTime: 900 }]);
    deps1.wrap = () => {
      recallUnsent("9");
      floodRecalls(1000);
      return Promise.reject(new Error("wrap boom"));
    };
    await handleDeleteCommand({
      cmd: "deleteMessage",
      chat: CHAT,
      messageId: "10",
    }, deps1);
    assertEquals(deps1.chats()[0].lastText, "已收回訊息");
    assertEquals(pendingIncomingMessages.has("9"), false);

    // Uncaught publish failure still releases protection and trims over-cap entries.
    clearSessionCaches();
    const deps2 = liveCacheDeps(owner, {
      setChats: () => {
        throw new Error("publish boom");
      },
    });
    deps2.chatSummaryStore.chatSummaryMessageIds.set(CHAT, "10");
    deps2.messageStore.tail = () =>
      Promise.resolve([{ id: "9", createdTime: 900 }]);
    deps2.wrap = () => {
      recallUnsent("9");
      for (let i = 0; i < REACTION_CACHE_MAX; i++) {
        const id = String(5000 + i);
        trackIncomingMessage(id);
        recallUnsent(id);
      }
      return Promise.resolve({} as TalkMsg);
    };
    deps2.toPluginMessage = () =>
      Promise.resolve(
        { time: 900, from: "peer", fromName: "peer" } as PluginMessage,
      );
    await assertRejects(
      () =>
        handleDeleteCommand({
          cmd: "deleteMessage",
          chat: CHAT,
          messageId: "10",
        }, deps2)!,
      Error,
      "publish boom",
    );
    assertEquals(pendingIncomingMessages.has("9"), false);
    assertEquals(unsentBeforePublication.size, REACTION_CACHE_MAX);
    assertEquals(unsentBeforePublication.has("9"), false);
  } finally {
    setClient(null);
    clearSessionCaches();
  }
});

Deno.test("a retired deleteMessage cannot release a replacement session's protection", async () => {
  const owner1 = {} as Client;
  const owner2 = {} as Client;
  setClient(owner1);
  bumpSessionGeneration();
  clearSessionCaches();
  try {
    const deps1 = liveCacheDeps(owner1);
    deps1.chatSummaryStore.chatSummaryMessageIds.set(CHAT, "10");
    deps1.messageStore.tail = () =>
      Promise.resolve([{ id: "9", createdTime: 900 }]);
    const started1 = Promise.withResolvers<void>();
    const held1 = Promise.withResolvers<TalkMsg>();
    deps1.wrap = () => {
      started1.resolve();
      return held1.promise;
    };
    const deleting1 = handleDeleteCommand({
      cmd: "deleteMessage",
      chat: CHAT,
      messageId: "10",
    }, deps1);
    await started1.promise;

    // Session switches and the replacement session starts protecting ID "9".
    clearSessionCaches();
    setClient(owner2);
    bumpSessionGeneration();
    const deps2 = liveCacheDeps(owner2);
    deps2.chatSummaryStore.chatSummaryMessageIds.set(CHAT, "10");
    deps2.messageStore.tail = () =>
      Promise.resolve([{ id: "9", createdTime: 900 }]);
    const started2 = Promise.withResolvers<void>();
    const held2 = Promise.withResolvers<TalkMsg>();
    deps2.wrap = () => {
      started2.resolve();
      return held2.promise;
    };
    deps2.toPluginMessage = () =>
      Promise.resolve(
        { time: 900, from: "peer", fromName: "peer" } as PluginMessage,
      );
    deps2.pushedPreviewText = () => "leaked body";
    const deleting2 = handleDeleteCommand({
      cmd: "deleteMessage",
      chat: CHAT,
      messageId: "10",
    }, deps2);
    await started2.promise;
    recallUnsent("9");
    floodRecalls(1000);

    // Session 1 finishes after retirement and must leave Session 2's pin intact.
    held1.resolve({} as TalkMsg);
    assertEquals(await deleting1, { ok: false, error: "尚未登入" });
    assertEquals(pendingIncomingMessages.get("9"), 1);
    floodRecalls(3000);
    assertEquals(unsentBeforePublication.has("9"), true);

    held2.resolve({} as TalkMsg);
    await deleting2;
    assertEquals(deps2.chats()[0].lastText, "已收回訊息");
    assertEquals(pendingIncomingMessages.has("9"), false);
  } finally {
    setClient(null);
    clearSessionCaches();
  }
});
