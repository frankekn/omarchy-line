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
 * Dependency direction: imports ./http.ts, ./media-sniff.ts, ./shared.ts,
 * ./transcode.ts, and ./uploads.ts.
 */
import { FILE_CSP, PDF_OPEN_CSP, securityHeaders, status } from "./http.ts";
import {
  inspectAvifAlphaFile,
  inspectPngFile,
  sniffAlphaImage,
  sniffAnimatedImage,
  sniffHeif,
  sniffInline,
  sniffOpenType,
} from "./media-sniff.ts";
import { insideDir, realOrNull } from "./shared.ts";
import {
  defaultHeifTranscode,
  defaultThumbTranscode,
  ensureCachedJpeg,
  heifTranscodeArgs,
  type HeifTranscoder,
  THUMB_SKIP_BYTES,
  thumbTranscodeArgs,
  TRANSCODE_BUSY,
  vipsTranscodeArgs,
  withHeifSlot,
  withThumbSlot,
} from "./transcode.ts";
import { uploadName, Uploads } from "./uploads.ts";

const INLINE_MEDIA_MAX_BYTES = 5 * 1024 * 1024;
const INLINE_IMAGE_SHRINK_BYTES = 1024 * 1024;

export {
  heifTranscodeArgs,
  type HeifTranscoder,
  sniffAlphaImage,
  sniffAnimatedImage,
  sniffHeif,
  sniffInline,
  sniffOpenType,
  thumbTranscodeArgs,
  uploadName,
  Uploads,
  vipsTranscodeArgs,
};

const CACHE_IMMUTABLE = "private, max-age=604800, immutable";
const CACHE_FALLBACK = "private, max-age=86400";
const CACHE_QR = "no-store";

