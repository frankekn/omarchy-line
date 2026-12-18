/**
 * Canonical JSONL message record parsing, revival, unsent/delete tombstone
 * handling, and shared identifier patterns.
 *
 * Keeps `store.ts`, `index.ts`, `search.ts`, and `deletes.ts` on one set of
 * merge, unsend, deletion, and binary-buffer revival rules so fallback search
 * and the SQLite query index never diverge from the durable JSONL archive.
 *
 * Dependency direction: pure leaf module importing only `Json` from `./types.ts`.
 */
import type { Json } from "./types.ts";

export const MEDIA_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "IMAGE",
  "VIDEO",
  "AUDIO",
  "FILE",
]);

/** One plain path segment: no separator, no dot-dot, nothing empty. */
export const SEGMENT_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const JSONL_FILE_RE = /^([A-Za-z0-9_-]{1,128})\.jsonl$/;
export const MESSAGE_ID_RE = /^\d{1,30}$/;
export const ALBUM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Numeric LINE message id comparison with lexical fallback. */
export function idCompare(a: string, b: string): number {
  let an = 0n, bn = 0n;
  try {
    an = BigInt(a);
    bn = BigInt(b);
  } catch {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return an < bn ? -1 : an > bn ? 1 : 0;
}

/** Sort key preserving numeric order for decimal LINE ids. */
export function idSortKey(id: string): string {
  return /^\d+$/.test(id) ? id.padStart(24, "0") : id;
}

/** Extract a string id from a parsed JSONL record, or `""` when absent. */
export function messageIdOf(line: Json): string {
  const id = line.id;
  if (id === undefined || id === null) return "";
  try {
    return String(id);
  } catch {
    return "";
  }
}

/**
 * Canonical serialization for comparing wire records (`Buffer`, `bigint`)
 * against revived disk records (`Uint8Array`, decimal string).
 */
export function comparableLine(fields: Json): string {
  return JSON.stringify(fields, (_k, v: unknown) => {
    if (typeof v === "bigint") return v.toString();
    if (v instanceof Uint8Array) return { type: "Buffer", data: Array.from(v) };
    return v;
  });
}

/**
 * Non-security version fingerprint for a sealed message's ciphertext chunks so
 * cached plaintext only attaches to the ciphertext version it came from.
 */
export function sealedVersion(rec: Json): string {
  if (!Array.isArray(rec.chunks) || !rec.chunks.length) return "";
  const text = comparableLine({ t: rec.contentType, c: rec.chunks });
  let h1 = 0xdeadbeef ^ text.length, h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/**
 * Reviver turning serialized `Buffer` (`{type:"Buffer", data:[...]}`) and plain
 * numeric-keyed `Uint8Array` objects back into `Uint8Array` instances.
 */
export function reviveJson(_k: string, v: unknown): unknown {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  const o = v as Record<string, unknown>;
  if (o.type === "Buffer" && Array.isArray(o.data)) {
    return Uint8Array.from(o.data as number[]);
  }
  const keys = Object.keys(o);
  if (keys.length && keys.every((k) => /^\d+$/.test(k))) {
    return Uint8Array.from(Object.values(o) as number[]);
  }
  return v;
}

/** Parse one trimmed JSONL line into an object, or `null` if torn/invalid. */
export function parseJsonlLine(line: string): Json | null {
  try {
    // Buffer.data requires an array. A serialized Uint8Array requires a
    // numeric key. Escaped keys can spell either, so take the full reviver
    // path for Unicode escapes as well. Ordinary text rows need no JS walk.
    const binary = line.includes("[") || line.includes("\\u") ||
      /"[0-9]+"\s*:/.test(line);
    const value: unknown = binary
      ? JSON.parse(line, reviveJson)
      : JSON.parse(line);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return null;
    }
    return value as Json;
  } catch {
    return null;
  }
}

export function unsentFlag(val: unknown): boolean {
  return val !== undefined && String(val).toLowerCase() !== "false";
}

export function unsentMetaFlags(meta: unknown): boolean {
  if (!meta || typeof meta !== "object") return false;
  const m = meta as Json;
  return ("UNSENT" in m && unsentFlag(m.UNSENT)) ||
    ("SILENTLY_UNSENT" in m && unsentFlag(m.SILENTLY_UNSENT));
}

export function isRecordUnsent(rec: Json): boolean {
  return rec._unsent === true || unsentMetaFlags(rec.contentMetadata);
}

/**
 * Fold one JSONL record/overlay line into `recs`, handling `_deleted`
 * tombstones, `_unsent`/`UNSENT`/`SILENTLY_UNSENT` recalls, `_reactions`
 * overlays, and `_plain` decryption caches.
 */
export function mergeJsonlRecord(
  recs: Map<string, Json>,
  line: Json,
  opts?: { ignoreReactions?: boolean },
): {
  id: string;
  full: boolean;
  deleted?: boolean;
} {
  const id = messageIdOf(line);
  if (!id) return { id, full: false };
  if (line._deleted === true) {
    recs.set(id, { chatMid: line.chatMid, id, _deleted: true });
    return { id, full: false, deleted: true };
  }
  const prior = recs.get(id);
  if (prior?._deleted === true) {
    return { id, full: false, deleted: true };
  }
  const lineMeta =
    line.contentMetadata && typeof line.contentMetadata === "object"
      ? line.contentMetadata as Json
      : {};
  // A sparse re-fetch after recall can omit the ciphertext or carry [].
  // Both mean no replacement body. Keep the version for late plaintext.
  const placeholder = prior && isRecordUnsent(prior) && !line._plain &&
    !Array.isArray(line._reactions) && !line.text && !lineMeta.FILE_NAME &&
    (!Array.isArray(line.chunks) || !line.chunks.length);
  if (line._unsent === true || unsentMetaFlags(lineMeta) || placeholder) {
    const base = prior ?? { id };
    const meta = {
      ...((base.contentMetadata ?? {}) as Json),
      ...lineMeta,
      UNSENT: "true",
    };
    const isStub = (line._unsent === true && !("createdTime" in line) &&
      !("from" in line)) || (placeholder && base._unsent === true &&
        !("createdTime" in base) && !("from" in base));
    const merged: Json = { ...base, ...line, contentMetadata: meta };
    if (!Array.isArray(line.chunks) || !line.chunks.length) {
      if (Array.isArray(base.chunks) && base.chunks.length) {
        merged.chunks = base.chunks;
        // The version binds the chunks and their original content type.
        merged.contentType = base.contentType;
      }
      if (!line.text && base.text) merged.text = base.text;
    } else if (sealedVersion(line) !== sealedVersion(base)) {
      if (!("text" in line)) delete merged.text;
      if (!("FILE_NAME" in lineMeta)) Reflect.deleteProperty(meta, "FILE_NAME");
    }
    if (merged._plain && merged._of !== sealedVersion(merged)) {
      delete merged._plain;
      delete merged._of;
    }
    recs.set(id, merged);
    return { id, full: !isStub };
  }
  if (Array.isArray(line._reactions)) {
    if (!opts?.ignoreReactions && prior) {
      recs.set(id, { ...prior, reactions: line._reactions });
    }
    return { id, full: false };
  }
  if (line._plain && typeof line._plain === "object") {
    if (
      prior && typeof line._of === "string" && line._of &&
      line._of === sealedVersion(prior)
    ) {
      recs.set(id, { ...prior, _plain: line._plain, _of: line._of });
    }
    return { id, full: false };
  }
  // A cold append can repeat a sealed message even after recall. Keep its
  // plaintext only for the same ciphertext, just like a new overlay.
  const record = prior?._plain && prior._of && prior._of === sealedVersion(line)
    ? { ...line, _plain: prior._plain, _of: prior._of }
    : line;
  if (prior && isRecordUnsent(prior)) {
    const isStub = prior._unsent === true && !("createdTime" in prior) &&
      !("from" in prior);
    recs.set(id, {
      ...record,
      ...(prior._unsent === true ? { _unsent: true } : {}),
      contentMetadata: { ...lineMeta, UNSENT: "true" },
    });
    return { id, full: !isStub };
  }
  recs.set(id, record);
  return { id, full: true };
}
