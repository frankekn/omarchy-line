import { assert, assertEquals, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { stamp } from "./modules/historypages.ts";
import { openVersionedDatabase } from "./modules/sqlite.ts";
import { mergeJsonlRecord, sealedVersion } from "./modules/jsonl.ts";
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

Deno.test("v2 recall gaps are repaired despite current file stamps without dropping unrelated chats", async () => {
  await withEnv(async (_dir, root, path) => {
    const index = createMessageIndex(path);
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    store.tombstone(ME, A, "1");
    store.append(ME, A, [msg(1, "archived only")]);
    const sealed = msg(3, "", { chunks: [new Uint8Array([8, 9])] });
    store.append(ME, A, [sealed]);
    store.plain(ME, A, sealed, { text: "already recovered" });
    store.tombstone(ME, A, "3");
    store.append(ME, A, [sealed]);
    store.append(ME, B, [msg(2, "unrelated", { to: B })]);
    await store.flush();
    await index.syncAccount(ME, root);
    index.close();
    const legacy = new DatabaseSync(path);
    try {
      legacy.exec(
        "PRAGMA user_version = 2; UPDATE messages SET recalled_text = '' WHERE unsent = 1 AND id = '1'",
      );
      assertEquals(
        legacy.prepare("SELECT count(*) AS n FROM indexed_files").get()?.n,
        2,
      );
    } finally {
      legacy.close();
    }
    const upgraded = createMessageIndex(path);
    try {
      assertEquals(upgraded.getMessageRow(ME, B, "2")?.text, "unrelated");
      await upgraded.syncAccountIfNeeded(ME, root);
      assertEquals(upgraded.listRecalled(ME).map((r) => r.recalledText), [
        "already recovered",
        "archived only",
      ]);
      assertEquals(upgraded.search(ME, args("archived"), () => false).hits, []);
    } finally {
      upgraded.close();
    }
  });
});

Deno.test("v2 compacted recalls retain the sole archived copy only for matching sealed records", async () => {
  await withEnv(async (_dir, root, path) => {
    // v2 compaction could discard the plaintext overlay when the same sealed
    // message arrived after recall. Only the search DB still had its text.
    const sealed = (id: number, byte: number) =>
      msg(id, "", {
        chunks: [new Uint8Array([byte])],
        contentMetadata: { UNSENT: "true" },
      });
    const store = createMessageStore(root);
    store.append(ME, A, [
      sealed(1, 1),
      sealed(2, 2),
      sealed(3, 3),
      sealed(4, 4),
    ]);
    await store.flush();
    const original = createMessageIndex(path);
    await original.syncAccount(ME, root);
    original.close();
    const legacy = new DatabaseSync(path);
    try {
      legacy.exec(
        "PRAGMA user_version = 2; UPDATE messages SET recalled_text = 'saved' WHERE id IN ('1','2','3');",
      );
      legacy.prepare("UPDATE messages SET sealed_version = ? WHERE id = '2'")
        .run(sealedVersion(sealed(2, 9)));
      // A local deletion in the archive must win even over an old DB copy.
      await Deno.writeTextFile(
        `${root}/${ME}/${A}.jsonl`,
        JSON.stringify({ chatMid: A, id: "3", _deleted: true }) + "\n",
        { append: true },
      );
    } finally {
      legacy.close();
    }
    const upgraded = createMessageIndex(path);
    try {
      await upgraded.syncAccountIfNeeded(ME, root);
      assertEquals(
        upgraded.listRecalled(ME).map((r) => [r.id, r.recalledText]),
        [["1", "saved"]],
      );
      assertEquals(upgraded.getMessageRow(ME, A, "3"), null);
      assertEquals(upgraded.search(ME, args("saved"), () => false).hits, []);
    } finally {
      upgraded.close();
    }
  });
});

Deno.test("stale nonempty recalled_text is reconciled once from v2 and v3 without rescanning unrelated chats or subsequent launches", async () => {
  for (const legacyVersion of [2, 3]) {
    await withEnv(async (_dir, root, path) => {
      const sealed = (
        id: number,
        byte: number,
        extra: Record<string, unknown> = {},
      ) =>
        msg(id, "", {
          chunks: [new Uint8Array([byte])],
          contentMetadata: { UNSENT: "true" },
          ...extra,
        });
      const original3 = msg(3, "", { chunks: [new Uint8Array([3])] });
      const replaced3 = sealed(3, 30);
      const store = createMessageStore(root);
      store.append(ME, A, [sealed(1, 1), sealed(2, 2), original3]);
      store.plain(ME, A, original3, { text: "stale-replaced" });
      store.append(ME, A, [
        replaced3,
        msg(4, "", { contentMetadata: { UNSENT: "true" } }),
        msg(5, "actual-text", { contentMetadata: { UNSENT: "true" } }),
      ]);
      store.append(ME, B, [msg(10, "unrelated-b", { to: B })]);
      await store.flush();

      const initial = createMessageIndex(path);
      try {
        await initial.syncAccount(ME, root);
      } finally {
        initial.close();
      }

      const legacy = new DatabaseSync(path);
      try {
        legacy.exec(
          `DROP TABLE IF EXISTS index_repairs; PRAGMA user_version = ${legacyVersion};
           UPDATE messages SET recalled_text = 'saved' WHERE id = '1';
           UPDATE messages SET recalled_text = 'stale-mismatch' WHERE id = '2';
           UPDATE messages SET recalled_text = 'stale-replaced' WHERE id = '3';
           UPDATE messages SET recalled_text = 'stale-unsealed' WHERE id = '4';
           UPDATE messages SET recalled_text = 'stale-old' WHERE id = '5';`,
        );
        legacy.prepare("UPDATE messages SET sealed_version = ? WHERE id = '2'")
          .run(sealedVersion(sealed(2, 9)));
        assertEquals(
          legacy.prepare(
            "SELECT count(*) AS n FROM messages WHERE unsent = 1 AND recalled_text = ''",
          ).get()?.n,
          0,
        );
        assertEquals(
          legacy.prepare("SELECT count(*) AS n FROM indexed_files").get()?.n,
          2,
        );
      } finally {
        legacy.close();
      }

      const pathA = `${root}/${ME}/${A}.jsonl`;
      const pathB = `${root}/${ME}/${B}.jsonl`;
      const origReadText = Deno.readTextFile;
      let readsA = 0;
      let readsB = 0;
      Deno.readTextFile = ((
        file: string | URL,
        options?: Deno.ReadFileOptions,
      ) => {
        if (file === pathA) readsA++;
        if (file === pathB) readsB++;
        return origReadText(file, options);
      }) as typeof Deno.readTextFile;
      try {
        const upgraded = createMessageIndex(path);
        try {
          await upgraded.syncAccountIfNeeded(ME, root);
          assertEquals(readsA, 1);
          assertEquals(readsB, 0);
          assertEquals(
            upgraded.listRecalled(ME).map((r) => [r.id, r.recalledText]),
            [["5", "actual-text"], ["1", "saved"]],
          );
          assertEquals(upgraded.getMessageRow(ME, A, "2")?.recalled_text, "");
          assertEquals(upgraded.getMessageRow(ME, A, "3")?.recalled_text, "");
          assertEquals(upgraded.getMessageRow(ME, A, "4")?.recalled_text, "");
          assertEquals(
            upgraded.getMessageRow(ME, B, "10")?.text,
            "unrelated-b",
          );
          for (const q of ["saved", "stale", "actual"]) {
            assertEquals(upgraded.search(ME, args(q), () => false).hits, []);
          }
        } finally {
          upgraded.close();
        }

        const reopened = createMessageIndex(path);
        try {
          await reopened.syncAccountIfNeeded(ME, root);
          assertEquals(readsA, 1);
          assertEquals(readsB, 0);
          assertEquals(
            reopened.listRecalled(ME).map((r) => [r.id, r.recalledText]),
            [["5", "actual-text"], ["1", "saved"]],
          );
          const inspect = new DatabaseSync(path, { readOnly: true });
          try {
            assertEquals(
              inspect.prepare("PRAGMA user_version").get()?.user_version,
              3,
            );
          } finally {
            inspect.close();
          }
        } finally {
          reopened.close();
        }
      } finally {
        Deno.readTextFile = origReadText;
      }
    });
  }
});

Deno.test("confirmed SQLite corruption during repair still rebuilds the cache", async () => {
  for (const errcode of [11, 26, 11 | (1 << 8)]) {
    await withEnv((_dir, _root, path) => {
      const opts = {
        schemaVersion: 1,
        schemaSql: "CREATE TABLE sample (id INTEGER); PRAGMA user_version=1;",
        busyTimeoutMs: 0,
      };
      const seed = openVersionedDatabase(path, opts);
      seed.exec("INSERT INTO sample VALUES (1)");
      seed.close();
      const db = openVersionedDatabase(path, {
        ...opts,
        repair(_db, version) {
          if (version === 1) {
            throw Object.assign(new Error("damaged page"), { errcode });
          }
        },
      });
      try {
        assertEquals(db.prepare("SELECT * FROM sample").all(), []);
      } finally {
        db.close();
      }
      return Promise.resolve();
    });
  }
});

Deno.test("repair SQL failure preserves a validated index and retries the migration", async () => {
  for (const version of [2, 3]) {
    await withEnv(async (_dir, root, path) => {
      const archive = createMessageStore(root);
      archive.append(ME, A, [
        msg(1, "", { contentMetadata: { UNSENT: "true" } }),
      ]);
      await archive.flush();
      const first = createMessageIndex(path);
      await first.syncAccount(ME, root);
      first.close();
      const legacy = new DatabaseSync(path);
      legacy.exec(`PRAGMA user_version=${version}; DROP TABLE index_repairs;
        UPDATE messages SET recalled_text='only copy';
        CREATE TRIGGER fail_repair AFTER INSERT ON unverified_recalls BEGIN DELETE FROM missing_repair_table; END;`);
      legacy.close();
      const index = createMessageIndex(path);
      try {
        await assertRejects(() => index.syncAccount(ME, root), Error, "repair");
        const check = new DatabaseSync(path);
        try {
          assertEquals(
            check.prepare("PRAGMA user_version").get()?.user_version,
            version,
          );
          assertEquals(
            check.prepare("SELECT recalled_text FROM messages").get()
              ?.recalled_text,
            "only copy",
          );
          assertEquals(
            check.prepare("SELECT COUNT(*) AS n FROM indexed_files").get()?.n,
            1,
          );
          check.exec("DROP TRIGGER fail_repair");
        } finally {
          check.close();
        }
        await index.syncAccountIfNeeded(ME, root);
        const repaired = new DatabaseSync(path, { readOnly: true });
        try {
          assertEquals(
            repaired.prepare("SELECT body FROM unverified_recalls").get()?.body,
            "only copy",
          );
        } finally {
          repaired.close();
        }
      } finally {
        index.close();
      }
    });
  }
});

Deno.test("a sealed append before first reconciliation preserves the only legacy copy", async () => {
  for (const version of [2, 3]) {
    await withEnv(async (_dir, root, path) => {
      const archive = createMessageStore(root);
      archive.append(ME, A, [
        msg(1, "", { chunks: [], contentMetadata: { UNSENT: "true" } }),
        msg(2, "", { chunks: [], contentMetadata: { UNSENT: "true" } }),
      ]);
      await archive.flush();
      const first = createMessageIndex(path);
      await first.syncAccount(ME, root);
      first.close();
      const db = new DatabaseSync(path);
      db.exec(
        `DROP TABLE index_repairs; PRAGMA user_version=${version}; UPDATE messages SET recalled_text='only copy', sealed_version='old'`,
      );
      db.close();
      const writing = createMessageIndex(path);
      const replacement = msg(1, "", { chunks: [new Uint8Array([7])] });
      try {
        const store = createMessageStore(root, {
          onWrite: writing.storeObserver,
        });
        store.append(ME, A, [replacement]);
        await store.flush();
      } finally {
        writing.close();
      }
      // Restart between the speculative write and the first account scan.
      const index = createMessageIndex(path);
      const live = createMessageStore(root, { onWrite: index.storeObserver });
      const pathA = `${root}/${ME}/${A}.jsonl`;
      try {
        await index.syncAccountIfNeeded(ME, root);
        assertEquals(index.listRecalled(ME), []);
        assertEquals(index.search(ME, args("copy"), () => false).hits, []);
        const inspect = new DatabaseSync(path, { readOnly: true });
        try {
          const body = (id: string) =>
            inspect.prepare("SELECT body FROM unverified_recalls WHERE id=?")
              .get(id)?.body;
          assertEquals(body("1"), "only copy");
          assertEquals(body("2"), "only copy");
          // Mismatched plaintext never retires the isolated copy.
          live.plain(ME, A, { ...replacement, chunks: [new Uint8Array([9])] }, {
            text: "wrong",
          });
          await live.flush();
          assertEquals(index.listRecalled(ME), []);
          assertEquals(body("1"), "only copy");
          assertEquals(body("2"), "only copy");
          // Matching late plaintext must not speculatively delete before flush.
          live.plain(ME, A, replacement, { text: "verified" });
          assertEquals(body("1"), "only copy");
          // Durable flush advances stamps via onFileSynced and retires only id 1.
          await live.flush();
          assertEquals(
            inspect.prepare(
              "SELECT size FROM indexed_files WHERE my_mid=? AND chat_mid=?",
            ).get(ME, A)?.size,
            (await Deno.lstat(pathA)).size,
          );
          assertEquals(index.listRecalled(ME).map((row) => row.recalledText), [
            "verified",
          ]);
          assertEquals(body("1"), undefined);
          assertEquals(body("2"), "only copy");
          await index.syncAccount(ME, root);
          assertEquals(body("1"), undefined);
          assertEquals(body("2"), "only copy");
        } finally {
          inspect.close();
        }
      } finally {
        await live.flush().catch(() => {});
        index.close();
      }
      const reopened = createMessageIndex(path);
      const inspectAfter = new DatabaseSync(path, { readOnly: true });
      try {
        await reopened.syncAccountIfNeeded(ME, root);
        assertEquals(reopened.listRecalled(ME).map((row) => row.recalledText), [
          "verified",
        ]);
        assertEquals(
          inspectAfter.prepare(
            "SELECT body FROM unverified_recalls WHERE id='1'",
          )
            .get()?.body,
          undefined,
        );
        assertEquals(
          inspectAfter.prepare(
            "SELECT body FROM unverified_recalls WHERE id='2'",
          )
            .get()?.body,
          "only copy",
        );
      } finally {
        inspectAfter.close();
        reopened.close();
      }
    });
  }
});

Deno.test("failed plaintext and recall in the same batch never certify a speculative body", async () => {
  await withEnv(async (_dir, root, path) => {
    const index = createMessageIndex(path);
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    const original = msg(1, "", { chunks: [new Uint8Array([3])] });
    const write = Deno.writeTextFile;
    try {
      store.append(ME, A, [original]);
      await store.flush();
      Deno.writeTextFile = () => Promise.reject(new Error("disk full"));
      store.plain(ME, A, original, { text: "uncommitted" });
      store.tombstone(ME, A, "1");
      await store.flush();
      Deno.writeTextFile = write;
      await store.flush();
      await index.syncAccount(ME, root);
      assertEquals(index.listRecalled(ME), []);
    } finally {
      Deno.writeTextFile = write;
      index.close();
    }
    const reopened = createMessageIndex(path);
    try {
      await reopened.syncAccountIfNeeded(ME, root);
      assertEquals(reopened.listRecalled(ME), []);
    } finally {
      reopened.close();
    }
  });
});

Deno.test("failed ciphertext replacements cannot erase a compacted recall's only verified body", async () => {
  await withEnv(async (_dir, root, path) => {
    const store = createMessageStore(root);
    const sealed = (id: number, byte: number) =>
      msg(id, "", {
        chunks: [new Uint8Array([byte])],
        contentMetadata: { UNSENT: "true" },
      });
    store.append(ME, A, [sealed(1, 1), sealed(2, 2)]);
    await store.flush();
    const initial = createMessageIndex(path);
    await initial.syncAccount(ME, root);
    initial.close();
    const db = new DatabaseSync(path);
    db.exec("UPDATE messages SET recalled_text='sole verified body'");
    db.close();
    const index = createMessageIndex(path);
    const live = createMessageStore(root, { onWrite: index.storeObserver });
    const write = Deno.writeTextFile;
    try {
      Deno.writeTextFile = () => Promise.reject(new Error("disk full"));
      live.append(ME, A, [sealed(1, 9), sealed(2, 2)]);
      await live.flush();
      Deno.writeTextFile = write;
      // Release the retained privacy markers before asking for reconciliation.
      await live.flush();
      await index.syncAccount(ME, root);
      assertEquals(index.listRecalled(ME).map((r) => r.id), ["2", "1"]);
    } finally {
      Deno.writeTextFile = write;
      index.close();
    }
  });
});

Deno.test("failed late plaintext flush preserves unverified_recalls across restart until durable flush", async () => {
  await withEnv(async (_dir, root, path) => {
    const archive = createMessageStore(root);
    const replacement = msg(1, "", { chunks: [new Uint8Array([7])] });
    archive.append(ME, A, [
      msg(1, "", { chunks: [], contentMetadata: { UNSENT: "true" } }),
      replacement,
    ]);
    await archive.flush();
    const first = createMessageIndex(path);
    await first.syncAccount(ME, root);
    first.close();
    const db = new DatabaseSync(path);
    db.exec(
      "DROP TABLE index_repairs; UPDATE messages SET recalled_text='only copy', sealed_version='old'",
    );
    db.close();

    const index = createMessageIndex(path);
    const live = createMessageStore(root, { onWrite: index.storeObserver });
    const origWriteText = Deno.writeTextFile;
    try {
      await index.syncAccountIfNeeded(ME, root);
      Deno.writeTextFile = () => Promise.reject(new Error("disk full"));
      // Equal strings alone do not prove durable delivery across a restart.
      live.plain(ME, A, replacement, { text: "only copy" });
      await live.flush();
      Deno.writeTextFile = origWriteText;
      assertEquals(index.listRecalled(ME), []);
      const inspect = new DatabaseSync(path, { readOnly: true });
      try {
        assertEquals(
          inspect.prepare("SELECT body FROM unverified_recalls WHERE id='1'")
            .get()?.body,
          "only copy",
        );
      } finally {
        inspect.close();
      }
    } finally {
      Deno.writeTextFile = origWriteText;
      index.close();
    }

    const reopened = createMessageIndex(path);
    const recovery = createMessageStore(root, {
      onWrite: reopened.storeObserver,
    });
    const inspect = new DatabaseSync(path, { readOnly: true });
    try {
      await reopened.syncAccountIfNeeded(ME, root);
      assertEquals(reopened.listRecalled(ME), []);
      assertEquals(
        inspect.prepare("SELECT body FROM unverified_recalls WHERE id='1'")
          .get()?.body,
        "only copy",
      );
      recovery.plain(ME, A, replacement, { text: "verified" });
      await recovery.flush();
      assertEquals(reopened.listRecalled(ME).map((r) => r.recalledText), [
        "verified",
      ]);
      assertEquals(
        inspect.prepare("SELECT body FROM unverified_recalls WHERE id='1'")
          .get()?.body,
        undefined,
      );
    } finally {
      inspect.close();
      await recovery.flush().catch(() => {});
      reopened.close();
    }
  });
});

Deno.test("legacy compaction without a body preserves unverifiable text privately until deletion", async () => {
  await withEnv(async (_dir, root, path) => {
    const store = createMessageStore(root);
    store.append(
      ME,
      A,
      [1, 2].map((id) =>
        msg(id, "", { chunks: [], contentMetadata: { UNSENT: "true" } })
      ),
    );
    await store.flush();
    const index = createMessageIndex(path);
    await index.syncAccount(ME, root);
    index.close();
    const db = new DatabaseSync(path);
    db.exec(
      `DROP TABLE index_repairs; UPDATE messages SET recalled_text='only copy', sealed_version=CASE WHEN id='1' THEN '' ELSE 'old' END`,
    );
    db.close();
    const upgraded = createMessageIndex(path);
    try {
      await upgraded.syncAccountIfNeeded(ME, root);
      const inspect = new DatabaseSync(path, { readOnly: true });
      try {
        const count = () =>
          inspect.prepare(
            "SELECT COUNT(*) AS n FROM unverified_recalls WHERE body='only copy'",
          ).get()?.n;
        assertEquals(count(), 2);
        // A sealed re-fetch cannot verify the old copy. Rebuilding must
        // keep it isolated, never silently delete it or attach it to this body.
        store.append(ME, A, [msg(2, "", { chunks: [new Uint8Array([5])] })]);
        await store.flush();
        await upgraded.syncAccount(ME, root);
        assertEquals(count(), 2);
        assertEquals(upgraded.listRecalled(ME), []);
        assertEquals(upgraded.search(ME, args("copy"), () => false).hits, []);
        upgraded.deleteMessage(ME, A, "1");
        assertEquals(count(), 1);
        upgraded.deleteChat(ME, A);
        assertEquals(count(), 0);
      } finally {
        inspect.close();
      }
    } finally {
      upgraded.close();
    }
  });
});

Deno.test("a changed sealed recall drops inherited text and sparse fetches do not order a bare tombstone", () => {
  const rows = new Map();
  const original = msg(3, "", {
    contentType: "FILE",
    chunks: [new Uint8Array([1])],
  });
  mergeJsonlRecord(rows, original);
  mergeJsonlRecord(rows, {
    id: "3",
    _of: sealedVersion(original),
    _plain: { text: "only" },
  });
  mergeJsonlRecord(rows, {
    id: "3",
    _unsent: true,
    contentType: "NONE",
    chunks: [],
  });
  assertEquals(rows.get("3")._plain?.text, "only");
  mergeJsonlRecord(rows, msg(1, "old"));
  mergeJsonlRecord(rows, {
    id: "1",
    chunks: [new Uint8Array([9])],
    _unsent: true,
  });
  assertEquals(rows.get("1").text, undefined);
  mergeJsonlRecord(rows, { id: "2", _unsent: true });
  assertEquals(mergeJsonlRecord(rows, msg(2, "", { chunks: [] })).full, false);
});

Deno.test("explicit empty chunks matches omitted chunks on recalled ciphertext originals", async () => {
  await withEnv(async (_dir, root, path) => {
    const index = createMessageIndex(path);
    const replay = createMessageIndex(`${path}.replay`);
    const compactedReplay = createMessageIndex(`${path}.compacted`);
    const store = createMessageStore(root, {
      onWrite: index.storeObserver,
      compactMinLines: 4,
    });
    try {
      const orig1 = msg(1, "", { chunks: [new Uint8Array([1])] });
      const orig2 = msg(2, "", { chunks: [new Uint8Array([2])] });
      const orig3 = msg(3, "", { chunks: [new Uint8Array([3])] });
      const orig4 = msg(4, "", { chunks: [new Uint8Array([4])] });
      const orig5 = msg(5, "", { chunks: [new Uint8Array([5])] });
      const orig6 = msg(6, "", { chunks: [new Uint8Array([6])] });
      const orig7 = msg(7, "", { chunks: [new Uint8Array([7])] });
      const orig8 = msg(8, "", { chunks: [new Uint8Array([8])] });

      // 1-2: prior plaintext, then recall with chunks omitted vs chunks:[].
      store.append(ME, A, [orig1, orig2]);
      store.plain(ME, A, orig1, { text: "kept-omitted" });
      store.plain(ME, A, orig2, { text: "kept-empty" });
      store.append(ME, A, [
        msg(1, "", { contentMetadata: { UNSENT: "true" } }),
        msg(2, "", { chunks: [], contentMetadata: { UNSENT: "true" } }),
      ]);

      // 3-4: recall with chunks omitted vs chunks:[], then late plaintext.
      store.append(ME, A, [orig3, orig4]);
      store.append(ME, A, [
        msg(3, "", { contentMetadata: { UNSENT: "true" } }),
        msg(4, "", { chunks: [], contentMetadata: { UNSENT: "true" } }),
      ]);
      store.plain(ME, A, { ...orig4, chunks: [new Uint8Array([99])] }, {
        text: "wrong-version",
      });
      store.plain(ME, A, orig3, { text: "late-omitted" });
      store.plain(ME, A, orig4, { text: "late-empty" });

      // 5-6: tombstone then recall with chunks omitted vs chunks:[].
      store.append(ME, A, [orig5, orig6]);
      store.plain(ME, A, orig5, { text: "tomb-omitted" });
      store.plain(ME, A, orig6, { text: "tomb-empty" });
      store.tombstone(ME, A, "5");
      store.tombstone(ME, A, "6");
      store.append(ME, A, [
        msg(5, "", { contentMetadata: { UNSENT: "true" } }),
        msg(6, "", { chunks: [], contentMetadata: { UNSENT: "true" } }),
      ]);

      // 7-8: recall arrives before original ciphertext, omitted vs chunks:[].
      store.append(ME, A, [
        msg(7, "", { contentMetadata: { UNSENT: "true" } }),
        msg(8, "", { chunks: [], contentMetadata: { UNSENT: "true" } }),
      ]);
      store.append(ME, A, [orig7, orig8]);
      store.plain(ME, A, orig7, { text: "before-omitted" });
      store.plain(ME, A, orig8, { text: "before-empty" });

      await store.flush();
      await replay.syncAccount(ME, root);

      const expected = [
        ["8", "before-empty"],
        ["7", "before-omitted"],
        ["6", "tomb-empty"],
        ["5", "tomb-omitted"],
        ["4", "late-empty"],
        ["3", "late-omitted"],
        ["2", "kept-empty"],
        ["1", "kept-omitted"],
      ];
      assertEquals(
        index.listRecalled(ME).map((r) => [r.id, r.recalledText]),
        expected,
      );
      assertEquals(
        replay.listRecalled(ME).map((r) => [r.id, r.recalledText]),
        expected,
      );
      for (
        const [id, orig] of [
          ["1", orig1],
          ["2", orig2],
          ["3", orig3],
          ["4", orig4],
          ["5", orig5],
          ["6", orig6],
          ["7", orig7],
          ["8", orig8],
        ] as const
      ) {
        assertEquals(
          replay.getMessageRow(ME, A, id)?.sealed_version,
          sealedVersion(orig),
        );
      }
      for (const q of ["kept", "late", "tomb", "before", "wrong"]) {
        assertEquals(index.search(ME, args(q), () => false).hits, []);
        assertEquals(replay.search(ME, args(q), () => false).hits, []);
      }

      // Compaction must keep the preserved ciphertext and plaintext overlays.
      for (let i = 0; i < 32; i++) store.reactions(ME, A, "1", new Map());
      await store.flush();
      const pathA = `${root}/${ME}/${A}.jsonl`;
      const beforeLines = (await Deno.readTextFile(pathA)).trim().split("\n")
        .length;
      await store.tail(ME, A, 20);
      await store.flush();
      const afterLines = (await Deno.readTextFile(pathA)).trim().split("\n")
        .length;
      assert(afterLines < beforeLines);
      await compactedReplay.syncAccount(ME, root);
      assertEquals(
        compactedReplay.listRecalled(ME).map((r) => [r.id, r.recalledText]),
        expected,
      );
    } finally {
      await store.flush().catch(() => {});
      index.close();
      replay.close();
      compactedReplay.close();
    }
  });
});

Deno.test("sparse originals after recall keep the archive until a replacement body arrives", async () => {
  await withEnv(async (_dir, root, path) => {
    const index = createMessageIndex(path);
    const rebuilt = createMessageIndex(`${path}.rebuilt`);
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    try {
      for (const id of [1, 2, 3, 4]) {
        const original = msg(id, "", { chunks: [new Uint8Array([id])] });
        store.append(ME, A, [original]);
        store.plain(ME, A, original, { text: `kept-${id}` });
        store.tombstone(ME, A, String(id));
      }
      const file5 = msg(5, "", {
        contentType: "FILE",
        chunks: [new Uint8Array([5])],
      });
      const file6 = msg(6, "", {
        contentType: "FILE",
        chunks: [new Uint8Array([6])],
      });
      store.append(ME, A, [file5, file6]);
      store.plain(ME, A, file5, {
        contentMetadata: { FILE_NAME: "kept-file.pdf" },
      });
      store.tombstone(ME, A, "5");
      store.append(ME, A, [
        msg(1, ""),
        msg(2, "", { chunks: [] }),
        msg(3, "edited"),
        msg(4, "", { chunks: [new Uint8Array([9])] }),
        msg(5, "", { contentType: "NONE", chunks: [] }),
        msg(6, "", {
          contentType: "NONE",
          chunks: [],
          contentMetadata: { UNSENT: "true" },
        }),
        msg(6, "", { contentType: "NONE", chunks: [] }),
      ]);
      store.plain(ME, A, file6, {
        contentMetadata: { FILE_NAME: "late-file.pdf" },
      });
      await store.flush();
      await rebuilt.syncAccount(ME, root);
      assertEquals(index.listRecalled(ME), rebuilt.listRecalled(ME));
      for (const db of [index, rebuilt]) {
        assertEquals(
          db.listRecalled(ME).map((r) => [r.id, r.contentType, r.recalledText]),
          [
            ["6", "FILE", "late-file.pdf"],
            ["5", "FILE", "kept-file.pdf"],
            ["3", "NONE", "edited"],
            ["2", "NONE", "kept-2"],
            ["1", "NONE", "kept-1"],
          ],
        );
        for (const [id, orig] of [["5", file5], ["6", file6]] as const) {
          const row = db.getMessageRow(ME, A, id);
          assertEquals(row?.content_type, "FILE");
          assertEquals(row?.has_media, 1);
          assertEquals(row?.sealed_version, sealedVersion(orig));
        }
        assertEquals(db.search(ME, args("edited"), () => false).hits, []);
      }
    } finally {
      index.close();
      rebuilt.close();
    }
  });
});

Deno.test("a recall carrying new ciphertext rejects late plaintext for the previous version", async () => {
  await withEnv(async (_dir, root, path) => {
    const index = createMessageIndex(path);
    const replay = createMessageIndex(`${path}.replay`);
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    try {
      const original = msg(1, "", { chunks: [new Uint8Array([1])] });
      const replaced = msg(1, "", {
        chunks: [new Uint8Array([2])],
        contentMetadata: { UNSENT: "true" },
      });
      store.append(ME, A, [original, replaced]);
      store.plain(ME, A, original, { text: "stale" });
      await store.flush();
      assertEquals(index.listRecalled(ME), []);
      store.plain(ME, A, replaced, { text: "latest" });
      await store.flush();
      await replay.syncAccount(ME, root);
      assertEquals(index.listRecalled(ME)[0]?.recalledText, "latest");
      assertEquals(index.listRecalled(ME), replay.listRecalled(ME));
    } finally {
      await store.flush();
      index.close();
      replay.close();
    }
  });
});

Deno.test("late plaintext for a recalled version stays out of search and agrees with JSONL replay", async () => {
  await withEnv(async (_dir, root, path) => {
    const index = createMessageIndex(path);
    const replay = createMessageIndex(`${path}.replay`);
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    try {
      const sealed = msg(1, "", { chunks: [new Uint8Array([1, 2, 3])] });
      const file = msg(2, "", {
        contentType: "FILE",
        chunks: [new Uint8Array([5])],
      });
      store.append(ME, A, [sealed, file]);
      store.tombstone(ME, A, "1");
      store.tombstone(ME, A, "2");
      await store.flush();
      store.plain(ME, A, { ...sealed, chunks: [new Uint8Array([4])] }, {
        text: "stale",
      });
      assertEquals(index.listRecalled(ME), []);
      store.plain(ME, A, sealed, { text: "private 花蓮" });
      store.plain(ME, A, file, {
        contentMetadata: { FILE_NAME: "private.txt" },
      });
      await store.flush();
      await replay.syncAccount(ME, root);
      assertEquals(replay.listRecalled(ME).map((r) => r.recalledText), [
        "private.txt",
        "private 花蓮",
      ]);
      assertEquals(index.listRecalled(ME), replay.listRecalled(ME));
      for (const q of ["private", "花蓮", "stale"]) {
        assertEquals(index.search(ME, args(q), () => false).hits, []);
      }
    } finally {
      await store.flush();
      index.close();
      replay.close();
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

    // 3. Schema-broken DB with version=2 rebuilds cleanly.
    for (const suffix of ["", "-wal", "-shm"]) {
      await Deno.remove(`${dbPath}${suffix}`).catch(() => {});
    }
    const broken = new DatabaseSync(dbPath);
    try {
      broken.exec(
        "CREATE TABLE indexed_files (my_mid TEXT); " +
          "CREATE TABLE messages (id TEXT); " +
          "PRAGMA user_version = 2;",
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

Deno.test("2-char CJK bigram FTS5 stays accurate across edits, plain overlays, tombstones, and deletes", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const index = createMessageIndex(dbPath);
    const store = createMessageStore(messagesDir, {
      onWrite: index.storeObserver,
    });
    const sealed = {
      ...msg(2, ""),
      chunks: [new Uint8Array([1, 2, 3])],
    };
    try {
      store.append(ME, A, [
        msg(1, "明天在台北見面"),
        sealed,
        msg(3, "", {
          contentType: "FILE",
          contentMetadata: { FILE_NAME: "高雄旅遊指南.pdf" },
        }),
      ]);
      await store.flush();

      assertEquals(
        index.search(ME, args("台北"), () => false).hits.map((h) => h.id),
        ["1"],
      );
      assertEquals(
        index.search(ME, args("高雄"), () => false).hits.length,
        0,
      );
      assertEquals(
        index.search(
          ME,
          args("高雄", { contentType: "ALL" }),
          () => false,
        ).hits.map((h) => h.id),
        ["3"],
      );

      // Edit msg 1 -> old bigram ("台北") removed, new bigram ("台中") added.
      store.append(ME, A, [msg(1, "改約台中火車站")]);
      assertEquals(
        index.search(ME, args("台北"), () => false).hits.length,
        0,
      );
      assertEquals(
        index.search(ME, args("台中"), () => false).hits.map((h) => h.id),
        ["1"],
      );

      // Plain overlay on sealed msg 2 indexes 2-char CJK text.
      store.plain(ME, A, sealed, { text: "花蓮車票已購買" });
      assertEquals(
        index.search(ME, args("花蓮"), () => false).hits.map((h) => h.id),
        ["2"],
      );

      // Tombstone removes msg 2 from CJK search.
      store.tombstone(ME, A, "2");
      assertEquals(
        index.search(ME, args("花蓮"), () => false).hits.length,
        0,
      );

      // deleteMessage removes msg 1 from CJK search.
      store.deleteMessage(ME, A, "1");
      assertEquals(
        index.search(ME, args("台中"), () => false).hits.length,
        0,
      );

      // Verify contentless FTS5 table stays clean via MATCH check, then deleteChat clears msg 3.
      await store.deleteChat(ME, A);
      assertEquals(
        index.search(ME, args("高雄", { contentType: "ALL" }), () => false)
          .hits.length,
        0,
      );

      const inspect = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assertEquals(
          inspect.prepare(
            "SELECT rowid FROM messages_cjk_fts WHERE messages_cjk_fts MATCH 'text : \"台北\"'",
          ).all(),
          [],
        );
        assertEquals(
          inspect.prepare(
            "SELECT rowid FROM messages_cjk_fts WHERE messages_cjk_fts MATCH '\"高雄\"'",
          ).all(),
          [],
        );
      } finally {
        inspect.close();
      }
    } finally {
      await store.flush().catch(() => {});
      index.close();
    }
  });
});

Deno.test("onFileSynced advances indexed_files on live flush and falls back when observer throws", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const index = createMessageIndex(dbPath);
    let failOnce = false;
    let fileSyncedCount = 0;
    const wrappedObserver = {
      onAppend: (
        myMid: string,
        chat: string,
        records: Record<string, unknown>[],
      ) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("simulated index write error");
        }
        index.storeObserver.onAppend?.(myMid, chat, records);
      },
      onFileSynced: (
        myMid: string,
        chat: string,
        prevSize: number,
        stat: { size: number; mtimeMs: number; ino: number },
      ) => {
        fileSyncedCount++;
        index.storeObserver.onFileSynced?.(myMid, chat, prevSize, stat);
      },
    };
    const store = createMessageStore(messagesDir, {
      onWrite: wrappedObserver,
    });
    try {
      store.append(ME, A, [msg(1, "live fast path one")]);
      await store.flush();
      assertEquals(fileSyncedCount, 1);

      // indexed_files already matches disk -> overwrite size/ino still matches disk.
      const diskStat = await Deno.stat(`${messagesDir}/${ME}/${A}.jsonl`);
      const inspect = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = inspect.prepare(
          "SELECT size, ino FROM indexed_files WHERE my_mid = ? AND chat_mid = ?",
        ).get(ME, A) as { size: number; ino: number } | undefined;
        assertEquals(row?.size, diskStat.size);
        assertEquals(row?.ino, diskStat.ino);
      } finally {
        inspect.close();
      }

      // When onAppend throws, observerDirty suppresses onFileSynced so next syncAccount recovers it!
      failOnce = true;
      store.append(ME, A, [msg(2, "recovered after observer failure")]);
      await store.flush();
      assertEquals(fileSyncedCount, 1);
      assertEquals(
        index.search(ME, args("recovered"), () => false).hits.length,
        0,
      );

      await index.syncAccount(ME, messagesDir);
      assertEquals(
        index.search(ME, args("recovered"), () => false).hits.map((h) => h.id),
        ["2"],
      );
    } finally {
      await store.flush().catch(() => {});
      index.close();
    }
  });
});

