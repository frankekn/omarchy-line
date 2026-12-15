import { assert, assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { createMessageIndex } from "./modules/index.ts";
import { createMessageStore } from "./modules/store.ts";
import { stamp } from "./modules/historypages.ts";
import { comparableLine } from "./modules/jsonl.ts";

const me = "fixture-account", chat = "fixture-chat";
const msg = (id: string, text: string) => ({
  id,
  text,
  createdTime: 123,
  from: "fixture",
});
async function fixture(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "enil-pages-" });
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("migration, batched writes and rebuild agree with JSONL including binary fields and deleted anchors", () =>
  fixture(async (dir) => {
    const root = `${dir}/messages`,
      db = `${dir}/index.db`,
      path = `${root}/${me}/${chat}.jsonl`;
    const source = createMessageStore(root);
    const sealed = {
      ...msg("3", ""),
      chunks: [new Uint8Array([9, 8])],
      contentType: "NONE",
    };
    source.append(me, chat, [
      msg("1", "old"),
      msg("2", "deleted"),
      sealed,
      msg("4", "recall"),
      msg("9999999999999999999999999", "large"),
      msg("10000000000000000000000000", "larger"),
    ]);
    source.deleteMessage(me, chat, "2");
    source.plain(me, chat, sealed, { text: "sealed memo" });
    source.reactions(me, chat, "3", new Map([["peer", "LIKE"]]));
    source.tombstone(me, chat, "4");
    source.tombstone(me, chat, "5");
    source.append("other", chat, [msg("1", "separate")]);
    await source.flush();
    const index = createMessageIndex(db);
    try {
      const store = createMessageStore(root, { onWrite: index.storeObserver });
      const verify = async () => {
        const fallback = createMessageStore(root);
        const file = stamp(await Deno.stat(path));
        const read = index.storeObserver.readPage!;
        const page = read(me, chat, file, { count: 10 });
        assert(page);
        assertEquals(page.map((r) => r.id), [
          "1",
          "3",
          "4",
          "9999999999999999999999999",
          "10000000000000000000000000",
        ]);
        assertEquals(
          comparableLine({ page }),
          comparableLine({ page: await fallback.tail(me, chat, 10) }),
        );
        assertEquals(
          await store.tail(me, chat, 3),
          await fallback.tail(me, chat, 3),
        );
        assertEquals(
          await store.pageBefore(me, chat, "2", 2),
          await fallback.pageBefore(me, chat, "2", 2),
        );
        assertEquals(
          await store.pageBefore(me, chat, "4", 1),
          await fallback.pageBefore(me, chat, "4", 1),
        );
        assertEquals(
          await store.get(me, chat, "3"),
          await fallback.get(me, chat, "3"),
        );
        assertEquals(await store.get(me, chat, "2"), null);
        assertEquals((await store.get("other", chat, "1"))?.text, "separate");
      };
      await index.syncAccount(me, root);
      await index.syncAccount("other", root);
      await verify();
      const writer = createMessageStore(root, { onWrite: index.storeObserver });
      writer.append(me, chat, [msg("1", "edited"), sealed]);
      writer.reactions(me, chat, "3", new Map([["peer", "NICE"]]));
      writer.append(me, chat, [msg("4", "late"), msg("2", "stale")]);
      await writer.flush();
      await verify();
      assertEquals(index.getMessageRow(me, chat, "3")?.text, "sealed memo");
      assertEquals(index.getMessageRow(me, chat, "4")?.unsent, 1);
      assertEquals(index.getMessageRow(me, chat, "2"), null);
      index.close();
      await Deno.remove(db);
      await index.syncAccount(me, root);
      await verify();
    } finally {
      index.close();
    }
  }));

Deno.test("recent pages preserve row identity, isolate arrays and invalidate on edits", () =>
  fixture(async (dir) => {
    const index = createMessageIndex(`${dir}/index.db`);
    const store = createMessageStore(`${dir}/messages`, {
      onWrite: index.storeObserver,
    });
    try {
      store.append(me, chat, [msg("1", "original"), msg("2", "other")]);
      await store.flush();
      const page = await store.tail(me, chat, 2);
      assert(page);
      const first = page[0];
      page.reverse();
      assert((await store.tail(me, chat, 2))?.[0] === first);
      store.append(me, chat, [msg("1", "edited")]);
      await store.flush();
      assertEquals((await store.tail(me, chat, 2))?.[0].text, "edited");
      store.append(me, chat, [msg("3", "x".repeat(140_000))]);
      await store.flush();
      const large = await store.tail(me, chat, 1);
      assert(large && large[0] !== (await store.tail(me, chat, 1))?.[0]);
    } finally {
      index.close();
    }
  }));

