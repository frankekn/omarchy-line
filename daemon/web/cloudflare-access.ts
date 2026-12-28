import { base64urlDecode } from "./push-crypto.ts";
import { isRecord } from "./shared.ts";

const KEYS_MAX_AGE_MS = 60 * 60 * 1000;
const FAILED_FETCH_RETRY_MS = 5_000;
const UNKNOWN_KID_RETRY_MS = 30_000;
const FETCH_TIMEOUT_MS = 5_000;
const CLOCK_SKEW_S = 60;
const TEAM_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const AUD_RE = /^[0-9a-f]{64}$/;
const CLIENT_ID_RE = /^[\w-]{1,128}$/;
const ALGORITHM = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

export interface AccessConfig {
  issuer: string;
  auds: readonly string[];
}

export type AccessVerdict = "in" | "out" | "unknown";

export function parseAccessConfig(
  team: string | undefined,
  aud: string | undefined,
): AccessConfig | null {
  const name = (team ?? "").trim().toLowerCase();
  const auds = (aud ?? "").split(",").map((tag) => tag.trim().toLowerCase());
  if (!TEAM_RE.test(name) || !auds.every((tag) => AUD_RE.test(tag))) {
    return null;
  }
  return { issuer: `https://${name}.cloudflareaccess.com`, auds };
}

export function parseClientId(raw: string | undefined): string | null {
  const id = (raw ?? "").trim();
  return CLIENT_ID_RE.test(id) ? id : null;
}

export interface AgentAccess {
  url: string;
  clientId: string;
  authorizeUrl: string;
  tokenUrl: string;
}

export function agentAccess(
  config: AccessConfig,
  origin: string,
  clientId: string,
): AgentAccess {
  const oauth = `${config.issuer}/cdn-cgi/access/oauth`;
  return {
    url: `${origin}/mcp`,
    clientId,
    authorizeUrl: `${oauth}/authorization`,
    tokenUrl: `${oauth}/token`,
  };
}

function decodeJson(part: string): Record<string, unknown> | null {
  const bytes = base64urlDecode(part);
  if (!bytes) return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

async function importKeys(body: unknown): Promise<Map<string, CryptoKey>> {
  if (!isRecord(body) || !Array.isArray(body.keys)) {
    throw new TypeError("no signing keys in the answer");
  }
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys) {
    if (
      !isRecord(jwk) || jwk.kty !== "RSA" || typeof jwk.kid !== "string" ||
      typeof jwk.n !== "string" || typeof jwk.e !== "string"
    ) continue;
    keys.set(
      jwk.kid,
      await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", n: jwk.n, e: jwk.e },
        ALGORITHM,
        false,
        ["verify"],
      ),
    );
  }
  if (keys.size === 0) throw new TypeError("no signing keys in the answer");
  return keys;
}

export class CloudflareAccess {
  readonly #config: AccessConfig;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  #keys = new Map<string, CryptoKey>();
  #fetchedAt = -Infinity;
  #failedAt = -Infinity;
  #pending: Promise<boolean> | null = null;

  constructor(
    config: AccessConfig,
    log: (line: string) => void,
    fetchKeys: typeof fetch = fetch,
    now: () => number = Date.now,
  ) {
    this.#config = config;
    this.#log = log;
    this.#fetch = fetchKeys;
    this.#now = now;
  }

  async verdict(req: Request): Promise<AccessVerdict> {
    const parts = req.headers.get("cf-access-jwt-assertion")?.split(".");
    if (parts?.length !== 3) return "out";
    const header = decodeJson(parts[0]);
    const claims = decodeJson(parts[1]);
    const signature = base64urlDecode(parts[2]);
    if (
      !header || !claims || !signature || header.alg !== "RS256" ||
      typeof header.kid !== "string" || !this.#claimsHold(claims)
    ) return "out";
    const key = await this.#keyFor(header.kid);
    if (key === "unknown" || key === "out") return key;
    const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    return await crypto.subtle.verify(ALGORITHM, key, signature, signed)
      ? "in"
      : "out";
  }

  #claimsHold(claims: Record<string, unknown>): boolean {
    const now = this.#now() / 1000;
    return claims.iss === this.#config.issuer &&
      Array.isArray(claims.aud) &&
      claims.aud.some((aud) => this.#config.auds.includes(aud)) &&
      typeof claims.exp === "number" && claims.exp > now - CLOCK_SKEW_S &&
      typeof claims.nbf === "number" && claims.nbf <= now + CLOCK_SKEW_S &&
      typeof claims.email === "string" && claims.email !== "";
  }

  async #keyFor(kid: string): Promise<CryptoKey | "out" | "unknown"> {
    const age = this.#now() - this.#fetchedAt;
    const held = this.#keys.get(kid);
    if (held) {
      if (age >= KEYS_MAX_AGE_MS) void this.#refresh();
      return held;
    }
    if (age < UNKNOWN_KID_RETRY_MS) return "out";
    if (!await this.#refresh()) return "unknown";
    return this.#keys.get(kid) ?? "out";
  }

  #refresh(): Promise<boolean> {
    if (this.#now() - this.#failedAt < FAILED_FETCH_RETRY_MS) {
      return Promise.resolve(false);
    }
    this.#pending ??= this.#fetchKeys().finally(() => this.#pending = null);
    return this.#pending;
  }

  async #fetchKeys(): Promise<boolean> {
    try {
      const res = await this.#fetch(
        `${this.#config.issuer}/cdn-cgi/access/certs`,
        { redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
      );
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`HTTP ${res.status}`);
      }
      this.#keys = await importKeys(await res.json());
      this.#fetchedAt = this.#now();
      this.#failedAt = -Infinity;
      return true;
    } catch (e) {
      if (this.#failedAt === -Infinity) {
        this.#log(
          `[web] cloudflare access keys unavailable: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
      }
      this.#failedAt = this.#now();
      return false;
    }
  }
}
