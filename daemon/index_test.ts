import { assert, assertEquals } from "@std/assert";
import { createMessageIndex } from "./modules/index.ts";
import { type SearchArgs, searchArgs } from "./modules/search.ts";
import { createMessageStore } from "./modules/store.ts";

const ME = "u" + "0".repeat(31) + "1";
const A = "c" + "a".repeat(31);
const B = "c" + "b".repeat(31);
const PEER_A = "u" + "a".repeat(31) + "1";
const PEER_B = "u" + "b".repeat(31) + "2";

function msg(
  id: string | number,
  text: string,
  extra: Record<string, unknown> = {},
) {
  const num = typeof id === "number" ? id : Number(String(id).slice(-6));
  return {
    id: String(id),
    from: PEER_A,
    to: A,
    createdTime: 1_700_000_000_000 + num,
    contentType: "NONE",
    text,
    ...extra,
  };
}

function args(q: string, more: Partial<SearchArgs> = {}): SearchArgs {
  return { q, chat: "", limit: 30, before: 0, ...more };
}

async function withEnv(
  fn: (dir: string, messagesDir: string, dbPath: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "enil-index-" });
  try {
    await fn(dir, `${dir}/messages`, `${dir}/index.db`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("index searches ASCII, short/long CJK, Turkish case folding, and special characters", async () => {
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const index = createMessageIndex(dbPath);
    try {
      const store = createMessageStore(messagesDir, {
        onWrite: index.storeObserver,
      });
      store.append(ME, A, [
        msg(1, "Hello World"),
        msg(2, "晚上吃飯嗎"),
        msg(3, "明天下午三點開會討論報價單"),
        msg(4, "Istanbul NEEDLE"),
        msg(5, 'say "hi"\nC:\\path'),
        msg(6, "single x hit"),
      ]);
      store.append(ME, B, [msg(7, "say HELLO again")]);
      await store.flush();
      await index.syncAccount(ME, messagesDir);

      const en = index.search(ME, args("hello"), () => false);
      assertEquals(en.hits.map((h) => [h.chat, h.id]), [[B, "7"], [A, "1"]]);
      assertEquals(
        en.hits[0].snippet.slice(en.hits[0].match[0], en.hits[0].match[1]),
        "HELLO",
      );

      const cjk2 = index.search(ME, args("吃飯"), () => false);
      assertEquals(cjk2.hits.map((h) => h.id), ["2"]);

      const cjk3 = index.search(ME, args("報價單"), () => false);
      assertEquals(cjk3.hits.map((h) => h.id), ["3"]);

      const single = index.search(ME, args("x"), () => false);
      assertEquals(single.hits.map((h) => h.id), ["6"]);

      // Non-ASCII cased query with İ
      store.append(ME, A, [msg(8, "İstanbul NEEDLE")]);
      await store.flush();
      await index.syncAccount(ME, messagesDir);
      const tr = index.search(ME, args("İstanbul"), () => false);
      assertEquals(tr.hits.map((h) => h.id), ["8"]);

      for (const q of ['"hi"', "C:\\PATH", 'hi"\nc']) {
        const sp = index.search(ME, args(q), () => false);
        assertEquals(sp.hits.map((h) => h.id), ["5"], q);
      }
    } finally {
      index.close();
    }
  });
});

Deno.test("index handles pagination, hidden chats, and 64-bit LINE message IDs without RangeError", async () => {
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const index = createMessageIndex(dbPath);
    try {
      const store = createMessageStore(messagesDir, {
        onWrite: index.storeObserver,
      });
      store.append(ME, A, [
        msg("180000000000000001", "needle first", { createdTime: 1000 }),
        msg("180000000000000002", "needle second", { createdTime: 1000 }),
        msg("180000000000000003", "needle third", { createdTime: 2000 }),
      ]);
      store.append(ME, B, [
        msg("180000000000000004", "needle hidden", { createdTime: 3000 }),
      ]);
      await store.flush();
      await index.syncAccount(ME, messagesDir);

      // Hidden chat B is skipped unless named explicitly.
      const visible = index.search(
        ME,
        args("needle", { limit: 2 }),
        (chat) => chat === B,
      );
      assertEquals(visible.hits.map((h) => h.id), [
        "180000000000000003",
        "180000000000000002",
      ]);
      assertEquals(visible.more, true);

      const paged = index.search(
        ME,
        args("needle", { before: 2000 }),
        (chat) => chat === B,
      );
      assertEquals(paged.hits.map((h) => h.id), [
        "180000000000000002",
        "180000000000000001",
      ]);
      assertEquals(paged.more, false);

      const namedHidden = index.search(
        ME,
        args("needle", { chat: B }),
        (chat) => chat === B,
      );
      assertEquals(namedHidden.hits.map((h) => h.id), ["180000000000000004"]);
    } finally {
      index.close();
    }
  });
});

