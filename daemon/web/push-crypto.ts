/**
 * Pure Web Crypto implementation of Web Push encryption (RFC 8291 aes128gcm)
 * and VAPID authentication (RFC 8292 ES256), plus push endpoint SSRF checks.
 *
 * Dependency direction: a leaf; imports only node:net (for IP literal detection).
 */
import { isIP } from "node:net";

const MAX_ENDPOINT_LEN = 2048;
const MAX_PAYLOAD_BYTES = 3800;
const RECORD_SIZE = 4096;
const VAPID_TTL_S = 12 * 60 * 60;

const ALLOWED_PUSH_HOSTS = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "web.push.apple.com",
  "updates.push.services.mozilla.com",
];

const ALLOWED_PUSH_HOST_SUFFIXES = [
  ".fcm.googleapis.com",
  ".push.apple.com",
  ".push.services.mozilla.com",
  ".notify.windows.com",
  ".push.samsungosp.com",
];

export interface VapidKeys {
  /** Base64url-encoded 65-byte uncompressed P-256 public key (applicationServerKey). */
  publicKey: string;
  /** JWK representation of the P-256 ECDSA private key. */
  privateJwk: JsonWebKey;
}

export function base64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(
    /=+$/,
    "",
  );
}

export function base64urlDecode(input: string): Uint8Array<ArrayBuffer> | null {
  if (typeof input !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(input)) {
    return null;
  }
  const clean = input.replace(/=+$/, "");
  if (clean.length % 4 === 1) return null;
  const padded = clean.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (clean.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function hmacSha256(
  keyBytes: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, data);
  return new Uint8Array(sig);
}

/** HKDF-Expand for a single SHA-256 block (length <= 32). */
async function hkdfExpand(
  prk: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const block = await hmacSha256(prk, concatBytes(info, new Uint8Array([1])));
  return new Uint8Array(block.buffer.slice(0, length));
}

/**
 * Validate a browser push subscription endpoint against SSRF and DNS rebinding:
 * must be HTTPS on default port with an allowlisted browser push relay host
 * (FCM, Apple APNs, Mozilla Autopush, Microsoft WNS, or Samsung Push).
 */
export function validatePushEndpoint(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw || raw.length > MAX_ENDPOINT_LEN) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== "443") return null;
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "")
    .toLowerCase();
  if (!host || isIP(host) !== 0) return null;
  const allowed = ALLOWED_PUSH_HOSTS.includes(host) ||
    ALLOWED_PUSH_HOST_SUFFIXES.some((suffix) =>
      host.endsWith(suffix) && host.length > suffix.length
    );
  if (!allowed) return null;
  return url.href;
}

/** Generate a fresh P-256 VAPID keypair for RFC 8292 authentication. */
export async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const [rawPub, privateJwk] = await Promise.all([
    crypto.subtle.exportKey("raw", pair.publicKey),
    crypto.subtle.exportKey("jwk", pair.privateKey),
  ]);
  return {
    publicKey: base64urlEncode(new Uint8Array(rawPub)),
    privateJwk,
  };
}

/**
 * Build the RFC 8292 `Authorization: vapid t=..., k=...` header value for one
 * push endpoint.
 */
export async function vapidAuthHeader(
  endpoint: string,
  subject: string,
  vapid: VapidKeys,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const origin = new URL(endpoint).origin;
  const encoder = new TextEncoder();
  const header = base64urlEncode(
    encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })),
  );
  const claims = base64urlEncode(
    encoder.encode(JSON.stringify({
      aud: origin,
      exp: nowSec + VAPID_TTL_S,
      sub: subject,
    })),
  );
  const signingInput = `${header}.${claims}`;
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    vapid.privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      privateKey,
      encoder.encode(signingInput),
    ),
  );
  return `vapid t=${signingInput}.${
    base64urlEncode(sig)
  }, k=${vapid.publicKey}`;
}

export interface EncryptPushOptions {
  /** Deterministic salt (16 bytes) for RFC 8291 test vectors. */
  salt?: Uint8Array<ArrayBuffer>;
  /** Deterministic ephemeral AS ECDH keypair for RFC 8291 test vectors. */
  asKeyPair?: CryptoKeyPair;
}

