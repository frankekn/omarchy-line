import { assertEquals } from "@std/assert";
import { loadPlainGroups, parsePlainGroups } from "./plain-groups.ts";

const A = "c4d3698b26feb6315425564e01cbb2623";

Deno.test("plain-groups: missing or malformed files mean no exceptions", () => {
  assertEquals(parsePlainGroups(undefined).size, 0);
  assertEquals(parsePlainGroups("{").size, 0);
  assertEquals(parsePlainGroups('{"a":1}').size, 0);
  assertEquals(loadPlainGroups("/nonexistent-enil-dir").size, 0);
});

Deno.test("plain-groups: only exact group MIDs are accepted", () => {
  assertEquals(
    [...parsePlainGroups(
      JSON.stringify([A, "u" + A.slice(1), "r123", A + "x", 7]),
    )],
    [A],
  );
});

Deno.test("plain-groups: reads from an isolated state dir", async () => {
  const dir = await Deno.makeTempDir();
  await Deno.writeTextFile(`${dir}/plain-groups.json`, JSON.stringify([A]));
  assertEquals([...loadPlainGroups(dir)], [A]);
  await Deno.remove(dir, { recursive: true });
});
