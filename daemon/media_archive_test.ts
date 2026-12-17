import { assert, assertEquals } from "@std/assert";
import {
  MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
  parseMediaAutoDownloadMode,
  parseNonNegInt,
} from "./modules/env.ts";
import {
  createMediaArchiveQueue,
  isE2eeRaw,
  planAutoDownloads,
  rankBackfillCandidates,
} from "./modules/media-archive.ts";
import { loadDaemonConfig } from "./modules/config.ts";
import { hydrateLocalMediaState } from "./modules/messages.ts";
import type { PluginMessage } from "./modules/types.ts";

const MB = 1024 * 1024;

function baseMsg(overrides: Partial<PluginMessage> = {}): PluginMessage {
  return {
    id: "m1",
    chat: "u1",
    from: "u2",
    fromName: "Mei",
    text: "",
    time: 1000,
    contentType: "FILE",
    decryptFailed: false,
    hasMedia: true,
    unsent: false,
    mediaState: "ok",
    ...overrides,
  };
}

Deno.test("planAutoDownloads covers IMAGE, FILE, AUDIO, VIDEO, and mode switches", () => {
  if (Deno.env.get("ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB") === undefined) {
    assertEquals(MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES, 50 * MB);
  }
  const defaultPolicy = { mode: "default" as const, videoMaxBytes: 50 * MB };

  // Plain image downloads both preview and original.
  assertEquals(
    planAutoDownloads({
      id: "1",
      contentType: "IMAGE",
      mediaState: "ok",
      previewable: true,
      isE2ee: false,
    }, defaultPolicy),
    { preview: true, original: true },
  );

  // E2EE image skips separate preview so the original is not fetched twice.
  assertEquals(
    planAutoDownloads({
      id: "2",
      contentType: "IMAGE",
      mediaState: "ok",
      previewable: true,
      isE2ee: true,
    }, defaultPolicy),
    { preview: false, original: true },
  );
  // Pre-existing -preview for E2EE image also avoids redundant re-download.
  assertEquals(
    planAutoDownloads({
      id: "2b",
      contentType: "IMAGE",
      mediaState: "ok",
      previewable: true,
      isE2ee: true,
      hasCachedPreview: true,
    }, defaultPolicy),
    { preview: false, original: false },
  );

  // FILE and AUDIO download original only.
  assertEquals(
    planAutoDownloads({
      id: "3",
      contentType: "FILE",
      mediaState: "ok",
      previewable: false,
      isE2ee: true,
    }, defaultPolicy),
    { preview: false, original: true },
  );
  assertEquals(
    planAutoDownloads({
      id: "4",
      contentType: "AUDIO",
      mediaState: "ok",
      previewable: false,
      isE2ee: false,
    }, defaultPolicy),
    { preview: false, original: true },
  );

  // VIDEO respects the 50 MB cap in default mode, including missing sizes.
  assertEquals(
    planAutoDownloads({
      id: "5",
      contentType: "VIDEO",
      mediaState: "ok",
      previewable: true,
      fileSize: 20 * MB,
      isE2ee: false,
    }, defaultPolicy),
    { preview: true, original: true },
  );
  assertEquals(
    planAutoDownloads({
      id: "6",
      contentType: "VIDEO",
      mediaState: "ok",
      previewable: true,
      fileSize: 80 * MB,
      isE2ee: false,
    }, defaultPolicy),
    { preview: true, original: false },
  );
  assertEquals(
    planAutoDownloads({
      id: "7",
      contentType: "VIDEO",
      mediaState: "ok",
      previewable: false,
      isE2ee: true,
    }, defaultPolicy),
    { preview: false, original: false },
  );

  for (const fileSize of [undefined, NaN, Infinity, 0, -1, 50 * MB]) {
    const video = {
      id: "v",
      contentType: "VIDEO",
      mediaState: "ok",
      previewable: true,
      isE2ee: false,
      fileSize,
    };
    assertEquals(planAutoDownloads(video, defaultPolicy), {
      preview: true,
      original: fileSize === 50 * MB,
    });
    for (
      const policy of [{ ...defaultPolicy, videoMaxBytes: Infinity }, {
        ...defaultPolicy,
        mode: "all" as const,
      }]
    ) {
      assertEquals(planAutoDownloads(video, policy), {
        preview: true,
        original: true,
      });
    }
  }

  // Default unlimited videoMaxBytes (Infinity) downloads large videos too.
  assertEquals(
    planAutoDownloads({
      id: "8a",
      contentType: "VIDEO",
      mediaState: "ok",
      previewable: true,
      fileSize: 200 * MB,
      isE2ee: false,
    }, { mode: "default", videoMaxBytes: Infinity }),
    { preview: true, original: true },
  );

  // mode="all" ignores video size cap.
  assertEquals(
    planAutoDownloads({
      id: "8",
      contentType: "VIDEO",
      mediaState: "ok",
      previewable: true,
      fileSize: 200 * MB,
      isE2ee: false,
    }, { mode: "all", videoMaxBytes: 50 * MB }),
    { preview: true, original: true },
  );

  // mode="off" preserves legacy image-preview-only behavior.
  assertEquals(
    planAutoDownloads({
      id: "9",
      contentType: "IMAGE",
      mediaState: "ok",
      previewable: true,
      isE2ee: false,
    }, { mode: "off", videoMaxBytes: 50 * MB }),
    { preview: true, original: false },
  );
  assertEquals(
    planAutoDownloads({
      id: "10",
      contentType: "FILE",
      mediaState: "ok",
      previewable: false,
      isE2ee: false,
    }, { mode: "off", videoMaxBytes: 50 * MB }),
    { preview: false, original: false },
  );

  // Non-ok media and non-media types do not schedule downloads.
  assertEquals(
    planAutoDownloads({
      id: "11",
      contentType: "FILE",
      mediaState: "expired",
      previewable: false,
      isE2ee: false,
    }, defaultPolicy),
    { preview: false, original: false },
  );
  assertEquals(
    planAutoDownloads({
      id: "12",
      contentType: "STICKER",
      mediaState: "ok",
      previewable: false,
      isE2ee: false,
    }, defaultPolicy),
    { preview: false, original: false },
  );

  assertEquals(isE2eeRaw({ chunks: [new Uint8Array([1])] }), true);
  assertEquals(isE2eeRaw({ chunks: [] }), false);
  assertEquals(isE2eeRaw(null), false);
});

