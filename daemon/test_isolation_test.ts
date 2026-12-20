/** Inspect tests as source. Importing them here could itself touch live state. */
import { assert, assertEquals } from "@std/assert";

const daemon = new URL("./", import.meta.url);
const helper = new URL("statehome_helper.ts", daemon).href;
const writers = new Map([
  [
    "state",
    "writeState writeStateHeartbeat scheduleStateWrite flushStateFiles pushEvent clearEvents setLogin saveHidden pinnedChats mutedChats categoryStore noteRefreshOk noteRefreshFailed setOfficial refreshHealthState",
  ],
  ["restriction", "haltForRestriction liftRestriction holdRestriction"],
  [
    "env",
    "eventLog imageCache messageIndex messageStore draftStore localDeletes sentRequests debugLog",
  ],
  ["login", "startLogin logout logoutClaimed tryResume syncNow removeQrImages"],
  ["caches", "sweepMedia"],
  ["avatars", "sweepAvatars"],
  ["names", "rememberName loadKeptNames invalidateName forgetNames"],
  ["messages", "cacheMedia"],
  ["albums", "cacheAlbumPhoto sweepAlbumMedia"],
  ["mediacommands", "handleMediaCommand"],
  ["media-backfill", "backfillArchivedMedia mediaSource"],
  ["socket", "handle"],
].map(([file, names]) =>
  [
    new URL(`modules/${file}.ts`, daemon).href,
    new Set(names.split(" ")),
  ] as const
));

