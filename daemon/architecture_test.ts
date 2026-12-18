/**
 * Executable import boundaries for daemon, Agent and browser entrypoints.
 *
 * This intentionally checks high-signal forbidden edges instead of encoding a
 * complete directory allowlist.  Deno resolves both code and type-only edges;
 * the latter matter here because the Web server is intentionally independent
 * of daemon implementation modules.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";

const DAEMON_DIR = new URL("./", import.meta.url);
const DAEMON_PREFIX = DAEMON_DIR.href;
const MODULES_PREFIX = new URL("./modules/", DAEMON_DIR).href;
const WEB_PREFIX = new URL("./web/", DAEMON_DIR).href;
const PUBLIC_PREFIX = new URL("web/public/", DAEMON_DIR).href;
const SQLITE = new URL("modules/sqlite.ts", DAEMON_DIR).href;
const SQLITE_OWNERS = new Set(["modules/index.ts", "modules/eventlog.ts"]);
const VENDOR_PREFIX = new URL("./vendor/", DAEMON_DIR).href;
const PROXY_ENTRY = new URL("./proxy.ts", DAEMON_DIR).href;
const DAEMON_ENTRY = new URL("./daemon.ts", DAEMON_DIR).href;
const BRIDGE_CONTRACT = new URL("./bridge-contract.ts", DAEMON_DIR).href;
const WIRE_ERRORS = new URL("./wire-errors.ts", DAEMON_DIR).href;

interface ResolvedDependency {
  specifier: string;
}

interface ModuleInfo {
  specifier: string;
  dependencies?: Array<{
    code?: ResolvedDependency;
    type?: ResolvedDependency;
    isDynamic?: boolean;
    specifier?: string;
  }>;
}

interface InfoResult {
  modules: ModuleInfo[];
}

async function resolvedGraph(entry: string): Promise<InfoResult> {
  const command = new Deno.Command(Deno.execPath(), {
    args: ["info", "--frozen", "--json", entry],
    cwd: new URL("./", import.meta.url).pathname,
    stdout: "piped",
    stderr: "piped",
  });
  const output = await command.output();
  const stderr = new TextDecoder().decode(output.stderr);
  assert(output.success, `deno info failed for ${entry}: ${stderr}`);
  const graph = JSON.parse(
    new TextDecoder().decode(output.stdout),
  ) as InfoResult;
  assertProductionEdges(graph);
  return graph;
}

// Only inspect imports in the production graphs. The vendor and the test
// harness (which loads isolated source slices) have separate conventions.
function assertProductionEdges(graph: InfoResult) {
  for (const module of graph.modules) {
    if (
      !module.specifier.startsWith(DAEMON_PREFIX) ||
      module.specifier.startsWith(VENDOR_PREFIX)
    ) continue;
    const path = module.specifier.slice(DAEMON_PREFIX.length);
    for (const edge of module.dependencies ?? []) {
      assert(
        !edge.isDynamic,
        `dynamic runtime import in ${path}: ${edge.specifier}`,
      );
      for (const kind of ["code", "type"] as const) {
        const target = edge[kind]?.specifier;
        if (!target) continue;
        if (target === SQLITE || target === "node:sqlite") {
          const handle = target === "node:sqlite" &&
            (path === "modules/sqlite.ts" ||
              (path === "modules/historypages.ts" && kind === "type"));
          assert(
            handle || SQLITE_OWNERS.has(path),
            `SQLite boundary: ${path} -> ${target}`,
          );
        }
        if (module.specifier.startsWith(PUBLIC_PREFIX)) {
          assert(
            target.startsWith(PUBLIC_PREFIX),
            `browser import outside web/public: ${path} -> ${target}`,
          );
        }
      }
    }
  }
}

function localDependencies(
  module: ModuleInfo,
  kind: "code" | "type",
): string[] {
  return (module.dependencies ?? [])
    .map((dependency) => dependency[kind]?.specifier)
    .filter((specifier): specifier is string =>
      specifier?.startsWith(DAEMON_PREFIX) ?? false
    );
}

function assertNoRuntimeCycles(
  graph: InfoResult,
  entry: string,
): void {
  const modules = new Map(
    graph.modules
      .filter((module) =>
        module.specifier.startsWith(DAEMON_PREFIX) &&
        !module.specifier.startsWith(VENDOR_PREFIX)
      )
      .map((module) => [module.specifier, module]),
  );
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (specifier: string, path: string[]): void => {
    if (visiting.has(specifier)) {
      const start = path.indexOf(specifier);
      const cycle = [...path.slice(start), specifier].join(" -> ");
      throw new Error(`runtime import cycle from ${entry}: ${cycle}`);
    }
    if (visited.has(specifier)) return;
    const module = modules.get(specifier);
    if (!module) return;
    visiting.add(specifier);
    for (const dependency of localDependencies(module, "code")) {
      visit(dependency, [...path, specifier]);
    }
    visiting.delete(specifier);
    visited.add(specifier);
  };

  for (const specifier of modules.keys()) visit(specifier, []);
}

function assertModuleBoundaries(graph: InfoResult): void {
  for (const module of graph.modules) {
    if (!module.specifier.startsWith(MODULES_PREFIX)) continue;
    for (const kind of ["code", "type"] as const) {
      for (const dependency of localDependencies(module, kind)) {
        assert(
          !dependency.startsWith(WEB_PREFIX),
          `${kind} boundary violation: ${module.specifier} -> ${dependency}`,
        );
        assert(
          dependency !== DAEMON_ENTRY && dependency !== PROXY_ENTRY,
          `${kind} boundary violation: ${module.specifier} -> ${dependency}`,
        );
      }
    }
  }
}

function assertStandaloneWeb(graph: InfoResult): void {
  const contract = graph.modules.find((module) =>
    module.specifier === BRIDGE_CONTRACT
  );
  assert(contract, "standalone Web graph must include bridge-contract.ts");
  assertEquals(
    contract.dependencies?.length ?? 0,
    0,
    "bridge-contract.ts must remain dependency-free",
  );
  const wireErrors = graph.modules.find((module) =>
    module.specifier === WIRE_ERRORS
  );
  if (wireErrors) {
    assertEquals(
      wireErrors.dependencies?.length ?? 0,
      0,
      "wire-errors.ts must remain dependency-free",
    );
  }

  for (const module of graph.modules) {
    if (!module.specifier.startsWith(DAEMON_PREFIX)) continue;
    const isWeb = module.specifier.startsWith(WEB_PREFIX);
    const isContract = module.specifier === BRIDGE_CONTRACT;
    const isWireErrors = module.specifier === WIRE_ERRORS;
    assert(
      isWeb || isContract || isWireErrors,
      `standalone Web reaches daemon implementation: ${module.specifier}`,
    );
    assert(
      !module.specifier.startsWith(VENDOR_PREFIX),
      `standalone Web reaches vendored code: ${module.specifier}`,
    );
  }
}

Deno.test("storage lifecycle and bridge adapters remain independent", async () => {
  const leaf = "modules/index-lifecycle.ts";
  const graph = await resolvedGraph(leaf);
  const lifecycle = graph.modules.find((m) =>
    m.specifier === DAEMON_PREFIX + leaf
  );
  assert(lifecycle);
  assertEquals(
    lifecycle.dependencies?.length ?? 0,
    0,
    `${leaf} must remain dependency-free`,
  );
  for (const entry of ["web/state-feed.ts", "web/event-replay.ts"]) {
    const graph = await resolvedGraph(entry);
    assert(
      !graph.modules.some((m) => m.specifier === WEB_PREFIX + "bridge.ts"),
      `${entry} reaches bridge.ts`,
    );
  }
});

Deno.test("browser modules are acyclic and sync policy only imports model and protocol", async () => {
  const allowed = new Set(
    ["model.js", "protocol.js", "sync-engine.js"].map((file) =>
      PUBLIC_PREFIX + "js/" + file
    ),
  );
  const engine = await resolvedGraph("web/public/js/sync-engine.js");
  for (const module of engine.modules) {
    if (module.specifier.startsWith(PUBLIC_PREFIX)) {
      assert(
        allowed.has(module.specifier),
        `sync-engine.js reaches ${module.specifier}`,
      );
    }
  }
  // app.js covers its entire graph. Also check independent scripts (e.g. sw.js).
  const covered = new Set<string>();
  async function check(entry: string) {
    if (covered.has(DAEMON_PREFIX + entry)) return;
    const graph = await resolvedGraph(entry);
    assertNoRuntimeCycles(graph, entry);
    for (const module of graph.modules) covered.add(module.specifier);
  }
  async function visit(dir: string) {
    for await (const item of Deno.readDir(new URL(dir, DAEMON_DIR))) {
      if (item.name.startsWith(".")) continue;
      const path = dir + item.name;
      if (item.isDirectory) await visit(path + "/");
      else if (
        item.isFile && path.endsWith(".js") &&
        path !== "web/public/js/app-bundle.js"
      ) await check(path);
    }
  }
  await check("web/public/js/app.js");
  await visit("web/public/");
});

Deno.test("production edge checks reject cycles, dynamic imports and direct SQLite access", () => {
  const a = PUBLIC_PREFIX + "js/a.js", b = PUBLIC_PREFIX + "js/b.js";
  const modules = [
    { specifier: a, dependencies: [{ code: { specifier: b } }] },
    { specifier: b, dependencies: [{ code: { specifier: a } }] },
  ];
  assertThrows(
    () => assertNoRuntimeCycles({ modules }, "fixture"),
    Error,
    "runtime import cycle",
  );
  const specifier = MODULES_PREFIX + "session.ts";
  for (
    const [edge, message] of [
      [
        { isDynamic: true, code: { specifier: MODULES_PREFIX + "config.ts" } },
        "dynamic runtime import",
      ],
      [{ code: { specifier: "node:sqlite" } }, "SQLite boundary"],
      [{ type: { specifier: SQLITE } }, "SQLite boundary"],
    ] as const
  ) {
    assertThrows(
      () =>
        assertProductionEdges({
          modules: [{ specifier, dependencies: [edge] }],
        }),
      Error,
      message,
    );
  }
});

Deno.test("wire-errors.ts stays dependency-free across direct graph resolution", async () => {
  const graph = await resolvedGraph("wire-errors.ts");
  const wireErrors = graph.modules.find((module) =>
    module.specifier === WIRE_ERRORS
  );
  assert(wireErrors, "wire-errors.ts missing from resolved graph");
  assertEquals(wireErrors.dependencies?.length ?? 0, 0);
});

function assertAgentIsolation(graph: InfoResult, entry: string): void {
  for (const module of graph.modules) {
    if (!module.specifier.startsWith(DAEMON_PREFIX)) continue;
    assert(
      !module.specifier.startsWith(MODULES_PREFIX),
      `${entry} reaches daemon modules: ${module.specifier}`,
    );
    assert(
      !module.specifier.startsWith(VENDOR_PREFIX),
      `${entry} reaches vendored code: ${module.specifier}`,
    );
    assert(
      !module.specifier.startsWith(WEB_PREFIX),
      `${entry} reaches web adapter: ${module.specifier}`,
    );
    assert(
      module.specifier !== DAEMON_ENTRY && module.specifier !== PROXY_ENTRY,
      `${entry} reaches daemon/proxy root: ${module.specifier}`,
    );
  }
}

Deno.test("daemon production graph has no runtime cycle or forbidden module boundary edge", async () => {
  const graph = await resolvedGraph("daemon.ts");
  assertNoRuntimeCycles(graph, "daemon.ts");
  assertModuleBoundaries(graph);
});

Deno.test("standalone Web graph is isolated behind the neutral contract", async () => {
  const graph = await resolvedGraph("web/server.ts");
  assertNoRuntimeCycles(graph, "web/server.ts");
  assertStandaloneWeb(graph);
});

Deno.test("Agent entrypoints do not import daemon modules or vendor code", async () => {
  for (const entry of ["enil-ctl.ts", "enil-mcp.ts"]) {
    const graph = await resolvedGraph(entry);
    assertNoRuntimeCycles(graph, entry);
    assertAgentIsolation(graph, entry);
  }
});
