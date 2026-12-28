import { assertEquals, assertRejects } from "@std/assert";
import type { Client } from "@evex/linejs";
import { fileTargetRefusal, sendArgs } from "./media-rules.ts";
import {
  handlePreLoginClipboardCommand,
  handleSendCommand,
  type SendCommandDeps,
} from "./sendcommands.ts";

function fakeDeps(
  overrides: Partial<SendCommandDeps> = {},
): SendCommandDeps {
  return {
    owner: {
      getChat: () => Promise.resolve(null),
      base: {
        getReqseq: () => Promise.resolve(1),
        talk: {
          sendMessage: () => Promise.resolve({}),
          react: () => Promise.resolve({}),
          unsendMessage: () => Promise.resolve({}),
        },
      },
    } as unknown as Client,
    generation: 1,
    requestId: "req-1",
    commit(publish) {
      if (this.sessionIsCurrent(this.owner, this.generation)) return publish();
    },
    myMid: () => "u" + "0".repeat(32),
    sessionIsCurrent: () => true,
    midKind: (mid) => mid.startsWith("u") ? "user" : "chat",
    isMe: (mid) => mid === "u" + "0".repeat(32),
    members: () => Promise.resolve([]),
    buildMentionMeta: () => undefined,
    sendArgs: (to, text) =>
      ({ to, text }) as unknown as ReturnType<SendCommandDeps["sendArgs"]>,
    sentRequests: { track: (_chat, _requestId, _content, send) => send() },
    localDeletes: { reviveChat: () => false, save: () => Promise.resolve() },
    refreshChat: () => {},
    stickerPackages: () => Promise.resolve([]),
    stickerListRefusal: (e) => ({ ok: false, error: String(e) }),
    sendSticker: () => Promise.resolve({ ok: true }),
    sticonPackages: () => Promise.resolve({ packages: [] }),
    sticonPack: () => Promise.resolve("你沒有這組 LINE 表情貼"),
    reactionPickable: ["UNDO", "NICE", "LOVE", "FUN", "AMAZING", "SAD", "OMG"],
    reactionsByMessage: new Map(),
    warmNames: () => Promise.resolve(),
    resolveName: (mid) => Promise.resolve(mid),
    avatar: () => undefined,
    asMessageId: (raw) => (/^\d+$/.test(raw) ? BigInt(raw) : null),
    messageCursor: (chat, id) =>
      Promise.resolve({
        chat,
        messageId: BigInt(id),
        deliveredTime: 1n,
        from: "u" + "0".repeat(32),
      }),
    fileTargetRefusal: () => null,
    sendFilePath: () => Promise.resolve({ ok: true }),
    forwardMedia: () => Promise.resolve({ ok: true }),
    clipboard: {
      probeForSession: () => Promise.resolve({ ok: false, error: "empty" }),
      consumeForSend: () => Promise.resolve({ ok: true }),
    },
    ...overrides,
  };
}

for (
  const cmd of [
    "send",
    "reply",
    "sendSticker",
    "sendFile",
    "forwardMedia",
    "sendClipboardImage",
  ]
) {
  Deno.test(`${cmd} keeps the send result but cannot revive a chat for another session`, async () => {
    let current = true;
    const writes: string[] = [];
    const deps = fakeDeps({
      sessionIsCurrent: () => current,
      localDeletes: {
        reviveChat: () => {
          writes.push("revive");
          return true;
        },
        save: () => {
          writes.push("save");
          return Promise.resolve();
        },
      },
      refreshChat: () => writes.push("refresh"),
    });
    const reply = handleSendCommand({
      cmd,
      chat: "c1",
      replyTo: "10",
      text: "synthetic",
      path: "file",
    }, deps);
    current = false;
    assertEquals((await reply)?.ok, true);
    assertEquals(writes, []);
  });
}

Deno.test("forwardMedia refuses a chat that takes no files before it fetches", async () => {
  const fetched: unknown[] = [];
  const deps = fakeDeps({
    fileTargetRefusal,
    forwardMedia: (args) => {
      fetched.push(args);
      return Promise.resolve({ ok: true });
    },
  });
  const forward = (to: string) =>
    handleSendCommand(
      { cmd: "forwardMedia", chat: "c1", messageId: "10", to },
      deps,
    );
  assertEquals(await forward("r1"), {
    ok: false,
    error: "多人聊天室（room）暫不支援傳檔案",
  });
  assertEquals((await forward(""))?.ok, false);
  assertEquals(fetched, []);
  assertEquals(await forward("u1"), { ok: true });
  assertEquals(fetched, [
    { chat: "c1", messageId: "10", to: "u1", requestId: "req-1" },
  ]);
});