Deno.test("offline JSONL tail append handles full, _plain, _unsent, and _deleted lines; falls back on truncation/inode replacement", async () => {
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const fileA = `${messagesDir}/${ME}/${A}.jsonl`;
    await Deno.mkdir(`${messagesDir}/${ME}`, { recursive: true });
    const sealedRec = {
      chatMid: A,
      ...msg(1, ""),
      chunks: [new Uint8Array([4, 5, 6])],
    };
    const ofVersion = sealedVersion(sealedRec);
    await Deno.writeTextFile(
      fileA,
      [
        JSON.stringify({
          chatMid: A,
          id: sealedRec.id,
          from: sealedRec.from,
          to: sealedRec.to,
          createdTime: sealedRec.createdTime,
          contentType: sealedRec.contentType,
          text: "",
          chunks: [{ type: "Buffer", data: [4, 5, 6] }],
        }),
        JSON.stringify({ chatMid: A, ...msg(2, "keep around") }),
        JSON.stringify({ chatMid: A, ...msg(3, "will be unsent") }),
        JSON.stringify({ chatMid: A, ...msg(4, "will be deleted") }),
      ].join("\n") + "\n",
    );

    const index = createMessageIndex(dbPath);
    try {
      await index.syncAccount(ME, messagesDir);
      assertEquals(
        index.search(ME, args("around"), () => false).hits.map((h) => h.id),
        ["2"],
      );

      // Append offline tail lines: _plain for id 1, _unsent for id 3, _deleted for id 4, full msg 5.
      await Deno.writeTextFile(
        fileA,
        [
          JSON.stringify({
            chatMid: A,
            id: "1",
            _plain: { text: "decrypted台南美食" },
            _of: ofVersion,
          }),
          JSON.stringify({ chatMid: A, id: "3", _unsent: true }),
          JSON.stringify({ chatMid: A, id: "4", _deleted: true }),
          JSON.stringify({ chatMid: A, ...msg(5, "tail added 桃園機場") }),
        ].join("\n") + "\n",
        { append: true },
      );

      await index.syncAccount(ME, messagesDir);
      assertEquals(
        index.search(ME, args("台南"), () => false).hits.map((h) => h.id),
        ["1"],
      );
      assertEquals(
        index.search(ME, args("桃園"), () => false).hits.map((h) => h.id),
        ["5"],
      );
      assertEquals(
        index.search(ME, args("unsent"), () => false).hits.length,
        0,
      );
      assertEquals(
        index.search(ME, args("deleted"), () => false).hits.length,
        0,
      );
      assertEquals(
        index.getMessageRow(ME, A, "3")?.recalled_text,
        "will be unsent",
      );
      assertEquals(index.getMessageRow(ME, A, "4"), null);

      // Atomic replace (new inode + shorter compacted file) falls back cleanly to full reindex.
      const tmp = `${fileA}.tmp`;
      await Deno.writeTextFile(
        tmp,
        JSON.stringify({ chatMid: A, ...msg(10, "compacted新北fresh") }) + "\n",
      );
      await Deno.rename(tmp, fileA);

      await index.syncAccount(ME, messagesDir);
      assertEquals(
        index.search(ME, args("新北"), () => false).hits.map((h) => h.id),
        ["10"],
      );
      assertEquals(
        index.search(ME, args("桃園"), () => false).hits.length,
        0,
      );
    } finally {
      index.close();
    }
  });
});

