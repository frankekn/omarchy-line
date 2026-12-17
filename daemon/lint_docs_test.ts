import { assertEquals } from "@std/assert";
import { checkDocPairs } from "./lint_docs.ts";

Deno.test("paired docs require both files and both edits in either direction", () => {
  for (const stem of ["README", "docs/web", "docs/nested/new topic"]) {
    const pair = new Set([`${stem}.md`, `${stem}.zh-TW.md`]);
    assertEquals(checkDocPairs(pair, pair), []);
    assertEquals(checkDocPairs(new Set(), pair), []);
    for (const path of pair) {
      const one = new Set([path]);
      assertEquals(checkDocPairs(pair, one).length, 1);
      assertEquals(checkDocPairs(one, one).length, 1);
      assertEquals(checkDocPairs(one, pair).length, 1);
    }
  }
});

Deno.test("only standalone files and directories outside the bilingual scope are exempt", () => {
  const files = new Set([
    "AGENTS.md",
    "CHANGELOG.md",
    "docs/agent-skill/SKILL.md",
    ".github/pull_request_template.md",
    "tui/README.md",
  ]);
  assertEquals(checkDocPairs(files, files), []);
  files.add("docs/agent-skill/README.md");
  assertEquals(checkDocPairs(files, files), [
    "docs/agent-skill/README.md is missing docs/agent-skill/README.zh-TW.md",
  ]);
});
