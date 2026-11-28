import { assertEquals } from "@std/assert";
import type { Client } from "@evex/linejs";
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
    mediaDir: "/nonexistent-enil-send-test",
    myMid: () => "u" + "0".repeat(32),
    sessionIsCurrent: () => true,
    midKind: (mid) => mid.startsWith("u") ? "user" : "chat",
    isMe: (mid) => mid === "u" + "0".repeat(32),
    memberCache: new Map(),
    membersTtlMs: 60_000,
    warmNames: () => Promise.resolve(),
    resolveName: (mid) => Promise.resolve(mid),
    buildMentionMeta: () => undefined,
    sendArgs: (to, text) =>
      ({ to, text }) as unknown as ReturnType<SendCommandDeps["sendArgs"]>,
    localDeletes: { reviveChat: () => false, save: () => Promise.resolve() },
    refreshChat: () => {},
    stickerPackages: () => Promise.resolve([]),
    stickerListRefusal: (e) => ({ ok: false, error: String(e) }),
    sendSticker: () => Promise.resolve({ ok: true }),
    reactionPickable: ["UNDO", "NICE", "LOVE", "FUN", "AMAZING", "SAD", "OMG"],
    asMessageId: (raw) => (/^\d+$/.test(raw) ? BigInt(raw) : null),
    cursors: new Map(),
    fileTargetRefusal: () => null,
    sendFilePath: () => Promise.resolve({ ok: true }),
    clipboard: {
      stageTtlMs: 30_000,
      sessions: new Map(),
      wlPaste: () =>
        Promise.resolve({ code: 0, stdout: new Uint8Array(), stderr: "" }),
      clipboardStage: () => Promise.resolve({ ok: false, error: "empty" }),
      discardClipboardStage: () => Promise.resolve(),
      discardBoundClipboardStage: () => Promise.resolve(),
      expireClipboardStage: () => {},
      claimClipboardStageBinding: () => "missing",
      sendClipboardImageRequest: () => Promise.resolve({ ok: true }),
    },
    ...overrides,
  };
}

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
  const cursors = new Map([
    [
      "99",
      {
        chat: "c1",
        messageId: 99n,
        deliveredTime: 1n,
        from: "u-other",
        deleted: false,
      },
    ],
  ]);
  assertEquals(
    await handleSendCommand(
      { cmd: "unsend", messageId: "99" },
      fakeDeps({ cursors }),
    ),
    { ok: false, error: "只能收回自己傳的訊息" },
  );
});
