import "../statehome_helper.ts";
import { assert, assertEquals } from "@std/assert";
import type { Client } from "@evex/linejs";
import { enrichWireError } from "../wire-errors.ts";
import { finishInterruptedDeletes } from "./deletecleanup.ts";
import {
  type DeleteCommandDeps,
  handleDeleteCommand,
} from "./deletecommands.ts";
import { createLocalDeletes } from "./deletes.ts";
import { createMessageIndex } from "./index.ts";
import { createMessageStore } from "./store.ts";

const ME = "u" + "1".repeat(32);
const CHAT = "c" + "a".repeat(32);
const OTHER = "c" + "b".repeat(32);

const msg = (id: number, text: string) => ({
  id: String(id),
  from: "u" + "2".repeat(32),
  to: CHAT,
  createdTime: id * 1000,
  contentType: "NONE",
  text,
});

const exists = (path: string) =>
  Deno.lstat(path).then(() => true, (e) => {
    if (e instanceof Deno.errors.NotFound) return false;
    throw e;
  });

async function world(dir: string) {
  const paths = {
    deleted: `${dir}/deleted.json`,
    messages: `${dir}/messages`,
    media: `${dir}/media`,
    archive: `${dir}/messages/${ME}/${CHAT}.jsonl`,
  };
  await Deno.mkdir(`${paths.media}/albums/${CHAT}`, { recursive: true });
  const localDeletes = createLocalDeletes(paths.deleted);
  await localDeletes.load();
  const index = createMessageIndex(`${dir}/index.db`, {
    isMessageHidden: localDeletes.isMessageHidden,
  });
  const store = createMessageStore(paths.messages, {
    onWrite: index.storeObserver,
  });
  const events: string[] = [];
  let current = true;
  let chats = [{ mid: CHAT, lastTime: 2000 }] as ReturnType<
    DeleteCommandDeps["chats"]
  >;
  const toggle = { set: () => false, save: () => Promise.resolve() };
  const deps: DeleteCommandDeps = {
    owner: {} as Client,
    generation: 1,
    mediaDir: paths.media,
    myMid: () => ME,
    isChatMid: () => true,
    sessionIsCurrent: () => current,
    chats: () => chats,
    setChats: (next) => void (chats = next),
    bumpChatsRevision() {},
    writeState: () => Promise.resolve(),
    pushEvent(ev) {
      events.push(ev.kind);
      return { seq: events.length, at: 1, ...ev };
    },
    localDeletes,
    messageStore: store,
    draftStore: {
      list: () => ({ suggestions: [] }),
      clearDraft: () => false,
      dismiss: () => false,
      save: () => Promise.resolve(),
    },
    setHidden: () => false,
    saveHidden: () => Promise.resolve(),
    pinnedChats: toggle,
    mutedChats: toggle,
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
  };
  return {
    paths,
    localDeletes,
    index,
    store,
    events,
    chats: () => chats,
    retire: () => void (current = false),
    run: async (req: Record<string, unknown>) =>
      enrichWireError(await handleDeleteCommand(req, deps) ?? {}),
    boot: () =>
      finishInterruptedDeletes({
        localDeletes,
        messagesDir: paths.messages,
        mediaDir: paths.media,
        forgetIndexed: index.deleteChat,
      }),
  };
}

async function withWorld(
  fn: (w: Awaited<ReturnType<typeof world>>, dir: string) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: "enil-deletecleanup-" });
  const w = await world(dir);
  try {
    w.store.append(ME, CHAT, [msg(1, "one"), msg(2, "two")]);
    await w.store.flush();
    await Deno.writeTextFile(`${w.paths.media}/1`, "picture");
    await Deno.writeTextFile(`${w.paths.media}/albums/${CHAT}/p`, "photo");
    await fn(w, dir);
  } finally {
    await w.localDeletes.save();
    await w.store.flush();
    w.index.close();
    await Deno.remove(dir, { recursive: true });
  }
}

/** Make `Deno.remove` fail for one path, as a read-only directory would. */
async function refusingRemoval(path: string, fn: () => Promise<void>) {
  const remove = Deno.remove;
  Deno.remove = (file, opts) =>
    file === path
      ? Promise.reject(new Deno.errors.PermissionDenied("simulated"))
      : remove(file, opts);
  try {
    await fn();
  } finally {
    Deno.remove = remove;
  }
}

const deleteChat = { cmd: "deleteChat", chat: CHAT };

Deno.test("a clean chat deletion leaves no files and nothing to finish", async () => {
  await withWorld(async (w, dir) => {
    assertEquals(await w.run(deleteChat), { ok: true });
    assertEquals(await exists(w.paths.archive), false);
    assertEquals(await exists(`${w.paths.media}/1`), false);
    assertEquals(await exists(`${w.paths.media}/albums/${CHAT}`), false);
    await w.localDeletes.save();
    const next = await world(dir);
    assertEquals(next.localDeletes.pendingCleanups(), []);
    next.index.close();
  });
});

