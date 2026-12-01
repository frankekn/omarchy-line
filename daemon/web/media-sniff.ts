/**
 * Magic-byte sniffing and container inspection for media served by `/api/file`.
 *
 * Dependency direction: a leaf; imports nothing.
 */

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

const OPEN_ZIP_OFFICE_MIME = new Map<string, string>([
  [
    ".docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ],
  [
    ".xlsx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ],
  [
    ".pptx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ],
]);

const OPEN_OLE_OFFICE_MIME = new Map<string, string>([
  [".doc", "application/msword"],
  [".xls", "application/vnd.ms-excel"],
  [".ppt", "application/vnd.ms-powerpoint"],
]);

const OPEN_TEXT_EXTS = new Set([".txt", ".md", ".csv", ".json", ".log"]);

function cleanExtension(askedName: string | null): string {
  if (!askedName) return "";
  const slash = Math.max(
    askedName.lastIndexOf("/"),
    askedName.lastIndexOf("\\"),
  );
  const base = askedName.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

function hasPrefix(b: Uint8Array, bytes: readonly number[]): boolean {
  if (b.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (b[i] !== bytes[i]) return false;
  }
  return true;
}

const ANIMATED_AVIF_BRANDS = new Set(["avis", "msf1", "hevs"]);
const MAX_PNG_HEADER_CHUNKS = 64;
const MAX_AVIF_HEADER_BOXES = 32;
const MAX_AVIF_META_BYTES = 256 * 1024;

function asciiAt(b: Uint8Array, at: number, len: number): string {
  if (b.length < at + len) return "";
  return String.fromCharCode(...b.subarray(at, at + len));
}

function u32beAt(b: Uint8Array, at: number): number {
  if (b.length < at + 4) return 0;
  return (((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>>
    0);
}

/** True when the first 12 bytes identify a HEIF/HEIC still or sequence image. */
export function sniffHeif(b: Uint8Array): boolean {
  if (b.length < 12) return false;
  if (b[4] !== 0x66 || b[5] !== 0x74 || b[6] !== 0x79 || b[7] !== 0x70) {
    return false;
  }
  const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
  return HEIF_IMAGE_BRANDS.has(brand);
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

/**
 * Whitelisted inline-openable MIME types for `/api/open` & `/api/file?open=1`.
 * Always verified against file magic bytes (plus extension where containers
 * like ZIP or OLE2 share one header), never allowing active web formats
 * (HTML/SVG/XML/JS).
 */
export function sniffOpenType(
  b: Uint8Array,
  askedName: string | null,
): string | null {
  const ext = cleanExtension(askedName);
  const baseInline = b.length >= 12 ? sniffInline(b) : null;
  if (baseInline) {
    if (baseInline === "video/mp4") {
      if (ext === ".m4a") return "audio/mp4";
      if (asciiAt(b, 8, 4) === "qt  ") return "video/quicktime";
    }
    return baseInline;
  }
  // %PDF-
  if (hasPrefix(b, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
  // OOXML Office (PK\x03\x04 / \x05\x06 / \x07\x08)
  const zipOfficeMime = OPEN_ZIP_OFFICE_MIME.get(ext);
  if (
    zipOfficeMime &&
    (hasPrefix(b, [0x50, 0x4b, 0x03, 0x04]) ||
      hasPrefix(b, [0x50, 0x4b, 0x05, 0x06]) ||
      hasPrefix(b, [0x50, 0x4b, 0x07, 0x08]))
  ) {
    return zipOfficeMime;
  }
  // Legacy OLE2 Office
  const oleOfficeMime = OPEN_OLE_OFFICE_MIME.get(ext);
  if (
    oleOfficeMime &&
    hasPrefix(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
  ) {
    return oleOfficeMime;
  }
  // Audio: MP3 (ID3 or MPEG frame sync), WAV (RIFF....WAVE), OGG (OggS)
  if (
    ext === ".mp3" && b.length >= 3 &&
    (hasPrefix(b, [0x49, 0x44, 0x33]) ||
      (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0x00))
  ) {
    return "audio/mpeg";
  }
  if (
    b.length >= 12 &&
    hasPrefix(b, [0x52, 0x49, 0x46, 0x46]) &&
    asciiAt(b, 8, 4) === "WAVE"
  ) {
    return "audio/wav";
  }
  if (hasPrefix(b, [0x4f, 0x67, 0x67, 0x53])) return "audio/ogg";
  // WebM / WebA (EBML header)
  if (hasPrefix(b, [0x1a, 0x45, 0xdf, 0xa3])) {
    if (ext === ".webm") return "video/webm";
    if (ext === ".weba") return "audio/webm";
  }
  // Plain text formats (never HTML/SVG/XML/JS) without NUL bytes in sample.
  if (OPEN_TEXT_EXTS.has(ext) && b.length > 0 && !b.includes(0)) {
    return "text/plain; charset=utf-8";
  }
  return null;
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

/** Walk PNG chunks up to IDAT so large ICC profiles before acTL/tRNS/IHDR are handled. */
export async function inspectPngFile(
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
export async function inspectAvifAlphaFile(
  file: Deno.FsFile,
): Promise<boolean> {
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
