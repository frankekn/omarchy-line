import { assertEquals } from "@std/assert";
import {
  CATEGORY_CHATS_MAX,
  CATEGORY_MAX,
  categoryStamped,
  createCategoryStore,
  handleCategoryCommand,
} from "./categories.ts";
import type { Json } from "./types.ts";

const isChatMid = (mid: string) => /^[A-Za-z0-9_-]{1,128}$/.test(mid);
const fresh = () => createCategoryStore("/nonexistent", isChatMid);

Deno.test("a chat sits in one category, and moving it leaves the old one empty but kept", () => {
  const s = fresh();
  assertEquals(s.assign("u1", " 工作 "), true);
  assertEquals(s.assign("u1", "工作"), false);
  assertEquals(s.assign("u1", "家人"), true);
  assertEquals(s.list(), [
    { name: "工作", chats: [] },
    { name: "家人", chats: ["u1"] },
  ]);
  assertEquals(s.assign("u1", null), true);
  assertEquals(s.of("u1"), undefined);
  assertEquals(s.assign("u1", null), false);
});

Deno.test("limits follow LINE desktop and refuse without changing anything", () => {
  const s = fresh();
  for (let i = 0; i < CATEGORY_MAX; i++) s.assign(`u${i}`, `c${i}`);
  assertEquals(s.assign("u99", "one-too-many"), {
    error: `最多 ${CATEGORY_MAX} 個分類`,
  });
  assertEquals(s.of("u99"), undefined);
  const t = fresh();
  for (let i = 0; i < CATEGORY_CHATS_MAX; i++) t.assign(`m${i}`, "full");
  t.assign("u1", "other");
  assertEquals(t.assign("u1", "full"), {
    error: `「full」已經有 ${CATEGORY_CHATS_MAX} 間聊天室`,
  });
  assertEquals(t.of("u1"), "other");
});

Deno.test("names: reserved, empty, too long and duplicate names are refused", () => {
  const s = fresh();
  assertEquals(typeof s.assign("u1", "群組"), "object");
  assertEquals(typeof s.assign("u1", "★ 釘選"), "object");
  assertEquals(typeof s.assign("u1", "x".repeat(21)), "object");
  assertEquals(s.assign("u1", "工".repeat(20)), true);
  s.assign("u2", "家人");
  assertEquals(s.rename("家人", "工".repeat(20)), {
    error: `已經有「${"工".repeat(20)}」這個分類`,
  });
  assertEquals(s.rename("家人", "家"), true);
  assertEquals(s.of("u2"), "家");
  assertEquals(s.rename("nope", "x"), { error: "沒有這個分類" });
});

Deno.test("delete frees its chats; move reorders and clamps", () => {
  const s = fresh();
  s.assign("u1", "a");
  s.assign("u2", "b");
  s.assign("u3", "c");
  assertEquals(s.move("c", 0), true);
  assertEquals(s.move("a", 99), true);
  assertEquals(s.names(), ["c", "b", "a"]);
  assertEquals(s.remove("b"), true);
  assertEquals(s.remove("b"), false);
  assertEquals(s.of("u2"), undefined);
  assertEquals(s.forget("u3"), true);
  assertEquals(s.list(), [{ name: "c", chats: [] }, {
    name: "a",
    chats: ["u1"],
  }]);
});

Deno.test("stamping copies rows and touches only chats in a category", () => {
  const s = fresh();
  s.assign("u1", "工作");
  const rows = [{ mid: "u1" }, { mid: "u2" }];
  const out = categoryStamped(rows, s);
  assertEquals(out, [{ mid: "u1", category: "工作" }, { mid: "u2" }]);
  assertEquals(rows[0], { mid: "u1" });
  assertEquals(out[1] === rows[1], true);
});

Deno.test("save and load round-trip; a hand-edited file is cut back to valid", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/categories.json`;
  try {
    const s = createCategoryStore(path, isChatMid);
    s.assign("u1", "工作");
    s.assign("c1", "家人");
    s.remove("家人");
    s.assign("c1", "家人");
    await s.save();
    const back = createCategoryStore(path, isChatMid);
    await back.load();
    assertEquals(back.list(), s.list());
    assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);

    await Deno.writeTextFile(
      path,
      JSON.stringify({
        categories: [
          { name: "工作", chats: ["u1", "u1", "../x", 3] },
          { name: "工作", chats: ["u2"] },
          { name: "群組", chats: ["u3"] },
          { name: "家人", chats: ["u1", "c1"] },
          "junk",
        ],
      }),
    );
    const cut = createCategoryStore(path, isChatMid);
    await cut.load();
    assertEquals(cut.list(), [
      { name: "工作", chats: ["u1"] },
      { name: "家人", chats: ["c1"] },
    ]);
    await Deno.writeTextFile(path, "{not json");
    await cut.load(); // unreadable: keeps what it had, does not throw
    assertEquals(cut.names(), ["工作", "家人"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("commands: errors are refusals, repeats skip the write, changes run it once", async () => {
  const s = fresh();
  let writes = 0;
  const run = (req: Json) =>
    handleCategoryCommand(req, s, isChatMid, () => {
      writes++;
      return Promise.resolve();
    });
  assertEquals(run({ cmd: "pin", chat: "u1" }), null);
  assertEquals(await run({ cmd: "setCategory" }), {
    ok: false,
    error: "沒有指定是哪一間聊天室",
  });
  assertEquals(await run({ cmd: "setCategory", chat: "../x", category: "a" }), {
    ok: false,
    error: "不支援的聊天室",
  });
  assertEquals(
    await run({ cmd: "setCategory", chat: "u1", category: "工作" }),
    {
      ok: true,
    },
  );
  assertEquals(
    await run({ cmd: "setCategory", chat: "u1", category: "工作" }),
    {
      ok: true,
    },
  );
  assertEquals(writes, 1);
  assertEquals(await run({ cmd: "categories" }), {
    ok: true,
    data: { categories: [{ name: "工作", chats: ["u1"] }] },
  });
  assertEquals(await run({ cmd: "moveCategory", name: "工作", index: "0" }), {
    ok: false,
    error: "index 必須是整數",
  });
  assertEquals(await run({ cmd: "renameCategory", name: "工作", to: "群組" }), {
    ok: false,
    error: "「群組」是保留的分區名稱",
  });
  assertEquals(await run({ cmd: "setCategory", chat: "u1", category: "  " }), {
    ok: true,
  });
  assertEquals(s.of("u1"), undefined);
  assertEquals(await run({ cmd: "deleteCategory", name: "工作" }), {
    ok: true,
  });
  assertEquals(await run({ cmd: "deleteCategory", name: "工作" }), {
    ok: true,
  });
  assertEquals(writes, 3);
});