// Resolve explicit re-exports before inspecting tests. A fixture can expose a
// writer under a different name without ever calling it itself.
function collectReexports(file: URL, source: string) {
  if (!source.includes("export")) return;
  const names = new Set<string>();
  const resolve = (path: string) =>
    writers.get(new URL(path, file).href.split(/[?#]/, 1)[0]);
  const plugin: Deno.lint.Plugin = {
    name: "test-isolation",
    rules: {
      exports: {
        create: () => ({
          ExportNamedDeclaration(node) {
            if (!node.source || node.exportKind === "type") return;
            const apis = resolve(node.source.value);
            if (!apis) return;
            for (const spec of node.specifiers) {
              if (spec.exportKind === "type") {
                continue;
              }
              const name = spec.local.type === "Identifier"
                ? spec.local.name
                : spec.local.value;
              if (apis.has(name)) {
                names.add(
                  spec.exported.type === "Identifier"
                    ? spec.exported.name
                    : spec.exported.value,
                );
              }
            }
          },
          ExportAllDeclaration(node) {
            if (node.exportKind === "type") return;
            const apis = resolve(node.source.value);
            if (!apis) return;
            if (node.exported) names.add(node.exported.name);
            else for (const name of apis) names.add(name);
          },
        }),
      },
    },
  };
  Deno.lint.runPlugin(plugin, file.pathname, source);
  if (names.size) {
    const prior = writers.get(file.href) ?? new Set();
    writers.set(file.href, new Set([...prior, ...names]));
  }
}

function isolatedTest(file: URL, source: string) {
  let first: string | undefined;
  const unsafe = new Set<string>();
  const childBindings = new Map<string, string>();
  // This harness invokes itself with `deno run`. Only its main branch can
  // touch state, and the child must have a private, write-limited directory.
  const child = file.href === new URL("mediacommands_test.ts", daemon).href;
  let privateChild = false;
  const resolve = (name: string) =>
    new URL(name, file).href.split(/[?#]/, 1)[0];
  function visitor(ctx: Deno.lint.RuleContext): Deno.lint.LintVisitor {
    const src = ctx.sourceCode;
    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        const runtime = node.specifiers.filter((s) =>
          s.type !== "ImportSpecifier" || s.importKind !== "type"
        );
        if (!runtime.length && node.specifiers.length) return;
        const path = resolve(node.source.value);
        first ??= path;
        if (first === helper) return;
        const apis = writers.get(path);
        if (!apis) return;
        for (const spec of runtime) {
          if (spec.type === "ImportNamespaceSpecifier") {
            unsafe.add(node.source.value);
          }
          if (spec.type !== "ImportSpecifier") continue;
          const name = spec.imported.type === "Identifier"
            ? spec.imported.name
            : spec.imported.value;
          if (!apis.has(name)) continue;
          if (child) childBindings.set(spec.local.name, name);
          else unsafe.add(name);
        }
      },
      ImportExpression(node) {
        const path = node.source;
        if (
          first !== helper && path.type === "Literal" &&
          typeof path.value === "string" && writers.has(resolve(path.value))
        ) unsafe.add(path.value);
      },
      NewExpression(node) {
        if (!child || src.getText(node.callee) !== "Deno.Command") return;
        const options = src.getText(node);
        privateChild = options.includes("XDG_STATE_HOME: dir") &&
          options.includes("--allow-write=${dir}");
      },
      Identifier(node) {
        if (!child || node.parent.type.startsWith("Import")) return;
        const name = childBindings.get(node.name);
        if (!name) return;
        const inMain = src.getAncestors(node).some((p) =>
          p.type === "IfStatement" && p.parent.type === "Program" &&
          src.getText(p.test) === "import.meta.main" &&
          node.range[0] >= p.consequent.range[0] &&
          node.range[1] <= p.consequent.range[1]
        );
        if (!inMain) unsafe.add(name);
      },
    };
  }
  Deno.lint.runPlugin(
    { name: "test-isolation", rules: { imports: { create: visitor } } },
    file.pathname,
    source,
  );
  if (child && !privateChild) unsafe.add("isolated child command");
  return [...unsafe];
}

Deno.test("state-writing tests install statehome_helper before runtime imports", async () => {
  const failures: string[] = [];
  const tests = new Map<URL, string>();
  async function walk(dir: URL) {
    for await (const file of Deno.readDir(dir)) {
      if (file.name === "vendor" || file.name.startsWith(".")) continue;
      if (file.isDirectory) await walk(new URL(`${file.name}/`, dir));
      if (
        !file.isFile || !/\.[cm]?[jt]sx?$/.test(file.name) ||
        file.name === "app-bundle.js"
      ) continue;
      const url = new URL(file.name, dir);
      const source = await Deno.readTextFile(url);
      if (/(?:^|[_.])test\.[cm]?[jt]sx?$/.test(file.name)) {
        tests.set(url, source);
      } else if (/\bexport\s+(?:\*|\{)/.test(source)) {
        collectReexports(url, source);
      }
    }
  }
  await walk(daemon);
  for (const [url, source] of tests) {
    const unsafe = isolatedTest(url, source);
    if (unsafe.length) {
      failures.push(
        `${url.pathname}: import statehome_helper.ts first for ${
          unsafe.join(", ")
        }`,
      );
    }
  }
  assertEquals(failures.sort(), []);
});

function parallelTests(source: string) {
  // A folded YAML run block joins adjacent lines with spaces. Keep literal
  // shell blocks separate, except for explicit line continuations.
  const flat = source.replace(/(?:^|[ \t])#[^\r\n]*/gm, "")
    .replace(
      /^( *)(?:- +)?run:[ \t]*>[+-]?[ \t]*\r?\n((?:\1 +[^\r\n]+(?:\r?\n|$))+)/gm,
      (_all, _indent, body: string) => body.replace(/\r?\n/g, " ") + "\n",
    )
    .replace(/\\[ \t]*\r?\n[ \t]*/g, " ");
  return flat.split(/\r?\n|&&|\|\||;/).some((part) =>
    /\bdeno\s+(?:task\s+)?test\b/.test(part) &&
    /(?:^|[\s"'])--parallel(?:$|[\s"'=])/.test(part)
  );
}
Deno.test("daemon tasks and workflows keep stateful tests serial", async () => {
  const config = JSON.parse(
    await Deno.readTextFile(new URL("deno.json", daemon)),
  ) as { tasks: Record<string, string | { command: string }> };
  for (const [name, task] of Object.entries(config.tasks)) {
    assert(
      !parallelTests(typeof task === "string" ? task : task.command),
      `${name}: unsafe parallel daemon test`,
    );
  }
  const workflows = new URL("../.github/workflows/", daemon);
  for await (const file of Deno.readDir(workflows)) {
    if (!file.isFile || !/\.ya?ml$/.test(file.name)) continue;
    assert(
      !parallelTests(await Deno.readTextFile(new URL(file.name, workflows))),
      `${file.name}: unsafe parallel daemon test`,
    );
  }
});

Deno.test("isolation checks distinguish aliases, types and comments", () => {
  const file = new URL("example_test.ts", daemon);
  const sensitive = 'import { writeState as save } from "./modules/state.ts";';
  const isolate = 'import "./statehome_helper.ts";';
  assertEquals(isolatedTest(file, sensitive + isolate), ["writeState"]);
  assertEquals(
    isolatedTest(file, 'import "@std/assert";' + isolate + sensitive),
    ["writeState"],
  );
  assertEquals(isolatedTest(file, isolate + sensitive), []);
  assertEquals(
    isolatedTest(
      file,
      'import type { writeState } from "./modules/state.ts"; // ' + sensitive,
    ),
    [],
  );
  assertEquals(
    isolatedTest(
      file,
      'import * as r from "./modules/restriction.ts"; r.haltForRestriction(error);',
    ),
    ["./modules/restriction.ts"],
  );
  const fixture = new URL("demo-fixture.ts", daemon);
  try {
    collectReexports(
      fixture,
      'export {writeState as store} from "./modules/state.ts";',
    );
    assertEquals(
      isolatedTest(file, 'import {store} from "./demo-fixture.ts";'),
      ["store"],
    );
  } finally {
    writers.delete(fixture.href);
  }
  for (
    const [module, name] of [
      ["state", "setOfficial"],
      ["caches", "sweepMedia"],
      ["avatars", "sweepAvatars"],
      ["names", "rememberName"],
      ["names", "loadKeptNames"],
      ["names", "invalidateName"],
      ["names", "forgetNames"],
      ["messages", "cacheMedia"],
    ]
  ) {
    const importWriter =
      `import { ${name} as run } from "./modules/${module}.ts";`;
    assertEquals(isolatedTest(file, importWriter), [name]);
    assertEquals(isolatedTest(file, isolate + importWriter), []);
  }
  assertEquals(
    isolatedTest(file, 'import { nameCache } from "./modules/caches.ts";'),
    [],
  );
  assert(parallelTests("  run: >-\n    deno test -A\n    --parallel\n"));
  assert(parallelTests("deno test -A --parallel"));
  assert(parallelTests("cd daemon && deno task test --parallel"));
  assert(parallelTests("deno test \\\n  -A --parallel"));
  assert(!parallelTests("deno test -A # avoid --parallel"));
  assert(!parallelTests("cargo test --parallel && deno test -A"));
});