Deno.test("a cold page reads only SQLite, respects pending mutations and falls back on archive replacement", () =>
  fixture(async (dir) => {
    const root = `${dir}/messages`, path = `${root}/${me}/${chat}.jsonl`;
    const index = createMessageIndex(`${dir}/index.db`);
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    try {
      store.append(
        me,
        chat,
        Array.from({ length: 8100 }, (_, i) => msg(String(i + 1), "body")),
      );
      await store.flush();
      const open = Deno.open, read = Deno.readTextFile;
      let reads = 0;
      Deno.open = (p, o) => {
        if (p === path) reads++;
        return open(p, o);
      };
      Deno.readTextFile = (p, o) => {
        if (p === path) reads++;
        return read(p, o);
      };
      try {
        assertEquals((await store.tail(me, chat, 2))?.map((r) => r.id), [
          "8099",
          "8100",
        ]);
        assertEquals(
          (await store.pageBefore(me, chat, "3", 2))?.map((r) => r.id),
          ["1", "2"],
        );
        assertEquals((await store.get(me, chat, "1"))?.id, "1");
        assertEquals(await store.get(me, chat, "99999"), null);
        assertEquals((await store.get(me, chat, "1"))?.id, "1");
        assertEquals(reads, 0);
      } finally {
        Deno.open = open;
        Deno.readTextFile = read;
      }
      store.append(me, chat, [msg("8101", "pending")]);
      assertEquals((await store.tail(me, chat, 1))?.[0].text, "pending");
      await store.flush();
      await Deno.writeTextFile(
        `${path}.replacement`,
        JSON.stringify(msg("99", "replacement")) + "\n",
      );
      await Deno.rename(`${path}.replacement`, path);
      const after = createMessageStore(root, { onWrite: index.storeObserver });
      assertEquals((await after.tail(me, chat, 5))?.map((r) => r.id), ["99"]);
      await index.syncAccount(me, root);
      assertEquals(index.getMessageRow(me, chat, "8101"), null);
      await after.deleteChat(me, chat);
      assertEquals(index.getMessageRow(me, chat, "99"), null);
    } finally {
      await store.flush();
      index.close();
    }
  }));

Deno.test("an edit rejects a late plaintext in both search and paged history", () =>
  fixture(async (dir) => {
    const root = `${dir}/messages`;
    const index = createMessageIndex(`${dir}/index.db`);
    const writer = createMessageStore(root, { onWrite: index.storeObserver });
    try {
      const v1 = { ...msg("1", ""), chunks: [new Uint8Array([1])] };
      const v2 = { ...msg("1", ""), chunks: [new Uint8Array([2])] };
      writer.append(me, chat, [v1]);
      writer.append(me, chat, [v2]);
      writer.plain(me, chat, v1, { text: "obsolete" });
      await writer.flush();
      assertEquals(index.getMessageRow(me, chat, "1")?.text, "");
      assertEquals((await writer.get(me, chat, "1"))?._plain, undefined);
      writer.plain(me, chat, v2, { text: "current" });
      await writer.flush();
      assertEquals(index.getMessageRow(me, chat, "1")?.text, "current");
      assertEquals((await writer.get(me, chat, "1"))?._plain, {
        text: "current",
      });
    } finally {
      index.close();
    }
  }));

Deno.test("reconciliation never infers a safe append from file growth alone", () =>
  fixture(async (dir) => {
    const root = `${dir}/messages`, path = `${root}/${me}/${chat}.jsonl`;
    const index = createMessageIndex(`${dir}/index.db`);
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    const write = Deno.writeTextFile;
    try {
      store.append(me, chat, [msg("1", "a")]);
      await store.flush();
      await write(
        path,
        [msg("2", "b"), msg("3", "c")].map((r) =>
          JSON.stringify({ ...r, chatMid: chat })
        ).join("\n") + "\n",
      );
      await index.syncAccount(me, root);
      const ids = async () =>
        index.storeObserver.readPage!(me, chat, stamp(await Deno.stat(path)), {
          count: 10,
        })?.map((r) => r.id);
      assertEquals(await ids(), ["2", "3"]);
      Deno.writeTextFile = async (file, data, options) => {
        if (file === path && options?.append) {
          await write(
            path,
            JSON.stringify({ id: "2", _deleted: true }) + "\n",
            { append: true },
          );
        }
        return write(file, data, options);
      };
      store.append(me, chat, [msg("4", "d")]);
      await store.flush();
      assertEquals(await ids(), undefined);
      await index.syncAccount(me, root);
      assertEquals(await ids(), ["3", "4"]);
      assertEquals(index.getMessageRow(me, chat, "2"), null);
    } finally {
      Deno.writeTextFile = write;
      index.close();
    }
  }));