function contentDisposition(name: string, inline = false): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const mode = inline ? "inline" : "attachment";
  return `${mode}; filename="${ascii}"; filename*=UTF-8''${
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

async function openRegularFile(
  real: string,
): Promise<{ file: Deno.FsFile; size: number; mtimeMs: number } | null> {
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
  try {
    const info = await file.stat();
    if (
      !info.isFile || info.nlink !== 1 || info.dev !== expected.dev ||
      info.ino !== expected.ino || await realOrNull(real) !== real
    ) {
      file.close();
      return null;
    }
    return { file, size: info.size, mtimeMs: info.mtime?.getTime() ?? 0 };
  } catch {
    file.close();
    return null;
  }
}

const RANGE_CHUNK_BYTES = 64 * 1024;

function parseSingleRange(
  header: string | null,
  size: number,
): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!/^bytes=/i.test(trimmed)) return null;
  const spec = trimmed.slice(6).trim();
  if (spec.includes(",")) return null;
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return null;
  const [, startRaw, endRaw] = match;
  if (!startRaw && !endRaw) return null;
  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix)) return null;
    if (suffix <= 0 || size <= 0) return "invalid";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0) return null;
  if (endRaw) {
    const end = Number(endRaw);
    if (!Number.isSafeInteger(end) || end < start) return null;
    if (size <= 0 || start >= size) return "invalid";
    return { start, end: Math.min(end, size - 1) };
  }
  if (size <= 0 || start >= size) return "invalid";
  return { start, end: size - 1 };
}

function busyResponse(): Response {
  return new Response("busy", {
    status: 503,
    headers: securityHeaders({
      "Retry-After": "1",
      "Cache-Control": "no-store",
    }),
  });
}

function createFileStream(
  file: Deno.FsFile,
  maxBytes: number | null,
  activeConnections?: Set<() => void>,
): ReadableStream<Uint8Array> {
  let remaining = maxBytes;
  let closed = false;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null =
    null;
  let forceClose: (() => void) | undefined;
  const closeFile = () => {
    if (!closed) {
      closed = true;
      if (forceClose) activeConnections?.delete(forceClose);
      try {
        file.close();
      } catch { /* already closed */ }
    }
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (activeConnections) {
        forceClose = () => {
          closeFile();
          try {
            streamController?.error(new Error("https server closing"));
          } catch { /* stream already closed */ }
        };
        activeConnections.add(forceClose);
      }
    },
    async pull(controller) {
      if (closed) return;
      if (remaining !== null && remaining <= 0) {
        closeFile();
        controller.close();
        return;
      }
      const nextSize = remaining === null
        ? RANGE_CHUNK_BYTES
        : Math.min(RANGE_CHUNK_BYTES, remaining);
      const chunk = new Uint8Array(nextSize);
      let n: number | null;
      try {
        n = await file.read(chunk);
      } catch (e) {
        closeFile();
        try {
          controller.error(e);
        } catch { /* stream already closed */ }
        return;
      }
      if (closed) return;
      if (n === null || n === 0) {
        closeFile();
        controller.close();
        return;
      }
      if (remaining !== null) remaining -= n;
      controller.enqueue(n === chunk.length ? chunk : chunk.subarray(0, n));
      if (remaining !== null && remaining <= 0) {
        closeFile();
        controller.close();
      }
    },
    cancel() {
      closeFile();
    },
  });
}

async function fileResponse(
  file: Deno.FsFile,
  size: number,
  headers: Headers,
  req?: Request,
  allowRange = true,
  activeConnections?: Set<() => void>,
): Promise<Response> {
  if (!allowRange) {
    const body = activeConnections
      ? createFileStream(file, null, activeConnections)
      : file.readable;
    return new Response(body, { headers });
  }
  // Media files stored under media/ are immutable per path, so If-Range/ETag
  // checks are unnecessary here.
  headers.set("Accept-Ranges", "bytes");
  const range = parseSingleRange(req?.headers.get("range") ?? null, size);
  if (range === null) {
    const body = activeConnections
      ? createFileStream(file, null, activeConnections)
      : file.readable;
    return new Response(body, { headers });
  }
  if (range === "invalid") {
    file.close();
    headers.set("Content-Range", `bytes */${size}`);
    headers.delete("Content-Length");
    return new Response(null, { status: 416, headers });
  }
  try {
    await file.seek(range.start, Deno.SeekMode.Start);
  } catch {
    file.close();
    return status(500);
  }
  const body = createFileStream(
    file,
    range.end - range.start + 1,
    activeConnections,
  );
  headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
  headers.set("Content-Length", String(range.end - range.start + 1));
  return new Response(body, { status: 206, headers });
}

/** GET /api/file?path=…[&thumb=1][&download=1[&name=…]] */
export async function serveFile(
  stateDir: string,
  url: URL,
  transcodeHeif: HeifTranscoder = defaultHeifTranscode,
  transcodeThumb: HeifTranscoder = defaultThumbTranscode,
  req?: Request,
  activeConnections?: Set<() => void>,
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
  if (!isQr && !insideDir(realMedia, real)) return status(404);
  const openedSource = await openRegularFile(real);
  if (!openedSource) return status(404);
  let file: Deno.FsFile | null = openedSource.file;
  const closeSource = () => {
    if (file) {
      file.close();
      file = null;
    }
  };
  const sourceSize = openedSource.size;
  const sourceMtimeMs = openedSource.mtimeMs;
  const rawHead = new Uint8Array(1024);
  let n: number;
  try {
    n = await file.read(rawHead) ?? 0;
    await file.seek(0, Deno.SeekMode.Start);
  } catch (e) {
    closeSource();
    throw e;
  }
  const head = rawHead.subarray(0, n);
  const inline = n >= 12 ? sniffInline(head) : null;
  const heif = !inline && n >= 12 && sniffHeif(head);
  const download = url.searchParams.get("download") === "1";
  const open = !isQr && !download && url.searchParams.get("open") === "1";
  const thumb = url.searchParams.get("thumb") === "1";
  let animated = inline !== null && sniffAnimatedImage(head, inline);
  let alpha = inline !== null && sniffAlphaImage(head, inline);
  try {
    if (
      !isQr && !download && thumb && inline === "image/png" &&
      sourceSize > THUMB_SKIP_BYTES && (!animated || !alpha)
    ) {
      const inspected = await inspectPngFile(file);
      animated = animated || inspected.animated;
      alpha = alpha || inspected.alpha;
    }
    if (
      !isQr && !download && thumb && inline === "image/avif" &&
      sourceSize > THUMB_SKIP_BYTES && !alpha
    ) {
      alpha = await inspectAvifAlphaFile(file);
    }
  } catch (e) {
    closeSource();
    throw e;
  }

  if (
    !isQr && !download && thumb &&
    ((inline && inline.startsWith("image/") && !animated && !alpha &&
      sourceSize > THUMB_SKIP_BYTES) || heif)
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
      req?.signal,
    );
    if (thumbPath === TRANSCODE_BUSY) return busyResponse();
    if (thumbPath) {
      const opened = await openRegularFile(thumbPath);
      if (opened) {
        return await fileResponse(
          opened.file,
          opened.size,
          securityHeaders({
            "Content-Type": "image/jpeg",
            "Content-Length": String(opened.size),
            "Cache-Control": CACHE_IMMUTABLE,
            "Content-Security-Policy": FILE_CSP,
          }),
          req,
          true,
          activeConnections,
        );
      }
    }
    if (!heif && inline) {
      const reopened = await openRegularFile(real);
      if (!reopened) return status(404);
      return await fileResponse(
        reopened.file,
        reopened.size,
        securityHeaders({
          "Content-Type": inline,
          "Content-Length": String(reopened.size),
          "Cache-Control": CACHE_FALLBACK,
          "Content-Security-Policy": FILE_CSP,
        }),
        req,
        true,
        activeConnections,
      );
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
      req?.signal,
    );
    if (jpegPath === TRANSCODE_BUSY) return busyResponse();
    if (jpegPath) {
      const opened = await openRegularFile(jpegPath);
      if (opened) {
        const heifHeaders = securityHeaders({
          "Content-Type": "image/jpeg",
          "Content-Length": String(opened.size),
          "Cache-Control": CACHE_IMMUTABLE,
          "Content-Security-Policy": FILE_CSP,
        });
        if (open) {
          heifHeaders.set(
            "Content-Disposition",
            contentDisposition(
              downloadName(url.searchParams.get("name"), name, "image/jpeg"),
              true,
            ),
          );
        }
        return await fileResponse(
          opened.file,
          opened.size,
          heifHeaders,
          req,
          true,
          activeConnections,
        );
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
    return await fileResponse(
      reopened.file,
      reopened.size,
      fallbackHeaders,
      req,
      false,
      activeConnections,
    );
  }
  if (!file) return status(404);
  const askedName = url.searchParams.get("name");
  const openType = open ? sniffOpenType(head, askedName) : null;
  const contentType = open
    ? (openType ?? "application/octet-stream")
    : (inline ?? "application/octet-stream");
  const cacheControl = isQr ? CACHE_QR : CACHE_FALLBACK;
  const headers = securityHeaders({
    "Content-Type": contentType,
    "Content-Length": String(sourceSize),
    "Cache-Control": cacheControl,
    "Content-Security-Policy": openType === "application/pdf"
      ? PDF_OPEN_CSP
      : FILE_CSP,
  });
  if (open && openType) {
    const baseOpenName = downloadName(askedName, name, inline, heif);
    const openName = openType === "application/pdf" &&
        !baseOpenName.slice(1).includes(".")
      ? uploadName(`${baseOpenName}.pdf`)
      : baseOpenName;
    headers.set("Content-Disposition", contentDisposition(openName, true));
  } else if (download || !inline) {
    headers.set(
      "Content-Disposition",
      contentDisposition(downloadName(askedName, name, inline, heif)),
    );
  }
  return await fileResponse(
    file,
    sourceSize,
    headers,
    req,
    !isQr && !download,
    activeConnections,
  );
}

export async function readMedia(
  stateDir: string,
  path: string,
  transcode: HeifTranscoder = defaultHeifTranscode,
  signal?: AbortSignal,
): Promise<{ mimeType: string; bytes: Uint8Array }> {
  const url = new URL("http://localhost/api/file?open=1");
  url.searchParams.set("path", path);
  const res = await serveFile(
    stateDir,
    url,
    transcode,
    undefined,
    new Request(url, { signal }),
  );
  const stopIfGone = async () => {
    if (!signal?.aborted) return;
    await res.body?.cancel();
    signal.throwIfAborted();
  };
  await stopIfGone();
  const size = Number(res.headers.get("content-length"));
  const mimeType = res.headers.get("content-type") ?? "";
  const busy = "The daemon is busy converting pictures. Try again.";
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(
      res.status === 503 ? busy : "The daemon could not read the file",
    );
  }
  if (mimeType.startsWith("image/") && size > INLINE_IMAGE_SHRINK_BYTES) {
    const [real, realMediaDir] = await Promise.all([
      Deno.realPath(path),
      Deno.realPath(`${stateDir}/media`),
    ]);
    const jpeg = await ensureCachedJpeg(
      real,
      realMediaDir,
      (await Deno.stat(real)).mtime?.getTime() ?? 0,
      ".web.jpg",
      "heif",
      transcode,
      withHeifSlot,
      signal,
    );
    await stopIfGone();
    if (typeof jpeg === "string") {
      await res.body?.cancel();
      return { mimeType: "image/jpeg", bytes: await Deno.readFile(jpeg) };
    }
    if (jpeg === TRANSCODE_BUSY) {
      await res.body?.cancel();
      throw new Error(busy);
    }
  }
  if (size > INLINE_MEDIA_MAX_BYTES) {
    await res.body?.cancel();
    throw new Error("The file is larger than 5 MB. Open it on the web page.");
  }
  return { mimeType, bytes: await res.bytes() };
}
