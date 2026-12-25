/** Which rows a revalidated history page puts in the event ring. */
import { assertEquals } from "@std/assert";
import { historyDelta } from "./modules/protocol.ts";
import type { PluginMessage } from "./modules/types.ts";

function row(id: string, extra: Partial<PluginMessage> = {}): PluginMessage {
  return { id, text: `t${id}`, ...extra } as PluginMessage;
}

Deno.test("an unchanged page carries nothing", () => {
  const page = [row("1"), row("2"), row("3")];
  assertEquals(historyDelta(page, page.map((m) => ({ ...m }))), []);
});

Deno.test("only rows that are new or changed are carried", () => {
  const served = [
    row("1"),
    row("2", { readBy: { count: 1, all: false } }),
    row("3"),
  ];
  const fresh = [
    row("1"),
    row("2", { readBy: { count: 2, all: false } }), // read count moved
    row("3", { unsent: true }), // recalled
    row("4"), // arrived while away
  ];
  assertEquals(historyDelta(served, fresh).map((m) => m.id), ["2", "3", "4"]);
});

Deno.test("a different page length with the same rows carries nothing", () => {
  const served = [row("0"), row("1"), row("2")];
  assertEquals(historyDelta(served, [row("1"), row("2")]), []);
});

Deno.test("a sticker that gained its sound is carried", () => {
  const sound = { stickerSoundUrl: "https://example.org/sticker_sound.m4a" };
  const served = [row("1"), row("2", sound)];
  assertEquals(
    historyDelta(served, [row("1", sound), row("2", sound)]).map((m) => m.id),
    ["1"],
  );
});

Deno.test("a reaction swapped for another is carried", () => {
  const reacted = (type: string) =>
    row("1", { reactions: [{ type, count: 1, mine: false }] });
  assertEquals(historyDelta([reacted("NICE")], [reacted("NICE")]), []);
  assertEquals(historyDelta([reacted("NICE")], [reacted("LOVE")]).length, 1);
});

Deno.test("a LINE emoji swapped behind the same text is carried", () => {
  const emoji = (id: string) => ({
    start: 0,
    end: 4,
    url:
      `https://stickershop.line-scdn.net/sticonshop/v1/sticon/1/android/${id}.png`,
  });
  const served = [row("1", { text: "(ok)", sticons: [emoji("001")] })];
  const same = [row("1", { text: "(ok)", sticons: [emoji("001")] })];
  const swapped = [row("1", { text: "(ok)", sticons: [emoji("002")] })];
  assertEquals(historyDelta(served, same), []);
  assertEquals(historyDelta(served, swapped).map((m) => m.id), ["1"]);
});
