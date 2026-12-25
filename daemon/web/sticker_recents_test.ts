import { assertEquals } from "@std/assert";
import { makeRecentStickers } from "./public/js/sticker-recents.js";

function storage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}
type Recents = ReturnType<typeof makeRecentStickers>;
const ids = (recents: Recents, account: string) =>
  recents.read(account).map((row: { stickerId: string }) => row.stickerId);

Deno.test("the newest sticker comes first, once, and sixteen are kept", () => {
  const store = storage();
  const recents = makeRecentStickers(() => store as unknown as Storage);
  for (let i = 1; i <= 20; i++) recents.add("me", "1", String(i));
  recents.add("me", "1", "10");
  assertEquals(ids(recents, "me"), [
    ...["10", "20", "19", "18", "17", "16", "15", "14", "13", "12", "11"],
    ...["9", "8", "7", "6", "5"],
  ]);
  // The same id in another pack is another sticker.
  recents.add("me", "2", "10");
  assertEquals(ids(recents, "me").slice(0, 2), ["10", "10"]);
});

Deno.test("each account has its own list, and a logout forgets only that one", () => {
  const store = storage();
  const recents = makeRecentStickers(() => store as unknown as Storage);
  recents.add("me", "1", "4");
  recents.add("other", "1", "5");
  recents.add("", "1", "6");
  assertEquals(ids(recents, "me"), ["4"]);
  recents.forget("me");
  recents.forget("");
  assertEquals(ids(recents, "me"), []);
  assertEquals(ids(recents, "other"), ["5"]);
  assertEquals(store.values.size, 1);
});

Deno.test("LINE emoji have a list of their own beside the stickers", () => {
  const store = storage();
  const stickers = makeRecentStickers(() => store as unknown as Storage);
  const emoji = makeRecentStickers(() => store as unknown as Storage, "emoji:");
  stickers.add("me", "1", "4");
  emoji.add("me", "1", "001");
  assertEquals(ids(stickers, "me"), ["4"]);
  emoji.forget("me");
  assertEquals(ids(emoji, "me"), []);
  assertEquals(ids(stickers, "me"), ["4"]);
});

Deno.test("a damaged or blocked storage is an empty list", () => {
  const store = storage();
  const recents = makeRecentStickers(() => store as unknown as Storage);
  recents.add("me", "1", "4");
  const [key] = store.values.keys();
  for (const bad of ["{", "null", "7", '{"a":1}', '[1,null,{"packageId":1}]']) {
    store.values.set(key, bad);
    assertEquals(ids(recents, "me"), [], bad);
  }
  const blocked = makeRecentStickers(() => {
    throw new Error("blocked");
  });
  blocked.add("me", "1", "4");
  blocked.forget("me");
  assertEquals(ids(blocked, "me"), []);
});