Deno.test("tombstones, UNSENT metadata, edits, and late re-fetches never leak recalled messages", async () => {
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const index = createMessageIndex(dbPath);
    try {
      const store = createMessageStore(messagesDir, {
        onWrite: index.storeObserver,
      });
      store.append(ME, A, [
        msg(1, "keep needle"),
        msg(2, "recalled needle"),
        msg(3, "edited needle"),
        msg(4, "meta needle", { contentMetadata: { UNSENT: "true" } }),
      ]);
      store.tombstone(ME, A, "2");
      store.append(ME, A, [msg(3, "edited away")]);
      // Late re-fetch of recalled id=2 must not resurrect it.
      store.append(ME, A, [msg(2, "recalled needle")]);
      await store.flush();
      await index.syncAccount(ME, messagesDir);

      const r = index.search(ME, args("needle"), () => false);
      assertEquals(r.hits.map((h) => h.id), ["1"]);

      const recalledRow = index.getMessageRow(ME, A, "2");
      assertEquals(recalledRow?.unsent, 1);
      assertEquals(recalledRow?.recalled_text, "recalled needle");
    } finally {
      index.close();
    }
  });
});

Deno.test("decrypted E2EE _plain overlays are indexed both live and from JSONL replay", async () => {
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const index = createMessageIndex(dbPath);
    try {
      const store = createMessageStore(messagesDir, {
        onWrite: index.storeObserver,
      });
      const sealedRaw = {
        id: "101",
        from: PEER_A,
        to: A,
        createdTime: 1_700_000_000_101,
        contentType: "NONE",
        chunks: [{ type: "Buffer", data: [1, 2, 3, 4] }],
        contentMetadata: { e2eeVersion: "2" },
      };
      const [rec] = store.append(ME, A, [sealedRaw]);
      assertEquals(
        index.search(ME, args("secret"), () => false).hits.length,
        0,
      );

      // Live plain overlay makes it searchable immediately.
      store.plain(ME, A, rec, { text: "top secret memo" });
      assertEquals(
        index.search(ME, args("secret"), () => false).hits.map((h) => h.id),
        ["101"],
      );
      await store.flush();
    } finally {
      index.close();
    }

    // Rebuilding a brand-new index from JSONL preserves the decrypted plaintext.
    await Deno.remove(dbPath);
    const rebuilt = createMessageIndex(dbPath);
    try {
      await rebuilt.syncAccount(ME, messagesDir);
      const r = rebuilt.search(ME, args("secret"), () => false);
      assertEquals(r.hits.map((h) => h.id), ["101"]);
    } finally {
      rebuilt.close();
    }
  });
});

Deno.test("filtered queries support from, contentType, time windows, hasMedia, and filename search", async () => {
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const index = createMessageIndex(dbPath);
    try {
      const store = createMessageStore(messagesDir, {
        onWrite: index.storeObserver,
      });
      store.append(ME, A, [
        msg(1, "text from A", { from: PEER_A, createdTime: 1000 }),
        msg(2, "text from B", { from: PEER_B, createdTime: 2000 }),
        msg(3, "", {
          from: PEER_B,
          createdTime: 3000,
          contentType: "FILE",
          contentMetadata: { FILE_NAME: "Q4_Invoice.pdf", FILE_SIZE: "4096" },
        }),
        msg(4, "", {
          from: PEER_A,
          createdTime: 4000,
          contentType: "IMAGE",
        }),
      ]);
      await store.flush();
      await index.syncAccount(ME, messagesDir);

      // Filter-only by contentType
      const files = index.search(
        ME,
        args("", { contentType: "FILE" }),
        () => false,
      );
      assertEquals(files.hits.map((h) => h.id), ["3"]);
      assertEquals(files.hits[0].fileName, "Q4_Invoice.pdf");
      assertEquals(files.hits[0].contentType, "FILE");
      assertEquals(files.hits[0].hasMedia, true);

      // Filename search
      const invoice = index.search(
        ME,
        args("invoice", { contentType: "FILE" }),
        () => false,
      );
      assertEquals(invoice.hits.map((h) => h.id), ["3"]);

      // hasMedia across types
      const media = index.search(
        ME,
        args("", { hasMedia: true }),
        () => false,
      );
      assertEquals(media.hits.map((h) => h.id), ["4", "3"]);

      // Sender + ALL + time window
      const fromB = index.search(
        ME,
        args("", {
          from: PEER_B,
          contentType: "ALL",
          since: 2000,
          before: 3000,
        }),
        () => false,
      );
      assertEquals(fromB.hits.map((h) => h.id), ["2"]);
    } finally {
      index.close();
    }
  });
});

