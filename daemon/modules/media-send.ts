/**
 * Outgoing media and text sends: the sendMessage payload (enil:sendargs
 * block), ObjType detection from magic bytes + extension (enil:mediakind),
 * the per-kind size caps (enil:sendcap), the sometimes-present upload fields
 * (enil:uploadargs), and sendFilePath -- the upload caller the clipboard
 * path also uses.
 *
 * Dependency direction: imports video (duration + thumbnail), session
 * (sessionIsCurrent), caches (limiter), text (refusal), env, refresh
 * (refreshChats) and types.
 * socket.ts dispatches into sendFilePath/sendArgs; nothing reaches back up.
 */
import {
  heifToJpeg,
  imageThumbnail,
  videoLength,
  videoThumbnail,
} from "./video.ts";
import { debugLog, errorSummary, MEDIA_DIR, sentRequests } from "./env.ts";
import {
  fileTargetRefusal,
  isHeifBytes,
  MEDIA_HEAD_BYTES,
  type MediaKind,
  mediaKindOf,
  readHead,
  regularFileSize,
  SEND_MAX_BYTES,
  sendArgs,
  sizeRefusalText,
  uploadExtras,
  videoMimeType,
} from "./media-rules.ts";
import { refreshChat } from "./refresh.ts";
import { sessionIsCurrent } from "./session.ts";
import { limiter } from "./caches.ts";
import { errorLine, refusal, restrictionCode } from "./text.ts";
import { haltForRestriction } from "./restriction.ts";
import { uploadMedia, uploadOutcome } from "./media-upload.ts";
import type { Client } from "@evex/linejs";
import type { Json } from "./types.ts";

/**
 * How many sends may hold a whole file in memory at once, process-wide. A
 * file can be 1 GiB, and every panel or browser connection can ask for one.
 * A send keeps its slot from the read until the upload ends, because the
 * bytes stay in memory that long. Further sends wait for a slot; they do not
 * fail.
 */
const SEND_FILE_MAX_READS = 2;
const sendFileSlot = limiter(SEND_FILE_MAX_READS);

/** Check the file without holding its full contents in memory. */
async function checkSendFile(
  path: string,
  name: string,
  forced?: MediaKind,
): Promise<{ kind: MediaKind } | { rejection: Json }> {
  try {
    const size = await regularFileSize(path);
    if (size === null) {
      return { rejection: refusal(`不是一般檔案: ${path}`, "不是一般檔案") };
    }
    if (size === 0) {
      return { rejection: { ok: false, error: "無法傳送空檔案" } };
    }
    const kind = forced ??
      mediaKindOf(name, await readHead(path, MEDIA_HEAD_BYTES));
    const tooBig = sizeRefusalText(kind, size);
    if (tooBig) return { rejection: { ok: false, error: tooBig } };
    return { kind };
  } catch {
    return { rejection: refusal(`找不到檔案: ${path}`, "找不到檔案") };
  }
}

export interface SendFileLimits {
  /** Sends as this kind instead of the one the bytes suggest. */
  kind?: MediaKind;
  /** Why the send may no longer go out; asked again before each step. */
  stopped?: () => string | null;
}

/**
 * `sendFile`, and the second half of `sendClipboardImage` and `forwardMedia`.
 *
 * One function rather than two callers of uploadMediaByE2EE so that a pasted
 * screenshot and a picked file cannot answer differently: same refusals, same
 * ObjType rule, same filename.
 */
async function sendFilePath(
  to: string,
  path: string,
  owner: Client,
  generation: number,
  requestId = "",
  filename = "",
  original = false,
  limits: SendFileLimits = {},
): Promise<Json> {
  const bad = fileTargetRefusal(to);
  if (bad) return bad;
  const stopped = () =>
    sessionIsCurrent(owner, generation)
      ? limits.stopped?.() ?? null
      : "尚未登入";
  // Read here as well as at the gate in handle(): a logout can land between
  // the two, and the words are the panel's either way.
  const stop = stopped();
  if (stop) return { ok: false, error: stop };
  const name = filename || path.split("/").pop() || "file";
  const checked = await checkSendFile(path, name, limits.kind);
  if ("rejection" in checked) return checked.rejection;
  return await sendFileSlot(() =>
    readAndUpload(to, path, owner, generation, requestId, name, original, {
      kind: limits.kind,
      stopped,
    })
  );
}

/** The contentType LINE gives each kind once it is sent (a GIF is an IMAGE). */
const SENT_CONTENT_TYPE: Record<MediaKind, string> = {
  image: "IMAGE",
  gif: "IMAGE",
  video: "VIDEO",
  file: "FILE",
};

