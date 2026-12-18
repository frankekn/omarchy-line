import { assertEquals } from "@std/assert";
import { handleQueryCommand, type QueryCommandDeps } from "./querycommands.ts";
import type { Json } from "./types.ts";

function deps(overrides: Partial<QueryCommandDeps> = {}): QueryCommandDeps {
  return {
    messageStore: { flush: () => Promise.resolve() },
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
    },
    messagesRoot: "/state/messages",
    isCurrent: () => true,
    myMid: () => "me",
    chatOrder: () => ["u1"],
    isChatMid: (mid) => mid === "u1",
    isHidden: () => false,
    isMessageHidden: () => false,
    nameOf: (mid) => mid === "u2" ? "Other" : undefined,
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

for (const cmd of ["search", "recalled"]) {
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
    const result = await dispatch({ cmd, q: "hit" }, target);
    assertEquals(names, []);
    assertEquals(result, { ok: false, error: "尚未登入" });
  });
}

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
    },
    messageStore: {
      flush: () => {
        calls.push("flush");
        return Promise.resolve();
      },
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
