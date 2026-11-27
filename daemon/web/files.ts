/**
 * Files in and out of the state directory: /api/file reads the media cache and
 * the login QR, /api/upload stores what the browser sends so sendFile can
 * pick it up.
 *
 * Every path is resolved through symlinks before it is judged, so a link in
 * media/ cannot reach storage.json. A file is served inline only when its
 * bytes say image or MP4; anything else downloads, so a cached file can never
 * run as this origin's page.
 *
 * Dependency direction: imports only ./http.ts.
 */
import { FILE_CSP, json, securityHeaders, status } from "./http.ts";

const UPLOAD_MAX_BYTES = 1024 * 1024 * 1024;
const UPLOAD_MAX_ACTIVE = 4;
const UPLOAD_IDLE_MS = 30_000;
const UPLOAD_MAX_MS = 60 * 60 * 1000;
const UPLOAD_MAX_AGE_MS = 24 * 3600 * 1000;
const UPLOAD_SWEEP_MS = 3600 * 1000;
const HEIF_MAX_DIM = 2048;
const THUMB_MAX_DIM = 640;
const THUMB_SKIP_BYTES = 150 * 1024;
const CACHE_IMMUTABLE = "private, max-age=604800, immutable";
const CACHE_FALLBACK = "private, max-age=86400";
const CACHE_QR = "no-store";
const HEIF_TRANSCODE_TIMEOUT_MS = 15_000;
const HEIF_MAX_CONCURRENT = 2;
const HEIF_FAIL_CACHE_MS = 5 * 60 * 1000;
const HEIF_FAIL_CACHE_MAX = 256;

async function realOrNull(path: string): Promise<string | null> {
  try {
    return await Deno.realPath(path);
  } catch {
    return null;
  }
}

/** Inside `realDir` after symlinks resolve; `realDir` must already be real. */
function inside(realDir: string, realPath: string): boolean {
  return realPath.startsWith(realDir + "/");
}

const HEIF_IMAGE_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "mif1",
  "msf1",
]);

/** True when the first 12 bytes identify a HEIF/HEIC still or sequence image. */
export function sniffHeif(b: Uint8Array): boolean {
  if (b.length < 12) return false;
  if (b[4] !== 0x66 || b[5] !== 0x74 || b[6] !== 0x79 || b[7] !== 0x70) {
    return false;
  }
  const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
  return HEIF_IMAGE_BRANDS.has(brand);
}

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
    `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`,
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
    `${output}[Q=${quality}]`,
    String(maxDim),
    "--height",
    String(maxDim),
    "--size",
    "down",
  ];
}

/** Type by content, so a cached download named .jpg cannot render as HTML. */
export function sniffInline(b: Uint8Array): string | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return "image/png";
  }
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  if (
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) return "image/webp";
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (HEIF_IMAGE_BRANDS.has(brand)) return null;
    return "video/mp4";
  }
  return null;
}

const ANIMATED_AVIF_BRANDS = new Set(["avis", "msf1", "hevs"]);

function asciiAt(b: Uint8Array, at: number, len: number): string {
  if (b.length < at + len) return "";
  return String.fromCharCode(...b.subarray(at, at + len));
}

