/** Check document pairs and the actual paths changed in this worktree or PR. */
const standalone = new Set([
  "AGENTS.md",
  "CHANGELOG.md",
  "docs/agent-skill/SKILL.md",
]);

function twin(path: string): string | null {
  if (
    !path.endsWith(".md") || (path.includes("/") && !path.startsWith("docs/"))
  ) return null;
  if (standalone.has(path)) return null;
  return path.endsWith(".zh-TW.md")
    ? path.slice(0, -".zh-TW.md".length) + ".md"
    : path.slice(0, -3) + ".zh-TW.md";
}

export function checkDocPairs(
  files: Set<string>,
  changed: Set<string>,
): string[] {
  const errors: string[] = [];
  for (const path of new Set([...files, ...changed])) {
    const other = twin(path);
    if (!other) continue;
    if (files.has(path) && !files.has(other)) {
      errors.push(`${path} is missing ${other}`);
    } else if (
      changed.has(path) && !changed.has(other) &&
      files.has(path) === files.has(other)
    ) {
      errors.push(`${path} changed without ${other}`);
    }
  }
  return errors.sort();
}

async function git(...args: string[]) {
  const result = await new Deno.Command("git", {
    args,
    cwd: new URL("../", import.meta.url),
    stderr: "inherit",
  }).output();
  if (!result.success) throw new Error(`git ${args[0]} failed`);
  return new TextDecoder().decode(result.stdout);
}

async function paths(...args: string[]) {
  return new Set(
    (await git(...args, "--", "*.md")).split("\0").filter(Boolean),
  );
}

if (import.meta.main) {
  const base = Deno.args[0] ?? "HEAD";
  if (!base.trim() || Deno.args.length > 1) {
    throw new Error("Expected one nonempty Git base revision");
  }
  const sha =
    (await git("rev-parse", "--verify", "--end-of-options", `${base}^{commit}`))
      .trim();
  const tracked = await paths("ls-files", "-z", "--cached");
  // Check the prospective commit separately. An unstaged translation cannot
  // make a one-sided staged change safe to commit.
  const staged = await paths(
    "diff",
    "--cached",
    "--no-renames",
    "--name-only",
    "-z",
    sha,
  );
  const errors = new Set(checkDocPairs(tracked, staged));
  const untracked = await paths(
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
  );
  for (const path of await paths("ls-files", "-z", "--deleted")) {
    tracked.delete(path);
  }
  // Treat renames as deletion + addition so moving just one twin cannot pass.
  const changed = await paths("diff", "--no-renames", "--name-only", "-z", sha);
  for (const path of untracked) {
    tracked.add(path);
    changed.add(path);
  }
  for (const error of checkDocPairs(tracked, changed)) errors.add(error);
  if (errors.size) {
    for (const error of errors) console.error(error);
    Deno.exit(1);
  }
  console.log(`Document pairs OK (compared with ${base})`);
}
