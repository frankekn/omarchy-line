/**
 * On-demand JPEG thumbnail and HEIF/HEIC transcode caching for `/api/file`.
 *
 * Dependency direction: imports only ./shared.ts.
 */
import { realOrNull } from "./shared.ts";

export const THUMB_SKIP_BYTES = 150 * 1024;
const HEIF_MAX_DIM = 2048;
const THUMB_MAX_DIM = 640;
const HEIF_TRANSCODE_TIMEOUT_MS = 15_000;
const HEIF_MAX_CONCURRENT = 2;
const HEIF_FAIL_CACHE_MS = 5 * 60 * 1000;
const HEIF_FAIL_CACHE_MAX = 256;

export type HeifTranscoder = (
  inputPath: string,
  outputPath: string,
) => Promise<boolean>;

export type SlotRunner = <T>(
  task: () => Promise<T>,
  signal?: AbortSignal,
) => Promise<T>;

function jpegTranscodeArgs(
  input: string,
  output: string,
  maxDim: number,
  quality: string,
): string[] {
  return [
    "-v",
    "error",
    "-y",
    "-i",
    input,
    "-filter_complex",
    `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease,` +
    "format=rgba,split[back][top];" +
    "[back]lutrgb=r=255:g=255:b=255:a=255[white];" +
    "[white][top]overlay=format=auto,format=yuv420p",
    "-frames:v",
    "1",
    "-q:v",
    quality,
    output,
  ];
}

/**
 * FFmpeg arguments for transcoding a HEIF/HEIC image to a browser-safe JPEG.
 * Uses -filter_complex rather than -vf so FFmpeg 8.1+ tiled HEIC grids succeed.
 */
export function heifTranscodeArgs(input: string, output: string): string[] {
  return jpegTranscodeArgs(input, output, HEIF_MAX_DIM, "4");
}

/** FFmpeg arguments for generating a lightweight chat-bubble JPEG thumbnail. */
export function thumbTranscodeArgs(input: string, output: string): string[] {
  return jpegTranscodeArgs(input, output, THUMB_MAX_DIM, "5");
}

/** libvips arguments for a JPEG that fits in `maxDim`, rotated upright. */
export function vipsTranscodeArgs(
  input: string,
  output: string,
  maxDim: number,
  quality: number,
): string[] {
  return [
    "thumbnail",
    input,
    `${output}[Q=${quality},background=255]`,
    String(maxDim),
    "--height",
    String(maxDim),
    "--size",
    "down",
  ];
}

async function runTool(tool: string, args: string[]): Promise<boolean> {
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command(tool, {
      args,
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).spawn();
  } catch {
    return false;
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGKILL");
    } catch { /* already exited */ }
  }, HEIF_TRANSCODE_TIMEOUT_MS);
  try {
    const status = await child.status;
    return !timedOut && status.success;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// FFmpeg before 8.1 turns a tiled HEIC grid (how phones store full-size
// photos) into its first 512px tile and still exits 0. libvips assembles grids
// through libheif, so it goes first; ffmpeg covers machines without vips.
export function defaultHeifTranscode(
  inputPath: string,
  outputPath: string,
): Promise<boolean> {
  return runTool(
    "vips",
    vipsTranscodeArgs(inputPath, outputPath, HEIF_MAX_DIM, 85),
  ).then((ok) =>
    ok || runTool("ffmpeg", heifTranscodeArgs(inputPath, outputPath))
  );
}

export function defaultThumbTranscode(
  inputPath: string,
  outputPath: string,
): Promise<boolean> {
  return runTool(
    "vips",
    vipsTranscodeArgs(inputPath, outputPath, THUMB_MAX_DIM, 80),
  ).then((ok) =>
    ok || runTool("ffmpeg", thumbTranscodeArgs(inputPath, outputPath))
  );
}

export function makeSlot(max: number, maxQueue = 32): SlotRunner {
  let active = 0;
  const waiters: Array<{ resolve: () => void; cancel: () => void }> = [];
  return async <T>(
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (active < max) {
      active++;
    } else {
      if (waiters.length >= maxQueue) {
        throw new Error("transcode queue full");
      }
      await new Promise<void>((resolve, reject) => {
        const entry = {
          resolve: () => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          },
          cancel: () => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
            reject(new DOMException("Aborted", "AbortError"));
          },
        };
        const onAbort = () => entry.cancel();
        signal?.addEventListener("abort", onAbort, { once: true });
        waiters.push(entry);
      });
    }
    try {
      return await task();
    } finally {
      const next = waiters.shift();
      if (next) next.resolve();
      else active--;
    }
  };
}

export const withHeifSlot = makeSlot(HEIF_MAX_CONCURRENT);
export const withThumbSlot = makeSlot(HEIF_MAX_CONCURRENT);
export const TRANSCODE_BUSY = Symbol("transcode-busy");
export type JpegCacheResult = string | typeof TRANSCODE_BUSY | null;

interface PendingJpeg {
  promise: Promise<JpegCacheResult>;
  controller: AbortController;
  waiters: number;
  started: boolean;
}

const jpegPending = new Map<string, PendingJpeg>();
const jpegFailed = new Map<string, number>();