Deno.test("syncAccount prunes removed chats and recovers from corrupt index.db", async () => {
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const store = createMessageStore(messagesDir);
    store.append(ME, A, [msg(1, "alpha needle")]);
    store.append(ME, B, [msg(2, "beta needle")]);
    await store.flush();

    const index = createMessageIndex(dbPath);
    try {
      await index.syncAccount(ME, messagesDir);
      assertEquals(
        index.search(ME, args("needle"), () => false).hits.length,
        2,
      );

      // Delete chat B JSONL file -> syncAccount prunes B.
      await Deno.remove(`${messagesDir}/${ME}/${B}.jsonl`);
      await index.syncAccount(ME, messagesDir);
      const afterDelete = index.search(ME, args("needle"), () => false);
      assertEquals(afterDelete.hits.map((h) => h.chat), [A]);
      assertEquals(afterDelete.scanned, 1);
    } finally {
      index.close();
    }

    // Corrupt index.db on disk -> next open rebuilds cleanly from JSONL.
    await Deno.writeTextFile(dbPath, "not a sqlite database");
    const recovered = createMessageIndex(dbPath);
    try {
      await recovered.syncAccount(ME, messagesDir);
      const res = recovered.search(ME, args("needle"), () => false);
      assertEquals(res.hits.map((h) => h.id), ["1"]);
      assert(res.scanned === 1);
    } finally {
      recovered.close();
    }
  });
});

Deno.test("searchArgs validates new filters and preserves 4-key plain output", () => {
  assertEquals(searchArgs({ q: "hello" }), {
    q: "hello",
    chat: "",
    limit: 30,
    before: 0,
  });
  assertEquals(searchArgs({ contentType: "file", hasMedia: true }), {
    q: "",
    chat: "",
    limit: 30,
    before: 0,
    contentType: "FILE",
    hasMedia: true,
  });
  assertEquals(searchArgs({ q: "   " }), { error: "沒有搜尋文字" });
  assertEquals(searchArgs({ from: "../bad" }), { error: "不支援的發訊者" });
  assertEquals(searchArgs({ contentType: "BOGUS" }), {
    error: "不支援的訊息類型",
  });
  assertEquals(searchArgs({ since: -5 }), { error: "since 不對" });
});

Deno.test("createMessageIndex preserves index.db on readonly and lock errors, rebuilds on broken schema, and checkpoints WAL", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const store = createMessageStore(messagesDir);
    store.append(ME, A, [msg(1, "durable row")]);
    await store.flush();

    const initial = createMessageIndex(dbPath);
    try {
      await initial.syncAccount(ME, messagesDir);
      assertEquals(
        initial.search(ME, args("durable"), () => false).hits.length,
        1,
      );
    } finally {
      initial.close();
    }

    // 1. Read-only DB fails search/sync without deleting index.db.
    for (const suffix of ["", "-wal", "-shm"]) {
      await Deno.chmod(`${dbPath}${suffix}`, 0o400).catch(() => {});
    }
    const ro = createMessageIndex(dbPath);
    try {
      let threw = false;
      try {
        await ro.syncAccount(ME, messagesDir);
      } catch {
        threw = true;
      }
      assert(threw);
    } finally {
      ro.close();
    }
    for (const suffix of ["", "-wal", "-shm"]) {
      await Deno.chmod(`${dbPath}${suffix}`, 0o600).catch(() => {});
    }
    assert((await Deno.stat(dbPath)).size > 0);

    // 2. Exclusive lock failure preserves index.db.
    const blocker = new DatabaseSync(dbPath);
    const duringLock = createMessageIndex(dbPath, { busyTimeoutMs: 20 });
    try {
      blocker.exec("BEGIN EXCLUSIVE");
      let threw = false;
      try {
        await duringLock.syncAccount(ME, messagesDir);
      } catch {
        threw = true;
      } finally {
        blocker.exec("ROLLBACK");
      }
      assert(threw);
    } finally {
      duringLock.close();
      blocker.close();
    }

    const reopened = createMessageIndex(dbPath);
    try {
      assertEquals(
        reopened.search(ME, args("durable"), () => false).hits.map((h) => h.id),
        ["1"],
      );
    } finally {
      reopened.close();
    }

    // 3. Schema-broken DB with version=1 rebuilds cleanly.
    for (const suffix of ["", "-wal", "-shm"]) {
      await Deno.remove(`${dbPath}${suffix}`).catch(() => {});
    }
    const broken = new DatabaseSync(dbPath);
    try {
      broken.exec(
        "CREATE TABLE indexed_files (my_mid TEXT); " +
          "CREATE TABLE messages (id TEXT); " +
          "PRAGMA user_version = 1;",
      );
    } finally {
      broken.close();
    }
    const rebuilt = createMessageIndex(dbPath);
    try {
      await rebuilt.syncAccount(ME, messagesDir);
      assertEquals(
        rebuilt.search(ME, args("durable"), () => false).hits.map((h) => h.id),
        ["1"],
      );
    } finally {
      rebuilt.close();
    }
    const walStat = await Deno.stat(`${dbPath}-wal`).catch(() => null);
    assert(walStat === null || walStat.size === 0);
  });
});
