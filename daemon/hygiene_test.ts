/**
 * Enforceable repository-wide SSOT and packaging invariants:
 * - Zero symlinks inside the plugin tree (required by `omarchy plugin validate`).
 * - `daemon/deno.json` keeps `nodeModulesDir: "none"`.
 * - Bilingual `.md` / `.zh-TW.md` documentation pairing across root and `docs/`.
 * - Reserved category names parity between daemon and Rust TUI.
 * - Reaction types & emoji glyphs parity across daemon, QML, Web UI, and Rust TUI.
 * - `DESIGN.md` default light/dark CSS token parity with `daemon/web/public/app.css`.
 */
import { assert, assertEquals } from "@std/assert";
import { RESERVED_CATEGORY_NAMES } from "./modules/categories.ts";
import { REACTION_PICKABLE } from "./modules/protocol.ts";

const REPO_ROOT = new URL("../", import.meta.url);
const DAEMON_DIR = new URL("./", import.meta.url);

async function collectSymlinks(dir: URL, rel = ""): Promise<string[]> {
  const hits: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (
      nextRel === ".git" ||
      nextRel === "daemon/vendor" ||
      nextRel === "tui/target"
    ) {
      continue;
    }
    const url = new URL(entry.name + (entry.isDirectory ? "/" : ""), dir);
    if (entry.isSymlink) {
      hits.push(nextRel);
    } else if (entry.isDirectory) {
      hits.push(...await collectSymlinks(url, nextRel));
    }
  }
  return hits;
}

Deno.test("plugin repository contains no symlinks and disables nodeModulesDir", async () => {
  assertEquals(await collectSymlinks(REPO_ROOT), []);
  const config = JSON.parse(
    await Deno.readTextFile(new URL("deno.json", DAEMON_DIR)),
  ) as { nodeModulesDir?: unknown };
  assertEquals(config.nodeModulesDir, "none");
});

Deno.test("prose markdown docs maintain .zh-TW.md bilingual twins", async () => {
  const soloAllowed = new Set([
    "AGENTS.md",
    "CHANGELOG.md",
    "docs/agent-skill/SKILL.md",
  ]);
  const missing: string[] = [];
  const checkDir = async (dir: URL, prefix: string): Promise<void> => {
    for await (const entry of Deno.readDir(dir)) {
      if (entry.isDirectory) {
        if (entry.name === "agent-skill") {
          await checkDir(
            new URL(`${entry.name}/`, dir),
            `${prefix}${entry.name}/`,
          );
        }
        continue;
      }
      if (!entry.isFile || !entry.name.endsWith(".md")) continue;
      if (entry.name.endsWith(".zh-TW.md")) continue;
      const rel = `${prefix}${entry.name}`;
      if (soloAllowed.has(rel)) continue;
      const twin = `${rel.slice(0, -3)}.zh-TW.md`;
      try {
        await Deno.stat(new URL(twin, REPO_ROOT));
      } catch {
        missing.push(`${rel} -> missing ${twin}`);
      }
    }
  };
  await checkDir(REPO_ROOT, "");
  await checkDir(new URL("docs/", REPO_ROOT), "docs/");
  assertEquals(missing, []);
});

Deno.test("reserved category names match between daemon and Rust TUI", async () => {
  const tuiSrc = await Deno.readTextFile(
    new URL("tui/src/categories.rs", REPO_ROOT),
  );
  const pinnedMatch = tuiSrc.match(/pub const PINNED: &str = "([^"]+)";/);
  assert(pinnedMatch, "tui/src/categories.rs defines PINNED");
  const blockMatch = tuiSrc.match(
    /const RESERVED: \[&str; \d+\] = \[([^\]]+)\];/,
  );
  assert(blockMatch, "tui/src/categories.rs defines RESERVED");
  const tuiNames = blockMatch[1]
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((token) =>
      token === "PINNED" ? pinnedMatch[1] : token.replace(/^"|"$/g, "")
    );
  assertEquals(tuiNames, [...RESERVED_CATEGORY_NAMES]);
});

