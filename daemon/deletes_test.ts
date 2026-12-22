import { assert, assertEquals } from "@std/assert";
import { createLocalDeletes, idCompare } from "./modules/deletes.ts";
import { createMessageIndex } from "./modules/index.ts";
import { createMessageStore } from "./modules/store.ts";

const ME = "u" + "0".repeat(31) + "1";
const CHAT_A = "c" + "0".repeat(31) + "a";
const CHAT_B = "c" + "0".repeat(31) + "b";

Deno.test("deletes: idCompare orders large LINE ids numerically", () => {
  assertEquals(idCompare("9", "10") < 0, true);
  assertEquals(idCompare("100", "100"), 0);
  assertEquals(idCompare("550000000000000001", "550000000000000000") > 0, true);
});

Deno.test("deletes: createLocalDeletes persists 0600, honors cutoffs, and revives only on newer mail", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-deletes-" });
  const path = `${dir}/deleted.json`;
  try {
    const store = createLocalDeletes(path);
    await store.load();

    assertEquals(store.deleteMessage(ME, CHAT_A, "101"), true);
    assertEquals(store.deleteMessage(ME, CHAT_A, "101"), false);
    assertEquals(store.isMessageHidden(ME, CHAT_A, "101", 1000), true);
    assertEquals(store.isMessageHidden(ME, CHAT_A, "102", 1000), false);

    store.deleteChat(ME, CHAT_B, { deletedAt: 2_000, lastId: "200" });
    assertEquals(store.isMessageHidden(ME, CHAT_B, "199", 1_500), true);
    assertEquals(store.isMessageHidden(ME, CHAT_B, "200", 2_000), true);
    assertEquals(store.isMessageHidden(ME, CHAT_B, "201", 2_500), false);

    assertEquals(
      store.isChatHiddenFromList(ME, CHAT_B, {
        lastId: "200",
        lastTime: 2_000,
      }),
      { hidden: true, revived: false },
    );
    assertEquals(
      store.isChatHiddenFromList(ME, CHAT_B, {
        lastId: "205",
        lastTime: 2_500,
      }),
      { hidden: false, revived: true },
    );
    // Reviving keeps pre-deletion cutoff so older messages stay hidden.
    assertEquals(store.isMessageHidden(ME, CHAT_B, "200", 2_000), true);
    assertEquals(store.isMessageHidden(ME, CHAT_B, "205", 2_500), false);

    await store.save();
    const st = await Deno.stat(path);
    assertEquals((st.mode ?? 0) & 0o777, 0o600);

    const reloaded = createLocalDeletes(path);
    await reloaded.load();
    assertEquals(reloaded.isMessageHidden(ME, CHAT_A, "101", 1000), true);
    assertEquals(reloaded.isMessageHidden(ME, CHAT_B, "200", 2000), true);
    assertEquals(reloaded.getChatCutoff(ME, CHAT_B)?.hiddenFromList, false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("deletes: messageStore + messageIndex suppress deleted messages across compaction and deleteChat", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-deletes-store-" });
  const dbPath = `${dir}/index.db`;
  const deletesPath = `${dir}/deleted.json`;
  const messagesDir = `${dir}/messages`;
  const localDeletes = createLocalDeletes(deletesPath);
  const index = createMessageIndex(dbPath);
  const store = createMessageStore(messagesDir, {
    compactMinLines: 2,
    compactRatio: 1,
    onWrite: index.storeObserver,
    shouldKeep: (myMid, chat, rec) =>
      !localDeletes.isMessageHidden(
        myMid,
        chat,
        String(rec.id ?? ""),
        Number(rec.createdTime ?? 0),
      ),
  });
  try {
    store.append(ME, CHAT_A, [
      {
        id: "100",
        from: CHAT_A,
        createdTime: 1000,
        contentType: "NONE",
        text: "keep-me",
      },
      {
        id: "101",
        from: CHAT_A,
        createdTime: 2000,
        contentType: "NONE",
        text: "secret-drop-me",
      },
    ]);
    await store.flush();
    assertEquals(
      index.search(
        ME,
        {
          q: "secret-drop-me",
          chat: CHAT_A,
          limit: 10,
          before: 0,
        },
        () => false,
      ).hits.length,
      1,
    );

    localDeletes.deleteMessage(ME, CHAT_A, "101");
    await localDeletes.save();
    store.deleteMessage(ME, CHAT_A, "101");
    await store.flush();

    const tail = await store.tail(ME, CHAT_A, 10);
    assertEquals(tail?.map((r) => String(r.id)), ["100"]);
    assertEquals(await store.get(ME, CHAT_A, "101"), null);
    assertEquals(
      index.search(
        ME,
        {
          q: "secret-drop-me",
          chat: CHAT_A,
          limit: 10,
          before: 0,
        },
        () => false,
      ).hits.length,
      0,
    );

    // Re-appending the deleted id from a late network re-fetch is ignored.
    const appended = store.append(ME, CHAT_A, [
      {
        id: "101",
        from: CHAT_A,
        createdTime: 2000,
        contentType: "NONE",
        text: "secret-drop-me",
      },
    ]);
    assertEquals(appended, []);

    // deleteChat removes JSONL, SQLite rows, and blocks pre-cutoff resurrection.
    localDeletes.deleteChat(ME, CHAT_A, { deletedAt: 5_000, lastId: "150" });
    await localDeletes.save();
    const { ids: removedIds } = await store.deleteChat(ME, CHAT_A);
    assert(removedIds.includes("100"));
    assertEquals(await store.tail(ME, CHAT_A, 10), null);
    assertEquals(
      index.search(
        ME,
        { q: "keep-me", chat: CHAT_A, limit: 10, before: 0 },
        () => false,
      ).hits.length,
      0,
    );
    const staleReappend = store.append(ME, CHAT_A, [
      {
        id: "140",
        from: CHAT_A,
        createdTime: 4000,
        contentType: "NONE",
        text: "old-ghost",
      },
    ]);
    assertEquals(staleReappend, []);
  } finally {
    index.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("deletes: isBeforeChatCutoff ignores individual deletes and store.pageBefore paginates past deleted anchors", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-deletes-page-" });
  const deletesPath = `${dir}/deleted.json`;
  const messagesDir = `${dir}/messages`;
  const localDeletes = createLocalDeletes(deletesPath);
  const store = createMessageStore(messagesDir, {
    compactMinLines: 2,
    compactRatio: 1,
    shouldKeep: (myMid, chat, rec) =>
      !localDeletes.isMessageHidden(
        myMid,
        chat,
        String(rec.id ?? ""),
        Number(rec.createdTime ?? 0),
      ),
  });
  // A read can queue a compaction it does not wait for; flush() waits for
  // every queued write, so the dir is not removed or reread under one.
  let reloadedStore: ReturnType<typeof createMessageStore> | null = null;
  try {
    store.append(ME, CHAT_A, [
      { id: "100", from: CHAT_A, createdTime: 1000, text: "m100" },
      { id: "101", from: CHAT_A, createdTime: 2000, text: "m101" },
      { id: "102", from: CHAT_A, createdTime: 3000, text: "m102" },
    ]);
    await store.flush();

    localDeletes.deleteMessage(ME, CHAT_A, "102");
    assertEquals(
      localDeletes.isBeforeChatCutoff(ME, CHAT_A, "102", 3000),
      false,
    );
    assertEquals(localDeletes.isMessageHidden(ME, CHAT_A, "102", 3000), true);

    store.deleteMessage(ME, CHAT_A, "102");
    await store.flush();

    const before102 = await store.pageBefore(ME, CHAT_A, "102", 10);
    assertEquals(before102?.map((r) => String(r.id)), ["100", "101"]);

    // Reload from compacted JSONL on disk and verify anchor pagination still works.
    // The read above may have queued a compaction; let it land before the reload.
    await store.flush();
    reloadedStore = createMessageStore(messagesDir);
    const reloadedPage = await reloadedStore.pageBefore(ME, CHAT_A, "102", 10);
    assertEquals(reloadedPage?.map((r) => String(r.id)), ["100", "101"]);

    // Deleting oldest local record leaves no older local rows -> null so socket falls back to LINE.
    localDeletes.deleteMessage(ME, CHAT_A, "100");
    reloadedStore.deleteMessage(ME, CHAT_A, "100");
    await reloadedStore.flush();
    assertEquals(await reloadedStore.pageBefore(ME, CHAT_A, "100", 10), null);

    // Chat cutoff still triggers isBeforeChatCutoff (both id and timestamp fallback).
    localDeletes.deleteChat(ME, CHAT_B, { deletedAt: 5_000, lastId: "200" });
    assertEquals(
      localDeletes.isBeforeChatCutoff(ME, CHAT_B, "199", 1_000),
      true,
    );
    assertEquals(
      localDeletes.isBeforeChatCutoff(ME, CHAT_B, "200", 5_000),
      true,
    );
    assertEquals(
      localDeletes.isBeforeChatCutoff(ME, CHAT_B, "201", 6_000),
      false,
    );

    const timeOnlyChat = "c" + "0".repeat(31) + "c";
    localDeletes.deleteChat(ME, timeOnlyChat, { deletedAt: 5_000 });
    assertEquals(
      localDeletes.isBeforeChatCutoff(ME, timeOnlyChat, "500", 5_000),
      true,
    );
    assertEquals(
      localDeletes.isBeforeChatCutoff(ME, timeOnlyChat, "501", 5_001),
      false,
    );
  } finally {
    // Settled, not awaited: a rejected flush would skip the removal and hide
    // the assertion that failed.
    await Promise.allSettled([store.flush(), reloadedStore?.flush()]);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("deletes: socket history paginates past deleted message cursor while download/preview/unsend refuse it", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-deletes-socket-" });
  const daemonDir = new URL(".", import.meta.url).pathname;
  const script = `
    import type { Client } from "@evex/linejs";
    import { cursors } from "./modules/caches.ts";
    import { eventLog, messageIndex, messageStore, STATE_DIR } from "./modules/env.ts";
    import { setClient } from "./modules/session.ts";
    import { chatListHealth, setChatListHealth, setChats, setMe } from "./modules/state.ts";
    import { handle } from "./modules/socket.ts";

    await Deno.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
    setMe({ mid: "${ME}", displayName: "Me" });
    let fetchCalls = 0;
    let lastEndId = "";
    const fakeClient = {
      base: {
        getReqseq: async () => 1,
        talk: {
          getMessageReadRange: async () => [],
          getPreviousMessagesV2WithRequest: async ({ request }: {
            request: { endMessageId: { messageId: bigint } };
          }) => {
            fetchCalls++;
            lastEndId = String(request.endMessageId.messageId);
            return [
              {
                id: "99",
                from: "${CHAT_A}",
                to: "${CHAT_A}",
                createdTime: 900,
                deliveredTime: 900,
                contentType: "NONE",
                text: "older-from-line",
              },
            ];
          },
          getContactsV2: async () => [],
          unsendMessage: async () => {
            throw new Error("should not unsend locally deleted message");
          },
        },
      },
    } as unknown as Client;
    setClient(fakeClient);

    messageStore.append("${ME}", "${CHAT_A}", [
      {
        id: "100",
        from: "${CHAT_A}",
        to: "${CHAT_A}",
        createdTime: 1000,
        deliveredTime: 1000,
        contentType: "NONE",
        text: "stored-100",
      },
      {
        id: "101",
        from: "${ME}",
        to: "${CHAT_A}",
        createdTime: 1100,
        deliveredTime: 1100,
        contentType: "IMAGE",
        text: "",
      },
    ]);
    await messageStore.flush();

    cursors.set("100", {
      chat: "${CHAT_A}",
      messageId: 100n,
      deliveredTime: 1000n,
      from: "${CHAT_A}",
    });
    cursors.set("101", {
      chat: "${CHAT_A}",
      messageId: 101n,
      deliveredTime: 1100n,
      from: "${ME}",
      contentType: "IMAGE",
    });

    const del101 = await handle({ cmd: "deleteMessage", chat: "${CHAT_A}", messageId: "101" });
    const dlDeleted = await handle({ cmd: "download", chat: "${CHAT_A}", messageId: "101" });
    const pvDeleted = await handle({ cmd: "preview", chat: "${CHAT_A}", messageId: "101" });
    const unDeleted = await handle({ cmd: "unsend", chat: "${CHAT_A}", messageId: "101" });

    // Local store answers 100 before deleted 101 without calling LINE.
    const histBefore101 = await handle({ cmd: "history", chat: "${CHAT_A}", before: "101" });
    const fetchesAfterLocal = fetchCalls;

    // Delete 100 too: now paging before 100 falls through to LINE using preserved cursor 100.
    await handle({ cmd: "deleteMessage", chat: "${CHAT_A}", messageId: "100" });
    const histBefore100 = await handle({ cmd: "history", chat: "${CHAT_A}", before: "100" });
    const fetchesAfterLine = fetchCalls;

    // Deleting the whole chat installs a chat cutoff that short-circuits history before 100.
    const row = { mid: "${CHAT_A}", name: "chat", unread: 0, lastText: "", lastFrom: "", lastTime: 1100 };
    setChats([row]);
    setChatListHealth({ complete: false, loaded: 1 });
    await handle({ cmd: "deleteChat", chat: "${CHAT_A}" });
    const afterDelete = chatListHealth;
    setChats([{ ...row, lastTime: 1200 }]);
    const afterInsert = chatListHealth;
    const histAfterChatDelete = await handle({ cmd: "history", chat: "${CHAT_A}", before: "99" });
    const fetchesAfterChatDelete = fetchCalls;

    await messageStore.flush();
    setClient(null);
    eventLog.close();
    messageIndex.close();
    console.log(JSON.stringify({
      del101,
      dlDeleted,
      pvDeleted,
      unDeleted,
      histBefore101Ids: Array.isArray(histBefore101.data)
        ? histBefore101.data.map((m) => (m as { id?: string }).id)
        : [],
      fetchesAfterLocal,
      histBefore100Ids: Array.isArray(histBefore100.data)
        ? histBefore100.data.map((m) => (m as { id?: string }).id)
        : [],
      fetchesAfterLine,
      lastEndId,
      afterDelete,
      afterInsert,
      histAfterChatDelete,
      fetchesAfterChatDelete,
    }));
  `;
  try {
    const out = await new Deno.Command(Deno.execPath(), {
      cwd: daemonDir,
      args: ["eval", "--config=deno.json", script],
      env: { ...Deno.env.toObject(), XDG_STATE_HOME: dir },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stderr = new TextDecoder().decode(out.stderr);
    const stdout = new TextDecoder().decode(out.stdout).trim();
    assertEquals(out.success, true, stderr);
    const lastLine = stdout.split("\n").pop() ?? "";
    assertEquals(JSON.parse(lastLine), {
      del101: { ok: true },
      dlDeleted: { ok: false, error: "訊息不在快取裡" },
      pvDeleted: { ok: false, error: "訊息不在快取裡" },
      unDeleted: { ok: false, error: "訊息不在快取裡" },
      histBefore101Ids: ["100"],
      fetchesAfterLocal: 0,
      histBefore100Ids: ["99"],
      fetchesAfterLine: 1,
      lastEndId: "100",
      afterDelete: { complete: false, loaded: 0 },
      afterInsert: { complete: false, loaded: 1 },
      histAfterChatDelete: { ok: true, data: [] },
      fetchesAfterChatDelete: 1,
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