/**
 * Encrypt a Web Push payload per RFC 8291 (`aes128gcm` content coding).
 */
export async function encryptPushPayload(
  payload: Uint8Array,
  p256dhB64: string,
  authB64: string,
  options: EncryptPushOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  if (payload.byteLength > MAX_PAYLOAD_BYTES) {
    throw new RangeError("push payload too large");
  }
  const uaPublicBytes = base64urlDecode(p256dhB64);
  const authSecret = base64urlDecode(authB64);
  if (
    !uaPublicBytes || uaPublicBytes.byteLength !== 65 ||
    uaPublicBytes[0] !== 0x04
  ) {
    throw new Error("invalid p256dh key");
  }
  if (!authSecret || authSecret.byteLength !== 16) {
    throw new Error("invalid auth secret");
  }

  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    uaPublicBytes,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const asKeyPair = options.asKeyPair ??
    await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    );
  const asPublicBytes = new Uint8Array(
    await crypto.subtle.exportKey("raw", asKeyPair.publicKey),
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaPublicKey },
      asKeyPair.privateKey,
      256,
    ),
  );

  const enc = new TextEncoder();
  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const keyInfo = concatBytes(
    enc.encode("WebPush: info\0"),
    uaPublicBytes,
    asPublicBytes,
  );
  const ikm = await hkdfExpand(prkKey, keyInfo, 32);

  const salt = options.salt ??
    crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  if (salt.byteLength !== 16) throw new Error("invalid salt");
  const prk = await hmacSha256(salt, ikm);
  const cek = await hkdfExpand(
    prk,
    enc.encode("Content-Encoding: aes128gcm\0"),
    16,
  );
  const nonce = await hkdfExpand(
    prk,
    enc.encode("Content-Encoding: nonce\0"),
    12,
  );

  const aesKey = await crypto.subtle.importKey(
    "raw",
    cek,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const padded = concatBytes(payload, new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      aesKey,
      padded,
    ),
  );

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, RECORD_SIZE, false);
  return concatBytes(
    salt,
    rs,
    new Uint8Array([asPublicBytes.byteLength]),
    asPublicBytes,
    ciphertext,
  );
}

/**
 * Decrypt an RFC 8291 `aes128gcm` message (used by unit tests to verify
 * round-trip encryption and RFC 8291 test vectors).
 */
export async function decryptPushPayload(
  body: Uint8Array,
  uaPrivateKey: CryptoKey,
  uaPublicBytes: Uint8Array<ArrayBuffer>,
  authSecret: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array> {
  if (body.byteLength < 86 + 17) throw new Error("truncated aes128gcm body");
  const salt = new Uint8Array(body.slice(0, 16));
  const idlen = body[20];
  if (idlen !== 65) throw new Error("unexpected keyid length");
  const asPublicBytes = new Uint8Array(body.slice(21, 21 + idlen));
  const ciphertext = new Uint8Array(body.slice(21 + idlen));

  const asPublicKey = await crypto.subtle.importKey(
    "raw",
    asPublicBytes,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: asPublicKey },
      uaPrivateKey,
      256,
    ),
  );

  const enc = new TextEncoder();
  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const keyInfo = concatBytes(
    enc.encode("WebPush: info\0"),
    uaPublicBytes,
    asPublicBytes,
  );
  const ikm = await hkdfExpand(prkKey, keyInfo, 32);
  const prk = await hmacSha256(salt, ikm);
  const cek = await hkdfExpand(
    prk,
    enc.encode("Content-Encoding: aes128gcm\0"),
    16,
  );
  const nonce = await hkdfExpand(
    prk,
    enc.encode("Content-Encoding: nonce\0"),
    12,
  );
  const aesKey = await crypto.subtle.importKey(
    "raw",
    cek,
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  );
  const decrypted = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce },
      aesKey,
      ciphertext,
    ),
  );
  // Strip trailing zero padding and final delimiter byte (0x02).
  let end = decrypted.length - 1;
  while (end >= 0 && decrypted[end] === 0) end--;
  if (end < 0 || decrypted[end] !== 0x02) {
    throw new Error("missing RFC 8188 final record delimiter");
  }
  return decrypted.subarray(0, end);
}