Deno.test("reaction types and emoji glyphs match across daemon, QML, Web, and TUI", async () => {
  const expectedDaemon = REACTION_PICKABLE.filter((name) => name !== "UNDO");
  assertEquals(expectedDaemon, [
    "NICE",
    "LOVE",
    "FUN",
    "AMAZING",
    "SAD",
    "OMG",
  ]);

  const expectedEmoji: Record<string, string> = {
    NICE: "👍",
    LOVE: "❤️",
    FUN: "😆",
    AMAZING: "😲",
    SAD: "😢",
    OMG: "😱",
  };

  // QML Panel.qml + EventLog.js
  const panelSrc = await Deno.readTextFile(new URL("Panel.qml", REPO_ROOT));
  const panelReactionMatch = panelSrc.match(
    /readonly property var reactionTypes:\s*\[([^\]]+)\]/,
  );
  assert(panelReactionMatch, "Panel.qml defines reactionTypes");
  const panelTypes = [...panelReactionMatch[1].matchAll(/"([A-Z]+)"/g)].map((
    m,
  ) => m[1]);
  assertEquals(panelTypes, expectedDaemon);

  const eventLogSrc = await Deno.readTextFile(
    new URL("EventLog.js", REPO_ROOT),
  );
  for (const [kind, emoji] of Object.entries(expectedEmoji)) {
    const pattern = new RegExp(`if \\(t === "${kind}"\\) return "([^"]+)"`);
    const match = eventLogSrc.match(pattern);
    assert(match, `EventLog.js defines reactionEmoji for ${kind}`);
    assertEquals(match[1], emoji, `EventLog.js emoji mismatch for ${kind}`);
  }

  // Web UI view-messages.js
  const webMsgSrc = await Deno.readTextFile(
    new URL("daemon/web/public/js/view-messages.js", REPO_ROOT),
  );
  const webMapMatch = webMsgSrc.match(
    /const reactionTypes = \{([\s\S]*?)\};/,
  );
  assert(webMapMatch, "view-messages.js defines reactionTypes");
  const webEntries = Object.fromEntries(
    [...webMapMatch[1].matchAll(/([A-Z]+):\s*"([^"]+)"/g)].map((m) => [
      m[1],
      m[2],
    ]),
  );
  assertEquals(webEntries, expectedEmoji);

  // Rust TUI model.rs
  const tuiModelSrc = await Deno.readTextFile(
    new URL("tui/src/model.rs", REPO_ROOT),
  );
  const tuiFnMatch = tuiModelSrc.match(
    /pub fn reaction_glyph\([\s\S]*?\{([\s\S]*?)\n\}/,
  );
  assert(tuiFnMatch, "tui/src/model.rs defines reaction_glyph");
  const tuiEntries = Object.fromEntries(
    [...tuiFnMatch[1].matchAll(/"([A-Z]+)"\s*=>\s*"([^"]+)"/g)].map((m) => [
      m[1],
      m[2],
    ]),
  );
  assertEquals(tuiEntries, expectedEmoji);
});

Deno.test("DESIGN.md default light/dark color tokens match app.css", async () => {
  const design = await Deno.readTextFile(new URL("DESIGN.md", REPO_ROOT));
  const css = await Deno.readTextFile(
    new URL("daemon/web/public/app.css", REPO_ROOT),
  );
  const darkRootMatch = css.match(/:root\s*\{([\s\S]*?)\n\}/);
  const lightRootMatch = css.match(
    /@media \(prefers-color-scheme:light\)\s*\{\s*:root\s*\{([\s\S]*?)\n\s*\}/,
  );
  assert(darkRootMatch, "app.css defines dark :root block");
  assert(lightRootMatch, "app.css defines light :root block");

  const parseVars = (block: string): Record<string, string> =>
    Object.fromEntries(
      [...block.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [
        m[1],
        m[2].trim().toLowerCase(),
      ]),
    );
  const darkVars = parseVars(darkRootMatch[1]);
  const lightVars = parseVars(lightRootMatch[1]);

  const rows = [
    ...design.matchAll(
      /\|\s*`(--[a-z0-9-]+)`\s*\|\s*`(#[0-9a-fA-F]{6})`\s*\|\s*`(#[0-9a-fA-F]{6})`\s*\|/g,
    ),
  ];
  assert(rows.length >= 10, "DESIGN.md token table lists default palette");
  for (const [, token, lightHex, darkHex] of rows) {
    assertEquals(
      lightVars[token],
      lightHex.toLowerCase(),
      `DESIGN.md light token mismatch for ${token}`,
    );
    assertEquals(
      darkVars[token],
      darkHex.toLowerCase(),
      `DESIGN.md dark token mismatch for ${token}`,
    );
  }
});
