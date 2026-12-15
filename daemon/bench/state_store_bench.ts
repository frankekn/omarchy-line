/** Run from daemon/ on each revision, with the same Deno and filesystem:
 *   export TMPDIR="$HOME/.local/state/ep" DENO_NO_UPDATE_CHECK=1
 *   mkdir -p "$TMPDIR"
 *   deno run --cached-only --frozen --v8-flags=--expose-gc --allow-env=TMPDIR \
 *     --allow-read="$TMPDIR" --allow-write="$TMPDIR" bench/state_store_bench.ts
 *
 * Optionally pass an index budget in MiB after the script name.
 * Cold means a fresh store. Fixture writes warm the OS page cache. Peak RSS
 * is the process high-water mark since launch, including fixture generation.
 */
import { resourceUsage } from "node:process";
import { writeAtomic } from "../atomicfile.ts";
import { loadDaemonConfig } from "../modules/config.ts";
import { createMessageStore } from "../modules/store.ts";
import { createMessageIndex } from "../modules/index.ts";
import type { PluginChat } from "../modules/types.ts";

const sqlite = Deno.args[0] === "--sqlite";
const budget = !sqlite && Deno.args.length ? Number(Deno.args[0]) : undefined;
if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < 0)) {
  throw new Error("Expected a non-negative index budget in MiB");
}
const epoch = 1_700_000_000_000;
const account = `u${"0".repeat(32)}`;
const largeRows = 14_336;
const ordinaryRows = 640;
const ordinaryChats = 80;
const pageSize = 50;
const mid = (i: number) => `c${i.toString(16).padStart(32, "0")}`;
const messageId = (i: number, row: number) => String(epoch + i * 100_000 + row);
const rowCount = (i: number) => i === 0 ? largeRows : ordinaryRows;

function seed(root: string) {
  Deno.mkdirSync(`${root}/${account}`);
  const sizes = new Map<string, number>();
  const text = "測試訊息".repeat(22);
  for (let i = 0; i <= ordinaryChats; i++) {
    const chatMid = mid(i);
    const path = `${root}/${account}/${chatMid}.jsonl`;
    // Bound fixture allocations so the seed never builds a whole chat in RAM.
    let chunk = "";
    for (let row = 0; row < rowCount(i); row++) {
      const id = messageId(i, row);
      chunk += JSON.stringify({
        chatMid,
        id,
        _from: account,
        to: chatMid,
        createdTime: id,
        contentType: "NONE",
        contentMetadata: {},
        text: `${id} ${text}`,
      }) + "\n";
      if ((row + 1) % 128 === 0 || row + 1 === rowCount(i)) {
        Deno.writeTextFileSync(path, chunk, { append: true });
        chunk = "";
      }
    }
    sizes.set(path, Deno.statSync(path).size);
  }
  return sizes;
}

declare const gc: () => void;
let processPeakRssBytes = 0;
function memoryAfterGc() {
  gc();
  const { rss, heapUsed } = Deno.memoryUsage();
  // Linux's sampled maxRSS can lag the current resident size slightly.
  processPeakRssBytes = Math.max(
    processPeakRssBytes,
    resourceUsage().maxRSS * 1024,
    rss,
  );
  return { rssBytes: rss, heapUsedBytes: heapUsed, processPeakRssBytes };
}

