/**
 * Pure outgoing send payload rules, media kind sniffing, size caps, and local
 * target/file validation.
 *
 * Dependency direction: imports only `tagAt` from `./video.ts` and type-only
 * `Json` from `./types.ts`. No LINE session, no `env.ts`, and no network I/O.
 */
import type { Json } from "./types.ts";
import { tagAt } from "./video.ts";

/**
 * The sendMessage payload `send` and `reply` share.
 *
 * `e2ee` is absent so linejs falls back to plain text when the peer has Letter
 * Sealing turned off; `relatedMessageId` alone causes `base.talk.sendMessage` to
 * populate LINE's reply fields.
 */
export function sendArgs(
  to: string,
  text: string,
  meta: { MENTION: string } | undefined,
  replyTo?: string,
): {
  to: string;
  text: string;
  contentMetadata?: Record<string, string>;
  relatedMessageId?: string;
} {
  return {
    to,
    text,
    ...(meta ? { contentMetadata: { ...meta } } : {}),
    ...(replyTo ? { relatedMessageId: replyTo } : {}),
  };
}

export type MediaKind = "image" | "gif" | "video" | "file";

/** Enough head for the longest signature below: the ftyp brand ends at 12. */
export const MEDIA_HEAD_BYTES = 16;

export const KIND_BY_EXT: Record<string, MediaKind | undefined> = {
  jpg: "image",
  jpeg: "image",
  png: "image",
  webp: "image",
  heic: "image",
  heif: "image",
  avif: "image",
  gif: "gif",
  mp4: "video",
  m4v: "video",
  mov: "video",
  webm: "video",
  mkv: "video",
  avi: "video",
};

export const IMAGE_BRANDS = [
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "mif1",
  "msf1",
  "avif",
  "avis",
];

export const AUDIO_BRANDS = ["M4A ", "M4B ", "M4P ", "F4A ", "F4B "];

const HEIF_BRANDS = new Set(
  IMAGE_BRANDS.filter((b) => b !== "avif" && b !== "avis"),
);

export function isHeifBytes(bytes: Uint8Array): boolean {
  return tagAt(bytes, 4, 4) === "ftyp" && HEIF_BRANDS.has(tagAt(bytes, 8, 4));
}

function headStarts(head: Uint8Array, bytes: number[]): boolean {
  return head.length >= bytes.length && bytes.every((b, i) => head[i] === b);
}

/** The kind the first bytes claim, or null when nothing is recognised. */
export function magicKind(head: Uint8Array): MediaKind | null {
  if (headStarts(head, [0xff, 0xd8, 0xff])) return "image";
  if (headStarts(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image";
  }
  const six = tagAt(head, 0, 6);
  if (six === "GIF87a" || six === "GIF89a") return "gif";
  if (tagAt(head, 0, 4) === "RIFF") {
    const form = tagAt(head, 8, 4);
    if (form === "WEBP") return "image";
    if (form === "AVI ") return "video";
    return null;
  }
  if (tagAt(head, 4, 4) === "ftyp") {
    const brand = tagAt(head, 8, 4);
    if (!brand) return null;
    if (IMAGE_BRANDS.includes(brand)) return "image";
    return AUDIO_BRANDS.includes(brand) ? "file" : "video";
  }
  if (headStarts(head, [0x1a, 0x45, 0xdf, 0xa3])) return "video";
  return null;
}

function extOf(path: string): string {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** The ObjType `path` goes up as. `head` is its first MEDIA_HEAD_BYTES bytes;
 * the extension only gets a say where they say nothing we recognise.
 */
export function mediaKindOf(path: string, head: Uint8Array): MediaKind {
  const magic = magicKind(head);
  if (magic) return magic;
  const ext = extOf(path);
  return Object.hasOwn(KIND_BY_EXT, ext) ? KIND_BY_EXT[ext] ?? "file" : "file";
}

export const VIDEO_MIME_BY_EXT: Record<string, string | undefined> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
};

/**
 * Container MIME type for outgoing video uploads. Inspects magic bytes first
 * (ISOBMFF `qt  ` vs MP4, AVI, EBML `webm`/`matroska`) and falls back to the
 * file extension, then `"video/mp4"`.
 */
export function videoMimeType(path: string, head: Uint8Array): string {
  const ext = extOf(path);
  const byExt = Object.hasOwn(VIDEO_MIME_BY_EXT, ext)
    ? VIDEO_MIME_BY_EXT[ext]
    : undefined;
  if (tagAt(head, 4, 4) === "ftyp") {
    return tagAt(head, 8, 4) === "qt  " ? "video/quicktime" : "video/mp4";
  }
  if (tagAt(head, 0, 4) === "RIFF" && tagAt(head, 8, 4) === "AVI ") {
    return "video/x-msvideo";
  }
  if (headStarts(head, [0x1a, 0x45, 0xdf, 0xa3])) {
    const ebmlHead = new TextDecoder("latin1")
      .decode(head.subarray(0, 64))
      .toLowerCase();
    if (ebmlHead.includes("webm")) return "video/webm";
    if (ebmlHead.includes("matroska")) return "video/x-matroska";
    return byExt ?? "video/webm";
  }
  return byExt ?? "video/mp4";
}

export const SEND_MAX_BYTES: Record<MediaKind, number> = {
  image: 20 * 1024 * 1024,
  gif: 20 * 1024 * 1024,
  video: 1024 * 1024 * 1024,
  file: 1024 * 1024 * 1024,
};

export function capText(bytes: number): string {
  const gb = 1024 * 1024 * 1024;
  return bytes >= gb
    ? `${Math.round(bytes / gb)} GB`
    : `${Math.round(bytes / (1024 * 1024))} MB`;
}

export function sizeRefusalText(kind: MediaKind, size: number): string | null {
  const cap = SEND_MAX_BYTES[kind];
  if (size <= cap) return null;
  const noun = kind === "video" ? "影片" : kind === "file" ? "檔案" : "圖片";
  return `${noun}太大（超過 ${capText(cap)}）`;
}

export async function readHead(path: string, n: number): Promise<Uint8Array> {
  const f = await Deno.open(path, { read: true });
  try {
    const buf = new Uint8Array(n);
    let got = 0;
    while (got < n) {
      const r = await f.read(buf.subarray(got));
      if (r === null) break;
      got += r;
    }
    return buf.subarray(0, got);
  } finally {
    f.close();
  }
}

export function uploadExtras(
  jpeg: Uint8Array | null,
  durationMs: number | null,
): {
  preview?: Blob;
  durationMs?: number;
} {
  return {
    ...(jpeg ? { preview: new Blob([jpeg as BlobPart]) } : {}),
    ...(durationMs !== null ? { durationMs } : {}),
  };
}

export async function regularFileSize(path: string): Promise<number | null> {
  const info = await Deno.stat(path);
  return info.isFile ? info.size : null;
}

export function fileTargetRefusal(to: string): Json | null {
  if (/^[uc]/.test(to)) return null;
  return {
    ok: false,
    error: to.startsWith("r")
      ? "多人聊天室（room）暫不支援傳檔案"
      : "不支援的聊天室",
  };
}