function u32beAt(b: Uint8Array, at: number): number {
  if (b.length < at + 4) return 0;
  return (((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>>
    0);
}

/** True when an inline-renderable image contains animation (GIF, APNG, WebP, AVIF). */
export function sniffAnimatedImage(
  b: Uint8Array,
  inline: string | null,
): boolean {
  if (inline === "image/gif") return true;
  if (inline === "image/webp") {
    return asciiAt(b, 12, 4) === "VP8X" && b.length > 20 &&
      (b[20] & 0x02) !== 0;
  }
  if (inline === "image/avif") {
    if (asciiAt(b, 4, 4) !== "ftyp") return false;
    if (ANIMATED_AVIF_BRANDS.has(asciiAt(b, 8, 4))) return true;
    const end = Math.min(u32beAt(b, 0), b.length);
    for (let off = 16; off + 4 <= end; off += 4) {
      if (ANIMATED_AVIF_BRANDS.has(asciiAt(b, off, 4))) return true;
    }
    return false;
  }
  if (inline === "image/png") {
    let off = 8;
    while (off + 8 <= b.length) {
      const len = u32beAt(b, off);
      const type = asciiAt(b, off + 4, 4);
      if (type === "acTL") return true;
      if (type === "IDAT" || type === "IEND") break;
      const next = off + 12 + len;
      if (next <= off + 8) break;
      off = next;
    }
    return false;
  }
  return false;
}

/** True when an inline-renderable image carries an alpha channel or tRNS transparency. */
export function sniffAlphaImage(
  b: Uint8Array,
  inline: string | null,
): boolean {
  if (inline === "image/png") {
    let off = 8;
    while (off + 8 <= b.length) {
      const len = u32beAt(b, off);
      const type = asciiAt(b, off + 4, 4);
      if (type === "IHDR" && off + 18 <= b.length) {
        const colorType = b[off + 17];
        if (colorType === 4 || colorType === 6) return true;
      }
      if (type === "tRNS") return true;
      if (!/^[A-Za-z]{4}$/.test(type) || type === "IDAT" || type === "IEND") {
        break;
      }
      const next = off + 12 + len;
      if (next <= off + 8) break;
      off = next;
    }
    return false;
  }
  if (inline === "image/webp") {
    if (asciiAt(b, 12, 4) === "VP8X" && b.length > 20) {
      return (b[20] & 0x10) !== 0;
    }
    if (asciiAt(b, 12, 4) === "VP8L" && b.length > 24 && b[20] === 0x2f) {
      return (b[24] & 0x10) !== 0;
    }
    return false;
  }
  if (inline === "image/avif") {
    return new TextDecoder("latin1").decode(b).includes("auxiliary:alpha");
  }
  return false;
}

const MAX_PNG_HEADER_CHUNKS = 64;
const MAX_AVIF_HEADER_BOXES = 32;
const MAX_AVIF_META_BYTES = 256 * 1024;

/** Walk PNG chunks up to IDAT so large ICC profiles before acTL/tRNS/IHDR are handled. */
async function inspectPngFile(
  file: Deno.FsFile,
): Promise<{ animated: boolean; alpha: boolean }> {
  let animated = false, alpha = false;
  const sig = new Uint8Array(8);
  await file.seek(0, Deno.SeekMode.Start);
  if ((await file.read(sig)) !== 8) {
    await file.seek(0, Deno.SeekMode.Start);
    return { animated, alpha };
  }
  const hdr = new Uint8Array(8);
  try {
    for (let i = 0; i < MAX_PNG_HEADER_CHUNKS; i++) {
      if ((await file.read(hdr)) !== 8) return { animated, alpha };
      const len = u32beAt(hdr, 0);
      const type = asciiAt(hdr, 4, 4);
      if (type === "acTL") animated = true;
      else if (type === "tRNS") alpha = true;
      else if (type === "IHDR" && len >= 10) {
        const ihdr = new Uint8Array(10);
        if ((await file.read(ihdr)) !== 10) return { animated, alpha };
        if (ihdr[9] === 4 || ihdr[9] === 6) alpha = true;
        await file.seek(len - 10 + 4, Deno.SeekMode.Current);
        continue;
      }
      if (!/^[A-Za-z]{4}$/.test(type) || type === "IDAT" || type === "IEND") {
        return { animated, alpha };
      }
      await file.seek(len + 4, Deno.SeekMode.Current);
    }
    return { animated: true, alpha };
  } catch {
    return { animated, alpha };
  } finally {
    await file.seek(0, Deno.SeekMode.Start);
  }
}

async function readUpTo(file: Deno.FsFile, size: number): Promise<Uint8Array> {
  const buf = new Uint8Array(size);
  let off = 0;
  while (off < size) {
    const n = await file.read(buf.subarray(off));
    if (n === null || n === 0) break;
    off += n;
  }
  return buf.subarray(0, off);
}

/**
 * Walk top-level ISOBMFF boxes to find `meta` and detect auxiliary alpha planes,
 * returning true conservatively if `meta` is missing, huge, or malformed.
 */
async function inspectAvifAlphaFile(file: Deno.FsFile): Promise<boolean> {
  const hdr = new Uint8Array(8);
  const ext = new Uint8Array(8);
  let sawMeta = false;
  try {
    await file.seek(0, Deno.SeekMode.Start);
    for (let i = 0; i < MAX_AVIF_HEADER_BOXES; i++) {
      const read = await file.read(hdr);
      if (read === null || read === 0) break;
      if (read !== 8) return true;
      const size32 = u32beAt(hdr, 0);
      const type = asciiAt(hdr, 4, 4);
      let headerBytes = 8;
      let boxSize: number;
      if (size32 === 1) {
        if ((await file.read(ext)) !== 8) return true;
        headerBytes = 16;
        const hi = u32beAt(ext, 0);
        const lo = u32beAt(ext, 4);
        boxSize = hi * 2 ** 32 + lo;
      } else if (size32 === 0) {
        if (type !== "meta") return !sawMeta;
        boxSize = MAX_AVIF_META_BYTES + headerBytes;
      } else {
        boxSize = size32;
      }
      if (boxSize < headerBytes) return true;
      const payloadSize = boxSize - headerBytes;
      if (type === "meta") {
        sawMeta = true;
        if (payloadSize > MAX_AVIF_META_BYTES) return true;
        const body = await readUpTo(file, payloadSize);
        if (body.length < payloadSize) return true;
        if (
          new TextDecoder("latin1").decode(body).includes("auxiliary:alpha")
        ) {
          return true;
        }
        return false;
      }
      if (payloadSize > 0) {
        await file.seek(payloadSize, Deno.SeekMode.Current);
      }
    }
    return !sawMeta;
  } catch {
    return true;
  } finally {
    await file.seek(0, Deno.SeekMode.Start);
  }
}

/**
 * Stored names are cut to this many UTF-8 bytes. File systems limit a name
 * to 255 bytes, not characters: 90 CJK characters are 270 bytes.
 */
const UPLOAD_NAME_MAX_BYTES = 200;

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The longest prefix of `text` within `max` UTF-8 bytes, by code point. */
function utf8Prefix(text: string, max: number): string {
  let bytes = 0, end = 0;
  for (const ch of text) {
    const point = ch.codePointAt(0) ?? 0;
    // A lone surrogate is encoded as U+FFFD, which is 3 bytes too.
    const size = point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    if (bytes + size > max) break;
    bytes += size;
    end += ch.length;
  }
  return text.slice(0, end);
}

/** One path component a user picked, safe to create under the upload dir. */
export function uploadName(raw: string | null): string {
  const base = (raw ?? "").split(/[\\/]/).pop() ?? "";
  // deno-lint-ignore no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const name = (clean === "." || clean === ".." ? "" : clean) || "file";
  if (utf8Length(name) <= UPLOAD_NAME_MAX_BYTES) return name;
  // Keep the extension when it fits, so the page and LINE still know the
  // file's type from its name.
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot) : "";
  const stem = utf8Prefix(
    name.slice(0, dot),
    UPLOAD_NAME_MAX_BYTES - utf8Length(ext),
  );
  return ext && stem ? stem + ext : utf8Prefix(name, UPLOAD_NAME_MAX_BYTES);
}

function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${
    encodeURIComponent(name)
  }`;
}

const INLINE_EXTENSIONS: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/avif": ".avif",
  "video/mp4": ".mp4",
};

/**
 * The name a download is saved under. Cached media is stored by message id
 * without an extension, so the page may ask for the name LINE showed; it is
 * cleaned to one path component, and a name without an extension takes the
 * one the bytes prove.
 */
export function downloadName(
  asked: string | null,
  stored: string,
  inline: string | null,
  heif = false,
): string {
  if (!asked) return stored;
  const name = uploadName(asked);
  const ext = inline ? INLINE_EXTENSIONS[inline] : heif ? ".heic" : undefined;
  return ext && !name.slice(1).includes(".") ? uploadName(name + ext) : name;
}

export type HeifTranscoder = (
  inputPath: string,
  outputPath: string,
) => Promise<boolean>;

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
function defaultHeifTranscode(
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

function defaultThumbTranscode(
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

type SlotRunner = <T>(task: () => Promise<T>) => Promise<T>;

function makeSlot(max: number): SlotRunner {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= max) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiters.shift()?.();
    }
  };
}

const withHeifSlot = makeSlot(HEIF_MAX_CONCURRENT);
const withThumbSlot = makeSlot(HEIF_MAX_CONCURRENT);
const jpegPending = new Map<string, Promise<string | null>>();
const jpegFailed = new Map<string, number>();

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

async function ensureCachedJpeg(
  real: string,
  realMedia: string,
  sourceMtimeMs: number,
  suffix: ".web.jpg" | ".thumb.jpg",
  tmpPrefix: string,
  transcode: HeifTranscoder,
  withSlot: SlotRunner,
): Promise<string | null> {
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

  const key = `${suffix}\0${real}\0${sourceMtimeMs}`;
  if (hasRecentJpegFailure(key)) return null;
  const inflight = jpegPending.get(key);
  if (inflight) return await inflight;

  const job = withSlot(async () => {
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
  }).finally(() => {
    if (jpegPending.get(key) === job) jpegPending.delete(key);
  });
  jpegPending.set(key, job);
  return await job;
}

async function openRegularFile(
  real: string,
): Promise<{ file: Deno.FsFile; size: number } | null> {
  const expected = await Deno.stat(real).catch(() => null);
  if (
    !expected?.isFile || expected.nlink !== 1 || expected.dev === null ||
    expected.ino === null
  ) return null;
  if (await realOrNull(real) !== real) return null;
  let file: Deno.FsFile;
  try {
    file = await Deno.open(real, { read: true });
  } catch {
    return null;
  }
  const info = await file.stat();
  if (
    !info.isFile || info.nlink !== 1 || info.dev !== expected.dev ||
    info.ino !== expected.ino || await realOrNull(real) !== real
  ) {
    file.close();
    return null;
  }
  return { file, size: info.size };
}

/** GET /api/file?path=…[&thumb=1][&download=1[&name=…]] */
export async function serveFile(
  stateDir: string,
  url: URL,
  transcodeHeif: HeifTranscoder = defaultHeifTranscode,
  transcodeThumb: HeifTranscoder = defaultThumbTranscode,
): Promise<Response> {
  const asked = url.searchParams.get("path");
  if (!asked || !asked.startsWith("/")) return status(404);
  const [real, realState, realMedia] = await Promise.all([
    realOrNull(asked),
    realOrNull(stateDir),
    realOrNull(`${stateDir}/media`),
  ]);
  if (!real || !realState || !realMedia) return status(404);
  const slash = real.lastIndexOf("/");
  const name = real.slice(slash + 1);
  const isQr = real.slice(0, slash) === realState &&
    /^qr-[0-9]+\.png$/.test(name);
  if (!isQr && !inside(realMedia, real)) return status(404);
  const expected = await Deno.stat(real).catch(() => null);
  if (
    !expected?.isFile || expected.nlink !== 1 || expected.dev === null ||
    expected.ino === null
  ) return status(404);
  if (await realOrNull(real) !== real) return status(404);
  let file: Deno.FsFile | null;
  try {
    file = await Deno.open(real, { read: true });
  } catch {
    return status(404);
  }
  const closeSource = () => {
    if (file) {
      file.close();
      file = null;
    }
  };
  const info = await file.stat();
  if (
    !info.isFile || info.nlink !== 1 || info.dev !== expected.dev ||
    info.ino !== expected.ino || await realOrNull(real) !== real
  ) {
    closeSource();
    return status(404);
  }
  const rawHead = new Uint8Array(1024);
  const n = await file.read(rawHead) ?? 0;
  await file.seek(0, Deno.SeekMode.Start);
  const head = rawHead.subarray(0, n);
  const inline = n >= 12 ? sniffInline(head) : null;
  const heif = !inline && n >= 12 && sniffHeif(head);
  const download = url.searchParams.get("download") === "1";
  const thumb = url.searchParams.get("thumb") === "1";
  let animated = inline !== null && sniffAnimatedImage(head, inline);
  let alpha = inline !== null && sniffAlphaImage(head, inline);
  if (
    !isQr && !download && thumb && inline === "image/png" &&
    info.size > THUMB_SKIP_BYTES && (!animated || !alpha)
  ) {
    const inspected = await inspectPngFile(file);
    animated = animated || inspected.animated;
    alpha = alpha || inspected.alpha;
  }
  if (
    !isQr && !download && thumb && inline === "image/avif" &&
    info.size > THUMB_SKIP_BYTES && !alpha
  ) {
    alpha = await inspectAvifAlphaFile(file);
  }
  const sourceMtimeMs = info.mtime?.getTime() ?? 0;

  if (
    !isQr && !download && thumb &&
    ((inline && inline.startsWith("image/") && !animated && !alpha &&
      info.size > THUMB_SKIP_BYTES) || heif)
  ) {
    // Release the source fd before waiting in the transcode queue so a burst
    // of thumbnail requests cannot exhaust descriptors.
    closeSource();
    const thumbPath = await ensureCachedJpeg(
      real,
      realMedia,
      sourceMtimeMs,
      ".thumb.jpg",
      "thumb",
      transcodeThumb,
      withThumbSlot,
    );
    if (thumbPath) {
      const opened = await openRegularFile(thumbPath);
      if (opened) {
        return new Response(opened.file.readable, {
          headers: securityHeaders({
            "Content-Type": "image/jpeg",
            "Content-Length": String(opened.size),
            "Cache-Control": CACHE_IMMUTABLE,
            "Content-Security-Policy": FILE_CSP,
          }),
        });
      }
    }
    if (!heif && inline) {
      const reopened = await openRegularFile(real);
      if (!reopened) return status(404);
      return new Response(reopened.file.readable, {
        headers: securityHeaders({
          "Content-Type": inline,
          "Content-Length": String(reopened.size),
          "Cache-Control": CACHE_FALLBACK,
          "Content-Security-Policy": FILE_CSP,
        }),
      });
    }
  }

  if (!isQr && !download && heif) {
    closeSource();
    const jpegPath = await ensureCachedJpeg(
      real,
      realMedia,
      sourceMtimeMs,
      ".web.jpg",
      "heif",
      transcodeHeif,
      withHeifSlot,
    );
    if (jpegPath) {
      const opened = await openRegularFile(jpegPath);
      if (opened) {
        return new Response(opened.file.readable, {
          headers: securityHeaders({
            "Content-Type": "image/jpeg",
            "Content-Length": String(opened.size),
            "Cache-Control": CACHE_IMMUTABLE,
            "Content-Security-Policy": FILE_CSP,
          }),
        });
      }
    }
    const reopened = await openRegularFile(real);
    if (!reopened) return status(404);
    const fallbackHeaders = securityHeaders({
      "Content-Type": "application/octet-stream",
      "Content-Length": String(reopened.size),
      "Cache-Control": CACHE_FALLBACK,
      "Content-Security-Policy": FILE_CSP,
      "Content-Disposition": contentDisposition(
        downloadName(url.searchParams.get("name"), name, null, true),
      ),
    });
    return new Response(reopened.file.readable, { headers: fallbackHeaders });
  }
  if (!file) return status(404);
  const cacheControl = isQr ? CACHE_QR : CACHE_FALLBACK;
  const headers = securityHeaders({
    "Content-Type": inline ?? "application/octet-stream",
    "Content-Length": String(info.size),
    "Cache-Control": cacheControl,
    "Content-Security-Policy": FILE_CSP,
  });
  if (download || !inline) {
    headers.set(
      "Content-Disposition",
      contentDisposition(
        downloadName(url.searchParams.get("name"), name, inline, heif),
      ),
    );
  }
  return new Response(file.readable, { headers });
}

/**
 * media/web-uploads/<uuid>/<name>: one directory per upload, removed once
 * the daemon has answered the sendFile, or by the sweep a day later.
 *
 * Each upload can be claimed for one sendFile, across every WebSocket, and
 * only the claim holder discards it. Otherwise each browser connection could
 * make the daemon read the same 1 GiB file again, and one reply would remove
 * a file another send was still reading.
 */
export class Uploads {
  readonly dir: string;
  #timer: ReturnType<typeof setInterval> | undefined;
  readonly #sizes = new Map<string, number>();
  readonly #active = new Set<string>();
  readonly #claimed = new Set<string>();
  readonly #readers = new Set<ReadableStreamDefaultReader<Uint8Array>>();
  readonly #idleMs: number;
  readonly #maxMs: number;
  #bytes = 0;
  #closed = false;

  private constructor(dir: string, idleMs: number, maxMs: number) {
    this.dir = dir;
    this.#idleMs = idleMs;
    this.#maxMs = maxMs;
  }

  static async open(
    stateDir: string,
    idleMs = UPLOAD_IDLE_MS,
    maxMs = UPLOAD_MAX_MS,
  ): Promise<Uploads> {
    const dir = `${stateDir}/media/web-uploads`;
    await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
    const uploads = new Uploads(await Deno.realPath(dir), idleMs, maxMs);
    await uploads.sweep();
    for await (const entry of Deno.readDir(uploads.dir)) {
      const path = `${uploads.dir}/${entry.name}`;
      const size = await storedSize(path);
      uploads.#sizes.set(path, size);
      uploads.#bytes += size;
    }
    uploads.#timer = setInterval(() => void uploads.sweep(), UPLOAD_SWEEP_MS);
    return uploads;
  }

  close(): void {
    clearInterval(this.#timer);
    this.#closed = true;
    for (const reader of this.#readers) void reader.cancel().catch(() => {});
  }

  /** POST /api/upload?name=…, body = the file's bytes. */
  async receive(req: Request, url: URL): Promise<Response> {
    if (this.#closed) return status(503);
    if (!req.body) return status(400, "empty upload");
    const declared = Number(req.headers.get("content-length"));
    if (declared > UPLOAD_MAX_BYTES) {
      return status(413, "檔案太大（超過 1 GB）");
    }
    if (this.#active.size >= UPLOAD_MAX_ACTIVE) return status(503);
    const dir = `${this.dir}/${crypto.randomUUID()}`;
    this.#active.add(dir);
    const path = `${dir}/${uploadName(url.searchParams.get("name"))}`;
    let file: Deno.FsFile | undefined;
    const reader = req.body.getReader();
    this.#readers.add(reader);
    let size = 0;
    const deadline = performance.now() + this.#maxMs;
    try {
      await Deno.mkdir(dir, { mode: 0o700 });
      this.#sizes.set(dir, 0);
      file = await Deno.open(path, {
        write: true,
        createNew: true,
        mode: 0o600,
      });
      for (;;) {
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) {
          throw new DOMException("upload timed out", "TimeoutError");
        }
        const result = await readUploadChunk(
          reader,
          Math.min(this.#idleMs, remaining),
        );
        if (this.#closed) throw new Error("server stopped");
        if (result.done) break;
        const chunk = result.value;
        size += chunk.length;
        if (size > UPLOAD_MAX_BYTES) throw new RangeError("too large");
        if (this.#bytes + chunk.length > UPLOAD_MAX_BYTES) {
          throw new DOMException("upload storage full", "QuotaExceededError");
        }
        this.#bytes += chunk.length;
        this.#sizes.set(dir, (this.#sizes.get(dir) ?? 0) + chunk.length);
        let off = 0;
        while (off < chunk.length) off += await file.write(chunk.subarray(off));
      }
    } catch (e) {
      void reader.cancel().catch(() => {});
      file?.close();
      await this.discard(path);
      return e instanceof RangeError
        ? status(413, "檔案太大（超過 1 GB）")
        : e instanceof DOMException && e.name === "QuotaExceededError"
        ? status(507, "上傳空間已滿")
        : e instanceof DOMException && e.name === "TimeoutError"
        ? status(408, "上傳逾時")
        : status(400, "上傳中斷");
    } finally {
      this.#active.delete(dir);
      this.#readers.delete(reader);
      reader.releaseLock();
    }
    file.close();
    if (size === 0) {
      await this.discard(path);
      return status(400, "empty upload");
    }
    return json({ path });
  }

  /** The real path when `path` is a file this server stored, else null. */
  async owned(path: unknown): Promise<string | null> {
    if (typeof path !== "string") return null;
    const real = await realOrNull(path);
    return real && inside(this.dir, real) ? real : null;
  }

  /**
   * Reserve the upload that `path` (from owned()) belongs to for one send.
   * False when another send already holds it.
   */
  claim(path: string): boolean {
    const dir = this.#uploadDir(path);
    if (!dir || this.#claimed.has(dir)) return false;
    this.#claimed.add(dir);
    return true;
  }

  /** Remove the upload that `path` belongs to. */
  async discard(path: string): Promise<void> {
    const dir = this.#uploadDir(path);
    if (!dir) return;
    try {
      await Deno.remove(dir, { recursive: true });
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) return;
    }
    this.#bytes -= this.#sizes.get(dir) ?? 0;
    this.#sizes.delete(dir);
    this.#claimed.delete(dir);
  }

  #uploadDir(path: string): string | null {
    const rest = path.slice(this.dir.length + 1);
    const id = rest.split("/")[0];
    if (!path.startsWith(this.dir + "/") || !id) return null;
    return `${this.dir}/${id}`;
  }

  async sweep(): Promise<void> {
    try {
      for await (const entry of Deno.readDir(this.dir)) {
        const path = `${this.dir}/${entry.name}`;
        if (this.#active.has(path)) continue;
        const info = await Deno.lstat(path).catch(() => null);
        const age = Date.now() - (info?.mtime?.getTime() ?? 0);
        if (age > UPLOAD_MAX_AGE_MS) {
          await this.discard(`${path}/file`);
        }
      }
    } catch { /* the dir went away; nothing to sweep */ }
  }
}

async function readUploadChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new DOMException("upload timed out", "TimeoutError")),
          idleMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Count persisted uploads at startup, including a file left by a crash. */
async function storedSize(path: string): Promise<number> {
  const info = await Deno.lstat(path);
  if (info.isFile) return info.size;
  if (!info.isDirectory) return 0;
  let size = 0;
  for await (const entry of Deno.readDir(path)) {
    size += await storedSize(`${path}/${entry.name}`);
  }
  return size;
}