Deno.test("members command returns the shared lookup and refuses a retired session", async () => {
  let current = true;
  const list = [{ mid: "ustub-member", name: "Stub member" }];
  const chats: string[] = [];
  const deps = fakeDeps({
    sessionIsCurrent: () => current,
    members: (chat) => {
      chats.push(chat);
      return Promise.resolve(list);
    },
  });
  assertEquals(
    await handleSendCommand({ cmd: "members", chat: "cstub-group" }, deps),
    { ok: true, data: list },
  );
  const pending = handleSendCommand(
    { cmd: "members", chat: "cstub-group" },
    deps,
  );
  current = false;
  assertEquals(await pending, { ok: false, error: "尚未登入" });
  assertEquals(chats, ["cstub-group", "cstub-group"]);
});

Deno.test("reactions lists who reacted in LINE's order, and leaves an unknown name empty", async () => {
  const me = "u" + "0".repeat(32);
  const byUser = new Map([["u-sad", "SAD"], [me, "LOVE"], ["u-nice", "NICE"]]);
  const names = new Map([["u-nice", "Nice Person"], [me, "Reader"]]);
  const deps = fakeDeps({
    reactionsByMessage: new Map([["1", byUser]]),
    resolveName: (mid) => {
      // Someone takes theirs back while the names are looked up.
      byUser.delete("u-sad");
      return Promise.resolve(names.get(mid) ?? mid);
    },
    avatar: (mid) => mid === "u-nice" ? "/avatars/nice.jpg" : undefined,
  });
  assertEquals(
    await handleSendCommand(
      { cmd: "reactions", chat: "c1", messageId: "1" },
      deps,
    ),
    {
      ok: true,
      data: [
        {
          mid: "u-nice",
          name: "Nice Person",
          type: "NICE",
          mine: false,
          avatarPath: "/avatars/nice.jpg",
        },
        { mid: me, name: "Reader", type: "LOVE", mine: true },
        { mid: "u-sad", name: "", type: "SAD", mine: false },
      ],
    },
  );
  assertEquals(
    await handleSendCommand(
      { cmd: "reactions", chat: "c1", messageId: "2" },
      deps,
    ),
    { ok: true, data: [] },
  );
});

const PACK = "670e0cce840a8236ddd4ee4c";
const MOON = `sticon:${PACK}:001`, CONY = `sticon:${PACK}:018`;

Deno.test("reactions lists LINE emoji after the six, in the bar's order", async () => {
  const reply = await handleSendCommand(
    { cmd: "reactions", chat: "c1", messageId: "1" },
    fakeDeps({
      reactionsByMessage: new Map([[
        "1",
        new Map([["u-a", CONY], ["u-b", MOON], ["u-c", "SAD"], ["u-d", MOON]]),
      ]]),
    }),
  );
  const rows = reply?.data as { mid: string; url?: string }[];
  assertEquals(rows.map((row) => row.mid), ["u-c", "u-b", "u-d", "u-a"]);
  assertEquals("url" in rows[0], false);
  assertEquals(rows[1].url?.endsWith(`/${PACK}/android/001.png`), true);
});

/** One `react`, against a pack or a refusal, and what LINE was asked. */
async function reactWith(
  pack: { version: number; animated: boolean } | string,
  answer: () => Promise<unknown> = () => Promise.resolve(),
  type = MOON,
) {
  const asked: unknown[] = [];
  const deps = fakeDeps({ sticonPack: () => Promise.resolve(pack) });
  deps.owner.base.talk.react = (args) => {
    asked.push(args);
    return answer() as Promise<void>;
  };
  const reply = await handleSendCommand(
    { cmd: "react", chat: "c1", messageId: "10", type },
    deps,
  );
  return { reply, asked };
}
const pack = { version: 3, animated: false };

Deno.test("sticons says why its packs may be incomplete, for every language", async () => {
  const ask = (error?: string) =>
    handleSendCommand(
      { cmd: "sticons" },
      fakeDeps({
        sticonPackages: () =>
          Promise.resolve({ packages: [], ...(error ? { error } : {}) }),
      }),
    );
  assertEquals(await ask(), { ok: true, data: { packages: [] } });
  const error = "LINE 表情貼清單讀不到：連不上 LINE，稍後重試";
  assertEquals(await ask(error), {
    ok: true,
    data: {
      packages: [],
      error,
      code: "STICONS_LOAD_FAILED",
      params: { detail: "連不上 LINE，稍後重試" },
    },
  });
});

