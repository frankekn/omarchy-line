import { assertEquals } from "@std/assert";
import { handleQueryCommand, type QueryCommandDeps } from "./querycommands.ts";
import type { Json } from "./types.ts";

function deps(overrides: Partial<QueryCommandDeps> = {}): QueryCommandDeps {
  return {
    messageStore: {
      flush: () => Promise.resolve(),
      get: (_me, _chat, id) => Promise.resolve({ id, contentType: "IMAGE" }),
    },
    messageIndex: {
      syncAccount: () => Promise.resolve(),
      search: () => ({
        hits: [{
          chat: "u1",
          id: "3",
          time: 3,
          from: "u2",
          snippet: "hit",
          match: [0, 3],
        }],
        partial: false,
        more: true,
        scanned: 2,
      }),
      listRecalled: () => [{
        chat: "u1",
        id: "4",
        from: "u2",
        time: 4,
        contentType: "NONE",
        recalledText: "old",
      }],
      listMedia: () => ({
        rows: ["9", "8", "7"].map((id) => ({ id, from: "u2", time: 5 })),
        more: true,
      }),
    },
    messagesRoot: "/state/messages",
    isCurrent: () => true,
    myMid: () => "me",
    chatOrder: () => ["u1"],
    isChatMid: (mid) => mid === "u1",
    isHidden: () => false,
    isMessageHidden: () => false,
    nameOf: (mid) => mid === "u2" ? "Other" : undefined,
    isRecalled: () => false,
    toChatMedia: () =>
      Promise.resolve({ contentType: "IMAGE", mediaState: "ok" }),
    ...overrides,
  };
}

async function dispatch(
  req: Json,
  target: QueryCommandDeps = deps(),
): Promise<Json> {
  const reply = handleQueryCommand(req, target);
  if (!reply) throw new Error("query command was not handled");
  return await reply;
}

for (const cmd of ["search", "recalled", "chatMedia"]) {
  Deno.test(`${cmd} cannot enrich retired account rows with replacement names`, async () => {
    let current = true;
    const names: string[] = [];
    const target = deps({
      isCurrent: () => current,
      nameOf: (mid) => {
        names.push(mid);
        return "other";
      },
    });
    target.messageIndex.syncAccount = () => {
      current = false;
      return Promise.resolve();
    };
    const result = await dispatch({ cmd, q: "hit", chat: "u1" }, target);
    assertEquals(names, []);
    assertEquals(result, { ok: false, error: "尚未登入" });
  });
}

Deno.test("chatMedia drops what was recalled or deleted while it was read, and keeps its cursor", async () => {
  const gone = new Set<string>();
  const target = deps({
    toChatMedia: (record) => {
      // Both land after the index answered and before the reply is built.
      if (record.id === "7") gone.add("8").add("7");
      return Promise.resolve({ contentType: "IMAGE", mediaState: "ok" });
    },
    isRecalled: (id) => id === "8" && gone.has(id),
    isMessageHidden: (_me, _chat, id) => id === "7" && gone.has(id),
  });
  assertEquals(await dispatch({ cmd: "chatMedia", chat: "u1" }, target), {
    ok: true,
    data: {
      items: [{
        id: "9",
        time: 5,
        fromName: "Other",
        contentType: "IMAGE",
        mediaState: "ok",
      }],
      nextCursor: "5:7",
    },
  });
});

Deno.test("chatMedia refuses a chat or a cursor it could not have given out", async () => {
  assertEquals(
    await dispatch({ cmd: "chatMedia", chat: "bad!" }),
    { ok: false, error: "不支援的聊天室" },
  );
  for (const before of [5, "5", "5:../x", ":7"]) {
    assertEquals(
      await dispatch({ cmd: "chatMedia", chat: "u1", before }),
      { ok: false, error: "before 不對" },
    );
  }
});
Deno.test("query handler leaves unrelated commands to socket", () => {
  assertEquals(handleQueryCommand({ cmd: "history" }, deps()), null);
});

Deno.test("search preserves index result shape and display names", async () => {
  assertEquals(
    await dispatch({ cmd: "search", q: "hit" }),
    {
      ok: true,
      data: {
        results: [{
          chat: "u1",
          id: "3",
          time: 3,
          from: "u2",
          fromName: "Other",
          snippet: "hit",
          match: [0, 3],
        }],
        partial: false,
        more: true,
        scanned: 2,
      },
    },
  );
});

Deno.test("recalled validates request fields and shapes local rows", async () => {
  assertEquals(
    await dispatch({ cmd: "recalled", chat: "bad!" }),
    { ok: false, error: "不支援的聊天室" },
  );
  assertEquals(
    await dispatch({ cmd: "recalled", messageId: "x" }),
    { ok: false, error: "訊息 id 不對" },
  );
  assertEquals(
    await dispatch({ cmd: "recalled", chat: "u1", limit: 1 }),
    {
      ok: true,
      data: {
        results: [{
          chat: "u1",
          id: "4",
          from: "u2",
          fromName: "Other",
          time: 4,
          contentType: "NONE",
          recalledText: "old",
        }],
      },
    },
  );
});