async function history(root: string, sizes: Map<string, number>) {
  const index = sqlite ? createMessageIndex(`${root}/index.db`) : null;
  const store = createMessageStore(root, {
    maxIndexBytes: budget === undefined ? undefined : budget * 1024 * 1024,
    onWrite: index?.storeObserver,
  });
  const ordinary = Array.from({ length: ordinaryChats }, (_, i) => i + 1);
  const { readTextFile, open } = Deno;
  let opens = 0, bytes = 0;
  // Logical JSONL reads include OS cache hits. Fixtures are immutable, so
  // whole-file reads can use the on-disk sizes without re-encoding the text.
  Deno.readTextFile = async (path, options) => {
    const result = await readTextFile(path, options);
    const size = sizes.get(String(path));
    if (size !== undefined) {
      opens++;
      bytes += size;
    }
    return result;
  };
  Deno.open = async (path, options) => {
    const file = await open(path, options);
    if (sizes.has(String(path)) && (!options || options.read)) {
      opens++;
      const read = file.read.bind(file);
      file.read = async (buffer) => {
        const n = await read(buffer);
        bytes += n ?? 0;
        return n;
      };
    }
    return file;
  };

  async function scan(indices: number[]) {
    opens = bytes = 0;
    let tailWallMs = 0, pageBeforeWallMs = 0;
    const startUsage = resourceUsage();
    for (const i of indices) {
      const chat = mid(i);
      const start = performance.now();
      const tail = await store.tail(account, chat, pageSize);
      tailWallMs += performance.now() - start;
      const anchor = String(tail?.[0]?.id);
      const next = performance.now();
      const page = await store.pageBefore(account, chat, anchor, pageSize);
      pageBeforeWallMs += performance.now() - next;
      for (const [rows, offset] of [[tail, 1], [page, 2]] as const) {
        const first = rowCount(i) - offset * pageSize;
        if (
          rows?.length !== pageSize ||
          rows.some((r, j) => r.id !== messageId(i, first + j))
        ) throw new Error("Unexpected history page");
      }
    }
    await store.flush();
    const endUsage = resourceUsage();
    return {
      tailPagePairs: indices.length,
      cpuMs: (endUsage.userCPUTime + endUsage.systemCPUTime -
        startUsage.userCPUTime - startUsage.systemCPUTime) / 1000,
      tailWallMs,
      pageBeforeWallMs,
      jsonlReadOpens: opens,
      jsonlLogicalReadBytes: bytes,
      afterGc: memoryAfterGc(),
    };
  }

  try {
    const start = performance.now();
    await index?.syncAccount(account, root);
    const build = index
      ? {
        wallMs: performance.now() - start,
        dbBytes: (await Deno.stat(`${root}/index.db`)).size,
      }
      : null;
    const baselineAfterGc = memoryAfterGc();
    const largeCold = await scan([0]);
    if (Boolean(largeCold.jsonlLogicalReadBytes) === sqlite) {
      throw new Error("Unexpected history read source");
    }
    return {
      build,
      baselineAfterGc,
      largeCold,
      largeWarm: await scan(Array<number>(100).fill(0)),
      ordinaryForward: await scan(ordinary),
      ordinaryReverse: await scan(ordinary.toReversed()),
      largeRevisit: await scan([0]),
    };
  } finally {
    Deno.readTextFile = readTextFile;
    Deno.open = open;
    await store.flush(); // keep the store reachable through the last GC
    index?.close();
  }
}

// Model unchanged heartbeat snapshots without booting a daemon or reading env.
async function syntheticHeartbeat(root: string) {
  const { HEARTBEAT_MS } = loadDaemonConfig({ get: () => undefined });
  const directChats = 140, groupChats = 16, samples = 30;
  const chats: PluginChat[] = Array.from(
    { length: directChats + groupChats },
    (_, i) => ({
      mid: i < directChats ? `u${mid(i + 1).slice(1)}` : mid(i + 1),
      name: `測試 ${i}`,
      unread: i % 7,
      lastText: `訊息 ${i} ${"合成資料".repeat(8)}`,
      lastTime: epoch - i * 1000,
      lastFrom: account,
      avatarPath: `/synthetic/avatars/${i}.jpg`,
    }),
  );
  const state = {
    bootId: "benchmark",
    me: { mid: account },
    login: { status: "ready" },
    chats,
    chatsRevision: 1,
    chatList: { complete: true, loaded: chats.length },
    updatedAt: epoch,
    heartbeatSeq: 0,
  };
  const path = `${root}/state.json`;
  const encoder = new TextEncoder();
  let serializeWallMs = 0, atomicWriteWallMs = 0, payloadBytes = 0;
  for (let i = 0; i < samples; i++) {
    state.updatedAt += HEARTBEAT_MS;
    state.heartbeatSeq++;
    const start = performance.now();
    const bytes = encoder.encode(JSON.stringify(state));
    const serialized = performance.now();
    await writeAtomic(path, bytes);
    atomicWriteWallMs += performance.now() - serialized;
    serializeWallMs += serialized - start;
    payloadBytes += bytes.byteLength;
  }
  const idleWritesPerDay = 86_400_000 / HEARTBEAT_MS;
  return {
    directChats,
    groupChats,
    samples,
    heartbeatMs: HEARTBEAT_MS,
    meanStringifyAndEncodeWallMs: serializeWallMs / samples,
    meanAtomicWriteWallMs: atomicWriteWallMs / samples,
    lastFileBytes: (await Deno.stat(path)).size,
    meanPayloadBytes: payloadBytes / samples,
    projectedIdleWritesPerDay: idleWritesPerDay,
    projectedIdlePayloadBytesPerDay: idleWritesPerDay * payloadBytes / samples,
  };
}

if (typeof gc !== "function") throw new Error("Pass --v8-flags=--expose-gc");
const dir = Deno.env.get("TMPDIR");
if (!dir) throw new Error("Set TMPDIR to a scratch directory");
const root = Deno.makeTempDirSync({ dir, prefix: "enil-state-store-" });
try {
  const sizes = seed(root);
  console.log(JSON.stringify({
    deno: Deno.version.deno,
    platform: Deno.build.target,
    fixture: {
      largeRows,
      ordinaryChats,
      ordinaryRows,
      pageSize,
      jsonlBytes: [...sizes.values()].reduce((a, b) => a + b, 0),
    },
    budgetMiB: budget ?? "default",
    history: await history(root, sizes),
    syntheticHeartbeat: await syntheticHeartbeat(root),
  }));
} finally {
  Deno.removeSync(root, { recursive: true });
}