Deno.test("legacy schema v1 index.db automatically upgrades to v3 on open", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const store = createMessageStore(messagesDir);
    store.append(ME, A, [msg(1, "舊版升級屏東測試")]);
    await store.flush();

    const v1 = new DatabaseSync(dbPath);
    try {
      v1.exec(`
        CREATE TABLE indexed_files (
          my_mid TEXT NOT NULL,
          chat_mid TEXT NOT NULL,
          size INTEGER NOT NULL,
          mtime_ms INTEGER NOT NULL,
          PRIMARY KEY (my_mid, chat_mid)
        );
        CREATE TABLE messages (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          my_mid TEXT NOT NULL,
          chat_mid TEXT NOT NULL,
          id TEXT NOT NULL,
          id_sort TEXT NOT NULL,
          sender_mid TEXT NOT NULL DEFAULT '',
          created_time INTEGER NOT NULL DEFAULT 0,
          content_type TEXT NOT NULL DEFAULT 'NONE',
          text TEXT NOT NULL DEFAULT '',
          file_name TEXT NOT NULL DEFAULT '',
          file_size INTEGER NOT NULL DEFAULT 0,
          unsent INTEGER NOT NULL DEFAULT 0,
          recalled_text TEXT NOT NULL DEFAULT '',
          edited INTEGER NOT NULL DEFAULT 0,
          has_media INTEGER NOT NULL DEFAULT 0,
          sealed_version TEXT NOT NULL DEFAULT '',
          UNIQUE (my_mid, chat_mid, id)
        );
        PRAGMA user_version = 1;
      `);
    } finally {
      v1.close();
    }

    const upgraded = createMessageIndex(dbPath);
    try {
      await upgraded.syncAccount(ME, messagesDir);
      assertEquals(
        upgraded.search(ME, args("屏東"), () => false).hits.map((h) => h.id),
        ["1"],
      );
      const inspect = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const uv = inspect.prepare("PRAGMA user_version").get() as {
          user_version: number;
        };
        assertEquals(uv.user_version, 3);
      } finally {
        inspect.close();
      }
    } finally {
      upgraded.close();
    }
  });
});

