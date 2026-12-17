import { assertEquals, assertRejects } from "@std/assert";
import { loadBlock } from "./slice_helper.ts";

interface CacheResult {
  path?: string;
  error?: Error;
}

interface MediaCacheModule {
  postCalls: unknown[];
  retire(): void;
  recalled: Set<string>;
  restricted(): boolean;
  cacheMedia(
    message: {
      getData(preview: boolean, signal?: AbortSignal): Promise<Blob>;
      raw?: { contentType?: string };
    },
    id: string,
    preview: boolean,
    invalidate?: boolean,
    signal?: AbortSignal,
  ): Promise<CacheResult>;
}

async function moduleFor(dir: string): Promise<MediaCacheModule> {
  return await loadBlock<MediaCacheModule>(
    "mediacache",
    `
type TalkMsg = {
  getData(preview: boolean, signal?: AbortSignal): Promise<Blob>;
  raw?: { contentType?: string };
};
import { withAutomaticTrafficGuard } from "${
      new URL("./modules/session.ts", import.meta.url).href
    }";
type Client = object;
const client = {};
let sessionGeneration = 1;
export function retire() { sessionGeneration++; }
function sessionIsCurrent(owner: Client, generation: number) {
  return owner === client && generation === sessionGeneration;
}
export const recalled = new Set<string>();
const unsentBeforePublication = recalled;
const cursors = new Map<string, { unsent?: boolean; deleted?: boolean }>();
const RESTRICTED_TEXT = "restricted", UNSENT_ERROR = "unsent";
let restriction = false;
function haltForRestriction() { restriction = true; }
export function restricted() { return restriction; }
function classifyLoginError(e: unknown) {
  return String(e).includes("BANNED") ? "restricted" : "other";
}
export const postCalls: unknown[] = [];
async function postPreviewBlob(raw: unknown): Promise<Blob> {
  postCalls.push(raw);
  return new Blob([new Uint8Array([9, 9])]);
}
const MEDIA_DIR = ${JSON.stringify(dir)};
const console = { error(_line: string) {} };
function errorLine(error: unknown) { return String(error); }
function errorText(error: unknown) { return String(error); }
export { cacheMedia };
`,
  );
}