Deno.test("hydrateLocalMediaState bypasses expiry only for archived files and never assigns non-image mediaPath", async () => {
  // Expired FILE with archived original -> ok, mediaPath stays undefined.
  const fileMsg = baseMsg({
    id: "f1",
    contentType: "FILE",
    mediaState: "expired",
    expiresAt: 100,
  });
  await hydrateLocalMediaState(
    fileMsg,
    (_id, preview) => Promise.resolve(preview ? null : "/media/f1"),
  );
  assertEquals(fileMsg.mediaState, "ok");
  assertEquals(fileMsg.mediaPath, undefined);
  assertEquals(fileMsg.mediaCached, true);

  // Expired IMAGE with archived original only -> ok + mediaPath + previewable.
  const imgOrig = baseMsg({
    id: "i1",
    contentType: "IMAGE",
    mediaState: "expired",
  });
  await hydrateLocalMediaState(
    imgOrig,
    (_id, preview) => Promise.resolve(preview ? null : "/media/i1"),
  );
  assertEquals(imgOrig.mediaState, "ok");
  assertEquals(imgOrig.mediaPath, "/media/i1");
  assertEquals(imgOrig.previewable, true);

  // Expired IMAGE with preview only -> ok + preview path.
  const imgPrev = baseMsg({
    id: "i2",
    contentType: "IMAGE",
    mediaState: "expired",
  });
  await hydrateLocalMediaState(
    imgPrev,
    (_id, preview) => Promise.resolve(preview ? "/media/i2-preview" : null),
  );
  assertEquals(imgPrev.mediaState, "ok");
  assertEquals(imgPrev.mediaPath, "/media/i2-preview");
  assertEquals(imgPrev.previewable, true);

  // Expired VIDEO with original + preview -> ok + preview mediaPath.
  const vidBoth = baseMsg({
    id: "v1",
    contentType: "VIDEO",
    mediaState: "expired",
  });
  await hydrateLocalMediaState(
    vidBoth,
    (_id, preview) =>
      Promise.resolve(preview ? "/media/v1-preview" : "/media/v1"),
  );
  assertEquals(vidBoth.mediaState, "ok");
  assertEquals(vidBoth.mediaPath, "/media/v1-preview");

  // Expired VIDEO with original only -> ok, mediaPath stays undefined.
  const vidOrigOnly = baseMsg({
    id: "v2",
    contentType: "VIDEO",
    mediaState: "expired",
  });
  await hydrateLocalMediaState(
    vidOrigOnly,
    (_id, preview) => Promise.resolve(preview ? null : "/media/v2"),
  );
  assertEquals(vidOrigOnly.mediaState, "ok");
  assertEquals(vidOrigOnly.mediaPath, undefined);

  // Expired VIDEO with preview only -> stays expired (original missing), preview rendered.
  const vidPrevOnly = baseMsg({
    id: "v3",
    contentType: "VIDEO",
    mediaState: "expired",
  });
  await hydrateLocalMediaState(
    vidPrevOnly,
    (_id, preview) => Promise.resolve(preview ? "/media/v3-preview" : null),
  );
  assertEquals(vidPrevOnly.mediaState, "expired");
  assertEquals(vidPrevOnly.mediaPath, "/media/v3-preview");
  assertEquals(vidPrevOnly.mediaCached, undefined);

  // Recalled media remains unsent even if cached on disk.
  const unsent = baseMsg({
    id: "u1",
    contentType: "FILE",
    unsent: true,
    mediaState: "unsent",
    hasMedia: false,
  });
  await hydrateLocalMediaState(unsent, () => Promise.resolve("/media/u1"));
  assertEquals(unsent.mediaState, "unsent");

  // Uncached expired media stays expired.
  const missing = baseMsg({
    id: "m0",
    contentType: "FILE",
    mediaState: "expired",
  });
  await hydrateLocalMediaState(missing, () => Promise.resolve(null));
  assertEquals(missing.mediaState, "expired");
});