Deno.test("syncAccountIfNeeded deduplicates session syncs and compactFile preserves page and index stamps", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const index = createMessageIndex(dbPath);
    const store = createMessageStore(messagesDir, {
      onWrite: index.storeObserver,
      compactMinLines: 3,
    });
    const path = `${messagesDir}/${ME}/${A}.jsonl`;
    try {
      store.append(ME, A, [msg(1, "alpha"), msg(2, "beta")]);
      await store.flush();

      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), true);
      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), false);

      index.markAccountDirty(ME);
      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), true);

      // Bloat with edits/reactions, load history to allow compaction, then flush.
      for (let i = 0; i < 6; i++) store.reactions(ME, A, "1", new Map());
      await store.flush();
      await store.tail(ME, A, 10);
      await store.flush();

      const info = stamp(await Deno.stat(path));
      const hit = index.storeObserver.readPage!(ME, A, info, { count: 10 });
      assert(hit !== undefined && hit.length === 2);

      // Compaction updated stamps in place, so syncAccount does not re-read JSONL.
      const origReadText = Deno.readTextFile;
      let readJsonl = 0;
      Deno.readTextFile =
        ((file: string | URL, options?: Deno.ReadFileOptions) => {
          if (file === path) readJsonl++;
          return origReadText(file, options);
        }) as typeof Deno.readTextFile;
      try {
        await index.syncAccount(ME, messagesDir);
        assertEquals(readJsonl, 0);
      } finally {
        Deno.readTextFile = origReadText;
      }
    } finally {
      index.close();
    }

    const inspect = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assertEquals(
        (inspect.prepare("PRAGMA auto_vacuum").get() as {
          auto_vacuum: number;
        }).auto_vacuum,
        2,
      );
    } finally {
      inspect.close();
    }
  });
});