Deno.test("a deletion during a sibling scan cannot strand the next search page", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${root}/me`);
    for (const [chat, id] of [["u1", "2"], ["u2", "1"]]) {
      await Deno.writeTextFile(
        `${root}/me/${chat}.jsonl`,
        JSON.stringify({
          id,
          from: "u2",
          createdTime: Number(id),
          text: "hit",
        }) + "\n",
      );
    }
    const target = deps();
    target.messagesRoot = root;
    target.chatOrder = () => ["u1", "u2"];
    target.messageIndex.syncAccount = () =>
      Promise.reject(new Error("index unavailable"));
    let deleted = false;
    target.isMessageHidden = (_, chat) => {
      if (chat === "u2") deleted = true;
      return deleted && chat === "u1";
    };
    const reply = await dispatch({ cmd: "search", q: "hit", limit: 1 }, target);
    const data = reply.data as { results: { id: string }[]; more: boolean };
    assertEquals(data.results.map((row) => row.id), ["1"]);
    assertEquals(data.more, false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("search fallback still scans the configured local message root", async () => {
  const calls: string[] = [];
  const target = deps({
    messageIndex: {
      syncAccount: () => Promise.reject(new Error("index unavailable")),
      search: () => {
        throw new Error("unreachable");
      },
      listRecalled: () => [],
      listMedia: () => ({ rows: [], more: false }),
    },
    messageStore: {
      flush: () => {
        calls.push("flush");
        return Promise.resolve();
      },
      get: () => Promise.resolve(null),
    },
    chatOrder: () => {
      calls.push("order");
      return ["u1"];
    },
  });
  assertEquals(
    await dispatch({ cmd: "search", q: "hit" }, target),
    {
      ok: true,
      data: { results: [], partial: false, more: false, scanned: 0 },
    },
  );
  assertEquals(calls, ["flush", "order"]);
});

Deno.test("fallback search handles concurrent deletions after a bounded-memory cut without skipping matches or faking more", async () => {
  const writeChats = async (
    root: string,
    chats: Record<string, number[]>,
  ) => {
    await Deno.mkdir(`${root}/me`);
    for (const [chat, times] of Object.entries(chats)) {
      const lines = times.map((t) =>
        JSON.stringify({
          id: String(t),
          from: "u2",
          createdTime: t,
          text: "hit",
        })
      );
      await Deno.writeTextFile(
        `${root}/me/${chat}.jsonl`,
        lines.join("\n") + "\n",
      );
    }
  };

  // 1. Deleted trimmed chat with older surviving hit from chat3: must not skip chat1 [90..94] or report more: true.
  {
    const root = await Deno.makeTempDir();
    try {
      await writeChats(root, {
        chat1: [90, 91, 92, 93, 94],
        chat2: [100, 101, 102, 103],
        chat3: [50],
      });
      const target = deps();
      target.messagesRoot = root;
      target.chatOrder = () => ["chat1", "chat2", "chat3"];
      target.messageIndex.syncAccount = () =>
        Promise.reject(new Error("index unavailable"));
      let chat3Scanned = false;
      target.isMessageHidden = (_, chat) => {
        if (chat === "chat3") chat3Scanned = true;
        return chat3Scanned && chat === "chat2";
      };
      const reply = await dispatch(
        { cmd: "search", q: "hit", limit: 2 },
        target,
      );
      const data = reply.data as {
        results: { id: string }[];
        partial: boolean;
        more: boolean;
      };
      assertEquals(data.results, []);
      assertEquals(data.partial, true);
      assertEquals(data.more, false);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }

  // 2. Partial survival after trim (chat2's 102 deleted while 103 survives, chat3 has 50): keeps 103 only, marks partial: true, more: false.
  {
    const root = await Deno.makeTempDir();
    try {
      await writeChats(root, {
        chat1: [90, 91, 92, 93, 94],
        chat2: [100, 101, 102, 103],
        chat3: [50],
      });
      const target = deps();
      target.messagesRoot = root;
      target.chatOrder = () => ["chat1", "chat2", "chat3"];
      target.messageIndex.syncAccount = () =>
        Promise.reject(new Error("index unavailable"));
      let chat3Scanned = false;
      target.isMessageHidden = (_, chat, id) => {
        if (chat === "chat3") chat3Scanned = true;
        return chat3Scanned && chat === "chat2" && id === "102";
      };
      const reply = await dispatch(
        { cmd: "search", q: "hit", limit: 2 },
        target,
      );
      const data = reply.data as {
        results: { id: string }[];
        partial: boolean;
        more: boolean;
      };
      assertEquals(data.results.map((r) => r.id), ["103"]);
      assertEquals(data.partial, true);
      assertEquals(data.more, false);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }

  // 3. Exact limit survival from chat3 ([110, 109]) after chat2 is deleted: clears false more: true and marks partial: true.
  {
    const root = await Deno.makeTempDir();
    try {
      await writeChats(root, {
        chat2: [100, 101, 102, 103, 104, 105, 106, 107, 108],
        chat3: [109, 110],
      });
      const target = deps();
      target.messagesRoot = root;
      target.chatOrder = () => ["chat2", "chat3"];
      target.messageIndex.syncAccount = () =>
        Promise.reject(new Error("index unavailable"));
      let chat3Scanned = false;
      target.isMessageHidden = (_, chat) => {
        if (chat === "chat3") chat3Scanned = true;
        return chat3Scanned && chat === "chat2";
      };
      const reply = await dispatch(
        { cmd: "search", q: "hit", limit: 2 },
        target,
      );
      const data = reply.data as {
        results: { id: string }[];
        partial: boolean;
        more: boolean;
      };
      assertEquals(data.results.map((r) => r.id), ["110", "109"]);
      assertEquals(data.partial, true);
      assertEquals(data.more, false);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }
});
