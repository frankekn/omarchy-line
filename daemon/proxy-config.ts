/**
 * Remote proxy configuration, endpoint normalization, state-delta decoding,
 * and shared parsing/hashing helpers.
 */
import { errorLine } from "./modules/text.ts";
import {
  DEFAULT_PROFILE,
  isValidProfileName,
  parseProfileName,
} from "./profiles.ts";

export type Json = Record<string, unknown>;

export const REMOTE_CONFIG_FILE = "remote.json";
export const CHAT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface RemoteConfig {
  url: string;
  key: string;
  profile: string;
}

export function asObject(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Json
    : null;
}

export function isChatMid(id: string): boolean {
  return CHAT_ID_RE.test(id);
}

/**
 * Read optional `<stateDir>/remote.json` written by the QML panel UI.
 * Returns null when absent, empty, or invalid so local daemon startup never
 * crash-loops on a malformed edit.
 */
export async function readRemoteConfig(
  stateDir: string,
  log: (line: string) => void = (line) => console.error(line),
): Promise<RemoteConfig | null> {
  const path = `${stateDir}/${REMOTE_CONFIG_FILE}`;
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return null;
    log(`[proxy] failed to read ${REMOTE_CONFIG_FILE}: ${errorLine(e)}`);
    return null;
  }
  let parsed: Json | null = null;
  try {
    parsed = asObject(JSON.parse(text));
  } catch (e) {
    log(`[proxy] ignoring invalid ${REMOTE_CONFIG_FILE}: ${errorLine(e)}`);
    return null;
  }
  const url = typeof parsed?.url === "string" ? parsed.url.trim() : "";
  if (!url) return null;
  const key = typeof parsed?.key === "string" ? parsed.key.trim() : "";
  const rawProfile = typeof parsed?.profile === "string"
    ? parsed.profile.trim().toLowerCase()
    : "";
  try {
    const target = parseRemoteTarget(url, rawProfile || DEFAULT_PROFILE);
    return { url, key, profile: target.profile };
  } catch (e) {
    log(`[proxy] ignoring unusable remote.json url: ${errorLine(e)}`);
    return null;
  }
}

export async function resolveRemoteStartup(opts: {
  envUrl: string;
  envKey: string;
  profile: string;
  stateDir: string;
  log?: (line: string) => void;
}): Promise<RemoteConfig | null> {
  const envUrl = opts.envUrl.trim();
  const envKey = opts.envKey.trim();
  if (envUrl) {
    const target = parseRemoteTarget(envUrl, opts.profile);
    return { url: envUrl, key: envKey, profile: target.profile };
  }
  if (opts.profile !== DEFAULT_PROFILE) return null;
  const fileRemote = await readRemoteConfig(opts.stateDir, opts.log);
  if (!fileRemote) return null;
  return {
    url: fileRemote.url,
    key: envKey || fileRemote.key,
    profile: fileRemote.profile || opts.profile,
  };
}

/** Validate and normalize the remote gateway base URL. */
export function parseRemoteTarget(
  remoteUrl: string,
  profile = DEFAULT_PROFILE,
): {
  origin: string;
  profile: string;
  wsUrl: string;
  fileUrl: string;
  uploadUrl: string;
  signinUrl: string;
  profilesUrl: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(remoteUrl.trim());
  } catch {
    throw new Error(`Invalid ENIL_REMOTE_URL: ${remoteUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("ENIL_REMOTE_URL must use http:// or https://");
  }
  if (!parsed.host) {
    throw new Error("ENIL_REMOTE_URL must include a host");
  }
  const explicit = parseProfileName(profile);
  const rawQueryProfile = parsed.searchParams.get("profile");
  let queryProfile: string | null = null;
  if (rawQueryProfile !== null && rawQueryProfile.trim() !== "") {
    const cleaned = rawQueryProfile.trim().toLowerCase();
    if (!isValidProfileName(cleaned)) {
      throw new Error(`Invalid profile in ENIL_REMOTE_URL: ${rawQueryProfile}`);
    }
    queryProfile = cleaned;
  }
  const cleanProfile = explicit !== DEFAULT_PROFILE
    ? explicit
    : (queryProfile ?? DEFAULT_PROFILE);
  const prefix = cleanProfile === DEFAULT_PROFILE ? "" : `/p/${cleanProfile}`;
  const wsProto = parsed.protocol === "https:" ? "wss:" : "ws:";
  return {
    origin: parsed.origin,
    profile: cleanProfile,
    wsUrl: `${wsProto}//${parsed.host}${prefix}/api/ws`,
    fileUrl: `${parsed.origin}${prefix}/api/file`,
    uploadUrl: `${parsed.origin}${prefix}/api/upload`,
    signinUrl: `${parsed.origin}/api/signin`,
    profilesUrl: `${parsed.origin}/api/profiles`,
  };
}