/** Sends an image or file on disk after size and regular-file checks. */
async function readAndUpload(
  to: string,
  path: string,
  owner: Client,
  generation: number,
  requestId: string,
  name: string,
  original: boolean,
  { kind: forced, stopped }: {
    kind?: MediaKind;
    stopped: () => string | null;
  },
): Promise<Json> {
  // The wait for a slot can outlast the session; do not read for nobody.
  let stop = stopped();
  if (stop) return { ok: false, error: stop };
  // The path may have changed while the send waited for a slot.
  const checked = await checkSendFile(path, name, forced);
  if ("rejection" in checked) return checked.rejection;
  const kind = checked.kind;
  let bytes: Uint8Array;
  try {
    bytes = await Deno.readFile(path);
  } catch {
    return refusal(`找不到檔案: ${path}`, "找不到檔案");
  }
  if (bytes.byteLength === 0) return { ok: false, error: "無法傳送空檔案" };
  // Like the official LINE apps, a HEIF/HEIC photo goes up as a JPEG: most
  // LINE clients cannot open the original. An original-quality send keeps the
  // full resolution unless that JPEG passes the image cap; then it falls back
  // to the normal size, as a 4096px JPEG is far below the cap.
  const heif = kind === "image" && isHeifBytes(bytes);
  let uploadName = name;
  if (heif) {
    let jpeg = await heifToJpeg(MEDIA_DIR, path, original);
    if (original && jpeg && jpeg.byteLength > SEND_MAX_BYTES.image) {
      jpeg = await heifToJpeg(MEDIA_DIR, path, false);
    }
    if (jpeg) {
      bytes = jpeg;
      const dot = name.lastIndexOf(".");
      uploadName = `${dot > 0 ? name.slice(0, dot) : name}.jpg`;
    }
  }
  // Held now, not read after the awaits below: thumbnailing a clip takes up to
  // ten seconds, and a logout landing inside that window would turn the upload
  // into a null dereference the panel has no words for.
  stop = stopped();
  if (stop) return { ok: false, error: stop };
  // Videos get duration + frame preview; large or HEIF/HEIC images get a
  // downscaled JPEG preview so E2EE uploads do not send a multi-megabyte photo
  // twice and non-HEIC browsers can render the preview inline.
  const durationMs = kind === "video" ? await videoLength(bytes) : null;
  const jpeg = kind === "video"
    ? await videoThumbnail(MEDIA_DIR, path, durationMs)
    : kind === "image"
    ? await imageThumbnail(MEDIA_DIR, path, bytes.byteLength, heif)
    : null;
  stop = stopped();
  if (stop) return { ok: false, error: stop };
  // Both upload paths also send; neither needs a follow-up sendMessage.
  const ticket = sentRequests.begin(to, requestId, {
    contentType: SENT_CONTENT_TYPE[kind],
  });
  const payload = kind === "video"
    ? new Blob([bytes as BlobPart], { type: videoMimeType(uploadName, bytes) })
    : new Blob([bytes as BlobPart]);
  const sizeBytes = bytes.byteLength;
  const mime = payload.type || undefined;
  bytes = new Uint8Array(0);
  debugLog.emit("debug", "media", "sendFile upload started", {
    kind,
    heif,
    original,
    sizeBytes,
    hasPreview: jpeg !== null,
    ...(durationMs !== null ? { durationMs } : {}),
    ...(mime ? { mime } : {}),
  });
  let result: Awaited<ReturnType<typeof uploadMedia>>;
  try {
    result = await uploadMedia(owner, {
      data: payload,
      oType: kind,
      to,
      filename: uploadName,
      ...uploadExtras(jpeg, durationMs),
    }, () => (stop ??= stopped()) === null);
  } catch (error) {
    debugLog.emit("error", "media", "sendFile upload failed", {
      kind,
      sizeBytes,
      ...errorSummary(error),
    });
    sentRequests.settle(ticket, uploadOutcome({ error }));
    throw error;
  }
  sentRequests.settle(ticket, uploadOutcome({ result }));
  if (!result.sent) return { ok: false, error: stop ?? "尚未登入" };
  debugLog.emit("info", "media", "sendFile upload finished", {
    kind,
    sizeBytes,
    hasPreviewError: Boolean(result.previewError),
  });
  // Once sent, a thumbnail failure or logout cannot invite a duplicate retry.
  const restricted = restrictionCode(result.previewError) !== null;
  if (result.previewError) {
    if (restricted && sessionIsCurrent(owner, generation)) {
      haltForRestriction(result.previewError);
    }
    const err = errorLine(result.previewError);
    console.error("[sendFile] preview:", err);
    debugLog.capture("error", "media", "sendFile preview failed", {
      kind,
      ...errorSummary(result.previewError),
    });
  }
  if (!restricted && sessionIsCurrent(owner, generation)) refreshChat(to);
  return { ok: true };
}

export {
  fileTargetRefusal,
  MEDIA_HEAD_BYTES,
  mediaKindOf,
  sendArgs,
  sendFilePath,
  sizeRefusalText,
  uploadExtras,
};
export type { MediaKind };