Deno.test("SQLite page hits still allow compaction and retain the last edit on recall", () =>
  fixture(async (dir) => {
    const root = `${dir}/messages`, path = `${root}/${me}/${chat}.jsonl`;
    const index = createMessageIndex(`${dir}/index.db`);
    const store = createMessageStore(root, {
      onWrite: index.storeObserver,
      compactMinLines: 3,
    });
    try {
      store.append(me, chat, [msg("1", "first")]);
      await store.flush();
      store.append(me, chat, [msg("1", "edited")]);
      store.tombstone(me, chat, "1");
      for (let i = 0; i < 6; i++) store.reactions(me, chat, "1", new Map());
      await store.flush();
      assertEquals(
        index.listRecalled(me, { limit: 1 })[0]?.recalledText,
        "edited",
      );
      await store.tail(me, chat, 1);
      await store.flush();
      assertEquals(
        (await Deno.readTextFile(path)).trim().split("\n").length,
        1,
      );
      await index.syncAccount(me, root);
      assertEquals(
        index.listRecalled(me, { limit: 1 })[0]?.recalledText,
        "edited",
      );
    } finally {
      index.close();
    }
  }));

Deno.test("an in-flight migration cannot restore a pending recall to search", () =>
  fixture(async (dir) => {
    const root = `${dir}/messages`, path = `${root}/${me}/${chat}.jsonl`;
    const seed = createMessageStore(root);
    seed.append(me, chat, [msg("1", "original")]);
    await seed.flush();
    const index = createMessageIndex(`${dir}/index.db`);
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    const read = Deno.readTextFile;
    let raced = false;
    try {
      Deno.readTextFile = async (file, options) => {
        const snapshot = await read(file, options);
        if (file === path && !raced) {
          raced = true;
          store.tombstone(me, chat, "1");
        }
        return snapshot;
      };
      await index.syncAccount(me, root);
      assert(raced);
      assertEquals(index.getMessageRow(me, chat, "1")?.unsent, 1);
      await store.flush();
      await index.syncAccount(me, root);
      assertEquals(index.getMessageRow(me, chat, "1")?.text, "");
      assertEquals(index.getMessageRow(me, chat, "1")?.unsent, 1);
      assertEquals(
        index.listRecalled(me, { limit: 1 })[0]?.recalledText,
        "original",
      );
    } finally {
      Deno.readTextFile = read;
      await store.flush();
      index.close();
    }
  }));

Deno.test("an existing search-only database backfills page tables, and local cutoffs still fill pages", () =>
  fixture(async (dir) => {
    const root = `${dir}/messages`, db = `${dir}/index.db`;
    const index = createMessageIndex(db);
    try {
      const writer = createMessageStore(root, { onWrite: index.storeObserver });
      writer.append(me, chat, [msg("1", "visible"), msg("2", "hidden")]);
      await writer.flush();
      index.close();
      const legacy = new DatabaseSync(db);
      legacy.exec("DROP TABLE history_rows; DROP TABLE history_sources;");
      legacy.close();
      await index.syncAccount(me, root);
      const file = stamp(await Deno.stat(`${root}/${me}/${chat}.jsonl`));
      assertEquals(
        index.storeObserver.readPage!(me, chat, file, { count: 1 })?.[0].id,
        "2",
      );
      index.close();
      const partial = new DatabaseSync(db);
      partial.exec("DROP TABLE history_rows");
      partial.close();
      await index.syncAccount(me, root);
      assertEquals(
        index.storeObserver.readPage!(me, chat, file, { count: 2 })?.length,
        2,
      );
      const filtered = createMessageStore(root, {
        onWrite: index.storeObserver,
        shouldKeep: (_m, _c, r) => r.id !== "2",
      });
      assertEquals((await filtered.tail(me, chat, 1))?.[0].id, "1");
      assertEquals(await filtered.get(me, chat, "2"), null);
    } finally {
      index.close();
    }
  }));
