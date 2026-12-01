/**
 * Guard on remaining stateful `// enil:<name>-begin` / `-end` markers.
 *
 * Pure leaf blocks have migrated to direct static TypeScript imports; helper
 * functions (`sliceBlock`, `loadBlock`, `loadBlocks`) live in `slice_helper.ts`
 * so tests importing them do not re-run these integrity assertions.
 */
import { assert } from "@std/assert";
import { markerSources, sliceBlock } from "./slice_helper.ts";

Deno.test("every marker pair used by the suite is present and ordered", async () => {
  for (
    const name of [
      "watchdog",
      "pushlog",
      "sweep",
      "preview",
      "loginerror",
      "resumeretry",
      "logingate",
      "unhandled",
      "filepayload",
      "sync",
      "mediastate",
      "messageconvert",
      "statepersist",
      "statewrite",
      "eventring",
      "readop",
      "readrange",
      "avatar",
      "avatarfetch",
      "notifyargs",
      "wanted",
      "sticker",
      "shoppage",
      "errortext",
      "hidden",
      "markread",
      "revalidate",
      "rangeload",
      "wrap",
      "pagenames",
      "warmrecent",
      "keptnames",
      "statepublished",
      "pushsummary",
      "storageguard",
      "restriction",
      "members-fetch",
      "members-warm",
      "localbridge",
    ]
  ) {
    const block = await sliceBlock(name);
    assert(block.length > 0, `${name} block is empty`);
    assert(
      !block.includes(`// enil:${name}-begin`, 1),
      `${name} begin marker appears twice`,
    );
  }
});

Deno.test("every discovered enil marker in daemon.ts and modules/*.ts is unique, paired, and non-empty", async () => {
  const seen = new Map<string, string>();
  for (const source of await markerSources()) {
    const src = await Deno.readTextFile(source);
    const begins = [...src.matchAll(/\/\/ enil:([a-zA-Z0-9_-]+)-begin\b/g)];
    for (const match of begins) {
      const name = match[1];
      const existing = seen.get(name);
      assert(
        existing === undefined,
        `enil:${name}-begin appears in both ${existing} and ${source.pathname}`,
      );
      seen.set(name, source.pathname);
      const beginIdx = match.index ?? 0;
      const endMarker = `// enil:${name}-end`;
      const endIdx = src.indexOf(endMarker);
      assert(
        endIdx > beginIdx,
        `enil:${name}-end missing or out of order in ${source.pathname}`,
      );
      assert(
        src.indexOf(endMarker, endIdx + endMarker.length) < 0,
        `enil:${name}-end appears twice in ${source.pathname}`,
      );
      const body = src.slice(beginIdx + match[0].length, endIdx).trim();
      assert(
        body.length > 0,
        `enil:${name} block is empty in ${source.pathname}`,
      );
    }
  }
});