Deno.test("global markAccountDirty during first syncAccount prevents stale clean state and retries concurrent waiter", async () => {
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const store = createMessageStore(messagesDir);
    store.append(ME, A, [msg(1, "alpha")]);
    await store.flush();

    const index = createMessageIndex(dbPath);
    const path = `${messagesDir}/${ME}/${A}.jsonl`;
    const origReadText = Deno.readTextFile;
    let enteredFirstRead!: () => void;
    const hitFirstRead = new Promise<void>((r) => enteredFirstRead = r);
    let releaseFirstRead!: () => void;
    const firstGate = new Promise<void>((r) => releaseFirstRead = r);
    let reads = 0;

    Deno.readTextFile = (async (
      file: string | URL,
      options?: Deno.ReadFileOptions,
    ) => {
      if (file === path) {
        reads++;
        if (reads === 1) {
          enteredFirstRead();
          await firstGate;
        }
      }
      return await origReadText(file, options);
    }) as typeof Deno.readTextFile;

    try {
      const first = index.syncAccountIfNeeded(ME, messagesDir);
      await hitFirstRead;
      // Waiter joins in-flight first sync; another message lands + logout resets.
      const waiter = index.syncAccountIfNeeded(ME, messagesDir);
      store.append(ME, A, [msg(2, "beta")]);
      await store.flush();
      index.markAccountDirty();
      releaseFirstRead();

      assertEquals(await first, true);
      assertEquals(await waiter, true);
      assertEquals(reads, 2);
      assertEquals(
        index.search(ME, args("beta"), () => false).hits.map((h) => h.id),
        ["2"],
      );
      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), false);
    } finally {
      Deno.readTextFile = origReadText;
      index.close();
    }
  });
});

Deno.test("flushFile stat mismatch triggers onFileDirty so syncAccountIfNeeded reconciles", async () => {
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const index = createMessageIndex(dbPath);
    const store = createMessageStore(messagesDir, {
      onWrite: index.storeObserver,
    });
    const path = `${messagesDir}/${ME}/${A}.jsonl`;
    const origLstat = Deno.lstat;
    let spoilAfterStat = false;
    let spoiled = false;
    try {
      store.append(ME, A, [msg(1, "alpha")]);
      await store.flush();
      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), true);
      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), false);

      // Force post-write lstat mismatch so flushFile skips onFileSynced.
      let lstatCalls = 0;
      Deno.lstat = (async (file: string | URL) => {
        const st = await origLstat(file);
        if (spoilAfterStat && file === path && ++lstatCalls === 2) {
          spoiled = true;
          return { ...st, size: 0 };
        }
        return st;
      }) as typeof Deno.lstat;

      store.append(ME, A, [msg(2, "beta")]);
      spoilAfterStat = true;
      await store.flush();
      spoilAfterStat = false;
      assert(spoiled);

      // Concurrent external append only disk has (simulating external edit).
      const raw = createMessageStore(messagesDir);
      raw.append(ME, A, [msg(3, "gamma")]);
      await raw.flush();

      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), true);
      assertEquals(
        index.search(ME, args("gamma"), () => false).hits.map((h) => h.id),
        ["3"],
      );
      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), false);
    } finally {
      Deno.lstat = origLstat;
      index.close();
    }
  });
});

Deno.test("flushFile calls onFileDirty after intervening sync and on write failure", async () => {
  await withEnv(async (_dir, messagesDir, dbPath) => {
    const index = createMessageIndex(dbPath);
    const store = createMessageStore(messagesDir, {
      onWrite: index.storeObserver,
    });
    const path = `${messagesDir}/${ME}/${A}.jsonl`;
    const origLstat = Deno.lstat;
    const origWriteText = Deno.writeTextFile;
    let spoilAfterStat = false;
    let failNextWrite = false;
    try {
      store.append(ME, A, [msg(1, "alpha")]);
      await store.flush();
      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), true);

      // Force post-write lstat mismatch -> f.observerDirty = true.
      let lstatCalls = 0;
      Deno.lstat = (async (file: string | URL) => {
        const st = await origLstat(file);
        if (spoilAfterStat && file === path && ++lstatCalls === 2) {
          return { ...st, size: 0 };
        }
        return st;
      }) as typeof Deno.lstat;

      store.append(ME, A, [msg(2, "beta")]);
      spoilAfterStat = true;
      await store.flush();
      spoilAfterStat = false;

      // Intervening sync clears syncedAccounts while f.observerDirty stays true in memory.
      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), true);
      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), false);

      // Next flush skips onFileSynced (dirty was true) and must notify onFileDirty.
      store.append(ME, A, [msg(3, "gamma")]);
      await store.flush();
      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), true);
      const diskStat = await Deno.stat(path);
      const inspect = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = inspect.prepare(
          "SELECT size FROM indexed_files WHERE my_mid = ? AND chat_mid = ?",
        ).get(ME, A) as { size: number } | undefined;
        assertEquals(row?.size, diskStat.size);
      } finally {
        inspect.close();
      }

      // Write failure after synchronous onAppend must mark observerDirty and notify onFileDirty.
      Deno.writeTextFile =
        ((...argsList: Parameters<typeof Deno.writeTextFile>) => {
          if (failNextWrite && argsList[0] === path) {
            failNextWrite = false;
            return Promise.reject(new Error("simulated disk full"));
          }
          return origWriteText(...argsList);
        }) as typeof Deno.writeTextFile;

      store.append(ME, A, [msg(4, "ghost")]);
      failNextWrite = true;
      await store.flush();
      // Synchronous onAppend wrote "ghost" into index.db before writeTextFile threw;
      // syncAccountIfNeeded must run (onFileDirty set) and reconcile index back to disk.
      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), true);
      assertEquals(
        index.search(ME, args("ghost"), () => false).hits,
        [],
      );
    } finally {
      Deno.lstat = origLstat;
      Deno.writeTextFile = origWriteText;
      index.close();
    }
  });
});

Deno.test("first flush after restart cannot certify orphan search rows", async () => {
  await withEnv(async (_dir, root, dbPath) => {
    const first = createMessageIndex(dbPath);
    const store = createMessageStore(root, { onWrite: first.storeObserver });
    const write = Deno.writeTextFile;
    try {
      store.append(ME, A, [msg(1, "ghost 新北")]);
      Deno.writeTextFile = () => Promise.reject(new Error("disk full"));
      await store.flush();
      assert(first.getMessageRow(ME, A, "1"));
    } finally {
      Deno.writeTextFile = write;
      first.close();
    }
    const index = createMessageIndex(dbPath);
    try {
      const next = createMessageStore(root, { onWrite: index.storeObserver });
      next.append(ME, A, [msg(2, "durable")]);
      await next.flush();
      await index.syncAccountIfNeeded(ME, root);
      assertEquals(index.getMessageRow(ME, A, "1"), null);
      assertEquals(index.search(ME, args("新北"), () => false).hits, []);
      assertEquals(index.getMessageRow(ME, A, "2")?.text, "durable");
    } finally {
      index.close();
    }
  });
});

Deno.test("a flush cannot certify a later append that fails under a database lock", async () => {
  await withEnv(async (_dir, root, dbPath) => {
    const index = createMessageIndex(dbPath, { busyTimeoutMs: 0 });
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    const write = Deno.writeTextFile;
    const path = `${root}/${ME}/${A}.jsonl`;
    try {
      store.append(ME, A, [msg(1, "first")]);
      const lock = new DatabaseSync(dbPath);
      let appended = false;
      Deno.writeTextFile = async (file, data, options) => {
        if (file !== path) return write(file, data, options);
        if (appended) {
          lock.exec("BEGIN IMMEDIATE");
          throw new Error("disk full");
        }
        await write(file, data, options);
        appended = true;
        store.append(ME, A, [msg(2, "ghost")]);
      };
      try {
        await store.flush();
        await store.flush();
      } finally {
        lock.close();
      }
      assert(index.getMessageRow(ME, A, "2"));
    } finally {
      Deno.writeTextFile = write;
      index.close();
    }
    const reopened = createMessageIndex(dbPath);
    try {
      await reopened.syncAccountIfNeeded(ME, root);
      assertEquals(reopened.getMessageRow(ME, A, "2"), null);
      assertEquals(reopened.getMessageRow(ME, A, "1")?.text, "first");
    } finally {
      reopened.close();
    }
  });
});