Deno.test("react sends a LINE emoji with what its pack says", async () => {
  const still = await reactWith(pack);
  assertEquals(still.reply, { ok: true });
  assertEquals(still.asked, [{
    id: 10n,
    reaction: { productId: PACK, emojiId: "001", resourceType: 1, version: 3 },
  }]);
  const moving = await reactWith({ ...pack, animated: true, version: 0 });
  assertEquals(moving.asked, [{
    id: 10n,
    reaction: { productId: PACK, emojiId: "001", resourceType: 2, version: 1 },
  }]);
});

Deno.test("react refuses a pack the account lacks, and bad ids, before LINE", async () => {
  const lacking = await reactWith("你沒有這組 LINE 表情貼");
  assertEquals(lacking, {
    reply: { ok: false, error: "你沒有這組 LINE 表情貼" },
    asked: [],
  });
  for (const type of ["sticon:", `sticon:${PACK}`, `sticon:${PACK}:0/1`]) {
    const { reply, asked } = await reactWith(pack, undefined, type);
    assertEquals(reply, { ok: false, error: "不支援的表情" }, type);
    assertEquals(asked, []);
  }
});

Deno.test("LINE's refusal of an emoji is explained and never retried", async () => {
  const refusal = (data: unknown, message = "refused") => () =>
    Promise.reject(Object.assign(new Error(message), { data }));
  for (
    const [answer, error] of [
      [refusal({ code: 121 }), "你沒有這組 LINE 表情貼"],
      [
        refusal({ e: { code: "USER_NOT_STICON_OWNER" } }),
        "你沒有這組 LINE 表情貼",
      ],
      [refusal({}, "Invalid paidReactionType"), "LINE 不接受這個表情貼"],
    ] as const
  ) {
    const { reply, asked } = await reactWith(pack, answer);
    assertEquals(reply, { ok: false, error });
    assertEquals(asked.length, 1);
  }
  // Anything else, a restriction above all, still reaches the dispatcher.
  await assertRejects(
    () => reactWith(pack, refusal({ code: "ABUSE_BLOCK" }, "blocked")),
    Error,
    "blocked",
  );
});