function waitForPendingJpeg(
  key: string,
  entry: PendingJpeg,
  signal?: AbortSignal,
): Promise<JpegCacheResult> {
  if (signal?.aborted) return Promise.resolve(null);
  entry.waiters++;
  let done = false;
  let onAbort: (() => void) | undefined;
  const release = (aborted: boolean): boolean => {
    if (done) return false;
    done = true;
    entry.waiters--;
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
    if (aborted && entry.waiters === 0 && !entry.started) {
      if (jpegPending.get(key) === entry) jpegPending.delete(key);
      entry.controller.abort();
    }
    return true;
  };
  return new Promise<JpegCacheResult>((resolve, reject) => {
    if (signal) {
      onAbort = () => {
        if (release(true)) resolve(null);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
    entry.promise.then(
      (res) => {
        if (release(false)) resolve(res);
      },
      (err) => {
        if (release(false)) reject(err);
      },
    );
  });
}

function rememberJpegFailure(key: string): void {
  jpegFailed.delete(key);
  jpegFailed.set(key, Date.now() + HEIF_FAIL_CACHE_MS);
  while (jpegFailed.size > HEIF_FAIL_CACHE_MAX) {
    const oldest = jpegFailed.keys().next().value;
    if (oldest === undefined) break;
    jpegFailed.delete(oldest);
  }
}

function hasRecentJpegFailure(key: string): boolean {
  const until = jpegFailed.get(key);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  jpegFailed.delete(key);
  return false;
}

async function isValidJpegFile(path: string): Promise<boolean> {
  try {
    const st = await Deno.lstat(path);
    if (!st.isFile || st.nlink !== 1 || st.size <= 4) return false;
    const f = await Deno.open(path, { read: true });
    try {
      const head = new Uint8Array(3);
      if ((await f.read(head)) !== 3) return false;
      if (head[0] !== 0xff || head[1] !== 0xd8 || head[2] !== 0xff) {
        return false;
      }
      await f.seek(-2, Deno.SeekMode.End);
      const tail = new Uint8Array(2);
      return (await f.read(tail)) === 2 && tail[0] === 0xff && tail[1] === 0xd9;
    } finally {
      f.close();
    }
  } catch {
    return false;
  }
}

export async function ensureCachedJpeg(
  real: string,
  realMedia: string,
  sourceMtimeMs: number,
  suffix: ".web.jpg" | ".thumb.jpg",
  tmpPrefix: string,
  transcode: HeifTranscoder,
  withSlot: SlotRunner,
  signal?: AbortSignal,
): Promise<JpegCacheResult> {
  if (signal?.aborted) return null;
  const slash = real.lastIndexOf("/");
  const parent = real.slice(0, slash);
  if (
    (parent !== realMedia &&
      parent !== `${realMedia}/public-images` &&
      !parent.startsWith(`${realMedia}/albums/`)) ||
    real.endsWith(".web.jpg") || real.endsWith(".thumb.jpg")
  ) return null;
  const cachePath = `${real}${suffix}`;
  try {
    const st = await Deno.lstat(cachePath);
    if (
      st.isFile && st.nlink === 1 &&
      (st.mtime?.getTime() ?? 0) >= sourceMtimeMs &&
      await isValidJpegFile(cachePath)
    ) return cachePath;
  } catch { /* cache miss */ }
  if (signal?.aborted) return null;

  const key = `${suffix}\0${real}\0${sourceMtimeMs}`;
  if (hasRecentJpegFailure(key)) return null;
  const inflight = jpegPending.get(key);
  if (inflight && !inflight.controller.signal.aborted) {
    return await waitForPendingJpeg(key, inflight, signal);
  }

  const controller = new AbortController();
  const entry: PendingJpeg = {
    promise: Promise.resolve(null),
    controller,
    waiters: 0,
    started: false,
  };
  const promise: Promise<JpegCacheResult> = withSlot(async () => {
    if (controller.signal.aborted) return null;
    entry.started = true;
    const tmp = `${parent}/.${tmpPrefix}-${crypto.randomUUID()}.jpg`;
    let renamed = false;
    try {
      if (await realOrNull(real) !== real) return null;
      const ok = await transcode(real, tmp);
      if (!ok || !await isValidJpegFile(tmp)) {
        rememberJpegFailure(key);
        return null;
      }
      await Deno.chmod(tmp, 0o600).catch(() => {});
      if (await realOrNull(real) !== real) return null;
      await Deno.rename(tmp, cachePath);
      renamed = true;
      jpegFailed.delete(key);
      return cachePath;
    } catch {
      rememberJpegFailure(key);
      return null;
    } finally {
      if (!renamed) await Deno.remove(tmp).catch(() => {});
    }
  }, controller.signal).catch((error) => {
    if (error instanceof DOMException && error.name === "AbortError") {
      return null;
    }
    if (error instanceof Error && error.message === "transcode queue full") {
      return TRANSCODE_BUSY;
    }
    throw error;
  });
  entry.promise = promise;
  jpegPending.set(key, entry);
  const cleanup = () => {
    if (jpegPending.get(key) === entry) jpegPending.delete(key);
  };
  promise.then(cleanup, cleanup);
  return await waitForPendingJpeg(key, entry, signal);
}