Deno.test("locked invalidation forces replay despite matching stamps and a pending append", async () => {
  await withEnv(async (_dir, root, dbPath) => {
    const index = createMessageIndex(dbPath, { busyTimeoutMs: 0 });
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    try {
      store.append(ME, A, [msg(1, "original")]);
      await store.flush();
      await index.syncAccount(ME, root);
      // Simulate a speculative write with the previous stamps still present.
      index.storeObserver.onAppend!(ME, A, [msg(2, "ghost")]);
      const lock = new DatabaseSync(dbPath);
      try {
        lock.exec("BEGIN IMMEDIATE");
        index.storeObserver.onFileDirty!(ME, A);
      } finally {
        lock.close();
      }
      store.append(ME, B, [msg(3, "pending")]);
      await index.syncAccountIfNeeded(ME, root);
      assertEquals(index.getMessageRow(ME, A, "2"), null);
      assertEquals(index.getMessageRow(ME, B, "3")?.text, "pending");
      await store.flush();
      assertEquals(await index.syncAccountIfNeeded(ME, root), true);
      assertEquals(await index.syncAccountIfNeeded(ME, root), false);
    } finally {
      await store.flush();
      index.close();
    }
  });
});

Deno.test("missing page rows on reopen and transient lstat failure both require replay", async () => {
  await withEnv(async (_dir, root, dbPath) => {
    const index = createMessageIndex(dbPath);
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    const path = `${root}/${ME}/${A}.jsonl`;
    const lstat = Deno.lstat;
    try {
      store.append(ME, A, [msg(1, "original")]);
      await store.flush();
      index.close();
      const partial = new DatabaseSync(dbPath);
      partial.exec("DELETE FROM history_rows");
      partial.close();
      Deno.lstat = (file) =>
        file === path
          ? Promise.reject(new Deno.errors.PermissionDenied())
          : lstat(file);
      await index.syncAccountIfNeeded(ME, root);
      Deno.lstat = lstat;
      assertEquals(await index.syncAccountIfNeeded(ME, root), true);
      const info = stamp(await lstat(path));
      assertEquals(
        index.storeObserver.readPage!(ME, A, info, { count: 1 })?.[0].text,
        "original",
      );
      assertEquals(await index.syncAccountIfNeeded(ME, root), false);
    } finally {
      Deno.lstat = lstat;
      index.close();
    }
  });
});

Deno.test("compaction preserves an unordered late recall across JSONL and FTS rebuild", async () => {
  await withEnv(async (_dir, root, dbPath) => {
    const index = createMessageIndex(dbPath);
    const store = createMessageStore(root, {
      onWrite: index.storeObserver,
      compactMinLines: 3,
    });
    try {
      store.tombstone(ME, A, "1");
      store.append(ME, A, [msg(1, "archived")]);
      for (let i = 0; i < 5; i++) store.reactions(ME, A, "1", new Map());
      await store.flush();
      const expected = await store.get(ME, A, "1");
      await store.flush();
      const path = `${root}/${ME}/${A}.jsonl`;
      assertEquals(
        (await Deno.readTextFile(path)).trim().split("\n").length,
        2,
      );
      const disk = createMessageStore(root);
      assertEquals(await disk.get(ME, A, "1"), expected);
      assertEquals(await disk.tail(ME, A, 1), null);
      for (const current of [index, createMessageIndex(`${dbPath}.rebuilt`)]) {
        try {
          if (current !== index) await current.syncAccount(ME, root);
          assertEquals(current.listRecalled(ME)[0]?.recalledText, "archived");
          assertEquals(
            current.search(ME, args("archived"), () => false).hits,
            [],
          );
          const info = stamp(await Deno.stat(path));
          assertEquals(
            current.storeObserver.readPage!(ME, A, info, { id: "1" }),
            [expected],
          );
          assertEquals(
            current.storeObserver.readPage!(ME, A, info, { count: 1 }),
            [],
          );
        } finally {
          if (current !== index) current.close();
        }
      }
    } finally {
      index.close();
    }
  });
});

Deno.test("syncAccount prunes orphan messages when new chat fails first write or account dir disappears", async () => {
  await withEnv(async (_dir, messagesDir, dbPath) => {
    // 1. Missing account dir with no existing index.db must not create index.db.
    const emptyIndex = createMessageIndex(dbPath);
    try {
      await emptyIndex.syncAccount(ME, messagesDir);
      const exists = await Deno.stat(dbPath).then(() => true, () => false);
      assertEquals(exists, false);
    } finally {
      emptyIndex.close();
    }

    const index = createMessageIndex(dbPath);
    const store = createMessageStore(messagesDir, {
      onWrite: index.storeObserver,
    });
    const pathB = `${messagesDir}/${ME}/${B}.jsonl`;
    const origWriteText = Deno.writeTextFile;
    const origReadDir = Deno.readDir;
    let failWriteB = false;
    try {
      store.append(ME, A, [msg(1, "alpha")]);
      await store.flush();
      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), true);

      // 2. Brand-new chat B fails first Deno.writeTextFile after synchronous onAppend.
      Deno.writeTextFile =
        ((...argsList: Parameters<typeof Deno.writeTextFile>) => {
          if (failWriteB && argsList[0] === pathB) {
            failWriteB = false;
            return Promise.reject(new Error("simulated disk full"));
          }
          return origWriteText(...argsList);
        }) as typeof Deno.writeTextFile;
      store.append(ME, B, [msg(2, "orphan-b", { to: B })]);
      failWriteB = true;
      await store.flush();
      Deno.writeTextFile = origWriteText;

      assertEquals(await index.syncAccountIfNeeded(ME, messagesDir), true);
      assertEquals(
        index.search(ME, args("orphan-b"), () => false).hits,
        [],
      );

      // 3. Non-NotFound readDir error preserves indexed rows without pruning.
      const denyReadDir = (() => {
        throw new Deno.errors.PermissionDenied("denied");
      }) as typeof Deno.readDir;
      Deno.readDir = denyReadDir;
      try {
        await index.syncAccount(ME, messagesDir);
      } finally {
        Deno.readDir = origReadDir;
      }
      assertEquals(
        index.search(ME, args("alpha"), () => false).hits.map((h) => h.id),
        ["1"],
      );

      // 4. Removing the entire account directory (NotFound) prunes its orphan rows.
      await Deno.remove(`${messagesDir}/${ME}`, { recursive: true });
      await index.syncAccount(ME, messagesDir);
      assertEquals(index.search(ME, args("alpha"), () => false).hits, []);
    } finally {
      Deno.writeTextFile = origWriteText;
      Deno.readDir = origReadDir;
      index.close();
    }
  });
});

Deno.test("deleting a chat retires its SQLite rows before a concurrent append", async () => {
  await withEnv(async (_dir, root, path) => {
    const index = createMessageIndex(path);
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    try {
      store.append(ME, A, [msg(1, "old")]);
      await store.flush();
      const deleting = store.deleteChat(ME, A);
      store.append(ME, A, [msg(2, "newer")]);
      await deleting;
      // Neither the unlink nor the subsequent flush can erase the new row.
      for (const phase of ["after unlink", "after flush"]) {
        if (phase === "after flush") await store.flush();
        assertEquals(index.getMessageRow(ME, A, "1"), null, phase);
        assertEquals(index.getMessageRow(ME, A, "2")?.text, "newer", phase);
        assertEquals(
          index.search(ME, args("newer"), () => false).hits.map((row) =>
            row.id
          ),
          ["2"],
          phase,
        );
      }
    } finally {
      await store.flush();
      index.close();
    }
  });
});

Deno.test("deleting during compaction prevents an old rewrite and stale SQLite notification", async () => {
  await withEnv(async (_dir, root, path) => {
    const index = createMessageIndex(path);
    const archive = `${root}/${ME}/${A}.jsonl`;
    const read = Deno.readTextFile, rename = Deno.rename;
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let rewrites = 0, notifications = 0;
    const store = createMessageStore(root, {
      compactMinLines: 2,
      compactRatio: 2,
      onWrite: {
        ...index.storeObserver,
        onFileCompacted(...args) {
          notifications++;
          index.storeObserver.onFileCompacted?.(...args);
        },
      },
    });
    try {
      await store.tail(ME, A, 5);
      Deno.readTextFile = async (file, opts) => {
        const text = await read(file, opts);
        if (file === archive) {
          entered.resolve();
          await release.promise;
        }
        return text;
      };
      Deno.rename = (from, to) => {
        if (to === archive) rewrites++;
        return rename(from, to);
      };
      store.append(ME, A, [msg(1, "a"), msg(1, "b"), msg(1, "c")]);
      const compacting = store.flush();
      await entered.promise;
      const deleting = store.deleteChat(ME, A);
      store.append(ME, A, [msg(2, "newer")]);
      release.resolve();
      await Promise.all([compacting, deleting]);
      await store.flush();
      assertEquals(rewrites, 0);
      assertEquals(notifications, 0);
      assertEquals(
        (await createMessageStore(root).tail(ME, A, 5))?.map((row) => row.id),
        ["2"],
      );
      assertEquals(index.getMessageRow(ME, A, "2")?.text, "newer");
    } finally {
      release.resolve();
      Deno.readTextFile = read;
      Deno.rename = rename;
      await store.flush();
      index.close();
    }
  });
});

Deno.test("failed recalls cannot consume the visible result limit", async () => {
  await withEnv(async (_dir, root, path) => {
    const index = createMessageIndex(path);
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    const write = Deno.writeTextFile;
    try {
      store.append(
        ME,
        A,
        Array.from({ length: 82 }, (_, i) => msg(i + 1, `fixture-${i + 1}`)),
      );
      store.append(ME, B, [msg(42, "other chat", { to: B })]);
      await store.flush();
      store.tombstone(ME, A, "1");
      store.tombstone(ME, A, "2");
      store.tombstone(ME, B, "42");
      await store.flush();
      await index.syncAccount(ME, root);
      Deno.writeTextFile = (file, data, opts) =>
        file === `${root}/${ME}/${A}.jsonl`
          ? Promise.reject(new Error("disk full"))
          : write(file, data, opts);
      for (let i = 3; i <= 82; i++) store.tombstone(ME, A, String(i));
      await store.flush();
      Deno.writeTextFile = write;
      assertEquals(
        index.listRecalled(ME, { chat: A, limit: 1 }).map((r) => r.id),
        ["2"],
      );
      assertEquals(
        index.listRecalled(ME, { limit: 2 }).map((r) => [r.chat, r.id]),
        [[B, "42"], [A, "2"]],
      );
      assertEquals(
        index.listRecalled(ME, { messageId: "42" }).map((r) => r.chat),
        [B],
      );
      assertEquals(index.listRecalled(ME, { messageId: "82" }), []);
      await store.flush();
      await index.syncAccountIfNeeded(ME, root);
      assertEquals(
        index.listRecalled(ME, { chat: A, limit: 1 }).map((r) => r.id),
        ["82"],
      );
    } finally {
      Deno.writeTextFile = write;
      await store.flush();
      index.close();
    }
  });
});

