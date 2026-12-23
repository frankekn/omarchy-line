import "../statehome_helper.ts";
import { assert, assertEquals } from "@std/assert";
import type { Client } from "@evex/linejs";
import { TalkMessage } from "../vendor/linejs/packages/linejs/client/features/message/talk.ts";
import { parseFlex } from "./flex.ts";
import { toPluginMessage } from "./messages.ts";

const card = {
  type: "bubble",
  hero: { type: "image", url: "https://example.com/hero.png" },
  body: {
    type: "box",
    layout: "vertical",
    contents: [
      { type: "text", text: "Dinner on Friday" },
      {
        type: "box",
        layout: "baseline",
        contents: [
          { type: "icon", url: "https://example.com/star.png" },
          { type: "text", text: "19:00" },
          { type: "text", text: "Table for 4" },
        ],
      },
      { type: "text", contents: [{ text: "See " }, { text: "you" }] },
    ],
  },
  footer: {
    type: "box",
    layout: "vertical",
    contents: [
      {
        type: "button",
        action: { type: "uri", label: "Map", uri: "https://example.com/map" },
      },
      {
        type: "button",
        action: { type: "message", label: "I will come", text: "yes" },
      },
    ],
  },
};

Deno.test("a FLEX card delivered as LINE's JSON string keeps pictures, words and links", async () => {
  const tm = new TalkMessage({
    client: {} as Client,
    raw: {
      id: "42",
      from: "peer",
      to: "me",
      toType: "USER",
      createdTime: 1,
      contentType: "FLEX",
      contentMetadata: { FLEX_JSON: JSON.stringify(card), ALT_TEXT: "alt" },
    } as never,
  });
  const message = await toPluginMessage(tm as never, "u1", false, null);
  assertEquals(message.altText, "alt");
  assertEquals(message.flexImages, ["https://example.com/hero.png"]);
  assertEquals(
    message.flexText,
    "Dinner on Friday\n19:00 Table for 4\nSee you\nI will come",
  );
  assertEquals(message.flexLinks, [
    { label: "Map", url: "https://example.com/map" },
  ]);
});

Deno.test("FLEX parsing drops unsafe targets and survives malformed or oversized cards", () => {
  const empty = { images: [], text: "", links: [] };
  for (const bad of ["{", "null", "[]", null, undefined, 3, { type: "x" }]) {
    assertEquals(parseFlex(bad), empty);
  }
  const link = (uri: string) => ({
    type: "button",
    action: { type: "uri", label: "Go", uri },
  });
  const unsafe = parseFlex({
    type: "bubble",
    body: {
      type: "box",
      contents: [
        link("javascript:alert(1)"),
        link("http://example.com/"),
        link("line://ti/p/x"),
        link("https://user:pass@example.com/"),
        { type: "image", url: "http://example.com/a.png" },
        { type: "image", url: "data:image/png;base64,AA" },
      ],
    },
  });
  assertEquals(unsafe.images, []);
  assertEquals(unsafe.links, []);

  let deep: Record<string, unknown> = { type: "text", text: "too deep" };
  for (let i = 0; i < 5_000; i++) deep = { type: "box", contents: [deep] };
  assertEquals(parseFlex(deep), empty);
  const wide = parseFlex({
    type: "carousel",
    contents: Array.from({ length: 6_000 }, (_, i) => ({
      type: "bubble",
      hero: { type: "image", url: `https://example.com/${i}.png` },
      body: { type: "text", text: "word ".repeat(10) },
    })),
  });
  assert(wide.images.length <= 50);
  assert(Array.from(wide.text).length <= 4_001);
});

const linkButton = (label: string, uri: string) => ({
  type: "button",
  action: { type: "uri", label, uri },
});

Deno.test("buttons that open the same page keep their own labels", () => {
  const page = "https://example.com/order";
  const parsed = parseFlex({
    type: "bubble",
    body: {
      type: "box",
      layout: "vertical",
      action: { type: "uri", uri: page },
      contents: [{ type: "text", text: "Order 7" }],
    },
    footer: {
      type: "box",
      layout: "vertical",
      // The area around the buttons opens the same page and adds nothing.
      action: { type: "uri", label: "Open", uri: page },
      contents: [
        linkButton("View order", page),
        linkButton("Book again", page),
        linkButton("View order", page),
      ],
    },
  });
  assertEquals(parsed.links, [
    { label: "Order 7", url: page },
    { label: "View order", url: page },
    { label: "Book again", url: page },
  ]);
  assertEquals(parsed.text, "Order 7");
});

Deno.test("a button past the link limit keeps its label in the text", () => {
  const parsed = parseFlex({
    type: "box",
    layout: "vertical",
    contents: Array.from(
      { length: 22 },
      (_, i) => linkButton(`Page ${i}`, `https://example.com/${i}`),
    ),
  });
  assertEquals(parsed.links.length, 20);
  assertEquals(parsed.text, "Page 20\nPage 21");
});

Deno.test("every bubble of a carousel keeps its page, however many buttons it has", () => {
  const pages = Array.from(
    { length: 12 },
    (_, i) => `https://shop.example/${i}`,
  );
  const carousel = (buttons: string[]) =>
    parseFlex({
      type: "carousel",
      contents: pages.map((uri) => ({
        type: "bubble",
        hero: {
          type: "image",
          url: "https://example.com/a.png",
          action: { type: "uri", uri },
        },
        footer: {
          type: "box",
          contents: buttons.map((label) => linkButton(label, uri)),
        },
      })),
    });
  for (const count of [1, 2, 8]) {
    const buttons = Array.from({ length: count }, (_, i) => `Button ${i}`);
    const { links } = carousel(buttons);
    assertEquals([...new Set(links.map((link) => link.url))], pages);
    // The picture's host name gives way to the first button's words.
    assertEquals(links[0], { label: "Button 0", url: pages[0] });
    assert(links.every((link) => link.label !== "shop.example"));
    assert(links.length <= 52);
  }
  assertEquals(carousel([]).links[0], {
    label: "shop.example",
    url: pages[0],
  });
});
