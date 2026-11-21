/**
 * Web Push background notifications for the PWA:
 *   - Persists VAPID keys and browser subscriptions in `<stateDir>/web-push.json`
 *     (mode 0600, atomic rename).
 *   - Subscribes to the default profile's in-process NoticeFeed (`kind === "notice"`
 *     only; never sends silent pushes for `clear` events).
 *   - Lazily watches `<profileDir>/events.json` (tail-only, never replaying
 *     history) for any subscribed non-default profile (e.g. `stella`).
 *   - Sends RFC 8291 (`aes128gcm`) encrypted payloads with RFC 8292 VAPID
 *     authentication and bounded concurrency; auto-prunes expired (404/410) or
 *     persistently failing subscriptions.
 *
 * Dependency direction: imports ./push-crypto.ts and type-imports ./notices.ts;
 * nothing from the daemon, so web/server.ts can still run standalone.
 */
import type { NoticeEntry, NoticeFeed } from "./notices.ts";
import {
  base64urlDecode,
  base64urlEncode,
  encryptPushPayload,
  generateVapidKeys,
  validatePushEndpoint,
  vapidAuthHeader,
  type VapidKeys,
} from "./push-crypto.ts";

const STORE_FILE = "web-push.json";
const DEFAULT_SUBJECT = "mailto:enil@example.com";
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_SUBSCRIPTIONS = 16;
const MAX_CONCURRENT_PUSHES = 4;
const MAX_QUEUED_PUSHES = 64;
const PUSH_TIMEOUT_MS = 10_000;
const PUSH_TTL_S = 86_400;
const DEFAULT_PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_FAILURES = 10;
const SUCCESS_PERSIST_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_PROFILE_POLL_MS = 1_000;
const RESTART_RECENT_WINDOW_MS = 60_000;
const MAX_TITLE_CHARS = 100;
const MAX_BODY_CHARS = 200;
const MAX_JSON_BYTES = 3_600;
const HIDE_PREVIEW_BODY = "收到新訊息 / New message";

const NOTIFY_PLACEHOLDER: Record<string, string> = {
  STICKER: "[貼圖]",
  IMAGE: "[圖片]",
  VIDEO: "[影片]",
  AUDIO: "[語音]",
  FILE: "[檔案]",
};

export interface PushProfileLookup {
  stateDirOf(name: string): string | null;
}

export interface PushSubscriptionRecord {
  id: string;
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  profiles: string[];
  hidePreview: boolean;
  createdAt: number;
  lastSuccessAt: number;
  failures: number;
}

interface StoredPushState {
  version: 1;
  vapid: VapidKeys;
  subscriptions: PushSubscriptionRecord[];
}

export interface WebPushOptions {
  stateDir: string;
  notices?: NoticeFeed;
  profiles?: PushProfileLookup;
  log?: (line: string) => void;
  fetch?: typeof fetch;
  subject?: string;
  profilePollMs?: number;
  pruneAfterMs?: number;
  maxFailures?: number;
  now?: () => number;
}

interface PushPayload {
  profile: string;
  chat: string;
  msg: string;
  title: string;
  body: string;
  at: number;
}

interface ProfileChatInfo {
  name: string;
  hidden: boolean;
  muted: boolean;
}

interface ProfileStateSnapshot {
  fileKey: string;
  myMid: string;
  chats: Map<string, ProfileChatInfo>;
}

