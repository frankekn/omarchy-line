/**
 * The persistent message store: JSONL lines per chat under the account's own
 * directory, last-write-wins merge, overlay tombstones, page-back anchoring.
 *
 *   deno test -A store_test.ts
 *
 * Everything runs against real temp directories -- the disk format is the
 * contract, so faking it would test nothing.
 */
import { assert, assertEquals } from "@std/assert";
import { Buffer } from "node:buffer";
import { reactionsFromRaw } from "./modules/protocol.ts";
import {
  createMessageStore,
  type MessageStoreObserver,
} from "./modules/store.ts";

const ME = "u" + "0".repeat(31) + "1";
const CHAT = "c" + "1".repeat(31);

function msg(id: number | string, text: string): Record<string, unknown> {
  return {
    id: String(id),
    from: "u" + "f".repeat(31),
    to: CHAT,
    createdTime: 1700000000000 + Number(id),
    deliveredTime: 1700000000000 + Number(id),
    contentType: "NONE",
    text,
  };
}

async function withStore(
  fn: (store: ReturnType<typeof createMessageStore>, dir: string) => Promise<
    void
  >,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "enil-store-" });
  try {
    await fn(createMessageStore(`${dir}/messages`), dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("append then tail reads back oldest-first", async () => {
  await withStore(async (store) => {
    store.append(ME, CHAT, [msg(3, "c"), msg(1, "a"), msg(2, "b")]);
    await store.flush();
    const tail = await store.tail(ME, CHAT, 10);
    assertEquals(tail?.map((m) => m.text), ["a", "b", "c"]);
  });
});

Deno.test("tail survives a cold reload from disk", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-store-" });
  try {
    const first = createMessageStore(`${dir}/messages`);
    first.append(ME, CHAT, [msg(1, "a"), msg(2, "b")]);
    await first.flush();
    // A second instance at the same root is a daemon restart.
    const second = createMessageStore(`${dir}/messages`);
    const tail = await second.tail(ME, CHAT, 10);
    assertEquals(tail?.map((m) => m.text), ["a", "b"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("re-appending an unchanged page keeps the records and the file", async () => {
  await withStore(async (store, dir) => {
    store.append(ME, CHAT, [msg(1, "a"), msg(2, "b")]);
    await store.flush();
    const before = await store.tail(ME, CHAT, 10);
    const path = `${dir}/messages/${ME}/${CHAT}.jsonl`;
    const size = (await Deno.stat(path)).size;
    // What a head-page revalidation does on every open.
    store.append(ME, CHAT, [msg(1, "a"), msg(2, "b")]);
    await store.flush();
    const after = await store.tail(ME, CHAT, 10);
    assertEquals((await Deno.stat(path)).size, size);
    assert(before && after && before[0] === after[0] && before[1] === after[1]);
    // A changed copy still lands.
    store.append(ME, CHAT, [msg(2, "b2")]);
    await store.flush();
    assertEquals((await store.tail(ME, CHAT, 10))?.map((m) => m.text), [
      "a",
      "b2",
    ]);
  });
});

Deno.test("a record reloaded from disk still matches LINE's copy of it", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-store-" });
  try {
    // The wire shapes a sealed message really has: Buffer chunks, bigint time.
    const wire = () => ({
      ...msg(1, ""),
      deliveredTime: 1700000000001n,
      chunks: [Buffer.from([1, 2, 3]), Buffer.from([4])],
    });
    const first = createMessageStore(`${dir}/messages`);
    first.append(ME, CHAT, [wire()]);
    await first.flush();
    const path = `${dir}/messages/${ME}/${CHAT}.jsonl`;
    const size = (await Deno.stat(path)).size;
    // A restart: the record now comes back through reviveJson.
    const second = createMessageStore(`${dir}/messages`);
    const before = await second.tail(ME, CHAT, 10);
    second.append(ME, CHAT, [wire()]);
    await second.flush();
    assertEquals((await Deno.stat(path)).size, size);
    assert(before && before[0] === (await second.tail(ME, CHAT, 10))?.[0]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an edit line replaces the message in place", async () => {
  await withStore(async (store) => {
    store.append(ME, CHAT, [msg(1, "a"), msg(2, "b"), msg(3, "c")]);
    store.append(ME, CHAT, [{ ...msg(2, "b-edited"), updatedTime: 9 }]);
    await store.flush();
    const tail = await store.tail(ME, CHAT, 10);
    assertEquals(tail?.map((m) => m.text), ["a", "b-edited", "c"]);
    assertEquals(tail?.length, 3);
  });
});

Deno.test("a tombstone keeps the row but marks it unsent", async () => {
  await withStore(async (store) => {
    store.append(ME, CHAT, [msg(1, "a"), msg(2, "b")]);
    store.tombstone(ME, CHAT, "2");
    await store.flush();
    const tail = await store.tail(ME, CHAT, 10);
    assertEquals(tail?.length, 2);
    const gone = tail?.[1] ?? {};
    assertEquals(
      (gone.contentMetadata as Record<string, unknown>).UNSENT,
      "true",
    );
    // Position and sender survive -- the bubble becomes 已收回訊息 in place.
    assertEquals(gone.from, "u" + "f".repeat(31));
  });
});

Deno.test("a reaction overlay lands on the stored message", async () => {
  await withStore(async (store) => {
    store.append(ME, CHAT, [msg(1, "a")]);
    store.reactions(ME, CHAT, "1", new Map([["u-peer", "NICE"]]));
    await store.flush();
    const tail = await store.tail(ME, CHAT, 10);
    const reactions = tail?.[0]?.reactions as Record<string, unknown>[];
    assertEquals(reactions[0].fromUserMid, "u-peer");
    assertEquals(
      (reactions[0].reactionType as Record<string, unknown>)
        .predefinedReactionType,
      "NICE",
    );
  });
});

Deno.test("LINE emoji reactions survive the archive and its compaction", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-store-" });
  const open = () =>
    createMessageStore(`${dir}/messages`, {
      compactMinLines: 2,
      compactRatio: 2,
    });
  try {
    const byUser = new Map([
      ["u-peer", "sticon:670e0cce840a8236ddd4ee4c:001"],
      ["u-other", "NICE"],
    ]);
    const store = open();
    store.append(ME, CHAT, [msg(1, "a")]);
    await store.flush();
    await store.tail(ME, CHAT, 10);
    for (let i = 0; i < 9; i++) store.reactions(ME, CHAT, "1", byUser);
    await store.flush();
    assertEquals(await diskLines(dir), 1);
    const tail = await open().tail(ME, CHAT, 10);
    assertEquals(reactionsFromRaw(tail?.[0]?.reactions), byUser);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("pageBefore anchors and never crosses the anchor", async () => {
  await withStore(async (store) => {
    store.append(ME, CHAT, [1, 2, 3, 4, 5].map((i) => msg(i, `m${i}`)));
    await store.flush();
    const page = await store.pageBefore(ME, CHAT, "4", 2);
    assertEquals(page?.map((m) => m.text), ["m2", "m3"]);
    // The anchor edge: fewer than requested is honest, the next call falls
    // off the store and goes to the network.
    assertEquals(
      (await store.pageBefore(ME, CHAT, "2", 5))?.map((m) => m.text),
      ["m1"],
    );
    // An anchor the store does not hold means "not my page" -- caller fetches.
    assertEquals(await store.pageBefore(ME, CHAT, "999", 5), null);
  });
});

Deno.test("a torn tail line loses only itself", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-store-" });
  try {
    const root = `${dir}/messages`;
    await Deno.mkdir(`${root}/${ME}`, { recursive: true });
    await Deno.writeTextFile(
      `${root}/${ME}/${CHAT}.jsonl`,
      JSON.stringify({ chatMid: CHAT, ...msg(1, "a") }) + "\n" +
        '{"chatMid":"' + CHAT + '","id":"2","text":"trun' + "\n" +
        JSON.stringify({ chatMid: CHAT, ...msg(3, "c") }) + "\n",
    );
    const store = createMessageStore(root);
    const tail = await store.tail(ME, CHAT, 10);
    assertEquals(tail?.map((m) => m.text), ["a", "c"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("large cold replay spans UTF-8 boundaries, overlays and a final line without LF", async () => {
  await withStore(async (store, dir) => {
    const path = `${dir}/messages/${ME}/${CHAT}.jsonl`;
    await Deno.mkdir(`${dir}/messages/${ME}`, { recursive: true });
    // Split a four-byte code point after its first byte and span several reads.
    const prefix = '{"id":"1","text":"';
    const text = "a".repeat(64 * 1024 - prefix.length - 1) +
      "𠮷中文".repeat(16_000);
    await Deno.writeTextFile(
      path,
      [
        prefix + text + '"}',
        "  ",
        JSON.stringify(msg(2, "old")),
        '{"id":"3","text":"torn',
        JSON.stringify(msg(4, "recalled")),
        JSON.stringify({ id: "4", _unsent: true }),
        JSON.stringify(msg(4, "late")),
        JSON.stringify(msg(2, "edited")),
        JSON.stringify({ id: "2", _reactions: [{ fromUserMid: "peer" }] }),
        JSON.stringify({ id: "3", _deleted: true }),
        JSON.stringify(msg(3, "deleted")),
        JSON.stringify(msg(5, "末筆")),
      ].join("\r\n"),
    );
    const read = Deno.readTextFile;
    let wholeReads = 0;
    Deno.readTextFile = (name, options) => {
      if (name === path) wholeReads++;
      return read(name, options);
    };
    try {
      const tail = await store.tail(ME, CHAT, 10);
      assertEquals(tail?.map((m) => m.id), ["1", "2", "4", "5"]);
      assertEquals(tail?.[0].text, text);
      assertEquals(tail?.[1].text, "edited");
      assertEquals(tail?.[1].reactions, [{ fromUserMid: "peer" }]);
      assertEquals(tail?.[2].contentMetadata, { UNSENT: "true" });
      assertEquals(tail?.[3].text, "末筆");
      assertEquals((await store.pageBefore(ME, CHAT, "3", 1))?.[0].id, "2");
      store.append(ME, CHAT, [msg(6, "next")]);
      await store.flush();
      const reopened = createMessageStore(`${dir}/messages`);
      assertEquals((await reopened.tail(ME, CHAT, 2))?.map((m) => m.id), [
        "5",
        "6",
      ]);
      assertEquals((await store.deleteChat(ME, CHAT)).ids.sort(), [
        "1",
        "2",
        "3",
        "4",
        "5",
        "6",
      ]);
      assertEquals(wholeReads, 0);
    } finally {
      Deno.readTextFile = read;
    }
  });
});

Deno.test("a cold append after eviction isolates a recall from a torn last line", async () => {
  await withStore(async (seed, dir) => {
    const root = `${dir}/messages`;
    seed.append(ME, CHAT, [msg(1, "x".repeat(70_000))]);
    await seed.flush();
    await Deno.writeTextFile(
      `${root}/${ME}/${CHAT}.jsonl`,
      '{"id":"2","text":"torn',
      { append: true },
    );
    const store = createMessageStore(root, { maxIndexBytes: 1 });
    assertEquals((await store.tail(ME, CHAT, 1))?.[0].id, "1");
    store.tombstone(ME, CHAT, "1");
    await store.flush();
    const rows = await createMessageStore(root).tail(ME, CHAT, 2);
    assertEquals(rows?.length, 1);
    assertEquals(rows?.[0].contentMetadata, { UNSENT: "true" });
  });
});

Deno.test("a failed tail probe still separates the first append from an unterminated line", async () => {
  await withStore(async (store, dir) => {
    const root = `${dir}/messages`;
    const path = `${root}/${ME}/${CHAT}.jsonl`;
    await Deno.mkdir(`${root}/${ME}`, { recursive: true });
    await Deno.writeTextFile(path, JSON.stringify(msg(1, "first")));
    const open = Deno.open;
    try {
      Deno.open = (name, options) => {
        if (name === path && options?.read) {
          throw new Deno.errors.PermissionDenied();
        }
        return open(name, options);
      };
      store.append(ME, CHAT, [msg(2, "second")]);
      await store.flush();
    } finally {
      Deno.open = open;
    }
    const rows = await createMessageStore(root).tail(ME, CHAT, 2);
    assertEquals(rows?.map((row) => row.id), ["1", "2"]);
  });
});

Deno.test("an oversized chat does not evict unrelated hot rows", async () => {
  await withStore(async (seed, dir) => {
    seed.append(ME, "small", [msg(1, "kept")]);
    seed.append(ME, "large", [msg(2, "x".repeat(5000))]);
    await seed.flush();
    const store = createMessageStore(`${dir}/messages`, {
      maxIndexBytes: 2048,
    });
    const small = await store.get(ME, "small", "1");
    assert(small);
    assert(await store.get(ME, "large", "2"));
    assert((await store.get(ME, "small", "1")) === small);
  });
});

Deno.test("cold rows revive numeric binary keys including escaped digits", async () => {
  await withStore(async (store, dir) => {
    const root = `${dir}/messages/${ME}`;
    await Deno.mkdir(root, { recursive: true });
    await Deno.writeTextFile(
      `${root}/${CHAT}.jsonl`,
      [
        '{"id":"1","payload":{"0" : 7,"1":8}}',
        '{"id":"2","payload":{"\\u0030":9}}',
        '{"id":"3","text":"一般文字"}',
      ].join("\n"),
    );
    assertEquals(
      (await store.get(ME, CHAT, "1"))?.payload,
      new Uint8Array([7, 8]),
    );
    assertEquals(
      (await store.get(ME, CHAT, "2"))?.payload,
      new Uint8Array([9]),
    );
    assertEquals((await store.get(ME, CHAT, "3"))?.text, "一般文字");
  });
});

Deno.test("index budget evicts by UTF-8 size and recency across chats", async () => {
  await withStore(async (seed, dir) => {
    // Two serialized rows fit, three would fit only if counted as JS characters.
    for (const chat of ["a", "b", "c"]) {
      seed.append(ME, chat, [{ id: "1", text: "界".repeat(500) }]);
    }
    await seed.flush();
    const store = createMessageStore(`${dir}/messages`, {
      maxIndexBytes: 3800,
    });
    const a = await store.get(ME, "a", "1");
    const b = await store.get(ME, "b", "1");
    assert(a && b);
    assert((await store.get(ME, "a", "1")) === a);
    assert(await store.get(ME, "c", "1"));
    assert((await store.get(ME, "a", "1")) === a);
    const reloaded = await store.get(ME, "b", "1");
    assert(reloaded !== b);
    assertEquals(reloaded, b);
  });
});

Deno.test("the budget charges merged live rows and protects pending oversized writes", async () => {
  await withStore(async (seed, dir) => {
    seed.append(ME, CHAT, [sealedMsg(1), msg(2, "anchor")]);
    await seed.flush();
    const root = `${dir}/messages`;
    const store = createMessageStore(root, { maxIndexBytes: 2048 });
    const anchor = await store.get(ME, CHAT, "2");
    assert(anchor);
    for (let i = 0; i < 20; i++) {
      store.plain(ME, CHAT, sealedMsg(1), { text: `version ${i}` });
    }
    await store.flush();
    assert((await store.get(ME, CHAT, "2")) === anchor);
    const fields = { text: "密".repeat(1024) };
    store.plain(ME, CHAT, sealedMsg(1), fields);
    await store.tail(ME, "another", 1);
    assert((await store.get(ME, CHAT, "2")) === anchor);
    assertEquals(
      (await store.pageBefore(ME, CHAT, "2", 1))?.[0]._plain,
      fields,
    );
    await store.flush();
    const reloaded = await store.get(ME, CHAT, "2");
    assert(reloaded !== anchor);
    assertEquals(reloaded, anchor);
    assertEquals((await store.get(ME, CHAT, "1"))?._plain, fields);
    assert((await store.get(ME, CHAT, "2")) !== reloaded);
  });
});

Deno.test("budget pressure cannot detach a chat during an in-flight append", async () => {
  await withStore(async (seed, dir) => {
    const root = `${dir}/messages`;
    seed.append(ME, CHAT, [msg(1, "original")]);
    await seed.flush();
    const store = createMessageStore(root, { maxIndexBytes: 1 });
    store.append(ME, CHAT, [msg(1, "edited")]);
    const held = await store.get(ME, CHAT, "1");
    assertEquals(held?.text, "edited");
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const write = Deno.writeTextFile;
    Deno.writeTextFile = async (path, data, options) => {
      if (path === `${root}/${ME}/${CHAT}.jsonl`) {
        entered.resolve();
        await resume.promise;
      }
      await write(path, data, options);
    };
    const flushing = store.flush();
    try {
      await entered.promise;
      await store.tail(ME, "other", 1);
      assert((await store.get(ME, CHAT, "1")) === held);
      store.tombstone(ME, CHAT, "1");
    } finally {
      resume.resolve();
      Deno.writeTextFile = write;
      await flushing;
      await store.flush();
    }
    const reopened = await createMessageStore(root).get(ME, CHAT, "1");
    assertEquals(reopened?.text, "edited");
    assertEquals(reopened?.contentMetadata, { UNSENT: "true" });
  });
});

Deno.test("a capped cold index does not trigger a rewrite of live history", async () => {
  await withStore(async (seed, dir) => {
    seed.append(
      ME,
      CHAT,
      Array.from({ length: 16_001 }, (_, i) => ({ id: String(i + 1) })),
    );
    await seed.flush();
    const root = `${dir}/messages`;
    const path = `${root}/${ME}/${CHAT}.jsonl`;
    const before = await Deno.stat(path);
    const store = createMessageStore(root, { maxIndexBytes: 1 });
    assertEquals((await store.tail(ME, CHAT, 1))?.[0].id, "16001");
    await store.flush();
    assertEquals((await Deno.stat(path)).ino, before.ino);
  });
});

Deno.test("replayed copies of dropped messages cannot hide a bloated archive", async () => {
  await withStore(async (seed, dir) => {
    const rows = Array.from(
      { length: 8001 },
      (_, i) => ({ id: String(i + 1) }),
    );
    seed.append(ME, CHAT, rows);
    seed.append(ME, CHAT, Array(10000).fill(rows[0]));
    await seed.flush();
    const store = createMessageStore(`${dir}/messages`);
    assertEquals((await store.tail(ME, CHAT, 1))?.[0].id, "8001");
    await store.flush();
    assertEquals(await diskLines(dir), 8001);
  });
});

Deno.test("dropping old rows refunds bytes and compaction preserves the entire archive", async () => {
  await withStore(async (seed, dir) => {
    seed.append(ME, CHAT, [{ id: "1", text: "x".repeat(512 * 1024) }]);
    seed.append(
      ME,
      CHAT,
      Array.from({ length: 8000 }, (_, i) => ({ id: String(i + 2) })),
    );
    seed.append(ME, CHAT, [{ id: "8001", text: "edit" }]);
    await seed.flush();
    const store = createMessageStore(`${dir}/messages`, {
      // Room for 8,000 small records, but not the older half-MiB message.
      maxIndexBytes: 1400 * 1024,
      compactRatio: 1,
    });
    const latest = await store.get(ME, CHAT, "8001");
    assertEquals(latest?.text, "edit");
    await store.flush();
    assert((await store.get(ME, CHAT, "8001")) === latest);
    assertEquals(await store.get(ME, CHAT, "1"), null);
    assertEquals(await store.pageBefore(ME, CHAT, "2", 1), []);
    assertEquals(
      (await store.pageBefore(ME, CHAT, "8001", 2))?.map((m) => m.id),
      ["7999", "8000"],
    );
    assertEquals(await diskLines(dir), 8001);
    assertEquals((await store.deleteChat(ME, CHAT)).ids.length, 8001);
  });
});

Deno.test("stores for different accounts never share a file", async () => {
  await withStore(async (store, dir) => {
    const other = "u" + "9".repeat(31) + "9";
    store.append(ME, CHAT, [msg(1, "mine")]);
    store.append(other, CHAT, [msg(9, "theirs")]);
    await store.flush();
    assertEquals(
      (await store.tail(ME, CHAT, 10))?.map((m) => m.text),
      ["mine"],
    );
    assertEquals(
      (await store.tail(other, CHAT, 10))?.map((m) => m.text),
      ["theirs"],
    );
    const dirs = [];
    for await (const e of Deno.readDir(`${dir}/messages`)) dirs.push(e.name);
    assertEquals(dirs.sort(), [ME, other].sort());
  });
});

Deno.test("empty and absent chats answer null, never throw", async () => {
  await withStore(async (store) => {
    assertEquals(await store.tail(ME, "c-never", 5), null);
    assertEquals(await store.pageBefore(ME, "c-never", "1", 5), null);
    assertEquals(await store.tail("", CHAT, 5), null);
  });
});

Deno.test("bigint wire fields survive the round trip", async () => {
  await withStore(async (store) => {
    store.append(ME, CHAT, [
      { ...msg(1, "big"), id: 123n, deliveredTime: 456n },
    ]);
    await store.flush();
    const tail = await store.tail(ME, CHAT, 5);
    assertEquals(String(tail?.[0]?.id), "123");
    assertEquals(String(tail?.[0]?.deliveredTime), "456");
  });
});

async function diskLines(dir: string): Promise<number> {
  const text = await Deno.readTextFile(`${dir}/messages/${ME}/${CHAT}.jsonl`);
  return text.split("\n").filter((l) => l.trim()).length;
}

Deno.test("dead overlay lines get folded back into the file", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-store-" });
  try {
    const store = createMessageStore(`${dir}/messages`, {
      compactMinLines: 4,
      compactRatio: 2,
    });
    store.append(ME, CHAT, [msg(1, "a"), msg(2, "b"), msg(3, "c")]);
    await store.flush();
    // Compaction only rewrites files someone reads -- load the index first.
    assertEquals((await store.tail(ME, CHAT, 10))?.length, 3);
    // Ten reaction overlays on one message: 10 dead lines over 3 live rows.
    for (let i = 0; i < 10; i++) {
      store.reactions(ME, CHAT, "1", new Map([[`u-p${i}`, "NICE"]]));
    }
    await store.flush();
    // The rewrite runs on the writing chain, so flush() has already seen it.
    assertEquals(await diskLines(dir), 3);
    const tail = await store.tail(ME, CHAT, 10);
    assertEquals(tail?.map((m) => m.text), ["a", "b", "c"]);
    // The latest overlay is the one that survived the fold.
    const reactions = tail?.[0]?.reactions as Record<string, unknown>[];
    assertEquals(reactions[0].fromUserMid, "u-p9");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a compacted file reloads to the same index", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-store-" });
  try {
    const first = createMessageStore(`${dir}/messages`, {
      compactMinLines: 2,
      compactRatio: 2,
    });
    first.append(ME, CHAT, [msg(1, "a"), msg(2, "b")]);
    first.tombstone(ME, CHAT, "2"); // row stays, marked unsent
    first.tombstone(ME, CHAT, "999"); // a stub for a message never seen
    for (let i = 0; i < 6; i++) {
      first.reactions(ME, CHAT, "1", new Map([[`u-p${i}`, "LOVE"]]));
    }
    await first.flush();
    // Reading the chat loads the index and queues the rewrite; flush()
    // settles the chain it was queued on.
    assertEquals((await first.tail(ME, CHAT, 10))?.length, 2);
    await first.flush();
    // 2 live rows (incl. the tombstoned one) + the unseen stub.
    assertEquals(await diskLines(dir), 3);

    // A cold reopen is a daemon restart; it must see the identical view.
    const second = createMessageStore(`${dir}/messages`, {
      compactMinLines: 2,
      compactRatio: 2,
    });
    const tail = await second.tail(ME, CHAT, 10);
    assertEquals(tail?.map((m) => m.text), ["a", "b"]);
    const gone = tail?.[1] ?? {};
    assertEquals(
      (gone.contentMetadata as Record<string, unknown>).UNSENT,
      "true",
    );
    const reactions = tail?.[0]?.reactions as Record<string, unknown>[];
    assertEquals(reactions[0].fromUserMid, "u-p5");
    // The stub answers get() but never joins the message order.
    const stub = await second.get(ME, CHAT, "999");
    assertEquals(
      (stub?.contentMetadata as Record<string, unknown>).UNSENT,
      "true",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a bloated file compacts on cold open, and later appends land", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-store-" });
  try {
    // First store: compaction off, so the file accumulates dead lines.
    const off = createMessageStore(`${dir}/messages`, {
      compactMinLines: Number.MAX_SAFE_INTEGER,
    });
    off.append(ME, CHAT, [msg(1, "a"), msg(2, "b")]);
    await off.flush();
    for (let i = 0; i < 8; i++) {
      off.reactions(ME, CHAT, "1", new Map([[`u-p${i}`, "NICE"]]));
    }
    await off.flush();
    assertEquals(await diskLines(dir), 10);

    // Second store: opening the chat queues the rewrite; flush() settles it.
    const on = createMessageStore(`${dir}/messages`, {
      compactMinLines: 2,
      compactRatio: 2,
    });
    assertEquals((await on.tail(ME, CHAT, 10))?.length, 2);
    await on.flush();
    assertEquals(await diskLines(dir), 2);

    // Appends after the rewrite land on the new file, nothing is lost.
    on.append(ME, CHAT, [msg(3, "c")]);
    await on.flush();
    const third = createMessageStore(`${dir}/messages`);
    assertEquals(
      (await third.tail(ME, CHAT, 10))?.map((m) => m.text),
      ["a", "b", "c"],
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("binary wire fields revive as Uint8Array, not tagged objects", async () => {
  await withStore(async (store, dir) => {
    // Write the exact shape Buffer.toJSON leaves on disk, because the wire
    // path hands chunks: Buffer[] and the decryptor needs .subarray back.
    await Deno.mkdir(`${dir}/messages/${ME}`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/messages/${ME}/${CHAT}.jsonl`,
      JSON.stringify({
        ...msg(9, "enc"),
        contentType: "IMAGE",
        chunks: [{ type: "Buffer", data: [217, 177, 9] }],
      }) + "\n",
    );
    const got = await store.get(ME, CHAT, "9");
    const chunk = (got?.chunks as unknown[])?.[0];
    assert(chunk instanceof Uint8Array);
    assertEquals([...(chunk as Uint8Array)], [217, 177, 9]);
  });
});

Deno.test("a chat id that is not one plain segment never reaches the disk", async () => {
  await withStore(async (store, dir) => {
    // A .jsonl outside the store that a "../" chat id would name.
    await Deno.mkdir(`${dir}/messages/${ME}`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/outside.jsonl`,
      JSON.stringify(msg(1, "not yours")) + "\n",
    );
    for (const chat of ["../../outside", "../x", "a/b", "", "."]) {
      assertEquals(await store.tail(ME, chat, 10), null, chat);
      assertEquals(await store.get(ME, chat, "1"), null, chat);
      assertEquals(await store.pageBefore(ME, chat, "1", 10), null, chat);
      store.append(ME, chat, [msg(2, "x")]);
    }
    store.append("../evil", CHAT, [msg(3, "y")]);
    await store.flush();
    assertEquals(
      await Deno.readTextFile(`${dir}/outside.jsonl`),
      JSON.stringify(msg(1, "not yours")) + "\n",
    );
    const names: string[] = [];
    for await (const e of Deno.readDir(dir)) names.push(e.name);
    assertEquals(names.sort(), ["messages", "outside.jsonl"]);
    const inside: string[] = [];
    for await (const e of Deno.readDir(`${dir}/messages/${ME}`)) {
      inside.push(e.name);
    }
    assertEquals(inside, []);
  });
});

// A sealed message the way the wire hands it: ciphertext chunks, no text.
function sealedMsg(id: number): Record<string, unknown> {
  return {
    ...msg(id, ""),
    contentMetadata: { e2eeVersion: "2" },
    chunks: [Buffer.from([id, 1]), Buffer.from([id, 2])],
  };
}
const PLAIN = {
  text: "decrypted",
  contentMetadata: { e2eeVersion: "2", x: "1" },
};

Deno.test("kept plaintext rides on the record, across a restart", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-store-" });
  try {
    const first = createMessageStore(`${dir}/messages`);
    first.append(ME, CHAT, [sealedMsg(1)]);
    first.plain(ME, CHAT, sealedMsg(1), PLAIN);
    await first.flush();
    assertEquals((await first.tail(ME, CHAT, 10))?.[0]._plain, PLAIN);
    const second = createMessageStore(`${dir}/messages`);
    const rec = (await second.tail(ME, CHAT, 10))?.[0];
    assertEquals(rec?._plain, PLAIN);
    // The wire fields are untouched: the plaintext is an overlay.
    assertEquals(rec?.text, "");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an identical sealed copy after eviction preserves plaintext across reload and compaction", async () => {
  await withStore(async (seed, dir) => {
    const root = `${dir}/messages`;
    const record = sealedMsg(1);
    seed.append(ME, CHAT, [record]);
    seed.plain(ME, CHAT, record, PLAIN);
    await seed.flush();
    const cold = createMessageStore(root, {
      maxIndexBytes: 1,
      compactMinLines: 2,
      compactRatio: 1,
    });
    const served = await cold.tail(ME, CHAT, 1);
    assert(served);
    assertEquals(served[0]._plain, PLAIN);
    const [same] = cold.append(ME, CHAT, [sealedMsg(1)], served);
    assert(
      same === served[0],
      "revalidation must reuse the decrypted page after eviction",
    );
    cold.append(ME, CHAT, [sealedMsg(1)]);
    await cold.flush();
    assertEquals((await cold.get(ME, CHAT, "1"))?._plain, PLAIN);
    await cold.flush();
    const reopened = createMessageStore(root);
    assertEquals((await reopened.get(ME, CHAT, "1"))?._plain, PLAIN);
    cold.append(ME, CHAT, [{ ...record, chunks: [Buffer.from([9])] }]);
    await cold.flush();
    assertEquals((await cold.get(ME, CHAT, "1"))?._plain, undefined);
    await cold.flush();
  });
});

Deno.test("LINE's identical copy keeps the record and its plaintext", async () => {
  await withStore(async (store) => {
    store.append(ME, CHAT, [sealedMsg(1)]);
    store.plain(ME, CHAT, sealedMsg(1), PLAIN);
    await store.flush();
    const held = (await store.tail(ME, CHAT, 10))?.[0];
    // What a revalidation does: the same ciphertext again.
    const records = store.append(ME, CHAT, [sealedMsg(1)]);
    assert(records[0] === held);
    assertEquals((await store.tail(ME, CHAT, 10))?.[0]._plain, PLAIN);
  });
});

Deno.test("an edit drops the plaintext of the version it replaces", async () => {
  await withStore(async (store) => {
    store.append(ME, CHAT, [sealedMsg(1)]);
    store.plain(ME, CHAT, sealedMsg(1), PLAIN);
    store.append(ME, CHAT, [{ ...sealedMsg(1), chunks: [Buffer.from([9])] }]);
    await store.flush();
    assertEquals((await store.tail(ME, CHAT, 10))?.[0]._plain, undefined);
  });
});

Deno.test("compaction writes the plaintext back as an overlay", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-store-" });
  try {
    const store = createMessageStore(`${dir}/messages`, {
      compactMinLines: 4,
      compactRatio: 2,
    });
    store.append(ME, CHAT, [sealedMsg(1), msg(2, "b")]);
    store.plain(ME, CHAT, sealedMsg(1), PLAIN);
    await store.flush();
    assertEquals((await store.tail(ME, CHAT, 10))?.length, 2);
    for (let i = 0; i < 10; i++) {
      store.reactions(ME, CHAT, "2", new Map([[`u-p${i}`, "NICE"]]));
    }
    await store.flush();
    // 2 records + 1 plaintext overlay.
    assertEquals(await diskLines(dir), 3);
    const reopened = createMessageStore(`${dir}/messages`);
    assertEquals((await reopened.tail(ME, CHAT, 10))?.[0]._plain, PLAIN);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a plaintext that raced an edit never attaches to the new version", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-store-" });
  try {
    const store = createMessageStore(`${dir}/messages`);
    const v1 = sealedMsg(1);
    store.append(ME, CHAT, [v1]);
    // The edit lands while v1's page is still being decrypted...
    store.append(ME, CHAT, [{ ...sealedMsg(1), chunks: [Buffer.from([9])] }]);
    // ...and v1's plaintext is written after it.
    store.plain(ME, CHAT, v1, PLAIN);
    await store.flush();
    assertEquals((await store.tail(ME, CHAT, 10))?.[0]._plain, undefined);
    // Nor on a restart, replaying the same lines from disk.
    const reopened = createMessageStore(`${dir}/messages`);
    assertEquals((await reopened.tail(ME, CHAT, 10))?.[0]._plain, undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("compaction drops plaintext the record no longer matches", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-store-" });
  try {
    const store = createMessageStore(`${dir}/messages`, {
      compactMinLines: 4,
      compactRatio: 2,
    });
    store.append(ME, CHAT, [sealedMsg(1)]);
    store.plain(ME, CHAT, sealedMsg(1), PLAIN);
    store.append(ME, CHAT, [{ ...sealedMsg(1), chunks: [Buffer.from([9])] }]);
    await store.flush();
    assertEquals((await store.tail(ME, CHAT, 10))?.length, 1);
    for (let i = 0; i < 6; i++) {
      store.reactions(ME, CHAT, "1", new Map([[`u-p${i}`, "NICE"]]));
    }
    await store.flush();
    const text = await Deno.readTextFile(`${dir}/messages/${ME}/${CHAT}.jsonl`);
    assertEquals(text.includes("decrypted"), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("kept plaintext does not make every update rewrite the file", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-store-" });
  try {
    const store = createMessageStore(`${dir}/messages`, {
      compactMinLines: 4,
      compactRatio: 2,
    });
    const rows = [1, 2, 3, 4, 5, 6].map(sealedMsg);
    store.append(ME, CHAT, rows);
    for (const r of rows) store.plain(ME, CHAT, r, PLAIN);
    await store.flush();
    assertEquals((await store.tail(ME, CHAT, 10))?.length, 6);
    const path = `${dir}/messages/${ME}/${CHAT}.jsonl`;
    const ino = (await Deno.stat(path)).ino;
    // 12 live lines; a few updates are nowhere near twice that.
    for (let i = 0; i < 3; i++) {
      store.reactions(ME, CHAT, "1", new Map([[`u-p${i}`, "NICE"]]));
      await store.flush();
    }
    assertEquals((await Deno.stat(path)).ino, ino);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a late full re-fetch never resurrects a recalled or UNSENT message", async () => {
  await withStore(async (store, dir) => {
    store.append(ME, CHAT, [
      msg(1, "will recall"),
      { ...msg(2, "already unsent"), contentMetadata: { UNSENT: "true" } },
    ]);
    store.tombstone(ME, CHAT, "1");
    // Late full re-fetch arrives without _unsent or UNSENT metadata.
    store.append(ME, CHAT, [msg(1, "resurrect?"), msg(2, "resurrect2?")]);
    await store.flush();

    const tail = await store.tail(ME, CHAT, 10);
    assertEquals(tail?.length, 2);
    const m1 = tail?.[0] as Record<string, unknown>;
    const m2 = tail?.[1] as Record<string, unknown>;
    assertEquals(
      (m1.contentMetadata as Record<string, unknown>)?.UNSENT,
      "true",
    );
    assertEquals(
      (m2.contentMetadata as Record<string, unknown>)?.UNSENT,
      "true",
    );

    const reopened = createMessageStore(`${dir}/messages`);
    const tailAfterReopen = await reopened.tail(ME, CHAT, 10);
    assertEquals(
      (tailAfterReopen?.[0]?.contentMetadata as Record<string, unknown>)
        ?.UNSENT,
      "true",
    );
  });
});

Deno.test("write failure invalidates loaded cache so reads and identical re-fetch recover", async () => {
  await withStore(async (_unused, dir) => {
    const root = `${dir}/messages`;
    const path = `${root}/${ME}/${CHAT}.jsonl`;
    let dirtyCalls = 0;
    const pendingEvents: boolean[] = [];
    const store = createMessageStore(root, {
      onWrite: {
        setPending: (_key, pending) => pendingEvents.push(pending),
        onFileDirty: () => {
          dirtyCalls++;
        },
      },
    });
    const write = Deno.writeTextFile;
    let failNext = false;
    Deno.writeTextFile = (file, data, options) => {
      if (failNext && file === path) {
        failNext = false;
        return Promise.reject(new Error("simulated disk full"));
      }
      return write(file, data, options);
    };
    try {
      store.append(ME, CHAT, [msg(1, "v1")]);
      await store.flush();
      const loaded = await store.tail(ME, CHAT, 10);
      assertEquals(loaded?.map((m) => m.text), ["v1"]);

      // Fail a batch carrying both an edit and a new message on a loaded chat.
      store.append(ME, CHAT, [msg(1, "v2"), msg(2, "ghost")]);
      failNext = true;
      await store.flush();
      assertEquals(dirtyCalls, 1);
      assertEquals(pendingEvents.at(-1), false);

      // Subsequent reads reload disk state without retaining uncommitted ghosts.
      assertEquals(await store.get(ME, CHAT, "2"), null);
      assertEquals((await store.get(ME, CHAT, "1"))?.text, "v1");

      // Identical re-fetch is not deduplicated and persists to disk.
      store.append(ME, CHAT, [msg(1, "v2"), msg(2, "ghost")]);
      await store.flush();
      assertEquals(
        (await store.tail(ME, CHAT, 10))?.map((m) => m.text),
        ["v2", "ghost"],
      );
      assertEquals(
        (await createMessageStore(root).tail(ME, CHAT, 10))?.map((m) => m.text),
        ["v2", "ghost"],
      );

      // A page served while a write was pending must not deduplicate after fail.
      store.append(ME, CHAT, [msg(3, "pending-ghost")]);
      const served = await store.tail(ME, CHAT, 10);
      assertEquals(served?.map((m) => m.text), [
        "v2",
        "ghost",
        "pending-ghost",
      ]);
      failNext = true;
      await store.flush();
      store.append(
        ME,
        CHAT,
        [msg(1, "v2"), msg(2, "ghost"), msg(3, "pending-ghost")],
        served ?? undefined,
      );
      await store.flush();
      assertEquals(
        (await createMessageStore(root).tail(ME, CHAT, 10))?.map((m) => m.text),
        ["v2", "ghost", "pending-ghost"],
      );
    } finally {
      Deno.writeTextFile = write;
      await store.flush();
    }
  });
});

Deno.test("partial read stays unloaded, protects deletes/recalls and recovers on retry", async () => {
  await withStore(async (seed, dir) => {
    const root = `${dir}/messages`;
    const bigPath = `${root}/${ME}/${CHAT}.jsonl`;
    seed.append(ME, CHAT, [
      msg(1, "deleted-secret"),
      msg(2, "p".repeat(70_000)),
      msg(3, "recalled-secret"),
    ]);
    seed.deleteMessage(ME, CHAT, "1");
    seed.tombstone(ME, CHAT, "3");
    await seed.flush();

    const store = createMessageStore(root);
    const open = Deno.open;
    let failChunk = true;
    Deno.open = async (name, options) => {
      const rawFile = await open(name, options);
      if (name !== bigPath || !options?.read || !failChunk) return rawFile;
      failChunk = false;
      let chunks = 0;
      return new Proxy(rawFile, {
        get(target, prop) {
          if (prop === "read") {
            return async (buf: Uint8Array) => {
              if (++chunks === 2) throw new Error("simulated partial read");
              return await target.read(buf);
            };
          }
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
    const read = Deno.readTextFile;
    let smallStore: ReturnType<typeof createMessageStore> | null = null;
    try {
      // Concurrent readers sharing a failing multi-chunk load must not leak
      // chunk-1 rows deleted in chunk 2 or pin the chat loaded empty.
      const [one, all] = await Promise.all([
        store.get(ME, CHAT, "1"),
        store.tail(ME, CHAT, 10),
      ]);
      assertEquals(one, null);
      assertEquals(all, null);

      const recovered = await store.tail(ME, CHAT, 10);
      assertEquals(recovered?.map((m) => m.id), ["2", "3"]);
      assertEquals(
        (recovered?.[1]?.contentMetadata as Record<string, unknown>)?.UNSENT,
        "true",
      );
      assertEquals(await store.get(ME, CHAT, "1"), null);

      // Small-file read error with pending writes keeps pending protection and
      // does not expose a pending re-fetch ahead of unreadable disk deletes.
      const smallChat = "c" + "2".repeat(31);
      const smallPath = `${root}/${ME}/${smallChat}.jsonl`;
      seed.append(ME, smallChat, [msg(1, "gone"), msg(2, "kept")]);
      seed.deleteMessage(ME, smallChat, "1");
      await seed.flush();

      let pendingActive = false;
      smallStore = createMessageStore(root, {
        onWrite: {
          setPending: (_key, pending) => {
            pendingActive = pending;
          },
        },
      });
      smallStore.append(ME, smallChat, [
        msg(1, "resurrect?"),
        msg(3, "pending-ok"),
      ]);
      let failSmallRead = true;
      Deno.readTextFile = (name, options) => {
        if (failSmallRead && name === smallPath) {
          failSmallRead = false;
          return Promise.reject(new Deno.errors.PermissionDenied("denied"));
        }
        return read(name, options);
      };
      assertEquals(await smallStore.tail(ME, smallChat, 10), null);
      assertEquals(pendingActive, true);

      const retried = await smallStore.tail(ME, smallChat, 10);
      assertEquals(retried?.map((m) => m.id), ["2", "3"]);
      await smallStore.flush();
      assertEquals(pendingActive, false);
      assertEquals(
        (await createMessageStore(root).tail(ME, smallChat, 10))?.map((m) =>
          m.id
        ),
        ["2", "3"],
      );
    } finally {
      Deno.open = open;
      Deno.readTextFile = read;
      await smallStore?.flush();
    }
  });
});

Deno.test("a failed mixed batch preserves only recall and deletion markers until flush", async () => {
  await withStore(async (store, dir) => {
    const root = `${dir}/messages`;
    const accountDir = `${root}/${ME}`;
    store.append(ME, CHAT, [msg(1, "a"), msg(2, "b")]);
    await store.flush();
    assertEquals((await store.tail(ME, CHAT, 10))?.length, 2);
    await Deno.rename(accountDir, `${accountDir}.saved`);
    await Deno.writeTextFile(accountDir, "blocked");
    try {
      store.tombstone(ME, CHAT, "1");
      store.deleteMessage(ME, CHAT, "2");
      store.append(ME, CHAT, [msg(3, "not durable")]);
      await store.flush();
      await store.flush();
    } finally {
      await Deno.remove(accountDir);
      await Deno.rename(`${accountDir}.saved`, accountDir);
    }
    for (const reader of [store, createMessageStore(root)]) {
      const rows = await reader.tail(ME, CHAT, 10);
      assertEquals(rows?.map((m) => m.id), ["1"]);
      assertEquals(
        (rows?.[0].contentMetadata as Record<string, unknown>).UNSENT,
        "true",
      );
      if (reader === store) await store.flush();
    }
  });
});

for (const appendAgain of [false, true]) {
  Deno.test(`deleteChat retires failed and queued writes, later append = ${appendAgain}`, async () => {
    await withStore(async (store, dir) => {
      const root = `${dir}/messages`;
      const path = `${root}/${ME}/${CHAT}.jsonl`;
      store.append(ME, CHAT, [msg(1, "old"), msg(2, "removed")]);
      await store.flush();
      if (appendAgain) await store.tail(ME, CHAT, 10);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const write = Deno.writeTextFile;
      Deno.writeTextFile = async (file, data, options) => {
        if (file !== path) return await write(file, data, options);
        entered.resolve();
        await release.promise;
        await write(file, "{", options);
        throw new Error("simulated torn write");
      };
      try {
        store.tombstone(ME, CHAT, "1");
        store.deleteMessage(ME, CHAT, "2");
        store.append(ME, CHAT, [msg(5, "in flight")]);
        const old = store.flush();
        await entered.promise;
        store.append(ME, CHAT, [msg(3, "queued")]);
        const queued = store.flush();
        const deleting = store.deleteChat(ME, CHAT);
        if (appendAgain) store.append(ME, CHAT, [msg(4, "new")]);
        Deno.writeTextFile = write;
        release.resolve();
        const [, , { ids }] = await Promise.all([old, queued, deleting]);
        // The in-flight id is needed for media cleanup even on a cold cache.
        assertEquals(ids.sort(), ["1", "2", "3", "5"]);
        await store.flush();
        if (appendAgain) {
          const rows = await createMessageStore(root).tail(ME, CHAT, 10);
          assertEquals(rows?.map((r) => r.id), ["4"]);
          assertEquals(
            (await Deno.readTextFile(path)).trim().split("\n").length,
            1,
          );
        } else {
          assertEquals(
            await Deno.stat(path).catch((e) => {
              if (e instanceof Deno.errors.NotFound) return null;
              throw e;
            }),
            null,
          );
        }
      } finally {
        release.resolve();
        Deno.writeTextFile = write;
        await store.flush();
      }
    });
  });
}

Deno.test("a failed flush followed by failed chat removal preserves privacy markers", async () => {
  await withStore(async (store, dir) => {
    const root = `${dir}/messages`;
    const path = `${root}/${ME}/${CHAT}.jsonl`;
    store.append(ME, CHAT, [msg(1, "a"), msg(2, "b")]);
    await store.flush();
    const write = Deno.writeTextFile, remove = Deno.remove;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      Deno.writeTextFile = async (file, data, opts) => {
        if (file !== path) return await write(file, data, opts);
        entered.resolve();
        await release.promise;
        throw new Error("disk full");
      };
      Deno.remove = (file, opts) =>
        file === path
          ? Promise.reject(new Deno.errors.PermissionDenied())
          : remove(file, opts);
      store.tombstone(ME, CHAT, "1");
      store.deleteMessage(ME, CHAT, "2");
      const old = store.flush();
      await entered.promise;
      const deleting = store.deleteChat(ME, CHAT);
      release.resolve();
      await Promise.all([old, deleting]);
    } finally {
      release.resolve();
      Deno.remove = remove;
      Deno.writeTextFile = write;
    }
    for (const reader of [store, createMessageStore(root)]) {
      const rows = await reader.tail(ME, CHAT, 10);
      assertEquals(rows?.map((row) => row.id), ["1"]);
      assertEquals(
        (rows?.[0].contentMetadata as Record<string, unknown>).UNSENT,
        "true",
      );
      await store.flush();
    }
  });
});

Deno.test("a cold read cannot discard messages appended after deleteChat", async () => {
  await withStore(async (seed, dir) => {
    const root = `${dir}/messages`;
    seed.append(ME, CHAT, [msg(1, "old")]);
    await seed.flush();
    const store = createMessageStore(root);
    const read = store.tail(ME, CHAT, 1);
    const deleting = store.deleteChat(ME, CHAT);
    store.append(ME, CHAT, [msg(2, "new")]);
    await Promise.all([read, deleting]);
    await store.flush();
    const rows = await createMessageStore(root).tail(ME, CHAT, 10);
    assertEquals(rows?.map((r) => r.id), ["2"]);
  });
});

Deno.test("torn write failure preserves concurrent writes, deletes, recalls and recovery", async () => {
  await withStore(async (seed, dir) => {
    const root = `${dir}/messages`;
    const path = `${root}/${ME}/${CHAT}.jsonl`;
    seed.append(ME, CHAT, [msg(1, "will-recall"), msg(2, "will-delete")]);
    await seed.flush();

    let pendingActive = false;
    let dirtyCalls = 0;
    const store = createMessageStore(root, {
      onWrite: {
        setPending: (_key, pending) => {
          pendingActive = pending;
        },
        onFileDirty: () => {
          dirtyCalls++;
        },
      },
    });
    assertEquals((await store.tail(ME, CHAT, 10))?.map((m) => m.id), [
      "1",
      "2",
    ]);

    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const write = Deno.writeTextFile;
    let failTorn = true;
    Deno.writeTextFile = async (file, data, options) => {
      if (failTorn && file === path) {
        failTorn = false;
        entered.resolve();
        await resume.promise;
        if (typeof data === "string") {
          await write(file, data.slice(0, 12), options);
        }
        throw new Error("simulated torn write");
      }
      await write(file, data, options);
    };

    store.append(ME, CHAT, [msg(3, "torn-ghost")]);
    const failing = store.flush();
    try {
      await entered.promise;
      // Concurrent mutations arrive while the failing batch is in flight.
      store.tombstone(ME, CHAT, "1");
      store.deleteMessage(ME, CHAT, "2");
      store.append(ME, CHAT, [msg(4, "concurrent-ok")]);
      resume.resolve();
      await failing;
      assertEquals(dirtyCalls, 1);
      assertEquals(pendingActive, true);

      // Reloading before concurrent flush drops the ghost and keeps pending ops.
      const mid = await store.tail(ME, CHAT, 10);
      assertEquals(mid?.map((m) => m.id), ["1", "4"]);
      assertEquals(
        (mid?.[0]?.contentMetadata as Record<string, unknown>)?.UNSENT,
        "true",
      );
      assertEquals(mid?.[1]?.text, "concurrent-ok");

      await store.flush();
      assertEquals(pendingActive, false);

      // Re-fetching the failed message recovers cleanly after the torn line.
      store.append(ME, CHAT, [msg(3, "torn-ghost")]);
      await store.flush();
    } finally {
      resume.resolve();
      Deno.writeTextFile = write;
      await failing;
      await store.flush();
    }

    const reopened = createMessageStore(root);
    assertEquals(await reopened.get(ME, CHAT, "2"), null);
    const all = await reopened.tail(ME, CHAT, 10);
    assertEquals(all?.map((m) => m.id), ["1", "3", "4"]);
    assertEquals(
      (all?.[0]?.contentMetadata as Record<string, unknown>)?.UNSENT,
      "true",
    );
    assertEquals(all?.[1]?.text, "torn-ghost");
    assertEquals(all?.[2]?.text, "concurrent-ok");
  });
});

Deno.test("queued cold read behind a failing torn flush sees disk state without ghost", async () => {
  await withStore(async (seed, dir) => {
    const root = `${dir}/messages`;
    const path = `${root}/${ME}/${CHAT}.jsonl`;
    seed.append(ME, CHAT, [msg(1, "durable")]);
    await seed.flush();

    const store = createMessageStore(root);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const write = Deno.writeTextFile;
    let failTorn = true;
    Deno.writeTextFile = async (file, data, options) => {
      if (failTorn && file === path) {
        failTorn = false;
        entered.resolve();
        await resume.promise;
        if (typeof data === "string") {
          await write(file, data.slice(0, 12), options);
        }
        throw new Error("simulated ENOSPC");
      }
      await write(file, data, options);
    };

    store.append(ME, CHAT, [msg(2, "cold-ghost")]);
    const failing = store.flush();
    try {
      await entered.promise;
      const queuedRead = store.tail(ME, CHAT, 10);
      resume.resolve();
      const [, rows] = await Promise.all([failing, queuedRead]);
      assertEquals(rows?.map((m) => m.text), ["durable"]);

      store.append(ME, CHAT, [msg(2, "cold-ghost")]);
      await store.flush();
    } finally {
      resume.resolve();
      Deno.writeTextFile = write;
      await failing;
      await store.flush();
    }

    const reopened = await createMessageStore(root).tail(ME, CHAT, 10);
    assertEquals(reopened?.map((m) => m.text), ["durable", "cold-ghost"]);
  });
});

Deno.test("throwing observer callbacks never poison the per-file writing chain", async () => {
  await withStore(async (_unused, dir) => {
    const root = `${dir}/messages`;
    const path = `${root}/${ME}/${CHAT}.jsonl`;
    let throwSetPendingTrue = false;
    let throwSetPendingFalse = false;
    let throwFileSynced = false;
    let throwFileDirty = false;
    let throwFileCompacted = false;
    let syncedCalls = 0;
    let dirtyCalls = 0;
    let compactedCalls = 0;

    const observer: MessageStoreObserver = {
      setPending: (_key, pending) => {
        if (pending && throwSetPendingTrue) throw new Error("pending true");
        if (!pending && throwSetPendingFalse) throw new Error("pending false");
      },
      onFileSynced: () => {
        syncedCalls++;
        if (throwFileSynced) throw new Error("fileSynced boom");
      },
      onFileDirty: () => {
        dirtyCalls++;
        if (throwFileDirty) throw new Error("fileDirty boom");
      },
      onFileCompacted: () => {
        compactedCalls++;
        if (throwFileCompacted) throw new Error("fileCompacted boom");
      },
    };

    const store = createMessageStore(root, {
      compactMinLines: 2,
      compactRatio: 2,
      onWrite: observer,
    });
    const write = Deno.writeTextFile;
    let failWrite = false;
    Deno.writeTextFile = (file, data, options) => {
      if (failWrite && file === path) {
        failWrite = false;
        return Promise.reject(new Error("simulated write failure"));
      }
      return write(file, data, options);
    };
    try {
      // 1. setPending(true) error does not drop the append or wedge flush.
      throwSetPendingTrue = true;
      store.append(ME, CHAT, [msg(1, "m1")]);
      throwSetPendingTrue = false;
      await store.flush();
      assertEquals(syncedCalls, 0);
      assertEquals(dirtyCalls, 1);

      // 2. onFileSynced error marks dirty without poisoning subsequent writes.
      throwFileSynced = true;
      store.append(ME, CHAT, [msg(2, "m2")]);
      await store.flush();
      throwFileSynced = false;
      assertEquals(syncedCalls, 1);
      assertEquals(dirtyCalls, 2);

      store.append(ME, CHAT, [msg(3, "m3")]);
      await store.flush();
      assertEquals(dirtyCalls, 3);

      // 3. onFileDirty error during write failure does not poison recovery.
      assertEquals((await store.tail(ME, CHAT, 10))?.length, 3);
      throwFileDirty = true;
      failWrite = true;
      store.append(ME, CHAT, [msg(4, "m4")]);
      await store.flush();
      throwFileDirty = false;
      assertEquals(dirtyCalls, 4);
      assertEquals(await store.get(ME, CHAT, "4"), null);

      store.append(ME, CHAT, [msg(4, "m4")]);
      await store.flush();
      assertEquals(dirtyCalls, 5);
      assertEquals((await store.get(ME, CHAT, "4"))?.text, "m4");

      // 4. setPending(false) error in finally does not poison the chain.
      throwSetPendingFalse = true;
      store.append(ME, CHAT, [msg(5, "m5")]);
      await store.flush();
      throwSetPendingFalse = false;
      assertEquals(dirtyCalls, 6);

      store.append(ME, CHAT, [msg(6, "m6")]);
      await store.flush();
      assertEquals(dirtyCalls, 7);

      // 5. onFileCompacted error notifies dirty and leaves chain usable.
      throwFileCompacted = true;
      for (let i = 0; i < 10; i++) {
        store.reactions(ME, CHAT, "1", new Map([[`u-p${i}`, "NICE"]]));
      }
      await store.flush();
      throwFileCompacted = false;
      assertEquals(compactedCalls, 1);
      assertEquals(dirtyCalls, 8);

      store.append(ME, CHAT, [msg(7, "m7")]);
      await store.flush();
      const reopened = await createMessageStore(root).tail(ME, CHAT, 10);
      assertEquals(
        reopened?.map((m) => m.text),
        ["m1", "m2", "m3", "m4", "m5", "m6", "m7"],
      );
    } finally {
      Deno.writeTextFile = write;
      await store.flush();
    }
  });
});
