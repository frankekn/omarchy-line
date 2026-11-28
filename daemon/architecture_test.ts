/**
 * Executable import boundaries for the daemon's first refactor slice.
 *
 * This intentionally checks high-signal forbidden edges instead of encoding a
 * complete directory allowlist.  Deno resolves both code and type-only edges;
 * the latter matter here because the Web server is intentionally independent
 * of daemon implementation modules.
 */
import { assert, assertEquals } from "@std/assert";

const DAEMON_DIR = new URL("./", import.meta.url);
const DAEMON_PREFIX = DAEMON_DIR.href;
const MODULES_PREFIX = new URL("./modules/", DAEMON_DIR).href;
const WEB_PREFIX = new URL("./web/", DAEMON_DIR).href;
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
  return JSON.parse(new TextDecoder().decode(output.stdout)) as InfoResult;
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
