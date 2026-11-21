// Optional client-side compression for large raster photos before upload.
// Falls back to the original file whenever compression is unnecessary or unsupported.

export const COMPRESS_MIN_BYTES = 2 * 1024 * 1024;
export const COMPRESS_MAX_INPUT_BYTES = 50 * 1024 * 1024;
export const COMPRESS_MAX_DIM = 2048;
export const COMPRESS_QUALITY = 0.85;
export const COMPRESS_HEAD_BYTES = 1024;

const ANIMATED_ISO_BRANDS = new Set(["avis", "msf1", "hevs"]);
const STATIC_ISO_BRANDS = new Set([
  "heic",
  "heix",
  "heim",
  "heis",
  "mif1",
  "avif",
]);

function ascii(bytes, at, length) {
  if (bytes.length < at + length) return "";
  return String.fromCharCode(...bytes.subarray(at, at + length));
}

function u32be(bytes, at) {
  if (bytes.length < at + 4) return 0;
  return (
    ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) |
      bytes[at + 3]) >>> 0
  );
}

function startsWith(bytes, prefix) {
  return bytes.length >= prefix.length &&
    prefix.every((value, index) => bytes[index] === value);
}

function isJpeg(head) {
  return startsWith(head, [0xff, 0xd8, 0xff]);
}

function isPng(head) {
  return startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}

function isStaticPng(head) {
  if (!isPng(head)) return false;
  // Walk PNG chunks until IDAT; an acTL chunk before IDAT marks an APNG.
  // If chunks run past our header window without seeing IDAT, treat
  // conservatively as potentially animated so we never flatten an APNG.
  let offset = 8;
  while (offset + 8 <= head.length) {
    const length = u32be(head, offset);
    const type = ascii(head, offset + 4, 4);
    if (type === "acTL") return false;
    if (type === "IDAT") return true;
    const next = offset + 12 + length;
    if (next <= offset || next > head.length) return false;
    offset = next;
  }
  return false;
}

function isStaticWebp(head) {
  if (ascii(head, 0, 4) !== "RIFF" || ascii(head, 8, 4) !== "WEBP") {
    return false;
  }
  if (ascii(head, 12, 4) === "VP8X") {
    return head.length > 20 && (head[20] & 0x02) === 0;
  }
  return true;
}

function isStaticIsoImage(head) {
  if (ascii(head, 4, 4) !== "ftyp") return false;
  const boxSize = u32be(head, 0);
  if (boxSize < 16 || boxSize > head.length) return false;
  const major = ascii(head, 8, 4);
  if (ANIMATED_ISO_BRANDS.has(major)) return false;
  let hasStaticBrand = STATIC_ISO_BRANDS.has(major);
  for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
    const brand = ascii(head, offset, 4);
    if (ANIMATED_ISO_BRANDS.has(brand)) return false;
    if (STATIC_ISO_BRANDS.has(brand)) hasStaticBrand = true;
  }
  return hasStaticBrand;
}

export function isStaticRasterImage(head) {
  if (!head || !head.length) return false;
  return isJpeg(head) || isStaticPng(head) || isStaticWebp(head) ||
    isStaticIsoImage(head);
}

export function shouldCompressPhoto(kind, size, head) {
  if (kind !== "image") return false;
  if (!Number.isFinite(size) || size <= COMPRESS_MIN_BYTES) return false;
  if (size > COMPRESS_MAX_INPUT_BYTES) return false;
  return isStaticRasterImage(head);
}

export function scaledDimensions(width, height, maxDim = COMPRESS_MAX_DIM) {
  if (!width || !height) return { width: 0, height: 0 };
  const longest = Math.max(width, height);
  if (longest <= maxDim) return { width, height };
  const ratio = maxDim / longest;
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  };
}

export function jpegFileName(name) {
  const raw = String(name || "photo.jpg");
  const dot = raw.lastIndexOf(".");
  if (dot <= 0) return `${raw}.jpg`;
  const ext = raw.slice(dot + 1).toLowerCase();
  if (ext === "jpg" || ext === "jpeg") return raw;
  return `${raw.slice(0, dot)}.jpg`;
}

async function renderJpegBlob(bitmap, width, height, quality) {
  if (typeof globalThis.OffscreenCanvas === "function") {
    const canvas = new globalThis.OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (context && typeof canvas.convertToBlob === "function") {
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      context.drawImage(bitmap, 0, 0, width, height);
      return await canvas.convertToBlob({ type: "image/jpeg", quality });
    }
  }
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext?.("2d");
    if (context && typeof canvas.toBlob === "function") {
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      context.drawImage(bitmap, 0, 0, width, height);
      return await new Promise((resolve) =>
        canvas.toBlob((blob) => resolve(blob), "image/jpeg", quality)
      );
    }
  }
  return null;
}

export async function compressPhoto(file, head, options = {}) {
  const {
    decode = globalThis.createImageBitmap,
    encode = renderJpegBlob,
    maxDim = COMPRESS_MAX_DIM,
    quality = COMPRESS_QUALITY,
  } = options;
  if (typeof decode !== "function") return file;
  if (!isStaticRasterImage(head)) return file;
  let bitmap = null;
  try {
    bitmap = await decode(file);
    const { width, height } = scaledDimensions(
      bitmap?.width,
      bitmap?.height,
      maxDim,
    );
    if (!width || !height) return file;
    const blob = await encode(bitmap, width, height, quality);
    if (!blob || blob.size <= 0 || blob.size >= file.size) return file;
    return new File([blob], jpegFileName(file.name), {
      type: "image/jpeg",
      lastModified: file.lastModified || Date.now(),
    });
  } catch {
    return file;
  } finally {
    bitmap?.close?.();
  }
}