interface ProfileWatcher {
  profile: string;
  dir: string;
  eventsPath: string;
  statePath: string;
  startedAt: number;
  initialized: boolean;
  eventsFileKey: string;
  bootId: string;
  lastSeq: number;
  state: ProfileStateSnapshot;
  polling: Promise<void> | null;
  timer: ReturnType<typeof setInterval>;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function truncateCodePoints(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

function validProfileName(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return "default";
  if (typeof raw !== "string") return null;
  if (raw === "default") return "default";
  return PROFILE_NAME_RE.test(raw) ? raw : null;
}

async function validVapidKeys(raw: unknown): Promise<VapidKeys | null> {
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

async function validateSubscriptionKeys(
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

function sanitizeStoredSubscriptions(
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
    const profiles = Array.isArray(obj.profiles)
      ? Array.from(
        new Set(
          obj.profiles.filter((p): p is string =>
            typeof p === "string" &&
            (p === "default" || PROFILE_NAME_RE.test(p))
          ),
        ),
      )
      : [];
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
      hidePreview: obj.hidePreview === true,
      createdAt,
      lastSuccessAt,
      failures,
    });
    if (out.length >= MAX_SUBSCRIPTIONS) break;
  }
  return out;
}

async function writeFilePrivateAtomic(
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

function encodePushPayload(payload: PushPayload): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  let candidate: PushPayload = {
    ...payload,
    title: truncateCodePoints(payload.title, MAX_TITLE_CHARS),
    body: truncateCodePoints(payload.body, MAX_BODY_CHARS),
  };
  let encoded = new Uint8Array(enc.encode(JSON.stringify(candidate)));
  if (encoded.byteLength <= MAX_JSON_BYTES) return encoded;
  // Shrink body until the UTF-8 JSON fits comfortably within the RFC 8291 cap.
  let limit = MAX_BODY_CHARS;
  while (encoded.byteLength > MAX_JSON_BYTES && limit > 16) {
    limit = Math.floor(limit / 2);
    candidate = { ...candidate, body: truncateCodePoints(payload.body, limit) };
    encoded = new Uint8Array(enc.encode(JSON.stringify(candidate)));
  }
  return encoded;
}

function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return "unknown";
  }
}

function buildMessageBody(
  chat: string,
  fromName: string,
  text: string,
  contentType: string,
): string {
  const rawBody = text ||
    (Object.hasOwn(NOTIFY_PLACEHOLDER, contentType)
      ? NOTIFY_PLACEHOLDER[contentType]
      : "[新訊息]");
  const oneToOne = chat.startsWith("u");
  return !oneToOne && fromName ? `${fromName}: ${rawBody}` : rawBody;
}

export class WebPushManager {
  readonly #storePath: string;
  readonly #vapid: VapidKeys;
  readonly #subscriptions: PushSubscriptionRecord[];
  readonly #notices?: NoticeFeed;
  readonly #profiles?: PushProfileLookup;
  readonly #log: (line: string) => void;
  readonly #fetch: typeof fetch;
  readonly #profilePollMs: number;
  readonly #pruneAfterMs: number;
  readonly #maxFailures: number;
  readonly #now: () => number;
  readonly #profileWatchers = new Map<string, ProfileWatcher>();
  readonly #inflight = new Set<AbortController>();
  readonly #pendingDispatches = new Set<Promise<void>>();
  readonly #queue: Array<{ run: () => Promise<void>; drop: () => void }> = [];
  #subject: string;
  #unsubscribeNotices: (() => void) | null = null;
  #saveChain: Promise<void> = Promise.resolve();
  #lastPersistedAt = 0;
  #activePushes = 0;
  #closed = false;

  private constructor(
    storePath: string,
    vapid: VapidKeys,
    subscriptions: PushSubscriptionRecord[],
    opts: WebPushOptions,
  ) {
    this.#storePath = storePath;
    this.#vapid = vapid;
    this.#subscriptions = subscriptions;
    this.#notices = opts.notices;
    this.#profiles = opts.profiles;
    this.#log = opts.log ?? ((line: string) => console.log(line));
    this.#fetch = opts.fetch ?? fetch;
    this.#subject = opts.subject || DEFAULT_SUBJECT;
    this.#profilePollMs = opts.profilePollMs ?? DEFAULT_PROFILE_POLL_MS;
    this.#pruneAfterMs = opts.pruneAfterMs ?? DEFAULT_PRUNE_AFTER_MS;
    this.#maxFailures = opts.maxFailures ?? DEFAULT_MAX_FAILURES;
    this.#now = opts.now ?? (() => Date.now());
  }