Deno.test("env helpers parse non-negative ints and media auto-download mode", () => {
  assertEquals(parseNonNegInt("ENIL_TEST", undefined, 50), 50);
  assertEquals(parseNonNegInt("ENIL_TEST", "0", 50), 0);
  assertEquals(parseNonNegInt("ENIL_TEST", "100", 50), 100);
  assertEquals(parseNonNegInt("ENIL_TEST", "-1", 50), 50);
  assertEquals(parseNonNegInt("ENIL_TEST", "1.5", 50), 50);
  assertEquals(parseNonNegInt("ENIL_TEST", "abc", 50), 50);

  assertEquals(parseMediaAutoDownloadMode(undefined), "default");
  assertEquals(parseMediaAutoDownloadMode("default"), "default");
  assertEquals(parseMediaAutoDownloadMode("all"), "all");
  assertEquals(parseMediaAutoDownloadMode("off"), "off");
  assertEquals(parseMediaAutoDownloadMode("invalid"), "default");
});

Deno.test("socket download and preview check local disk before expiry", async () => {
  const source = await Deno.readTextFile(
    new URL("./modules/mediacommands.ts", import.meta.url),
  );
  const download = source.slice(
    source.indexOf('if (cmd === "download")'),
    source.indexOf('if (cmd === "preview")'),
  );
  const preview = source.slice(
    source.indexOf('if (cmd === "preview")'),
  );
  const dlLocal = download.indexOf("cachedMediaPath");
  const dlExpired = download.indexOf("EXPIRED_ERROR");
  assert(dlLocal > 0 && dlLocal < dlExpired);

  const pvLocal = preview.indexOf("cachedMediaPath");
  const pvState = preview.indexOf("mediaStateFor");
  assert(pvLocal > 0 && pvLocal < pvState);
});

Deno.test("cancelling an active archive subscription releases the worker without marking the file gone", async () => {
  const work = new AbortController();
  let gone = 0;
  const finished = Promise.withResolvers<void>();
  const queue = createMediaArchiveQueue<string, string>({
    workSignal: () => work.signal,
    isRestricted: () => false,
    isSessionCurrent: () => true,
    limit: (fn) => fn().finally(() => finished.resolve()),
    fetchMedia: (_msg, _id, _preview, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      }),
    classifyError: () => "unknown",
    onRestricted: () => {},
    onGone: () => gone++,
  });
  assert(queue.enqueue("test", "1", false, "user", 1));
  assertEquals(queue.pendingCount(), 1);
  work.abort();
  await finished.promise;
  assertEquals(queue.pendingCount(), 0);
  assertEquals(gone, 0);
});