/**
 * Rebuild full state snapshots from `enil-state-delta-v1` bridge frames.
 * Mirrors daemon/web/public/js/state-wire.js with strict TypeScript types.
 */
export function makeStateDecoder(): (
  frame: Json,
) => { frame?: Json; resync?: boolean } {
  let generation = "";
  let version = 0;
  let state: Json | null = null;

  const rowsById = (rows: unknown): Set<string> | null => {
    if (!Array.isArray(rows)) return null;
    const ids = new Set<string>();
    for (const item of rows) {
      const row = asObject(item);
      if (!row || typeof row.mid !== "string" || !row.mid) return null;
      if (ids.has(row.mid)) return null;
      ids.add(row.mid);
    }
    return ids;
  };

  return (frame: Json) => {
    if (frame.web === "state") {
      if (frame.generation === undefined && frame.version === undefined) {
        generation = "";
        version = 0;
        state = null;
        return { frame };
      }
      if (
        typeof frame.generation !== "string" || !frame.generation ||
        typeof frame.version !== "number" ||
        !Number.isSafeInteger(frame.version) || frame.version < 1
      ) return { resync: true };
      if (generation && generation !== frame.generation) {
        return { resync: true };
      }
      if (generation && frame.version <= version) return {};
      generation = frame.generation;
      version = frame.version;
      state = asObject(frame.state);
      return { frame };
    }
    if (frame.web !== "state-delta") return { frame };
    if (
      !generation || frame.generation !== generation ||
      typeof frame.version !== "number" ||
      !Number.isSafeInteger(frame.version) || frame.version < 1
    ) return { resync: true };
    if (frame.version <= version) return {};
    if (frame.base !== version || frame.version !== version + 1) {
      return { resync: true };
    }
    const before = asObject(state);
    const metadata = asObject(frame.state);
    const ids = rowsById(before?.chats);
    if (
      !before || !metadata || !ids || Object.hasOwn(metadata, "chats") ||
      !Array.isArray(frame.remove) || !Array.isArray(frame.put) ||
      !before.bootId || before.bootId !== metadata.bootId ||
      !asObject(before.me)?.mid ||
      asObject(before.me)?.mid !== asObject(metadata.me)?.mid
    ) return { resync: true };

    const removed = new Set<string>();
    const changed = new Set<string>();
    for (const id of frame.remove) {
      if (typeof id !== "string" || !ids.has(id) || removed.has(id)) {
        return { resync: true };
      }
      removed.add(id);
    }
    let previousIndex = -1;
    const puts: Array<{ index: number; chat: Json }> = [];
    for (const rawEntry of frame.put) {
      const entry = asObject(rawEntry);
      const row = asObject(entry?.chat);
      const id = row?.mid;
      const index = entry?.index;
      if (
        typeof index !== "number" || !Number.isSafeInteger(index) ||
        index <= previousIndex || typeof id !== "string" || !id ||
        removed.has(id) || changed.has(id) || !row
      ) return { resync: true };
      previousIndex = index;
      changed.add(id);
      puts.push({ index, chat: row });
    }
    const beforeChats = before.chats as Json[];
    const chats = beforeChats.filter((row) => {
      const mid = String(row.mid);
      return !removed.has(mid) && !changed.has(mid);
    });
    for (const { index, chat } of puts) {
      if (index > chats.length) return { resync: true };
      chats.splice(index, 0, chat);
    }
    state = { ...metadata, chats };
    version = frame.version;
    return { frame: { web: "state", state } };
  };
}

export function safeExtension(remotePath: string): string {
  const base = remotePath.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  const ext = base.slice(dot);
  return /^\.[A-Za-z0-9]{1,8}$/.test(ext) ? ext.toLowerCase() : "";
}

export async function sha256Hex(input: string, bytes = 12): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)),
  );
  return Array.from(
    digest.slice(0, bytes),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

export function parseSessionCookie(header: string | null): string | null {
  if (!header) return null;
  const part = header.split(";")[0]?.trim() ?? "";
  return part.startsWith("enil_web=") && part.length > "enil_web=".length
    ? part
    : null;
}