  static async open(opts: WebPushOptions): Promise<WebPushManager> {
    const now = opts.now ?? (() => Date.now());
    const storePath = `${opts.stateDir}/${STORE_FILE}`;
    let vapid: VapidKeys | null = null;
    let subscriptions: PushSubscriptionRecord[] = [];
    let needsSave = false;
    try {
      const text = await Deno.readTextFile(storePath);
      const parsed = asObject(JSON.parse(text));
      if (parsed) {
        vapid = await validVapidKeys(parsed.vapid);
        subscriptions = sanitizeStoredSubscriptions(
          parsed.subscriptions,
          now(),
        );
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
    const manager = new WebPushManager(storePath, vapid, subscriptions, opts);
    manager.#lastPersistedAt = now();
    if (needsSave) await manager.#persist();
    await manager.#syncProfileWatchers();
    return manager;
  }

  get publicKey(): string {
    return this.#vapid.publicKey;
  }

  subscriptionCount(): number {
    return this.#subscriptions.length;
  }

  setSubject(subjectOrDomain: string): void {
    const trimmed = subjectOrDomain.trim();
    if (!trimmed) return;
    if (trimmed.startsWith("https://") || trimmed.startsWith("mailto:")) {
      this.#subject = trimmed;
      return;
    }
    // Domain name from Tailscale TLS discovery.
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(trimmed)) {
      this.#subject = `https://${trimmed}`;
    }
  }

  statusFor(
    rawEndpoint: unknown,
    rawProfile: unknown,
  ): { subscribed: boolean; hidePreview: boolean; publicKey: string } {
    const endpoint = validatePushEndpoint(rawEndpoint);
    const profile = validProfileName(rawProfile);
    if (!endpoint || !profile) {
      return {
        subscribed: false,
        hidePreview: false,
        publicKey: this.#vapid.publicKey,
      };
    }
    const rec = this.#subscriptions.find((s) => s.endpoint === endpoint);
    if (!rec) {
      return {
        subscribed: false,
        hidePreview: false,
        publicKey: this.#vapid.publicKey,
      };
    }
    return {
      subscribed: rec.profiles.includes(profile),
      hidePreview: rec.hidePreview,
      publicKey: this.#vapid.publicKey,
    };
  }

  async subscribe(
    input: unknown,
  ): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
    const obj = asObject(input);
    if (!obj) return { ok: false, error: "invalid body" };
    const endpoint = validatePushEndpoint(obj.endpoint);
    if (!endpoint) return { ok: false, error: "invalid push endpoint" };
    const keys = await validateSubscriptionKeys(obj.keys);
    if (!keys) return { ok: false, error: "invalid subscription keys" };
    const profile = validProfileName(obj.profile);
    if (!profile) return { ok: false, error: "invalid profile" };
    if (profile !== "default" && !this.#profiles?.stateDirOf(profile)) {
      return { ok: false, error: "unknown profile" };
    }
    const now = this.#now();
    const existing = this.#subscriptions.find((s) => s.endpoint === endpoint);
    let recordId: string;
    if (existing) {
      existing.keys = keys;
      if (!existing.profiles.includes(profile)) existing.profiles.push(profile);
      if (typeof obj.hidePreview === "boolean") {
        existing.hidePreview = obj.hidePreview;
      }
      existing.failures = 0;
      recordId = existing.id;
    } else {
      if (this.#subscriptions.length >= MAX_SUBSCRIPTIONS) {
        let oldestIdx = 0;
        for (let i = 1; i < this.#subscriptions.length; i++) {
          if (
            this.#subscriptions[i].lastSuccessAt <
              this.#subscriptions[oldestIdx].lastSuccessAt
          ) {
            oldestIdx = i;
          }
        }
        this.#subscriptions.splice(oldestIdx, 1);
      }
      recordId = crypto.randomUUID();
      this.#subscriptions.push({
        id: recordId,
        endpoint,
        keys,
        profiles: [profile],
        hidePreview: obj.hidePreview === true,
        createdAt: now,
        lastSuccessAt: now,
        failures: 0,
      });
    }
    await this.#persist();
    await this.#syncProfileWatchers();
    return { ok: true, id: recordId };
  }

  async unsubscribe(
    input: unknown,
  ): Promise<{ ok: true; removed: boolean } | { ok: false; error: string }> {
    const obj = asObject(input);
    if (!obj || typeof obj.endpoint !== "string" || !obj.endpoint) {
      return { ok: false, error: "invalid push endpoint" };
    }
    const idx = this.#subscriptions.findIndex((s) =>
      s.endpoint === obj.endpoint
    );
    if (idx < 0) return { ok: true, removed: true };
    const hasProfile = obj.profile !== undefined && obj.profile !== null &&
      obj.profile !== "";
    let removed = false;
    if (hasProfile) {
      const profile = validProfileName(obj.profile);
      if (!profile) return { ok: false, error: "invalid profile" };
      const rec = this.#subscriptions[idx];
      rec.profiles = rec.profiles.filter((p) => p !== profile);
      if (rec.profiles.length === 0) {
        this.#subscriptions.splice(idx, 1);
        removed = true;
      }
    } else {
      this.#subscriptions.splice(idx, 1);
      removed = true;
    }
    await this.#persist();
    await this.#syncProfileWatchers();
    return { ok: true, removed };
  }

  async unsubscribeById(id: string): Promise<boolean> {
    if (!id) return false;
    const idx = this.#subscriptions.findIndex((s) => s.id === id);
    if (idx < 0) return false;
    this.#subscriptions.splice(idx, 1);
    await this.#persist();
    await this.#syncProfileWatchers();
    return true;
  }

  async removeProfile(profile: string): Promise<void> {
    if (!profile || profile === "default") return;
    let changed = false;
    for (let i = this.#subscriptions.length - 1; i >= 0; i--) {
      const rec = this.#subscriptions[i];
      const next = rec.profiles.filter((p) => p !== profile);
      if (next.length !== rec.profiles.length) {
        changed = true;
        if (next.length === 0) this.#subscriptions.splice(i, 1);
        else rec.profiles = next;
      }
    }
    if (changed) await this.#persist();
    await this.#syncProfileWatchers();
  }

  async sendTest(
    input: unknown,
  ): Promise<{ ok: true } | { ok: false; status?: number; error: string }> {
    const obj = asObject(input);
    if (!obj || typeof obj.endpoint !== "string") {
      return { ok: false, error: "invalid push endpoint" };
    }
    const profile = validProfileName(obj.profile);
    if (!profile) return { ok: false, error: "invalid profile" };
    const rec = this.#subscriptions.find((s) =>
      s.endpoint === obj.endpoint && s.profiles.includes(profile)
    );
    if (!rec) return { ok: false, status: 404, error: "not subscribed" };
    const payload: PushPayload = {
      profile,
      chat: "",
      msg: `test-${this.#now()}`,
      title: profile === "default" ? "Line Web" : `Line Web (${profile})`,
      body: "推播通知已啟用 / Push notifications enabled",
      at: this.#now(),
    };
    const result = await this.#sendOne(rec, payload);
    if (result.ok) return { ok: true };
    return {
      ok: false,
      status: result.status,
      error: result.error || "push delivery failed",
    };
  }

  async dispatchNotice(profile: string, entry: NoticeEntry): Promise<void> {
    if (this.#closed || entry.kind !== "notice") return;
    const targets = this.#subscriptions.filter((s) =>
      s.profiles.includes(profile)
    );
    if (targets.length === 0) return;
    const chat = typeof entry.chat === "string" ? entry.chat : "";
    const msg = typeof entry.msg === "string" ? entry.msg : "";
    const rawTitle = typeof entry.title === "string" && entry.title
      ? entry.title
      : "Line Web";
    const rawBody = typeof entry.body === "string" && entry.body
      ? entry.body
      : "[新訊息]";
    const at = typeof entry.at === "number" && Number.isFinite(entry.at)
      ? entry.at
      : this.#now();

    const tasks = targets.map((sub) => {
      const payload: PushPayload = sub.hidePreview
        ? {
          profile,
          chat,
          msg,
          title: profile === "default" ? "Line Web" : `Line Web (${profile})`,
          body: HIDE_PREVIEW_BODY,
          at,
        }
        : {
          profile,
          chat,
          msg,
          title: profile === "default" ? rawTitle : `[${profile}] ${rawTitle}`,
          body: rawBody,
          at,
        };
      return this.#enqueue(() => this.#sendOne(sub, payload).then(() => {}));
    });
    const work = Promise.all(tasks).then(() => {});
    this.#pendingDispatches.add(work);
    void work.finally(() => this.#pendingDispatches.delete(work));
    await work;
  }

  async pollProfileNow(profile: string): Promise<void> {
    const watcher = this.#profileWatchers.get(profile);
    if (watcher) await this.#pollProfile(watcher);
  }

  async flush(): Promise<void> {
    while (this.#pendingDispatches.size > 0) {
      await Promise.all([...this.#pendingDispatches]);
    }
    await this.#saveChain;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#unsubscribeNotices?.();
    this.#unsubscribeNotices = null;
    for (const watcher of this.#profileWatchers.values()) {
      clearInterval(watcher.timer);
    }
    this.#profileWatchers.clear();
    for (const item of this.#queue.splice(0)) item.drop();
    for (const controller of this.#inflight) {
      try {
        controller.abort();
      } catch { /* ignore */ }
    }
    this.#inflight.clear();
  }

  #persist(): Promise<void> {
    this.#lastPersistedAt = this.#now();
    const snapshot: StoredPushState = {
      version: 1,
      vapid: this.#vapid,
      subscriptions: this.#subscriptions.map((s) => ({
        ...s,
        keys: { ...s.keys },
        profiles: [...s.profiles],
      })),
    };
    const text = JSON.stringify(snapshot, null, 2) + "\n";
    this.#saveChain = this.#saveChain
      .then(() => writeFilePrivateAtomic(this.#storePath, text))
      .catch((error) => {
        this.#log(
          `[push] failed to save ${STORE_FILE}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    return this.#saveChain;
  }

  #enqueue(task: () => Promise<void>): Promise<void> {
    if (this.#closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const wrapped = async () => {
        try {
          if (!this.#closed) await task();
        } finally {
          done();
        }
      };
      if (this.#activePushes < MAX_CONCURRENT_PUSHES) {
        this.#runTask(wrapped);
      } else {
        if (this.#queue.length >= MAX_QUEUED_PUSHES) {
          this.#queue.shift()?.drop();
        }
        this.#queue.push({ run: wrapped, drop: done });
      }
    });
  }

  #runTask(task: () => Promise<void>): void {
    this.#activePushes++;
    void task().finally(() => {
      this.#activePushes--;
      if (this.#closed) return;
      const next = this.#queue.shift();
      if (next) this.#runTask(next.run);
    });
  }

  async #topicFor(profile: string, chat: string): Promise<string | null> {
    if (!chat) return null;
    const digest = new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(
          `${this.#vapid.publicKey}\0${profile}\0${chat}`,
        ),
      ),
    );
    return base64urlEncode(digest.subarray(0, 16));
  }

  async #sendOne(
    sub: PushSubscriptionRecord,
    payload: PushPayload,
  ): Promise<{ ok: boolean; status?: number; error?: string }> {
    if (this.#closed) return { ok: false, error: "closed" };
    // Re-verify subscription and profile are still active before sending.
    if (
      !this.#subscriptions.includes(sub) ||
      !sub.profiles.includes(payload.profile)
    ) {
      return { ok: false, status: 404, error: "not subscribed" };
    }
    const controller = new AbortController();
    this.#inflight.add(controller);
    try {
      const plaintext = encodePushPayload(payload);
      const encrypted = await encryptPushPayload(
        plaintext,
        sub.keys.p256dh,
        sub.keys.auth,
      );
      const authHeader = await vapidAuthHeader(
        sub.endpoint,
        this.#subject,
        this.#vapid,
        Math.floor(this.#now() / 1000),
      );
      const headers: Record<string, string> = {
        Authorization: authHeader,
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(PUSH_TTL_S),
        Urgency: "high",
      };
      const topic = await this.#topicFor(payload.profile, payload.chat);
      if (topic) headers.Topic = topic;

      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(PUSH_TIMEOUT_MS),
      ]);
      const res = await this.#fetch(sub.endpoint, {
        method: "POST",
        headers,
        body: encrypted,
        redirect: "error",
        signal,
      });
      await res.body?.cancel().catch(() => {});

      const now = this.#now();
      if (res.status >= 200 && res.status < 300) {
        const shouldSave = sub.failures > 0 ||
          now - this.#lastPersistedAt >= SUCCESS_PERSIST_INTERVAL_MS;
        sub.failures = 0;
        sub.lastSuccessAt = now;
        if (shouldSave) await this.#persist();
        return { ok: true, status: res.status };
      }

      if (res.status === 404 || res.status === 410) {
        await this.#pruneSubscription(sub, `HTTP ${res.status}`);
        return {
          ok: false,
          status: res.status,
          error: "subscription expired",
        };
      }

      await this.#recordFailure(sub, `HTTP ${res.status}`);
      return {
        ok: false,
        status: res.status,
        error: `push service returned HTTP ${res.status}`,
      };
    } catch (error) {
      if (this.#closed) return { ok: false, error: "closed" };
      const msg = error instanceof Error ? error.message : String(error);
      await this.#recordFailure(sub, msg);
      return { ok: false, error: msg };
    } finally {
      this.#inflight.delete(controller);
    }
  }

  async #pruneSubscription(
    sub: PushSubscriptionRecord,
    reason: string,
  ): Promise<void> {
    const idx = this.#subscriptions.indexOf(sub);
    if (idx < 0) return;
    this.#subscriptions.splice(idx, 1);
    this.#log(
      `[push] pruned subscription on ${endpointHost(sub.endpoint)} (${reason})`,
    );
    await this.#persist();
    await this.#syncProfileWatchers();
  }

  async #recordFailure(
    sub: PushSubscriptionRecord,
    reason: string,
  ): Promise<void> {
    if (!this.#subscriptions.includes(sub)) return;
    sub.failures++;
    const stale = this.#now() - sub.lastSuccessAt >= this.#pruneAfterMs;
    if (sub.failures >= this.#maxFailures && stale) {
      await this.#pruneSubscription(
        sub,
        `${sub.failures} failures (${reason})`,
      );
      return;
    }
    this.#log(
      `[push] delivery failed for ${endpointHost(sub.endpoint)}: ${reason}`,
    );
    await this.#persist();
  }

  async #syncProfileWatchers(): Promise<void> {
    if (this.#closed) return;
    let needDefault = false;
    const needed = new Set<string>();
    for (const sub of this.#subscriptions) {
      for (const profile of sub.profiles) {
        if (profile === "default") needDefault = true;
        else needed.add(profile);
      }
    }
    if (needDefault && this.#notices && !this.#unsubscribeNotices) {
      this.#unsubscribeNotices = this.#notices.subscribe((entry) => {
        if (this.#closed || entry.kind !== "notice") return;
        void this.dispatchNotice("default", entry);
      });
    } else if (!needDefault && this.#unsubscribeNotices) {
      this.#unsubscribeNotices();
      this.#unsubscribeNotices = null;
    }
    for (const [profile, watcher] of this.#profileWatchers) {
      if (!needed.has(profile)) {
        clearInterval(watcher.timer);
        this.#profileWatchers.delete(profile);
      }
    }
    const initPolls: Promise<void>[] = [];
    for (const profile of needed) {
      if (this.#profileWatchers.has(profile)) continue;
      const dir = this.#profiles?.stateDirOf(profile) ?? null;
      if (!dir) continue;
      const watcher: ProfileWatcher = {
        profile,
        dir,
        eventsPath: `${dir}/events.json`,
        statePath: `${dir}/state.json`,
        startedAt: this.#now(),
        initialized: false,
        eventsFileKey: "",
        bootId: "",
        lastSeq: 0,
        state: { fileKey: "", myMid: "", chats: new Map() },
        polling: null,
        timer: setInterval(() => {
          void this.#pollProfile(watcher);
        }, this.#profilePollMs),
      };
      this.#profileWatchers.set(profile, watcher);
      initPolls.push(this.#pollProfile(watcher));
    }
    if (initPolls.length > 0) await Promise.all(initPolls);
  }

  #pollProfile(watcher: ProfileWatcher): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (watcher.polling) return watcher.polling;
    watcher.polling = this.#readProfileEvents(watcher)
      .catch(() => {})
      .finally(() => {
        watcher.polling = null;
      });
    return watcher.polling;
  }

  async #refreshProfileState(watcher: ProfileWatcher): Promise<void> {
    const info = await Deno.stat(watcher.statePath).catch(() => null);
    if (!info) return;
    const key = `${info.dev}:${info.ino}:${info.size}:${info.mtime?.getTime()}`;
    if (key === watcher.state.fileKey) return;
    const text = await Deno.readTextFile(watcher.statePath).catch(() => "");
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = asObject(JSON.parse(text));
    } catch {
      return;
    }
    if (!parsed) return;
    const me = asObject(parsed.me);
    const myMid = typeof me?.mid === "string" ? me.mid : "";
    const chats = new Map<string, ProfileChatInfo>();
    if (Array.isArray(parsed.chats)) {
      for (const row of parsed.chats) {
        const obj = asObject(row);
        if (!obj || typeof obj.mid !== "string" || !obj.mid) continue;
        chats.set(obj.mid, {
          name: typeof obj.name === "string" ? obj.name : "",
          hidden: obj.hidden === true,
          muted: obj.muted === true,
        });
      }
    }
    watcher.state = { fileKey: key, myMid, chats };
  }

  async #readProfileEvents(watcher: ProfileWatcher): Promise<void> {
    if (this.#closed) return;
    const info = await Deno.stat(watcher.eventsPath).catch(() => null);
    if (!info) {
      // Mark initialized so the first event written later is treated as new.
      watcher.initialized = true;
      return;
    }
    const key = `${info.dev}:${info.ino}:${info.size}:${info.mtime?.getTime()}`;
    if (key === watcher.eventsFileKey) return;

    const text = await Deno.readTextFile(watcher.eventsPath).catch(() => "");
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = asObject(JSON.parse(text));
    } catch {
      return;
    }
    if (!parsed || !Array.isArray(parsed.events)) return;
    watcher.eventsFileKey = key;

    const bootId = typeof parsed.bootId === "string" ? parsed.bootId : "";
    const rows = parsed.events
      .map((item) => asObject(item))
      .filter((item): item is Record<string, unknown> =>
        item !== null && typeof item.seq === "number" &&
        Number.isFinite(item.seq)
      );
    const maxSeq = rows.reduce(
      (max, item) => Math.max(max, item.seq as number),
      0,
    );

    if (!watcher.initialized) {
      // Tail-only on initial attach: never replay historical messages.
      watcher.initialized = true;
      watcher.bootId = bootId;
      watcher.lastSeq = maxSeq;
      return;
    }

    const now = this.#now();
    let fresh: Record<string, unknown>[];
    if (bootId && bootId === watcher.bootId) {
      fresh = rows.filter((item) => (item.seq as number) > watcher.lastSeq);
    } else {
      // Child daemon booted or first events.json appeared after attach.
      const cutoff = Math.max(
        watcher.startedAt,
        now - RESTART_RECENT_WINDOW_MS,
      );
      fresh = rows.filter((item) => {
        const at = typeof item.at === "number" && Number.isFinite(item.at)
          ? item.at
          : now;
        return at >= cutoff;
      });
    }
    watcher.bootId = bootId;
    watcher.lastSeq = maxSeq;

    const messageEvents = fresh.filter((item) =>
      item.kind === "message" && asObject(item.message) !== null
    );
    if (messageEvents.length === 0) return;

    await this.#refreshProfileState(watcher);
    if (this.#closed) return;

    for (const item of messageEvents) {
      const msg = asObject(item.message);
      if (!msg) continue;
      const msgId = typeof msg.id === "string" ? msg.id : "";
      const chat = typeof msg.chat === "string"
        ? msg.chat
        : typeof item.chat === "string"
        ? item.chat
        : "";
      const from = typeof msg.from === "string" ? msg.from : "";
      if (!msgId || !chat || !from) continue;
      if (msg.unsent === true) continue;
      if (watcher.state.myMid && from === watcher.state.myMid) continue;
      const chatInfo = watcher.state.chats.get(chat);
      if (chatInfo?.hidden || chatInfo?.muted) continue;

      const fromName = typeof msg.fromName === "string" ? msg.fromName : "";
      const title = chatInfo?.name || fromName || chat;
      const textBody = typeof msg.text === "string" ? msg.text : "";
      const contentType = typeof msg.contentType === "string"
        ? msg.contentType
        : "NONE";
      const body = buildMessageBody(chat, fromName, textBody, contentType);
      const at = typeof item.at === "number" && Number.isFinite(item.at)
        ? item.at
        : now;
      // Enqueue without blocking the watcher poll loop on outbound push I/O.
      void this.dispatchNotice(watcher.profile, {
        id: `${watcher.profile}.${item.seq}`,
        kind: "notice",
        chat,
        msg: msgId,
        title,
        body,
        at,
      });
    }
  }
}