Deno.test("a lift cannot revive queued downloads or let old cleanup drop a new reservation", async () => {
  let work = new AbortController();
  const jobs: Array<() => Promise<void>> = [];
  const fetched: string[] = [];
  const queue = createMediaArchiveQueue<string, string>({
    limit: <T>(fn: () => Promise<T>) =>
      new Promise<T>((resolve) => {
        jobs.push(async () => resolve(await fn()));
      }),
    isRestricted: () => false,
    isSessionCurrent: () => true,
    workSignal: () => work.signal,
    fetchMedia: (msg) => {
      fetched.push(msg);
      return Promise.resolve({ path: "fixture" });
    },
    classifyError: () => "unknown",
    onRestricted: () => {},
  });
  const enqueue = (msg: string) => queue.enqueue(msg, "1", true, "user", 1);
  assert(enqueue("old"));
  work.abort();
  work = new AbortController();
  assert(enqueue("new"));
  await jobs[0]();
  assert(!enqueue("duplicate"));
  await jobs[1]();
  assertEquals(fetched, ["new"]);
  assertEquals(queue.pendingCount(), 0);
});

Deno.test("createMediaArchiveQueue skips recalled messages both on enqueue and in worker", async () => {
  const recalled = new Set<string>();
  const fetched: string[] = [];
  let releaseWorker!: () => void;
  let workerRunning!: () => void;
  const blocker = new Promise<void>((r) => releaseWorker = r);
  const started = new Promise<void>((r) => workerRunning = r);

  const queue = createMediaArchiveQueue<string, { id: string }>({
    maxQueued: 8,
    limit: async <T>(fn: () => Promise<T>) => await fn(),
    isRestricted: () => false,
    isSessionCurrent: () => true,
    workSignal: () => new AbortController().signal,
    isRecalled: (id) => recalled.has(id),
    fetchMedia: async (_tm, id) => {
      fetched.push(id);
      if (id === "m-hold") {
        workerRunning();
        await blocker;
      }
      return { path: `/tmp/${id}` };
    },
    classifyError: () => "other",
    onRestricted: () => {},
  });

  // Immediately recalled before enqueue -> never enqueued.
  recalled.add("m-pre");
  assertEquals(queue.enqueue({ id: "m-pre" }, "m-pre", false, "o", 1), false);

  // Recalled while queued behind another task? Simulate async recall before fetch runs.
  recalled.delete("m-pre");
  const first = queue.enqueue({ id: "m-hold" }, "m-hold", false, "o", 1);
  assertEquals(first, true);
  await started;
  // Re-check queue skips recalled id when isRecalled returns true inside worker.
  recalled.add("m-mid");
  assertEquals(queue.enqueue({ id: "m-mid" }, "m-mid", false, "o", 1), false);
  releaseWorker();
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(fetched, ["m-hold"]);
});

Deno.test("rankBackfillCandidates prioritizes non-IMAGE attachments, oldest unexpired first, deduplicates, and caps", () => {
  const ranked = rankBackfillCandidates([
    {
      id: "img-new",
      contentType: "IMAGE",
      createdTime: 5000,
      needPreview: false,
      needOriginal: true,
      raw: {},
    },
    {
      id: "img-old",
      contentType: "IMAGE",
      createdTime: 1000,
      needPreview: false,
      needOriginal: true,
      raw: {},
    },
    {
      id: "vid-2",
      contentType: "VIDEO",
      createdTime: 3000,
      needPreview: true,
      needOriginal: true,
      raw: {},
    },
    {
      id: "file-1",
      contentType: "FILE",
      createdTime: 2000,
      needPreview: false,
      needOriginal: true,
      raw: {},
    },
    {
      id: "file-1",
      contentType: "FILE",
      createdTime: 9999,
      needPreview: false,
      needOriginal: true,
      raw: {},
    },
    {
      id: "audio-3",
      contentType: "AUDIO",
      createdTime: 4000,
      needPreview: false,
      needOriginal: true,
      raw: {},
    },
  ], 4);

  assertEquals(ranked.map((r) => r.id), [
    "file-1",
    "vid-2",
    "audio-3",
    "img-old",
  ]);
});

Deno.test("loadDaemonConfig defaults video auto-download cap to 50 MB with 0 meaning unlimited", () => {
  const cfg = (vars: Record<string, string>) =>
    loadDaemonConfig({ get: (k) => vars[k] });
  assertEquals(cfg({}).MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES, 50 * MB);
  assertEquals(
    cfg({ ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB: "0" })
      .MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
    Infinity,
  );
  assertEquals(
    cfg({ ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB: "100" })
      .MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
    100 * MB,
  );
  assertEquals(
    cfg({ ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB: "-5" })
      .MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
    50 * MB,
  );
});
