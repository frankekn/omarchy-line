// What a reply shows of the message it quotes.
import "../statehome_helper.ts";
import { assertEquals } from "@std/assert";
import { replySources } from "./caches.ts";
import { finalizeMessageState } from "./messages.ts";
import type { PluginMessage } from "./types.ts";

const CHAT = "c1";
const STICKER = "https://example.org/sticker.png";

function message(
  id: string,
  extra: Partial<PluginMessage> = {},
): PluginMessage {
  return {
    id,
    chat: CHAT,
    from: "peer",
    fromName: "Peer",
    text: "",
    time: 1,
    contentType: "NONE",
    decryptFailed: false,
    hasMedia: false,
    unsent: false,
    mediaState: "ok",
    ...extra,
  };
}

/** The quote of a reply to `original`, after both were converted. */
function quoteAfter(original: PluginMessage) {
  finalizeMessageState(original, { id: original.id }, CHAT);
  const reply = message("2", { text: "reply" });
  finalizeMessageState(reply, {
    id: "2",
    relatedMessageId: original.id,
    messageRelationType: "REPLY",
  }, CHAT);
  return reply.replyTo;
}

Deno.test("a quoted photo or sticker says what it is", () => {
  replySources.clear();
  assertEquals(quoteAfter(message("1", { contentType: "IMAGE" })), {
    id: "1",
    fromName: "Peer",
    text: "",
    contentType: "IMAGE",
  });
  assertEquals(
    quoteAfter(
      message("1", { contentType: "STICKER", stickerUrl: STICKER }),
    ),
    {
      id: "1",
      fromName: "Peer",
      text: "",
      contentType: "STICKER",
      stickerUrl: STICKER,
    },
  );
  replySources.clear();
});

Deno.test("a recalled sticker leaves no kind or picture in a quote", () => {
  replySources.clear();
  // LINE keeps the type and the metadata of a recalled message.
  const quote = quoteAfter(message("1", {
    contentType: "STICKER",
    stickerUrl: STICKER,
    unsent: true,
    mediaState: "unsent",
    text: "已收回訊息",
  }));
  assertEquals(quote, { id: "1", fromName: "Peer", text: "已收回訊息" });
  replySources.clear();
});
