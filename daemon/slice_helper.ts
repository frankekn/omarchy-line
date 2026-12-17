/**
 * Shared source-slicing harness for daemon tests that inspect stateful
 * `// enil:<name>-begin` / `-end` blocks without importing `@evex/linejs` or
 * process singletons.
 *
 * Kept test-free so importing this helper never triggers duplicate `Deno.test`
 * registrations across the suite.
 */
import { assert } from "@std/assert";

/** Each watchdog slice has its own fake client and cancellation lifetime. */
export const watchdogSession = `
import { listenForPush, waitForAutomaticWork } from "${
  new URL("./modules/session.ts", import.meta.url).href
}";
let sessionGeneration = 0;
let automaticWork = new AbortController();
function automaticWorkSignal() { return automaticWork.signal; }
function cancelAutomaticWork() {
  automaticWork.abort();
  automaticWork = new AbortController();
}
`;

/** Files the slicer scans for markers, in order. */
export async function markerSources(): Promise<URL[]> {
  const sources = [new URL("./daemon.ts", import.meta.url)];
  try {
    const names: string[] = [];
    for await (
      const entry of Deno.readDir(new URL("./modules/", import.meta.url))
    ) {
      if (entry.isFile && entry.name.endsWith(".ts")) names.push(entry.name);
    }
    names.sort();
    for (const name of names) {
      sources.push(new URL(`./modules/${name}`, import.meta.url));
    }
  } catch {
    // modules/ does not exist (yet): daemon.ts is the only source.
  }
  return sources;
}

/** Returns the text between the `enil:<name>` markers, begin marker included. */
export async function sliceBlock(name: string): Promise<string> {
  const beginMarker = `// enil:${name}-begin`;
  const endMarker = `// enil:${name}-end`;
  for (const source of await markerSources()) {
    const src = await Deno.readTextFile(source);
    const begin = src.indexOf(beginMarker);
    if (begin < 0) continue;
    const end = src.indexOf(endMarker);
    assert(end > begin, `enil:${name}-end marker missing or out of order`);
    return src.slice(begin, end);
  }
  assert(
    false,
    `enil:${name}-begin marker missing from daemon.ts and daemon/modules/`,
  );
  throw new Error("unreachable");
}

/**
 * Writes `prelude + blocks` to a throwaway module and imports it. More than
 * one name is for blocks that call each other -- talkop reads reactionName out
 * of the reactions block, and stubbing it would test the stub.
 */
export async function loadBlocks<T = Record<string, unknown>>(
  names: string[],
  prelude: string,
): Promise<T> {
  const bodies: string[] = [];
  for (const name of names) bodies.push(await sliceBlock(name));
  const file = await Deno.makeTempFile({ suffix: ".ts" });
  await Deno.writeTextFile(file, [prelude, ...bodies].join("\n"));
  const mod = await import("file://" + file);
  await Deno.remove(file).catch(() => {});
  return mod as T;
}

/** Writes `prelude + block` to a throwaway module and imports it. */
export function loadBlock<T = Record<string, unknown>>(
  name: string,
  prelude: string,
): Promise<T> {
  return loadBlocks<T>([name], prelude);
}