Deno.test("mixed failed writes cannot surface in FTS or a cold re-fetch while markers await retry", async () => {
  await withEnv(async (_dir, root, path) => {
    const index = createMessageIndex(path);
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    const file = `${root}/${ME}/${A}.jsonl`;
    const write = Deno.writeTextFile;
    try {
      store.append(ME, A, [msg(1, "old"), msg(2, "removed"), msg(3, "kept")]);
      await store.flush();
      await index.syncAccountIfNeeded(ME, root);
      Deno.writeTextFile = (p, text, opts) =>
        p === file
          ? Promise.reject(new Error("disk full"))
          : write(p, text, opts);
      store.tombstone(ME, A, "1");
      store.deleteMessage(ME, A, "2");
      store.append(ME, A, [msg(4, "ghost")]);
      await store.flush();
      Deno.writeTextFile = write;
      assertEquals(store.append(ME, A, [msg(1, "old"), msg(2, "removed")]), []);
      await index.syncAccountIfNeeded(ME, root);
      // The raw SQLite row exists until replay, but is never a search hit.
      assertEquals(index.getMessageRow(ME, A, "4")?.text, "ghost");
      assertEquals(index.search(ME, args("ghost"), () => false).hits, []);
      assertEquals(
        index.search(ME, args("kept"), () => false).hits.map((row) => row.id),
        ["3"],
      );
      await store.flush();
      // The file is now durable but no read has reloaded the cache yet.
      assertEquals(store.append(ME, A, [msg(2, "removed")]), []);
      await index.syncAccountIfNeeded(ME, root);
      assertEquals(index.getMessageRow(ME, A, "2"), null);
      assertEquals(index.getMessageRow(ME, A, "1")?.unsent, 1);
      assertEquals(index.getMessageRow(ME, A, "4"), null);
    } finally {
      Deno.writeTextFile = write;
      await store.flush();
      index.close();
    }
  });
});

function readChatStamps(
  dbPath: string,
  myMid: string,
  chatMid: string,
): { indexed: boolean; history: boolean } {
  const inspect = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const indexed = Boolean(
      inspect.prepare(
        "SELECT 1 FROM indexed_files WHERE my_mid = ? AND chat_mid = ?",
      ).get(myMid, chatMid),
    );
    const history = Boolean(
      inspect.prepare(
        "SELECT 1 FROM history_sources WHERE my_mid = ? AND chat_mid = ?",
      ).get(myMid, chatMid),
    );
    return { indexed, history };
  } finally {
    inspect.close();
  }
}

Deno.test("first-write speculative rollback cannot certify missing search rows across later writes, compaction, or restart", async () => {
  await withEnv(async (_dir, root, dbPath) => {
    const index = createMessageIndex(dbPath, { busyTimeoutMs: 0 });
    const store = createMessageStore(root, {
      onWrite: index.storeObserver,
      compactMinLines: 3,
    });
    const pathA = `${root}/${ME}/${A}.jsonl`;
    try {
      // Seed an unrelated chat so index.db schema exists before A's first write.
      store.append(ME, B, [msg(100, "seed-b", { to: B })]);
      await store.flush();
      assertEquals(await index.syncAccountIfNeeded(ME, root), true);

      // Force a real SQLite transaction rollback during A's first speculative write.
      const fault = new DatabaseSync(dbPath);
      try {
        fault.exec(
          `CREATE TRIGGER test_fail_first_write
           BEFORE INSERT ON messages
           WHEN new.chat_mid = '${A}' AND new.id = '1'
           BEGIN
             SELECT RAISE(ABORT, 'simulated rollback');
           END;`,
        );
        store.append(ME, A, [msg(1, "missed first write")]);
        fault.exec("DROP TRIGGER test_fail_first_write;");
      } finally {
        fault.close();
      }
      assertEquals(index.getMessageRow(ME, A, "1"), null);

      // A later write before flush still updates FTS immediately, without clearing dirty.
      store.append(ME, A, [msg(2, "second before flush")]);
      assertEquals(
        index.search(ME, args("second before flush"), () => false).hits.map(
          (h) => h.id,
        ),
        ["2"],
      );
      await store.flush();

      // Subsequent clean flush and compaction must not certify A while msg(1) is missing.
      store.append(ME, A, [msg(3, "later after flush")]);
      for (let i = 0; i < 6; i++) store.reactions(ME, A, "2", new Map());
      await store.flush();
      assertEquals(
        index.search(ME, args("later after flush"), () => false).hits.map(
          (h) => h.id,
        ),
        ["3"],
      );
      assertEquals(
        (await store.tail(ME, A, 10))?.map((r) => r.id),
        ["1", "2", "3"],
      );
      await store.flush();
      assertEquals(
        (await Deno.readTextFile(pathA)).trim().split("\n").length,
        3,
      );
      assertEquals(readChatStamps(dbPath, ME, A), {
        indexed: false,
        history: false,
      });
      assertEquals(
        index.storeObserver.readPage!(ME, A, stamp(await Deno.stat(pathA)), {
          count: 10,
        }),
        undefined,
      );
    } finally {
      index.close();
    }

    // After restart, a later append + flush still cannot falsely certify A.
    const reopened = createMessageIndex(dbPath, { busyTimeoutMs: 0 });
    const nextStore = createMessageStore(root, {
      onWrite: reopened.storeObserver,
    });
    try {
      nextStore.append(ME, A, [msg(4, "after restart")]);
      assertEquals(
        reopened.search(ME, args("after restart"), () => false).hits.map(
          (h) => h.id,
        ),
        ["4"],
      );
      await nextStore.flush();
      assertEquals(readChatStamps(dbPath, ME, A), {
        indexed: false,
        history: false,
      });
      assertEquals(await reopened.syncAccountIfNeeded(ME, root), true);
      assertEquals(
        reopened.search(ME, args("missed first write"), () => false).hits.map(
          (h) => h.id,
        ),
        ["1"],
      );
      const infoA = stamp(await Deno.stat(pathA));
      assertEquals(
        reopened.storeObserver.readPage!(ME, A, infoA, { count: 10 })?.map(
          (r) => r.id,
        ),
        ["1", "2", "3", "4"],
      );
      assertEquals(await reopened.syncAccountIfNeeded(ME, root), false);
    } finally {
      reopened.close();
    }
  });
});

Deno.test("speculative rollback on existing chat invalidates page cache per chat and blocks direct flush or compaction certification", async () => {
  await withEnv(async (_dir, root, dbPath) => {
    const C = "c" + "c".repeat(31);
    const index = createMessageIndex(dbPath, { busyTimeoutMs: 0 });
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    const pathA = `${root}/${ME}/${A}.jsonl`;
    const pathB = `${root}/${ME}/${B}.jsonl`;
    const pathC = `${root}/${ME}/${C}.jsonl`;
    try {
      store.append(ME, A, [msg(1, "alpha")]);
      store.append(ME, B, [msg(10, "bravo", { to: B })]);
      await store.flush();
      assertEquals(await index.syncAccountIfNeeded(ME, root), true);
      assertEquals(await index.syncAccountIfNeeded(ME, root), false);

      // Warm recentPages cache for both A and B.
      const infoA = stamp(await Deno.stat(pathA));
      const infoB = stamp(await Deno.stat(pathB));
      assertEquals(
        index.storeObserver.readPage!(ME, A, infoA, { count: 5 })?.map(
          (r) => r.id,
        ),
        ["1"],
      );
      assertEquals(
        index.storeObserver.readPage!(ME, B, infoB, { count: 5 })?.map(
          (r) => r.id,
        ),
        ["10"],
      );

      // Roll back onAppend after DELETE FROM indexed_files ran inside the tx.
      const fault = new DatabaseSync(dbPath);
      let threw = false;
      try {
        fault.exec(
          `CREATE TRIGGER test_fail_existing_write
           BEFORE INSERT ON messages
           WHEN new.chat_mid = '${A}' AND new.id = '2'
           BEGIN
             SELECT RAISE(ABORT, 'simulated rollback');
           END;`,
        );
        index.storeObserver.setPending!(`${ME}/${A}`, true);
        try {
          index.storeObserver.onAppend!(ME, A, [msg(2, "rolled back")]);
        } catch {
          threw = true;
        }
        fault.exec("DROP TRIGGER test_fail_existing_write;");
      } finally {
        fault.close();
      }
      assert(threw);

      // Page cache for A is invalidated, while clean sibling chat B stays readable.
      assertEquals(
        index.storeObserver.readPage!(ME, A, infoA, { count: 5 }),
        undefined,
      );
      assertEquals(
        index.storeObserver.readPage!(ME, B, infoB, { count: 5 })?.map(
          (r) => r.id,
        ),
        ["10"],
      );

      // Direct compaction before any onFileDirty must refuse and strip A's stamps.
      index.storeObserver.onFileCompacted!(ME, A, infoA, {
        size: infoA.size + 1,
        mtimeMs: infoA.mtimeMs + 1,
        ino: infoA.ino + 1,
      });
      assertEquals(readChatStamps(dbPath, ME, A), {
        indexed: false,
        history: false,
      });
      assertEquals(readChatStamps(dbPath, ME, B), {
        indexed: true,
        history: true,
      });
      index.storeObserver.setPending!(`${ME}/${A}`, false);

      // First-write DB lock failure followed by direct onFileSynced must not certify C.
      const lock = new DatabaseSync(dbPath);
      let locked = false;
      try {
        lock.exec("BEGIN IMMEDIATE");
        index.storeObserver.setPending!(`${ME}/${C}`, true);
        try {
          index.storeObserver.onAppend!(ME, C, [
            msg(1, "locked first c", { to: C }),
          ]);
        } catch {
          locked = true;
        }
      } finally {
        lock.close();
      }
      assert(locked);

      const lineC = JSON.stringify({
        chatMid: C,
        ...msg(1, "locked first c", { to: C }),
      }) + "\n";
      await Deno.writeTextFile(pathC, lineC, { mode: 0o600 });
      const infoC = stamp(await Deno.stat(pathC));
      index.storeObserver.onFileSynced!(ME, C, 0, infoC, {
        before: null,
        lines: [lineC],
        hasPending: false,
      });
      index.storeObserver.setPending!(`${ME}/${C}`, false);
      assertEquals(readChatStamps(dbPath, ME, C), {
        indexed: false,
        history: false,
      });
      assertEquals(index.getMessageRow(ME, C, "1"), null);
    } finally {
      await store.flush().catch(() => {});
      index.close();
    }

    // After restart with empty messages rows for C, a later append + flush
    // still cannot certify C because baseline 0 !== existing file size.
    const reopened = createMessageIndex(dbPath, { busyTimeoutMs: 0 });
    const nextStore = createMessageStore(root, {
      onWrite: reopened.storeObserver,
    });
    try {
      nextStore.append(ME, C, [msg(2, "after restart empty", { to: C })]);
      await nextStore.flush();
      assertEquals(readChatStamps(dbPath, ME, C), {
        indexed: false,
        history: false,
      });
      assertEquals(await reopened.syncAccountIfNeeded(ME, root), true);
      assertEquals(
        reopened.search(ME, args("locked first c"), () => false).hits.map(
          (h) => h.id,
        ),
        ["1"],
      );
      assertEquals(
        reopened.search(ME, args("after restart empty"), () => false).hits.map(
          (h) => h.id,
        ),
        ["2"],
      );
      assertEquals(await reopened.syncAccountIfNeeded(ME, root), false);
    } finally {
      await nextStore.flush().catch(() => {});
      reopened.close();
    }
  });
});

