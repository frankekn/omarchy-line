/**
 * Web Push VAPID key validation, subscription sanitization, and atomic 0600 JSON persistence.
 *
 * Dependency direction: imports ./push-crypto.ts and ./shared.ts.
 */
import {
  base64urlDecode,
  generateVapidKeys,
  validatePushEndpoint,
  type VapidKeys,
} from "./push-crypto.ts";
import { asObject, PROFILE_NAME_RE } from "./shared.ts";

export const STORE_FILE = "web-push.json";
export const MAX_SUBSCRIPTIONS = 16;

export interface PushProfileSubscription {
  name: string;
  hidePreview: boolean;
}

export interface PushSubscriptionRecord {
  id: string;
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  profiles: PushProfileSubscription[];
  createdAt: number;
  lastSuccessAt: number;
  failures: number;
}

export interface StoredPushState {
  version: 1;
  vapid: VapidKeys;
  subscriptions: PushSubscriptionRecord[];
}

export function validProfileName(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return "default";
  if (typeof raw !== "string") return null;
  if (raw === "default") return "default";
  return PROFILE_NAME_RE.test(raw) ? raw : null;
}

export async function validVapidKeys(raw: unknown): Promise<VapidKeys | null> {
  const obj = asObject(raw);
  if (!obj || typeof obj.publicKey !== "string") return null;
  const pubBytes = base64urlDecode(obj.publicKey);
  if (!pubBytes || pubBytes.byteLength !== 65 || pubBytes[0] !== 0x04) {
    return null;
  }
  const jwk = asObject(obj.privateJwk);
  if (!jwk) return null;
  try {
    await crypto.subtle.importKey(
      "jwk",
      jwk as JsonWebKey,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    return {
      publicKey: obj.publicKey,
      privateJwk: jwk as JsonWebKey,
    };
  } catch {
    return null;
  }
}

export async function validateSubscriptionKeys(
  rawKeys: unknown,
): Promise<{ p256dh: string; auth: string } | null> {
  const obj = asObject(rawKeys);
  if (
    !obj || typeof obj.p256dh !== "string" || typeof obj.auth !== "string"
  ) {
    return null;
  }
  const p256dhBytes = base64urlDecode(obj.p256dh);
  const authBytes = base64urlDecode(obj.auth);
  if (
    !p256dhBytes || p256dhBytes.byteLength !== 65 || p256dhBytes[0] !== 0x04
  ) {
    return null;
  }
  if (!authBytes || authBytes.byteLength !== 16) return null;
  try {
    await crypto.subtle.importKey(
      "raw",
      p256dhBytes,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
  } catch {
    return null;
  }
  return { p256dh: obj.p256dh, auth: obj.auth };
}

function sanitizeStoredProfiles(
  raw: unknown,
  legacyHidePreview: boolean,
): PushProfileSubscription[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PushProfileSubscription[] = [];
  for (const item of raw) {
    let name = "";
    let hidePreview = legacyHidePreview;
    if (typeof item === "string") {
      name = item;
    } else {
      const obj = asObject(item);
      if (!obj || typeof obj.name !== "string") continue;
      name = obj.name;
      hidePreview = obj.hidePreview === true;
    }
    if (
      (name !== "default" && !PROFILE_NAME_RE.test(name)) || seen.has(name)
    ) {
      continue;
    }
    seen.add(name);
    out.push({ name, hidePreview });
  }
  return out;
}

export function sanitizeStoredSubscriptions(
  raw: unknown,
  now: number,
): PushSubscriptionRecord[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PushSubscriptionRecord[] = [];
  for (const item of raw) {
    const obj = asObject(item);
    if (!obj) continue;
    const endpoint = validatePushEndpoint(obj.endpoint);
    if (!endpoint || seen.has(endpoint)) continue;
    const keys = asObject(obj.keys);
    if (
      !keys || typeof keys.p256dh !== "string" || typeof keys.auth !== "string"
    ) {
      continue;
    }
    const p256dh = base64urlDecode(keys.p256dh);
    const auth = base64urlDecode(keys.auth);
    if (
      !p256dh || p256dh.byteLength !== 65 || p256dh[0] !== 0x04 ||
      !auth || auth.byteLength !== 16
    ) {
      continue;
    }
    const profiles = sanitizeStoredProfiles(
      obj.profiles,
      obj.hidePreview === true,
    );
    if (profiles.length === 0) continue;
    seen.add(endpoint);
    const createdAt = typeof obj.createdAt === "number" &&
        Number.isFinite(obj.createdAt)
      ? obj.createdAt
      : now;
    const lastSuccessAt = typeof obj.lastSuccessAt === "number" &&
        Number.isFinite(obj.lastSuccessAt)
      ? obj.lastSuccessAt
      : createdAt;
    const failures = typeof obj.failures === "number" &&
        Number.isInteger(obj.failures) && obj.failures >= 0
      ? obj.failures
      : 0;
    const id = typeof obj.id === "string" &&
        /^[A-Za-z0-9_-]{16,64}$/.test(obj.id)
      ? obj.id
      : crypto.randomUUID();
    out.push({
      id,
      endpoint,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
      profiles,
      createdAt,
      lastSuccessAt,
      failures,
    });
    if (out.length >= MAX_SUBSCRIPTIONS) break;
  }
  return out;
}

export async function writeFilePrivateAtomic(
  path: string,
  text: string,
): Promise<void> {
  const dir = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  if (dir) await Deno.mkdir(dir, { recursive: true });
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await Deno.writeTextFile(tmp, text, { mode: 0o600 });
    try {
      await Deno.chmod(tmp, 0o600);
    } catch { /* ignore on platforms without POSIX chmod */ }
    await Deno.rename(tmp, path);
  } catch (error) {
    await Deno.remove(tmp).catch(() => {});
    throw error;
  }
}

export async function loadOrCreatePushState(
  storePath: string,
  now: number,
): Promise<{
  vapid: VapidKeys;
  subscriptions: PushSubscriptionRecord[];
  needsSave: boolean;
}> {
  let vapid: VapidKeys | null = null;
  let subscriptions: PushSubscriptionRecord[] = [];
  let needsSave = false;
  try {
    const text = await Deno.readTextFile(storePath);
    const parsed = asObject(JSON.parse(text));
    if (parsed) {
      vapid = await validVapidKeys(parsed.vapid);
      subscriptions = sanitizeStoredSubscriptions(parsed.subscriptions, now);
    }
  } catch {
    // Missing or unreadable store: generate fresh keys below.
  }
  if (!vapid) {
    vapid = await generateVapidKeys();
    // Old subscriptions are tied to the old VAPID public key and unusable.
    subscriptions = [];
    needsSave = true;
  }
  return { vapid, subscriptions, needsSave };
}