for (
  const req of [deleteChat, { cmd: "deleteMessage", chat: CHAT, messageId: 1 }]
) {
  Deno.test(`${req.cmd} fails and erases nothing when its marker cannot be written`, async () => {
    await withWorld(async (w) => {
      // A directory in its place makes the atomic rename fail.
      await Deno.mkdir(w.paths.deleted);
      const reply = await w.run(req);
      assertEquals(reply.code, "DELETE_NOT_SAVED");
      assertEquals(w.events, []);
      assertEquals(w.chats().length, 1);
      assertEquals(w.localDeletes.isMessageHidden(ME, CHAT, "1", 1000), false);
      assertEquals((await w.store.tail(ME, CHAT, 5))?.length, 2);
      assert(await exists(`${w.paths.media}/1`));

      await Deno.remove(w.paths.deleted);
      assertEquals(await w.run(req), { ok: true });
      assertEquals(w.localDeletes.isMessageHidden(ME, CHAT, "1", 1000), true);
    });
  });
}

Deno.test("undoing a chat deletion restores the markers it replaced", async () => {
  await withWorld((w) => {
    w.localDeletes.deleteMessage(ME, CHAT, "2");
    const deletion = w.localDeletes.deleteChat(ME, CHAT, {
      deletedAt: 5000,
      lastId: "2",
    });
    deletion.undo();
    assertEquals(w.localDeletes.isMessageHidden(ME, CHAT, "1", 1000), false);
    assertEquals(w.localDeletes.isMessageHidden(ME, CHAT, "2", 2000), true);
    assertEquals(w.localDeletes.getChatCutoff(ME, CHAT), null);
    // A deletion that came later is not this one's to take back.
    const newer = { deletedAt: 9000, lastId: "2" };
    w.localDeletes.deleteChat(ME, CHAT, newer);
    deletion.undo();
    deletion.cleaned();
    assertEquals(w.localDeletes.pendingCleanups().length, 1);
    return Promise.resolve();
  });
});

Deno.test("an archive that cannot be removed is reported and removed at the next start", async () => {
  await withWorld(async (w, dir) => {
    await refusingRemoval(w.paths.archive, async () => {
      const reply = await w.run(deleteChat);
      assertEquals(reply.code, "DELETE_FILES_LEFT");
      // The chat is deleted for every client; only the files are late.
      assertEquals(w.events, ["deleteChat"]);
      assertEquals(w.chats(), []);
      assert(await exists(w.paths.archive));
    });
    await w.store.flush();
    const next = await world(dir);
    try {
      await next.boot();
      assertEquals(await exists(next.paths.archive), false);
      assertEquals(next.localDeletes.pendingCleanups(), []);
      const again = createLocalDeletes(next.paths.deleted);
      await again.load();
      assertEquals(again.pendingCleanups(), []);
      assertEquals(again.isMessageHidden(ME, CHAT, "2", 2000), true);
    } finally {
      next.index.close();
    }
  });
});

Deno.test("media that cannot be removed is reported, but the text still goes", async () => {
  await withWorld(async (w) => {
    await refusingRemoval(`${w.paths.media}/1`, async () => {
      const reply = await w.run(deleteChat);
      assertEquals(reply.code, "DELETE_FILES_LEFT");
      assertEquals(await exists(w.paths.archive), false);
    });
  });
});

Deno.test("an archive that cannot be read is kept, with its media, until the next start", async () => {
  await withWorld(async (w, dir) => {
    // A cold store knows the message ids only from the archive.
    const cold = await world(dir);
    const stat = Deno.stat;
    Deno.stat = (path) =>
      path === cold.paths.archive
        ? Promise.reject(new Deno.errors.PermissionDenied("simulated"))
        : stat(path);
    try {
      const reply = await cold.run(deleteChat);
      assertEquals(reply.code, "DELETE_FILES_LEFT");
      assertEquals(cold.events, ["deleteChat"]);
      assert(await exists(cold.paths.archive));
      assert(await exists(`${cold.paths.media}/1`));
      assertEquals(cold.localDeletes.pendingCleanups().length, 1);
    } finally {
      Deno.stat = stat;
      await cold.store.flush();
      cold.index.close();
    }
    const next = await world(dir);
    try {
      await next.boot();
      assertEquals(await exists(next.paths.archive), false);
      assertEquals(await exists(`${next.paths.media}/1`), false);
      assertEquals(next.localDeletes.pendingCleanups(), []);
    } finally {
      next.index.close();
    }
    assertEquals(w.events, []);
  });
});