Deno.test("reactions looks up a few missing names at a time", async () => {
  const mids = Array.from({ length: 10 }, (_, i) => `u-${i}`);
  let active = 0, most = 0;
  const reply = await handleSendCommand(
    { cmd: "reactions", chat: "c1", messageId: "1" },
    fakeDeps({
      reactionsByMessage: new Map([
        ["1", new Map(mids.map((mid) => [mid, "NICE"]))],
      ]),
      resolveName: async (mid) => {
        most = Math.max(most, ++active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active--;
        return `Name ${mid}`;
      },
    }),
  );
  assertEquals(most, 4);
  assertEquals(
    (reply?.data as { name: string }[]).map((person) => person.name),
    mids.map((mid) => `Name ${mid}`),
  );
});

Deno.test("reactions gives another account nothing once the session changed", async () => {
  let current = true;
  const pictures: string[] = [];
  const reply = handleSendCommand(
    { cmd: "reactions", chat: "c1", messageId: "1" },
    fakeDeps({
      sessionIsCurrent: () => current,
      reactionsByMessage: new Map([["1", new Map([["u-nice", "NICE"]])]]),
      avatar: (mid) => {
        pictures.push(mid);
        return undefined;
      },
    }),
  );
  current = false;
  assertEquals(await reply, { ok: false, error: "尚未登入" });
  assertEquals(pictures, []);
});

Deno.test("pre-login clipboard command discards only discardClipboardImage", async () => {
  let discarded = "";
  assertEquals(
    await handlePreLoginClipboardCommand(
      { cmd: "ping" },
      "/m",
      () => Promise.resolve(),
    ),
    null,
  );
  assertEquals(
    await handlePreLoginClipboardCommand(
      { cmd: "discardClipboardImage", stage: "stg-1" },
      "/m",
      (_dir, stage) => {
        discarded = stage;
        return Promise.resolve();
      },
    ),
    { ok: true },
  );
  assertEquals(discarded, "stg-1");
});

Deno.test("send handler validates reply target, react type, unsend owner, and members target", async () => {
  assertEquals(await handleSendCommand({ cmd: "ping" }, fakeDeps()), null);
  assertEquals(
    await handleSendCommand(
      { cmd: "reply", chat: "c1", text: "hi" },
      fakeDeps(),
    ),
    { ok: false, error: "沒有指定要回覆哪一則訊息" },
  );
  assertEquals(
    await handleSendCommand(
      { cmd: "react", messageId: "1", type: "ALL" },
      fakeDeps(),
    ),
    { ok: false, error: "不支援的表情" },
  );
  assertEquals(
    await handleSendCommand({ cmd: "members", chat: "u123" }, fakeDeps()),
    { ok: false, error: "這不是群組，沒有成員名單" },
  );
  assertEquals(
    await handleSendCommand(
      { cmd: "unsend", chat: "c1", messageId: "99" },
      fakeDeps({
        messageCursor: () =>
          Promise.resolve({
            chat: "c1",
            messageId: 99n,
            deliveredTime: 1n,
            from: "u-other",
          }),
      }),
    ),
    { ok: false, error: "只能收回自己傳的訊息" },
  );
});

for (const cmd of ["react", "unsend"]) {
  Deno.test(`${cmd} asks LINE only for a message of the chat it names`, async () => {
    const mine = {
      chat: "c1",
      messageId: 10n,
      deliveredTime: 1n,
      from: "u" + "0".repeat(32),
    };
    const run = async (
      chat: string,
      cursor: Awaited<ReturnType<SendCommandDeps["messageCursor"]>>,
      current = true,
    ) => {
      let asked = 0;
      const ask = () => {
        asked++;
        return Promise.resolve();
      };
      const deps = fakeDeps({
        sessionIsCurrent: () => current,
        messageCursor: () => Promise.resolve(cursor),
      });
      deps.owner.base.talk.react = ask;
      deps.owner.base.talk.unsendMessage = ask;
      const reply = await handleSendCommand(
        { cmd, chat, messageId: "10", type: "NICE" },
        deps,
      );
      return { reply, asked };
    };
    const refused = (error: string) => ({
      reply: { ok: false, error },
      asked: 0,
    });
    assertEquals(await run("c1", mine), { reply: { ok: true }, asked: 1 });
    assertEquals(await run("c2", mine), refused("訊息不在這個聊天室"));
    assertEquals(await run("", mine), refused("訊息不在這個聊天室"));
    assertEquals(await run("c1", undefined), refused("訊息不在快取裡"));
    assertEquals(
      await run("c1", { ...mine, deleted: true }),
      refused("訊息不在快取裡"),
    );
    assertEquals(await run("c1", mine, false), refused("尚未登入"));
  });
}

Deno.test("a send keeps its request token off the wire and binds LINE's message id", async () => {
  const wire: unknown[] = [];
  const tracked: unknown[] = [];
  const deps = fakeDeps({
    owner: {
      base: {
        talk: {
          sendMessage: (args: unknown) => {
            wire.push(args);
            return Promise.resolve({ id: "7001" });
          },
        },
      },
    } as unknown as Client,
    sendArgs,
    sentRequests: {
      async track(chat, requestId, content, send, messageIdOf) {
        const result = await send();
        tracked.push({ chat, requestId, content, id: messageIdOf(result) });
        return result;
      },
    },
  });
  const reply = await handleSendCommand(
    { cmd: "send", chat: "c1", text: "hi" },
    deps,
  );
  assertEquals(reply, { ok: true });
  assertEquals(wire, [{ to: "c1", text: "hi" }]);
  assertEquals(tracked, [{
    chat: "c1",
    requestId: "req-1",
    content: { contentType: "NONE", text: "hi" },
    id: "7001",
  }]);
});

Deno.test("a sticker send is tracked by its sticker id", async () => {
  const tracked: unknown[] = [];
  const deps = fakeDeps({
    sentRequests: {
      async track(chat, requestId, content, send, messageIdOf) {
        const result = await send();
        tracked.push({ chat, requestId, content, id: messageIdOf(result) });
        return result;
      },
    },
    owner: {
      base: {
        talk: { sendMessage: () => Promise.resolve({ id: "7002" }) },
      },
    } as unknown as Client,
    sendSticker: async (_req, _packages, send) => {
      await send(
        {
          to: "c1",
          contentType: "STICKER",
          contentMetadata: { STKID: "13", STKPKGID: "1", STKVER: "1" },
        } as unknown as Parameters<typeof send>[0],
      );
      return { ok: true };
    },
  });
  const reply = await handleSendCommand(
    { cmd: "sendSticker", chat: "c1", packageId: "1", stickerId: "13" },
    deps,
  );
  assertEquals(reply, { ok: true });
  assertEquals(tracked, [{
    chat: "c1",
    requestId: "req-1",
    content: { contentType: "STICKER", sticker: "13" },
    id: "7002",
  }]);
});
