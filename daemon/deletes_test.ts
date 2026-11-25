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
    const removedIds = await store.deleteChat(ME, CHAT_A);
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
