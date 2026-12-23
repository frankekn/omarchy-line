import "../statehome_helper.ts";
import { assertEquals } from "@std/assert";
import type { Client } from "@evex/linejs";
import { TalkMessage } from "../vendor/linejs/packages/linejs/client/features/message/talk.ts";
import { toPluginMessage } from "./messages.ts";
import { photoGroupOf } from "./protocol.ts";
import { parseRichImage } from "./richimage.ts";

const markup = {
  canvas: { width: 1040, height: 520, initialScene: "scene1" },
  images: { image1: { x: 0, y: 0, w: 1040, h: 520 } },
  actions: {
    open: {
      type: "web",
      text: "Open the\n sale",
      params: { linkUri: "https://example.com/sale" },
    },
    plain: {
      type: "web",
      text: "",
      params: { linkUri: "https://shop.example.com/x" },
    },
    unsafe: { type: "web", text: "no", params: { linkUri: "javascript:1" } },
    say: { type: "sendMessage", text: "hi", params: { text: "hi" } },
  },
  scenes: {
    scene1: {
      draws: [{ image: "image1", x: 0, y: 0, w: 1040, h: 520 }],
      listeners: [
        { type: "touch", params: [0, 0, 520, 520], action: "open" },
        { type: "touch", params: [520, 0, 9000, 520], action: "plain" },
        { type: "touch", params: [0, 0, 10, 10], action: "unsafe" },
        { type: "touch", params: [0, 0, 10, 10], action: "say" },
        { type: "touch", params: [0, 0, 10, 10], action: "missing" },
        { type: "touch", params: [0, 0, 0, 10], action: "open" },
        { type: "touch", params: ["a", 0, 10, 10], action: "open" },
        { type: "touch", params: [0, 0], action: "open" },
      ],
    },
  },
};
const meta = {
  ALT_TEXT: "Winter sale",
  DOWNLOAD_URL: "https://example.com/rich/abc",
  MARKUP_JSON: JSON.stringify(markup),
  SPEC_REV: "1",
};
const picture = {
  image: "https://example.com/rich/abc/1040",
  width: 1040,
  height: 520,
  areas: [
    {
      label: "Open the sale",
      url: "https://example.com/sale",
      x: 0,
      y: 0,
      width: 520,
      height: 520,
    },
    {
      label: "shop.example.com",
      url: "https://shop.example.com/x",
      x: 520,
      y: 0,
      width: 520,
      height: 520,
    },
  ],
};

function message(contentType: string, contentMetadata: Record<string, string>) {
  const tm = new TalkMessage({
    client: {} as Client,
    raw: {
      id: "42",
      from: "peer",
      to: "me",
      toType: "USER",
      createdTime: 1,
      contentType,
      contentMetadata,
    } as never,
  });
  return toPluginMessage(tm as never, "u1", false, null);
}

Deno.test("a rich message carries its picture, its words and its tappable areas", async () => {
  const out = await message("RICH", meta);
  assertEquals(out.altText, "Winter sale");
  assertEquals(out.richImage, picture);
  assertEquals(out.text, "");
  const recalled = await message("RICH", { ...meta, UNSENT: "true" });
  assertEquals(recalled.richImage, undefined);
  assertEquals(recalled.altText, undefined);
});

Deno.test("rich pictures survive broken markup and refuse unsafe addresses", () => {
  assertEquals(
    parseRichImage({ ...meta, MARKUP_JSON: JSON.stringify(meta.MARKUP_JSON) }),
    picture,
  );
  for (const MARKUP_JSON of ["{", "null", "[]", undefined, 3]) {
    assertEquals(parseRichImage({ ...meta, MARKUP_JSON }), {
      ...picture,
      width: 1040,
      height: 1040,
      areas: [],
    });
  }
  // LINE appends the width even after a query, and senders rely on that.
  assertEquals(
    parseRichImage({ DOWNLOAD_URL: "https://example.com/a.png?_ignored=" })
      ?.image,
    "https://example.com/a.png?_ignored=/1040",
  );
  for (
    const DOWNLOAD_URL of [
      undefined,
      "",
      "http://example.com/a",
      "javascript:alert(1)",
      "https://user:pw@example.com/a",
      "https://example.com/" + "a".repeat(5000),
    ]
  ) assertEquals(parseRichImage({ ...meta, DOWNLOAD_URL }), null);
});

Deno.test("photos sent in one go say which set they belong to", async () => {
  const group = { GID: "14413068866269", GSEQ: "3", GTOTAL: "5" };
  assertEquals((await message("IMAGE", group)).photoGroup, {
    id: "14413068866269",
    index: 3,
    total: 5,
  });
  assertEquals((await message("NONE", group)).photoGroup, undefined);
  for (
    const bad of [
      {},
      { GID: "0", GSEQ: "1", GTOTAL: "5" },
      { GID: "a b", GSEQ: "1", GTOTAL: "5" },
      { GID: "9", GSEQ: "0", GTOTAL: "5" },
      { GID: "9", GSEQ: "6", GTOTAL: "5" },
      { GID: "9", GSEQ: "1", GTOTAL: "1" },
      { GID: "9", GSEQ: "1.5", GTOTAL: "5" },
      { GID: "9", GSEQ: "1" },
    ]
  ) assertEquals(photoGroupOf(bad), null);
});
