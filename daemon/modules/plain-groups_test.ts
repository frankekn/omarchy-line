import { assert, assertEquals } from "@std/assert";
import { loadPlainGroups, parsePlainGroups } from "./plain-groups.ts";

const A = "c4d3698b26feb6315425564e01cbb2623";

function captureErrors(run: () => void): string[] {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...a: unknown[]) => logged.push(a.join(" "));
  try {
    run();
  } finally {
    console.error = original;
  }
  return logged;
}

Deno.test("plain-groups: missing or malformed files mean no exceptions", () => {
  const logged = captureErrors(() => {
    assertEquals(parsePlainGroups(undefined).size, 0);
    assertEquals(loadPlainGroups("/nonexistent-enil-dir").size, 0);
  });
  assertEquals(logged, []);
  const bad = captureErrors(() => {
    assertEquals(parsePlainGroups(`["${A}"`).size, 0);
    assertEquals(parsePlainGroups(`{"a":"${A}"}`).size, 0);
  });
  assertEquals(bad.length, 2);
  for (const line of bad) {
    assert(line.startsWith("[e2ee] plain-groups.json ignored:"));
    assert(!line.includes(A));
  }
});

Deno.test("plain-groups: an unreadable file is logged and ignored", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/plain-groups.json`);
    const logged = captureErrors(() => {
      assertEquals(loadPlainGroups(dir).size, 0);
    });
    assertEquals(logged.length, 1);
    assert(logged[0].startsWith("[e2ee] plain-groups.json ignored:"));
    assert(!logged[0].includes(dir));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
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