Deno.test("an old invalidation cannot deliver its refusal to a new session or remove its download", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await moduleFor(dir);
    const old = Promise.withResolvers<Blob>();
    const started = Promise.withResolvers<void>();
    const first = m.cacheMedia(
      {
        getData() {
          started.resolve();
          return old.promise;
        },
      },
      "shared",
      true,
      true,
    );
    await started.promise;
    m.retire();
    let calls = 0;
    const replacement = {
      getData() {
        calls++;
        return Promise.resolve(new Blob(["new"]));
      },
    };
    const next = m.cacheMedia(replacement, "shared", true, true);
    const joined = m.cacheMedia(replacement, "shared", true);
    old.reject(new Error("BANNED"));
    const [, second, third] = await Promise.all([first, next, joined]);
    assertEquals(calls, 1);
    assertEquals(second.path, `${dir}/shared-preview`);
    assertEquals(third.path, second.path);
    assertEquals(await Deno.readTextFile(second.path!), "new");
    assertEquals(m.restricted(), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a new session waits for a retired rename before publishing its own copy", async () => {
  const dir = await Deno.makeTempDir();
  const rename = Deno.rename;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    const m = await moduleFor(dir);
    let publications = 0;
    Deno.rename = async (src, dest) => {
      if (dest === `${dir}/shared-preview` && ++publications === 1) {
        started.resolve();
        await release.promise;
      }
      return await rename(src, dest);
    };
    const starts: string[] = [];
    const download = (body: string) =>
      m.cacheMedia(
        {
          getData() {
            starts.push(body);
            return Promise.resolve(new Blob([body]));
          },
        },
        "shared",
        true,
        true,
      );
    const old = download("old");
    await started.promise;
    m.retire();
    const fresh = download("new");
    const beforeRelease = starts.slice();
    release.resolve();
    await Promise.all([old, fresh]);
    assertEquals(beforeRelease, ["old"]);
    assertEquals(publications, 2);
    assertEquals(await Deno.readTextFile(`${dir}/shared-preview`), "new");
  } finally {
    release.resolve();
    Deno.rename = rename;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("cache rechecks session and recall after stat before requesting media", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await moduleFor(dir);
    let calls = 0;
    const message = {
      getData() {
        calls++;
        return Promise.resolve(new Blob(["x"]));
      },
    };
    const stale = m.cacheMedia(message, "stale", false);
    m.retire();
    const removed = m.cacheMedia(message, "removed", true);
    m.recalled.add("removed");
    assertEquals((await stale).error?.message, "尚未登入");
    assertEquals((await removed).error?.message, "unsent");
    assertEquals(calls, 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a refused transfer halts chained invalidation even if the subscriber aborts", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await moduleFor(dir);
    const started = Promise.withResolvers<void>();
    const transfer = Promise.withResolvers<Blob>();
    let calls = 0;
    const message = {
      getData() {
        calls++;
        started.resolve();
        return transfer.promise;
      },
    };
    const controller = new AbortController();
    const first = m.cacheMedia(
      message,
      "refused",
      true,
      false,
      controller.signal,
    );
    await started.promise;
    const retry = m.cacheMedia(message, "refused", true, true);
    controller.abort();
    transfer.reject(new Error("BANNED"));
    await assertRejects(() => first, DOMException);
    assertEquals((await retry).error?.message, "restricted");
    assertEquals(m.restricted(), true);
    assertEquals(calls, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("concurrent media misses share one download and publish atomically", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await moduleFor(dir);
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => release = resolve);
    const message = {
      async getData(): Promise<Blob> {
        calls++;
        await gate;
        return new Blob([new Uint8Array([1, 2, 3])]);
      },
    };
    const first = m.cacheMedia(message, "m1", true);
    const second = m.cacheMedia(message, "m1", true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await Deno.stat(`${dir}/m1-preview`).then(
      () => {
        throw new Error("final cache path became visible too early");
      },
      () => {},
    );
    release();
    assertEquals(await Promise.all([first, second]), [
      { path: `${dir}/m1-preview` },
      { path: `${dir}/m1-preview` },
    ]);
    assertEquals(calls, 1);
    const names: string[] = [];
    for await (const entry of Deno.readDir(dir)) names.push(entry.name);
    assertEquals(names, ["m1-preview"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("one panel cannot cancel another subscriber's media download", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await moduleFor(dir);
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => release = resolve);
    const message = {
      async getData(_preview: boolean, signal?: AbortSignal): Promise<Blob> {
        calls++;
        await Promise.race([
          gate,
          new Promise<void>((_resolve, reject) =>
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            })
          ),
        ]);
        return new Blob([new Uint8Array([9, 8, 7])]);
      },
    };
    const first = new AbortController();
    const second = new AbortController();
    const one = m.cacheMedia(message, "shared", true, false, first.signal);
    const two = m.cacheMedia(message, "shared", true, false, second.signal);
    while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    first.abort();
    let cancelledSettled = false;
    void one.then(
      () => cancelledSettled = true,
      () => cancelledSettled = true,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(cancelledSettled, false);
    release();
    await assertRejects(() => one, DOMException);
    assertEquals(await two, { path: `${dir}/shared-preview` });
    assertEquals(calls, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a cancelled subscriber waits for abort-insensitive work to settle", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await moduleFor(dir);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => release = resolve);
    let started = false;
    const controller = new AbortController();
    const result = m.cacheMedia(
      {
        async getData(): Promise<Blob> {
          started = true;
          await gate;
          return new Blob([new Uint8Array([1])]);
        },
      },
      "abort-insensitive",
      true,
      false,
      controller.signal,
    );
    while (!started) await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    let settled = false;
    void result.then(() => settled = true, () => settled = true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(settled, false);
    release();
    await assertRejects(() => result, DOMException);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an explicit preview retry replaces a corrupt cache entry", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/m2-preview`;
    await Deno.writeTextFile(path, "broken");
    const m = await moduleFor(dir);
    let calls = 0;
    const result = await m.cacheMedia(
      {
        getData(): Promise<Blob> {
          calls++;
          return Promise.resolve(new Blob([new Uint8Array([4, 5, 6])]));
        },
      },
      "m2",
      true,
      true,
    );
    assertEquals(result, { path });
    assertEquals(calls, 1);
    assertEquals(await Deno.readFile(path), new Uint8Array([4, 5, 6]));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a failed invalidating refresh cannot expose corrupt media again", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/failed-preview`;
    await Deno.writeTextFile(path, "corrupt");
    const m = await moduleFor(dir);
    let calls = 0;
    const message = {
      getData(): Promise<Blob> {
        calls++;
        if (calls === 1) return Promise.reject(new Error("offline"));
        return Promise.resolve(new Blob([new Uint8Array([8, 9])]));
      },
    };
    assertEquals(
      "error" in await m.cacheMedia(
        message,
        "failed",
        true,
        true,
      ),
      true,
    );
    assertEquals(await m.cacheMedia(message, "failed", true), { path });
    assertEquals(calls, 2);
    assertEquals(await Deno.readFile(path), new Uint8Array([8, 9]));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("concurrent invalidating retries share the active replacement", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await moduleFor(dir);
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => release = resolve);
    const message = {
      async getData(): Promise<Blob> {
        calls++;
        await gate;
        return new Blob([new Uint8Array([7, 8, 9])]);
      },
    };
    const first = m.cacheMedia(message, "m3", true, true);
    const second = m.cacheMedia(message, "m3", true, true);
    while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    release();
    assertEquals(await Promise.all([first, second]), [
      { path: `${dir}/m3-preview` },
      { path: `${dir}/m3-preview` },
    ]);
    assertEquals(calls, 1);
    assertEquals(
      await Deno.readFile(`${dir}/m3-preview`),
      new Uint8Array([7, 8, 9]),
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an invalidating retry does not join an ordinary active download", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await moduleFor(dir);
    let calls = 0;
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => releaseFirst = resolve);
    const message = {
      async getData(): Promise<Blob> {
        calls++;
        if (calls === 1) await firstGate;
        return new Blob([new Uint8Array([calls])]);
      },
    };
    const ordinary = m.cacheMedia(message, "m4", true);
    while (calls === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    const retry = m.cacheMedia(message, "m4", true, true);
    const joinedRetry = m.cacheMedia(message, "m4", true, true);
    releaseFirst();
    await Promise.all([ordinary, retry, joinedRetry]);
    assertEquals(calls, 2);
    assertEquals(
      await Deno.readFile(`${dir}/m4-preview`),
      new Uint8Array([2]),
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a replacement keeps the ordinary result until its own failure", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await moduleFor(dir);
    let calls = 0;
    let releaseFirst: () => void = () => {};
    let releaseRetry: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => releaseFirst = resolve);
    const retryGate = new Promise<void>((resolve) => releaseRetry = resolve);
    const message = {
      async getData(): Promise<Blob> {
        calls++;
        if (calls === 1) {
          await firstGate;
          return new Blob([new Uint8Array([1])]);
        }
        await retryGate;
        throw new Error("offline");
      },
    };
    const ordinary = m.cacheMedia(message, "overlap", true);
    const retry = m.cacheMedia(message, "overlap", true, true);
    releaseFirst();
    const ordinaryResult = await ordinary;
    while (calls < 2) await new Promise((resolve) => setTimeout(resolve, 1));
    assertEquals(
      await Deno.readFile(ordinaryResult.path!),
      new Uint8Array([1]),
    );
    releaseRetry();
    assertEquals("error" in await retry, true);
    await assertRejects(
      () => Deno.stat(ordinaryResult.path!),
      Deno.errors.NotFound,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a cancelled queued retry cannot delete an ordinary media result", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await moduleFor(dir);
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => release = resolve);
    const message = {
      async getData(): Promise<Blob> {
        calls++;
        if (calls === 1) await gate;
        return new Blob([new Uint8Array([calls])]);
      },
    };
    const ordinary = m.cacheMedia(message, "m5", true);
    const retry = new AbortController();
    const invalidating = m.cacheMedia(
      message,
      "m5",
      true,
      true,
      retry.signal,
    );
    retry.abort();
    let cancelledSettled = false;
    void invalidating.then(
      () => cancelledSettled = true,
      () => cancelledSettled = true,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(cancelledSettled, false);
    const later = m.cacheMedia(message, "m5", true);
    release();
    await assertRejects(() => invalidating, DOMException);
    const result = await ordinary;
    assertEquals(await later, result);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(result, { path: `${dir}/m5-preview` });
    assertEquals(calls, 1);
    assertEquals(await Deno.readFile(`${dir}/m5-preview`), new Uint8Array([1]));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a predecessor cancellation cannot reject a live invalidating retry", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await moduleFor(dir);
    let calls = 0;
    const message = {
      getData(): Promise<Blob> {
        calls++;
        return Promise.resolve(new Blob([new Uint8Array([4, 2])]));
      },
    };
    const original = new AbortController();
    const replacement = new AbortController();
    const first = m.cacheMedia(
      message,
      "m6",
      true,
      false,
      original.signal,
    );
    const retry = m.cacheMedia(
      message,
      "m6",
      true,
      true,
      replacement.signal,
    );
    original.abort();
    await assertRejects(() => first, DOMException);
    assertEquals(await retry, { path: `${dir}/m6-preview` });
    assertEquals(calls, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a post notification's preview comes from its note picture, not getData", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await moduleFor(dir);
    let getDataCalls = 0;
    const message = {
      raw: { contentType: "POSTNOTIFICATION" },
      getData(): Promise<Blob> {
        getDataCalls++;
        return Promise.resolve(new Blob([new Uint8Array([1])]));
      },
    };
    assertEquals(await m.cacheMedia(message, "p1", true), {
      path: `${dir}/p1-preview`,
    });
    assertEquals(m.postCalls, [message.raw]);
    assertEquals(getDataCalls, 0);
    assertEquals([...await Deno.readFile(`${dir}/p1-preview`)], [9, 9]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("streamed media write preserves multi-chunk bytes, rejects empty blobs, and cleans aborted temps", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const m = await moduleFor(dir);

    // Multi-part Blob preserves exact concatenated bytes without .tmp leftovers.
    const multi = {
      getData(): Promise<Blob> {
        return Promise.resolve(
          new Blob([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]),
        );
      },
    };
    assertEquals(await m.cacheMedia(multi, "chunks", false), {
      path: `${dir}/chunks`,
    });
    assertEquals(
      [...await Deno.readFile(`${dir}/chunks`)],
      [1, 2, 3, 4, 5],
    );

    // Empty Blob (size 0) or a stream producing 0 bytes rejects without creating file.
    const emptyBlob = {
      getData: () => Promise.resolve(new Blob([])),
    };
    const emptyRes = await m.cacheMedia(emptyBlob, "empty1", false);
    assertEquals(emptyRes.error?.message, "empty media response");

    const zeroStreamBlob = {
      size: 4,
      stream: () =>
        new ReadableStream<Uint8Array<ArrayBuffer>>({
          start(c) {
            c.enqueue(new Uint8Array(0));
            c.close();
          },
        }),
    } as unknown as Blob;
    const zeroRes = await m.cacheMedia(
      { getData: () => Promise.resolve(zeroStreamBlob) },
      "empty2",
      false,
    );
    assertEquals(zeroRes.error?.message, "empty media response");

    // Mid-stream abort cleans up .tmp-* and leaves target absent.
    const controller = new AbortController();
    let secondReadStarted!: () => void;
    const gate = new Promise<void>((r) => secondReadStarted = r);
    let chunkIndex = 0;
    const streamingBlob = {
      size: 6,
      stream: () =>
        new ReadableStream<Uint8Array<ArrayBuffer>>({
          pull(c) {
            chunkIndex++;
            if (chunkIndex === 1) {
              c.enqueue(new Uint8Array([10, 20]));
              return;
            }
            secondReadStarted();
            return new Promise(() => {});
          },
        }),
    } as unknown as Blob;
    const pending = m.cacheMedia(
      { getData: () => Promise.resolve(streamingBlob) },
      "aborted",
      false,
      false,
      controller.signal,
    );
    await gate;
    controller.abort();
    await assertRejects(() => pending, DOMException);

    // Wait one microtask turn so downloadMedia's catch removes the temp file.
    await new Promise((r) => setTimeout(r, 10));
    const names: string[] = [];
    for await (const entry of Deno.readDir(dir)) names.push(entry.name);
    assertEquals(names, ["chunks"]);

    // If signal aborts while Deno.open is in flight, blob.stream() must not run,
    // handle must close, and the temp file must be removed.
    const abortAtOpen = new AbortController();
    let openAbortStreamCalls = 0;
    const origOpen = Deno.open;
    Deno.open = async (openPath, options) => {
      const handle = await origOpen(openPath, options);
      abortAtOpen.abort();
      return handle;
    };
    try {
      const abortAtOpenBlob = {
        size: 4,
        stream: () => {
          openAbortStreamCalls++;
          return new ReadableStream<Uint8Array<ArrayBuffer>>();
        },
      } as unknown as Blob;
      await assertRejects(
        () =>
          m.cacheMedia(
            { getData: () => Promise.resolve(abortAtOpenBlob) },
            "abort-at-open",
            false,
            false,
            abortAtOpen.signal,
          ),
        DOMException,
      );
      assertEquals(openAbortStreamCalls, 0);
      await new Promise((r) => setTimeout(r, 10));
      const leftAfterOpenAbort: string[] = [];
      for await (const entry of Deno.readDir(dir)) {
        leftAfterOpenAbort.push(entry.name);
      }
      assertEquals(leftAfterOpenAbort, ["chunks"]);
    } finally {
      Deno.open = origOpen;
    }

    // If Deno.open fails (for example missing media dir), blob.stream() must never be locked.
    await Deno.remove(dir, { recursive: true });
    let streamCalls = 0;
    const unopenableBlob = {
      size: 4,
      stream: () => {
        streamCalls++;
        return new ReadableStream<Uint8Array<ArrayBuffer>>();
      },
    } as unknown as Blob;
    const openFail = await m.cacheMedia(
      { getData: () => Promise.resolve(unopenableBlob) },
      "missing-dir",
      false,
    );
    assertEquals(openFail.path, undefined);
    assertEquals(streamCalls, 0);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