Deno.test("overlapping flush cannot certify pages or search when concurrent speculative append fails under DB lock", async () => {
  await withEnv(async (_dir, root, dbPath) => {
    const index = createMessageIndex(dbPath, { busyTimeoutMs: 0 });
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    const pathA = `${root}/${ME}/${A}.jsonl`;
    const origWriteText = Deno.writeTextFile;
    let injected = false;
    try {
      store.append(ME, A, [msg(1, "base")]);
      await store.flush();
      assertEquals(await index.syncAccountIfNeeded(ME, root), true);

      store.append(ME, A, [msg(2, "in-flight")]);
      Deno.writeTextFile = async (file, data, options) => {
        await origWriteText(file, data, options);
        if (file === pathA && !injected) {
          injected = true;
          // Lock SQLite mid-flush so the overlapping append's observer fails
          // while flushFile #1 still holds dirty=false.
          const lock = new DatabaseSync(dbPath);
          try {
            lock.exec("BEGIN IMMEDIATE");
            store.append(ME, A, [msg(3, "locked overlap")]);
          } finally {
            lock.close();
          }
        }
      };

      await store.flush();
      assert(injected);
      assertEquals(readChatStamps(dbPath, ME, A), {
        indexed: false,
        history: false,
      });
      assertEquals(index.getMessageRow(ME, A, "3"), null);

      // Flush msg(3), then append and flush msg(4) cleanly.
      await store.flush();
      store.append(ME, A, [msg(4, "after overlap")]);
      assertEquals(
        index.search(ME, args("after overlap"), () => false).hits.map(
          (h) => h.id,
        ),
        ["4"],
      );
      await store.flush();
      assertEquals(readChatStamps(dbPath, ME, A), {
        indexed: false,
        history: false,
      });

      assertEquals(await index.syncAccountIfNeeded(ME, root), true);
      assertEquals(
        index.search(ME, args("locked overlap"), () => false).hits.map(
          (h) => h.id,
        ),
        ["3"],
      );
      const infoA = stamp(await Deno.stat(pathA));
      assertEquals(
        index.storeObserver.readPage!(ME, A, infoA, { count: 10 })?.map(
          (r) => r.id,
        ),
        ["1", "2", "3", "4"],
      );
      assertEquals(await index.syncAccountIfNeeded(ME, root), false);
    } finally {
      Deno.writeTextFile = origWriteText;
      await store.flush().catch(() => {});
      index.close();
    }
  });
});

Deno.test("failed recall observer recovers recalled text and failed delete flush never corrupts cached history", async () => {
  await withEnv(async (_dir, root, dbPath) => {
    const index = createMessageIndex(dbPath, { busyTimeoutMs: 0 });
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    const pathB = `${root}/${ME}/${B}.jsonl`;
    const origWriteText = Deno.writeTextFile;
    try {
      // Part A: failed onTombstone under DB lock followed by flush and later write.
      store.append(ME, A, [msg(1, "secret to recall")]);
      store.append(ME, B, [
        msg(10, "keep-history", { to: B }),
        msg(11, "stay-history", { to: B }),
      ]);
      await store.flush();
      assertEquals(await index.syncAccountIfNeeded(ME, root), true);

      const lockA = new DatabaseSync(dbPath);
      try {
        lockA.exec("BEGIN IMMEDIATE");
        store.tombstone(ME, A, "1");
      } finally {
        lockA.close();
      }
      await store.flush();

      store.append(ME, A, [msg(2, "after recall")]);
      await store.flush();
      assertEquals(readChatStamps(dbPath, ME, A), {
        indexed: false,
        history: false,
      });
      assertEquals(await index.syncAccountIfNeeded(ME, root), true);
      assertEquals(
        index.search(ME, args("secret to recall"), () => false).hits,
        [],
      );
      assertEquals(
        index.listRecalled(ME, { chat: A })[0]?.recalledText,
        "secret to recall",
      );
      assertEquals(
        index.search(ME, args("after recall"), () => false).hits.map(
          (h) => h.id,
        ),
        ["2"],
      );

      // Part B: deleteMessage succeeds in FTS, JSONL flush fails under DB lock, then restart.
      store.deleteMessage(ME, B, "10");
      assertEquals(
        index.search(ME, args("keep-history"), () => false).hits,
        [],
      );
      const lockB = new DatabaseSync(dbPath);
      Deno.writeTextFile = (file, data, options) => {
        if (file === pathB) {
          return Promise.reject(new Error("simulated disk full"));
        }
        return origWriteText(file, data, options);
      };
      try {
        lockB.exec("BEGIN IMMEDIATE");
        await store.flush();
      } finally {
        lockB.close();
        Deno.writeTextFile = origWriteText;
      }
    } finally {
      Deno.writeTextFile = origWriteText;
      index.close();
    }

    const reopened = createMessageIndex(dbPath);
    try {
      // Open index.db before syncAccount to simulate a live page read after restart.
      assertEquals(reopened.getMessageRow(ME, B, "10"), null);
      const infoB = stamp(await Deno.stat(pathB));
      assertEquals(
        reopened.storeObserver.readPage!(ME, B, infoB, { count: 10 })?.map(
          (r) => r.id,
        ),
        ["10", "11"],
      );
      assertEquals(await reopened.syncAccountIfNeeded(ME, root), true);
      assertEquals(
        reopened.search(ME, args("keep-history"), () => false).hits.map(
          (h) => h.id,
        ),
        ["10"],
      );
      assertEquals(
        reopened.storeObserver.readPage!(ME, B, infoB, { count: 10 })?.map(
          (r) => r.id,
        ),
        ["10", "11"],
      );
    } finally {
      reopened.close();
    }
  });
});

Deno.test("a clean chat deletion keeps the account synced, while failed unlink needs repair", async () => {
  await withEnv(async (_dir, root, path) => {
    const index = createMessageIndex(path);
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    const remove = Deno.remove;
    try {
      store.append(ME, A, [msg(1, "before")]);
      await store.flush();
      await index.syncAccount(ME, root);
      await store.deleteChat(ME, A);
      assertEquals(index.getMessageRow(ME, A, "1"), null);
      assertEquals(await index.syncAccountIfNeeded(ME, root), false);

      store.append(ME, A, [msg(2, "again")]);
      await store.flush();
      const deleting = store.deleteChat(ME, A);
      store.append(ME, A, [msg(3, "new")]);
      await deleting;
      await store.flush();
      assertEquals(await index.syncAccountIfNeeded(ME, root), false);
      assertEquals(index.getMessageRow(ME, A, "2"), null);
      assertEquals(index.getMessageRow(ME, A, "3")?.text, "new");

      Deno.remove = (file, opts) =>
        file === `${root}/${ME}/${A}.jsonl`
          ? Promise.reject(new Deno.errors.PermissionDenied())
          : remove(file, opts);
      await store.deleteChat(ME, A);
      assert(await index.syncAccountIfNeeded(ME, root));
      assertEquals(await index.syncAccountIfNeeded(ME, root), false);
    } finally {
      Deno.remove = remove;
      await store.flush();
      index.close();
    }
  });
});

Deno.test("per-chat dirty invalidation reconciles dirty chat without re-reading clean or pending sibling chats", async () => {
  await withEnv(async (_dir, root, dbPath) => {
    const ME2 = "u" + "0".repeat(31) + "2";
    const C = "c" + "c".repeat(31);
    const index = createMessageIndex(dbPath, { busyTimeoutMs: 0 });
    const store = createMessageStore(root, { onWrite: index.storeObserver });
    const pathA = `${root}/${ME}/${A}.jsonl`;
    const pathB = `${root}/${ME}/${B}.jsonl`;
    const pathC = `${root}/${ME}/${C}.jsonl`;
    const origReadText = Deno.readTextFile;
    let readsA = 0;
    let readsB = 0;
    let readsC = 0;
    try {
      store.append(ME, A, [msg(1, "chat-a")]);
      store.append(ME, B, [msg(2, "chat-b", { to: B })]);
      store.append(ME2, A, [msg(3, "other-account")]);
      await store.flush();
      assertEquals(await index.syncAccountIfNeeded(ME, root), true);
      assertEquals(await index.syncAccountIfNeeded(ME, root), false);
      assertEquals(await index.syncAccountIfNeeded(ME2, root), true);
      assertEquals(await index.syncAccountIfNeeded(ME2, root), false);

      // Fail speculative write only on ME/A; ME2 must remain synced.
      const lock = new DatabaseSync(dbPath);
      try {
        lock.exec("BEGIN IMMEDIATE");
        store.append(ME, A, [msg(4, "missed-a")]);
      } finally {
        lock.close();
      }
      await store.flush();
      assertEquals(await index.syncAccountIfNeeded(ME2, root), false);

      // Keep ME/C pending while reconciling ME/A.
      store.append(ME, C, [msg(5, "pending-c", { to: C })]);

      Deno.readTextFile = ((
        file: string | URL,
        options?: Deno.ReadFileOptions,
      ) => {
        if (file === pathA) readsA++;
        if (file === pathB) readsB++;
        if (file === pathC) readsC++;
        return origReadText(file, options);
      }) as typeof Deno.readTextFile;

      assertEquals(await index.syncAccountIfNeeded(ME, root), true);
      assertEquals(readsA, 1);
      assertEquals(readsB, 0);
      assertEquals(readsC, 0);
      assertEquals(
        index.search(ME, args("missed-a"), () => false).hits.map((h) => h.id),
        ["4"],
      );
      assertEquals(index.getMessageRow(ME, C, "5")?.text, "pending-c");

      // After C flushes cleanly, sync completes without re-reading B or C.
      await store.flush();
      assertEquals(await index.syncAccountIfNeeded(ME, root), true);
      assertEquals(readsA, 1);
      assertEquals(readsB, 0);
      assertEquals(readsC, 0);
      assertEquals(await index.syncAccountIfNeeded(ME, root), false);
    } finally {
      Deno.readTextFile = origReadText;
      await store.flush().catch(() => {});
      index.close();
    }
  });
});
