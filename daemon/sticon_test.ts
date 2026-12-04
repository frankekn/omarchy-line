/**
 * parseSticonMeta(): LINE emoji (sticons) in REPLACE contentMetadata.
 *
 *   deno test -A sticon_test.ts
 *
 * LINE keeps a readable stand-in in the text and puts the emoji ranges in
 * REPLACE.sticon.resources as numeric S/E. They are UTF-16 offsets into the
 * same JS string the clients render, like a MENTION's.
 */
import { assertEquals } from "@std/assert";
import { parseSticonMeta } from "./modules/protocol.ts";

const PRODUCT = "5ac1bfd5040ab15980c9b435";
const url = (product: string, id: string) =>
  `https://stickershop.line-scdn.net/sticonshop/v1/sticon/${product}/android/${id}.png`;

function meta(resources: unknown): Record<string, unknown> {
  return { REPLACE: JSON.stringify({ sticon: { resources } }) };
}

Deno.test("sticons index the text in UTF-16 code units", () => {
  const text = "😀 hi (brown)";
  const start = text.indexOf("(brown)");
  assertEquals(start, 6);
  const found = parseSticonMeta(
    meta([{
      S: start,
      E: text.length,
      productId: PRODUCT,
      sticonId: "001",
      version: 1,
      resourceType: "STATIC",
    }]),
    text,
  );
  assertEquals(found, [{ start, end: text.length, url: url(PRODUCT, "001") }]);
  assertEquals(text.slice(found[0].start, found[0].end), "(brown)");
});

Deno.test("sticons come back sorted, and an overlap keeps the first", () => {
  const text = "(a)(b)(c)";
  const found = parseSticonMeta(
    meta([
      { S: 6, E: 9, productId: PRODUCT, sticonId: "003" },
      { S: 0, E: 3, productId: PRODUCT, sticonId: "001" },
      { S: 2, E: 5, productId: PRODUCT, sticonId: "002" },
    ]),
    text,
  );
  assertEquals(found.map((s) => [s.start, s.end]), [[0, 3], [6, 9]]);
});

Deno.test("decimal-string offsets are read like a mention's", () => {
  const found = parseSticonMeta(
    meta([{ S: "0", E: "3", productId: "12345", sticonId: "7" }]),
    "(a)",
  );
  assertEquals(found, [{ start: 0, end: 3, url: url("12345", "7") }]);
});

Deno.test("a malformed sticon costs only its own image", () => {
  const text = "(a)(b)";
  const good = { S: 3, E: 6, productId: PRODUCT, sticonId: "002" };
  const found = parseSticonMeta(
    meta([
      null,
      "x",
      { S: 0, E: 3, productId: "../../x", sticonId: "001" },
      { S: 0, E: 3, productId: PRODUCT, sticonId: "1/2" },
      { S: 0, E: 3, productId: PRODUCT },
      { S: 0, E: 9, productId: PRODUCT, sticonId: "001" },
      { S: 3, E: 3, productId: PRODUCT, sticonId: "001" },
      { S: -1, E: 2, productId: PRODUCT, sticonId: "001" },
      { S: 1.5, E: 3, productId: PRODUCT, sticonId: "001" },
      { S: true, E: 3, productId: PRODUCT, sticonId: "001" },
      good,
    ]),
    text,
  );
  assertEquals(found, [{ start: 3, end: 6, url: url(PRODUCT, "002") }]);
});

Deno.test("metadata without usable REPLACE yields nothing", () => {
  assertEquals(parseSticonMeta(undefined, "(a)"), []);
  assertEquals(parseSticonMeta({}, "(a)"), []);
  assertEquals(parseSticonMeta({ REPLACE: "{not json" }, "(a)"), []);
  assertEquals(parseSticonMeta({ REPLACE: "null" }, "(a)"), []);
  assertEquals(parseSticonMeta({ REPLACE: '{"sticon":{}}' }, "(a)"), []);
  assertEquals(parseSticonMeta({ REPLACE: 3 }, "(a)"), []);
});