Deno.test("media known only from memory goes although the archive cannot be read", async () => {
  await withWorld(async (w) => {
    w.store.append(ME, CHAT, [msg(3, "three")]);
    await Deno.writeTextFile(`${w.paths.media}/3`, "new picture");
    const stat = Deno.stat;
    Deno.stat = (path) =>
      path === w.paths.archive
        ? Promise.reject(new Deno.errors.PermissionDenied("simulated"))
        : stat(path);
    try {
      const reply = await w.run(deleteChat);
      assertEquals(reply.code, "DELETE_FILES_LEFT");
      assertEquals(await exists(`${w.paths.media}/3`), false);
      assert(await exists(w.paths.archive));
      assertEquals(w.localDeletes.pendingCleanups().length, 1);
    } finally {
      Deno.stat = stat;
    }
  });
});

Deno.test("a message whose media cannot be removed is deleted and reported", async () => {
  await withWorld(async (w) => {
    await refusingRemoval(`${w.paths.media}/1`, async () => {
      const reply = await w.run({
        cmd: "deleteMessage",
        chat: CHAT,
        messageId: 1,
      });
      assertEquals(reply.ok, false);
      assertEquals(reply.code, "DELETE_MEDIA_LEFT");
      // The message is gone for every client; only the file is late.
      assertEquals(w.events, ["deleteMessage"]);
      assertEquals(w.localDeletes.isMessageHidden(ME, CHAT, "1", 1000), true);
    });
  });
});

Deno.test("a session change during media removal keeps the archive for the next start", async () => {
  await withWorld(async (w, dir) => {
    const remove = Deno.remove;
    Deno.remove = (file, opts) => {
      if (String(file).startsWith(w.paths.media)) w.retire();
      return remove(file, opts);
    };
    try {
      assertEquals((await w.run(deleteChat)).ok, false);
    } finally {
      Deno.remove = remove;
    }
    assert(await exists(w.paths.archive));
    assertEquals(w.events, []);
    await w.store.flush();
    const next = await world(dir);
    await next.boot();
    assertEquals(await exists(next.paths.archive), false);
    assertEquals(await exists(`${next.paths.media}/albums/${CHAT}`), false);
    next.index.close();
  });
});

for (const lastId of ["2", undefined]) {
  Deno.test(`the startup cleanup keeps mail newer than the deletion, last id ${lastId}`, async () => {
    await withWorld(async (w, dir) => {
      // Killed right after the marker was saved, then new mail came.
      w.localDeletes.deleteChat(ME, CHAT, { deletedAt: 2500, lastId });
      await w.localDeletes.save();
      w.store.reactions(ME, CHAT, "1", new Map([[ME, "NICE"]]));
      w.store.append(ME, CHAT, [msg(3, "three")]);
      w.store.append(ME, OTHER, [{ ...msg(1, "other"), to: OTHER }]);
      w.store.reactions(ME, CHAT, "3", new Map([[ME, "NICE"]]));
      await w.store.flush();
      await Deno.writeTextFile(`${w.paths.media}/3`, "new picture");

      const next = await world(dir);
      try {
        await next.boot();
        const text = await Deno.readTextFile(next.paths.archive);
        assertEquals(text.includes("one") || text.includes("two"), false);
        assertEquals(
          ((await Deno.stat(next.paths.archive)).mode ?? 0) & 0o777,
          0o600,
        );
        const rows = await next.store.tail(ME, CHAT, 5);
        assertEquals(rows?.map((row) => row.id), ["3"]);
        assert(Array.isArray(rows?.[0].reactions));
        assertEquals(await exists(`${next.paths.media}/1`), false);
        assert(await exists(`${next.paths.media}/3`));
        assertEquals((await next.store.tail(ME, OTHER, 5))?.length, 1);

        // The search index forgets the old text and rebuilds the new.
        assertEquals(next.index.getMessageRow(ME, CHAT, "1"), null);
        await next.index.syncAccount(ME, next.paths.messages);
        assertEquals(next.index.getMessageRow(ME, CHAT, "1"), null);
        assertEquals(next.index.getMessageRow(ME, CHAT, "3")?.text, "three");
        assertEquals(next.localDeletes.pendingCleanups(), []);
      } finally {
        next.index.close();
      }
    });
  });
}

Deno.test("a startup cleanup that fails stays pending", async () => {
  await withWorld(async (w, dir) => {
    w.localDeletes.deleteChat(ME, CHAT, { deletedAt: 2500, lastId: "2" });
    await w.localDeletes.save();
    const next = await world(dir);
    try {
      await refusingRemoval(next.paths.archive, next.boot);
      assertEquals(next.localDeletes.pendingCleanups().length, 1);
      await next.boot();
      assertEquals(next.localDeletes.pendingCleanups(), []);
    } finally {
      next.index.close();
    }
  });
});
