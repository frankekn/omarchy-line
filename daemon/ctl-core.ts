/**
 * Shared agent-facing control helpers for both `enil-ctl.ts` (CLI) and
 * `enil-mcp.ts` (stdio MCP server).
 *
 * Read-heavy queries (chat list, state, events, drafts, recalled) read local
 * files or query the daemon without side effects; history actions always pass
 * `markRead: false` so agents never steal read receipts from desktop/mobile LINE.
 */
import { TextLineStream } from "@std/streams/text-line-stream";
import {
  DEFAULT_PROFILE,
  parseProfileName,
  profileStateDir,
} from "./profiles.ts";

const CHAT_MID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** Timeout for slow media transfer commands (sendFile, download, albumPhoto). */
export const MEDIA_COMMAND_TIMEOUT_MS = 180_000;

export interface ControlPolicy {
  /** When set, every request is locked to this single profile. */
  lockedProfile: string | null;
  /** When true, all mutating operations fail closed. */
  readOnly: boolean;
  /** When true, outbound LINE sends are refused while draft suggestions stay allowed. */
  draftOnly: boolean;
  /** When non-null, outbound sends and drafts are restricted to these chat mids. */
  allowChats: readonly string[] | null;
  /** Per-minute cap for outbound sends; 0 disables client-side throttling. */
  rateLimitPerMin: number;
}

export interface ChatListOptions {
  unreadOnly?: boolean;
  hidden?: boolean;
  query?: string;
  /** Maximum rows to return; 0 means unlimited. Defaults to 50. */
  limit?: number;
}

export interface ChatSummaryRow {
  mid: string;
  name?: string;
  kind?: string;
  unread?: number;
  lastText?: string;
  lastFrom?: string;
  lastTime?: number;
  pinned?: boolean;
  muted?: boolean;
  hidden?: boolean;
  category?: string;
  official?: boolean;
}

export type WatchFrame =
  | { event: Record<string, unknown>; boot?: string; streamId?: string }
  | { chat: Record<string, unknown>; chatsRevision?: number; boot?: string };

export interface WatchOptions {
  sinceSeq?: number;
  limit?: number;
  chat?: string;
  kinds?: string[];
  includeChats?: boolean;
}

export function baseStateDir(
  env: { get(key: string): string | undefined } = Deno.env,
): string {
  const home = env.get("HOME") ?? "";
  return `${env.get("XDG_STATE_HOME") || `${home}/.local/state`}/enil`;
}

function parseBoolEnv(raw: string | undefined, envName: string): boolean {
  if (raw === undefined || raw.trim() === "") return false;
  const norm = raw.trim().toLowerCase();
  if (norm === "1" || norm === "true" || norm === "yes") return true;
  if (norm === "0" || norm === "false" || norm === "no") return false;
  throw new Error(
    `Invalid boolean value for ${envName}: "${raw}" (use 1/0 or true/false)`,
  );
}

function parseAllowChats(raw: string | undefined): string[] | null {
  if (raw === undefined || raw.trim() === "") return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const mid = part.trim();
    if (!mid) continue;
    if (!CHAT_MID_RE.test(mid)) {
      throw new Error(`Invalid chat mid in ENIL_ALLOW_CHATS: "${mid}"`);
    }
    if (!seen.has(mid)) {
      seen.add(mid);
      out.push(mid);
    }
  }
  return out.length > 0 ? out : null;
}

function parseRateLimit(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid ENIL_AGENT_RATE_LIMIT: "${raw}"`);
  }
  return n;
}

export function policyFromEnv(
  env: { get(key: string): string | undefined } = Deno.env,
): ControlPolicy {
  const rawLock = env.get("ENIL_LOCK_PROFILE");
  const lockedProfile = rawLock !== undefined && rawLock !== ""
    ? parseProfileName(rawLock)
    : null;
  const readOnly = parseBoolEnv(env.get("ENIL_READONLY"), "ENIL_READONLY");
  const draftOnly = parseBoolEnv(
    env.get("ENIL_AGENT_DRAFT_ONLY"),
    "ENIL_AGENT_DRAFT_ONLY",
  );
  const allowChats = parseAllowChats(env.get("ENIL_ALLOW_CHATS"));
  const rateLimitPerMin = parseRateLimit(env.get("ENIL_AGENT_RATE_LIMIT"));
  return {
    lockedProfile,
    readOnly,
    draftOnly,
    allowChats,
    rateLimitPerMin,
  };
}

export function resolveProfile(
  requested: string | undefined,
  policy: ControlPolicy,
  envProfile?: string,
): string {
  const target = requested !== undefined && requested !== ""
    ? parseProfileName(requested)
    : policy.lockedProfile ?? parseProfileName(envProfile);
  if (policy.lockedProfile && target !== policy.lockedProfile) {
    throw new Error(
      `Profile access locked to "${policy.lockedProfile}" (refused "${target}")`,
    );
  }
  return target;
}

export function assertWritable(policy: ControlPolicy, action: string): void {
  if (policy.readOnly) {
    throw new Error(`ENIL_READONLY is enabled (refused "${action}")`);
  }
}

export function assertChatAllowed(
  policy: ControlPolicy,
  chat: string,
  action: string,
): void {
  if (!policy.allowChats) return;
  if (!chat || !policy.allowChats.includes(chat)) {
    throw new Error(
      `Chat "${chat}" is not in ENIL_ALLOW_CHATS (refused "${action}")`,
    );
  }
}

export function assertCanDraft(
  policy: ControlPolicy,
  action: string,
  chat: string,
): void {
  assertWritable(policy, action);
  assertChatAllowed(policy, chat, action);
}

export function assertCanSend(
  policy: ControlPolicy,
  action: string,
  chat?: string,
): void {
  assertWritable(policy, action);
  if (policy.draftOnly) {
    throw new Error(
      `ENIL_AGENT_DRAFT_ONLY is enabled (refused "${action}"; use suggest_draft/drafts suggest instead)`,
    );
  }
  if (chat !== undefined) {
    assertChatAllowed(policy, chat, action);
  }
}

/**
 * Narrow a `categories` socket reply to `ENIL_ALLOW_CHATS`: category names
 * stay (they are not chats), member chat ids outside the allowlist are dropped.
 */
export function filterCategoriesReply(
  policy: ControlPolicy,
  res: Record<string, unknown>,
): Record<string, unknown> {
  const allow = policy.allowChats;
  const data = res.data as { categories?: unknown } | undefined;
  if (!allow || !res.ok || !data || !Array.isArray(data.categories)) {
    return res;
  }
  const categories = (data.categories as { name?: unknown; chats?: unknown }[])
    .map((c) => ({
      ...c,
      chats: Array.isArray(c.chats)
        ? c.chats.filter((m) => typeof m === "string" && allow.includes(m))
        : [],
    }));
  return { ...res, data: { ...data, categories } };
}

/**
 * Narrow a `profilesList` socket reply to `ENIL_LOCK_PROFILE` when locked.
 */
export function filterProfilesReply(
  policy: ControlPolicy,
  res: Record<string, unknown>,
): Record<string, unknown> {
  if (
    !policy.lockedProfile || !res.ok || !res.data ||
    typeof res.data !== "object"
  ) {
    return res;
  }
  const data = res.data as { profiles?: unknown };
  if (!Array.isArray(data.profiles)) return res;
  const profiles = data.profiles.filter(
    (p) =>
      Boolean(p) && typeof p === "object" &&
      (p as { name?: unknown }).name === policy.lockedProfile,
  );
  return { ...res, data: { ...data, profiles } };
}

/** Write every byte of `bytes` across partial short writes. */
export async function writeAll(
  writer: { write(p: Uint8Array): Promise<number> },
  bytes: Uint8Array,
): Promise<void> {
  let off = 0;
  while (off < bytes.length) {
    off += await writer.write(bytes.subarray(off));
  }
}

export function assertCanUseRaw(policy: ControlPolicy): void {
  assertCanSend(policy, "raw");
  if (policy.lockedProfile) {
    throw new Error(
      `raw command is disabled while ENIL_LOCK_PROFILE="${policy.lockedProfile}"`,
    );
  }
  if (policy.allowChats) {
    throw new Error(
      "raw command is disabled while ENIL_ALLOW_CHATS is set",
    );
  }
  if (policy.rateLimitPerMin > 0) {
    throw new Error(
      "raw command is disabled while ENIL_AGENT_RATE_LIMIT is enabled",
    );
  }
}

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_LOCK_STALE_MS = 5_000;
const RATE_LIMIT_LOCK_WAIT_MS = 1_500;
const SLEEP_I32 = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_I32, 0, 0, Math.max(1, ms));
}

function readRateLimitTimestamps(
  statePath: string,
  cutoff: number,
): number[] {
  let text: string;
  try {
    text = Deno.readTextFileSync(statePath);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return [];
    throw new Error(
      `ENIL_AGENT_RATE_LIMIT state unreadable at "${statePath}" (fail-closed): ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(
      `ENIL_AGENT_RATE_LIMIT state corrupt at "${statePath}" (fail-closed): ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
  }
  let list: unknown[];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (
    raw && typeof raw === "object" && !Array.isArray(raw) &&
    Array.isArray((raw as { timestamps?: unknown }).timestamps)
  ) {
    list = (raw as { timestamps: unknown[] }).timestamps;
  } else {
    throw new Error(
      `ENIL_AGENT_RATE_LIMIT state has invalid schema at "${statePath}" (fail-closed)`,
    );
  }
  const active: number[] = [];
  for (const item of list) {
    if (typeof item !== "number" || !Number.isFinite(item)) {
      throw new Error(
        `ENIL_AGENT_RATE_LIMIT state has invalid timestamp at "${statePath}" (fail-closed)`,
      );
    }
    if (item > cutoff) active.push(item);
  }
  return active;
}

function writeRateLimitTimestamps(
  statePath: string,
  timestamps: number[],
): void {
  const slash = statePath.lastIndexOf("/");
  if (slash > 0) {
    Deno.mkdirSync(statePath.slice(0, slash), {
      recursive: true,
      mode: 0o700,
    });
  }
  const tmp = `${statePath}.tmp.${crypto.randomUUID()}`;
  try {
    Deno.writeTextFileSync(tmp, JSON.stringify({ timestamps }), {
      mode: 0o600,
    });
    try {
      Deno.chmodSync(tmp, 0o600);
    } catch { /* best-effort */ }
    Deno.renameSync(tmp, statePath);
  } catch (e) {
    try {
      Deno.removeSync(tmp);
    } catch { /* ignore */ }
    throw e;
  }
}

function acquireRateLimitLock(lockPath: string): void {
  const slash = lockPath.lastIndexOf("/");
  if (slash > 0) {
    Deno.mkdirSync(lockPath.slice(0, slash), {
      recursive: true,
      mode: 0o700,
    });
  }
  const deadline = Date.now() + RATE_LIMIT_LOCK_WAIT_MS;
  for (;;) {
    try {
      const f = Deno.openSync(lockPath, {
        write: true,
        createNew: true,
        mode: 0o600,
      });
      f.close();
      return;
    } catch (e) {
      if (!(e instanceof Deno.errors.AlreadyExists)) throw e;
      try {
        const st = Deno.statSync(lockPath);
        const mtime = st.mtime?.getTime() ?? 0;
        if (mtime > 0 && Date.now() - mtime > RATE_LIMIT_LOCK_STALE_MS) {
          Deno.removeSync(lockPath);
          continue;
        }
      } catch { /* lock released concurrently */ }
      if (Date.now() >= deadline) {
        throw new Error(
          `ENIL_AGENT_RATE_LIMIT lock busy at "${lockPath}" (fail-closed)`,
        );
      }
      sleepSync(10);
    }
  }
}

export function rateLimitStatePath(baseDir: string, profile: string): string {
  return `${profileStateDir(baseDir, profile)}/agent-rate-limit.json`;
}

export type QuotaOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; error: unknown };

export interface SendRateLimiter {
  consume(action: string): void;
  withQuota<T>(
    action: string,
    fn: () => Promise<T>,
    shouldRefund: (outcome: QuotaOutcome<T>) => boolean,
  ): Promise<T>;
}

export function shouldRefundSendQuota(
  outcome: QuotaOutcome<unknown>,
): boolean {
  if (outcome.ok) {
    return typeof outcome.value === "object" &&
      outcome.value !== null &&
      !Array.isArray(outcome.value) &&
      (outcome.value as { ok?: unknown }).ok === false;
  }
  return outcome.error instanceof Deno.errors.NotFound ||
    outcome.error instanceof Deno.errors.ConnectionRefused;
}

export function createSendRateLimiter(
  limitPerMin: number,
  now: () => number = () => Date.now(),
  opts: { statePath?: string } = {},
): SendRateLimiter {
  const cap = Number.isInteger(limitPerMin) && limitPerMin > 0
    ? limitPerMin
    : 0;
  const timestamps: number[] = [];
  const statePath = opts.statePath;

  const reserve = (action: string): number | null => {
    if (cap === 0) return null;
    const current = now();
    const cutoff = current - RATE_LIMIT_WINDOW_MS;
    if (!statePath) {
      while (timestamps.length > 0 && timestamps[0] <= cutoff) {
        timestamps.shift();
      }
      if (timestamps.length >= cap) {
        throw new Error(
          `ENIL_AGENT_RATE_LIMIT (${cap}/min) exceeded (refused "${action}")`,
        );
      }
      timestamps.push(current);
      return current;
    }
    const lockPath = `${statePath}.lock`;
    acquireRateLimitLock(lockPath);
    try {
      const active = readRateLimitTimestamps(statePath, cutoff);
      if (active.length >= cap) {
        throw new Error(
          `ENIL_AGENT_RATE_LIMIT (${cap}/min) exceeded (refused "${action}")`,
        );
      }
      active.push(current);
      writeRateLimitTimestamps(statePath, active);
      return current;
    } finally {
      try {
        Deno.removeSync(lockPath);
      } catch { /* best-effort */ }
    }
  };

  const refund = (ts: number): void => {
    if (cap === 0) return;
    try {
      const cutoff = now() - RATE_LIMIT_WINDOW_MS;
      if (!statePath) {
        const idx = timestamps.lastIndexOf(ts);
        if (idx !== -1) timestamps.splice(idx, 1);
        return;
      }
      const lockPath = `${statePath}.lock`;
      acquireRateLimitLock(lockPath);
      try {
        const active = readRateLimitTimestamps(statePath, cutoff);
        const idx = active.lastIndexOf(ts);
        if (idx !== -1) {
          active.splice(idx, 1);
          writeRateLimitTimestamps(statePath, active);
        }
      } finally {
        try {
          Deno.removeSync(lockPath);
        } catch { /* best-effort */ }
      }
    } catch { /* best-effort; fail-closed, never mask fn outcome */ }
  };

  return {
    consume(action: string): void {
      reserve(action);
    },
    async withQuota<T>(
      action: string,
      fn: () => Promise<T>,
      shouldRefund: (outcome: QuotaOutcome<T>) => boolean,
    ): Promise<T> {
      const reserved = reserve(action);
      let outcome: QuotaOutcome<T>;
      try {
        outcome = { ok: true, value: await fn() };
      } catch (error) {
        outcome = { ok: false, error };
      }
      if (reserved !== null && shouldRefund(outcome)) {
        refund(reserved);
      }
      if (outcome.ok) return outcome.value;
      throw outcome.error;
    },
  };
}

export function isMentioningMe(
  event: Record<string, unknown>,
  myMid: string,
): boolean {
  if (event.kind !== "message") return false;
  const msg = event.message;
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return false;
  const mentions = (msg as { mentions?: unknown }).mentions;
  if (!Array.isArray(mentions)) return false;
  for (const m of mentions) {
    if (!m || typeof m !== "object" || Array.isArray(m)) continue;
    const item = m as { all?: unknown; mid?: unknown };
    if (item.all === true) return true;
    if (myMid && item.mid === myMid) return true;
  }
  return false;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function validateLocalWebhookUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid webhook URL: "${raw}"`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(
      `Webhook URL must use http: or https: (got "${url.protocol}")`,
    );
  }
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new Error(
      `Webhook host must be loopback (127.0.0.1, localhost, or [::1]); got "${url.hostname}"`,
    );
  }
  return url;
}

export async function sendSocketCommand(
  sockPath: string,
  payload: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  const conn = await Deno.connect({ transport: "unix", path: sockPath });
  const id = `ctl-${crypto.randomUUID()}`;
  const req = JSON.stringify({ id, ...payload }) + "\n";
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      conn.close();
    } catch { /* closed */ }
  }, timeoutMs);
  let reason = "The daemon closed the socket before replying.";
  let cause: unknown;
  try {
    const bytes = new TextEncoder().encode(req);
    await writeAll(conn, bytes);
    const lines = conn.readable
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new TextLineStream());
    for await (const line of lines) {
      if (!line.trim()) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed.id === id) return parsed;
    }
  } catch (e) {
    cause = e;
    const message = e instanceof Error ? e.message : String(e);
    if (!timedOut) reason = `${message.replace(/\.$/, "")}.`;
  } finally {
    clearTimeout(timer);
    try {
      conn.close();
    } catch { /* already closed */ }
  }
  if (timedOut) reason = `No reply from the daemon in ${timeoutMs / 1000}s.`;
  throw new Error(
    `${reason} The command may still take effect, so check the result ` +
      "before repeating it.",
    { cause },
  );
}

export async function subscribeSocketEvents(
  sockPath: string,
  opts: WatchOptions,
  onFrame: (frame: WatchFrame) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  const conn = await Deno.connect({ transport: "unix", path: sockPath });
  const onAbort = () => {
    try {
      conn.close();
    } catch { /* closed */ }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const id = `sub-${crypto.randomUUID()}`;
    const payload: Record<string, unknown> = {
      id,
      cmd: "subscribe",
      sinceSeq: opts.sinceSeq ?? 0,
      limit: opts.limit ?? 200,
    };
    if (opts.chat) payload.chat = opts.chat;
    if (opts.kinds?.length) payload.kinds = opts.kinds;
    if (opts.includeChats) payload.includeChats = true;

    const bytes = new TextEncoder().encode(JSON.stringify(payload) + "\n");
    await writeAll(conn, bytes);

    let lastSeq = opts.sinceSeq ?? 0;
    const lines = conn.readable
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new TextLineStream());
    for await (const line of lines) {
      if (signal?.aborted) break;
      if (!line.trim()) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed.id === id) {
        if (parsed.ok !== true) {
          throw new Error(String(parsed.error ?? "subscribe failed"));
        }
        const data = parsed.data && typeof parsed.data === "object"
          ? parsed.data as Record<string, unknown>
          : {};
        const boot = typeof data.bootId === "string" ? data.bootId : undefined;
        const streamId = typeof data.streamId === "string"
          ? data.streamId
          : undefined;
        const events = Array.isArray(data.events) ? data.events : [];
        for (const item of events) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            continue;
          }
          const ev = item as Record<string, unknown>;
          const seq = Number(ev.seq ?? 0);
          if (Number.isSafeInteger(seq) && seq > lastSeq) lastSeq = seq;
          await onFrame({ event: ev, boot, streamId });
        }
        continue;
      }
      if (parsed.event && typeof parsed.event === "object") {
        const ev = parsed.event as Record<string, unknown>;
        const seq = Number(ev.seq ?? 0);
        if (Number.isSafeInteger(seq) && seq > 0) {
          if (seq <= lastSeq) continue;
          lastSeq = seq;
        }
        const boot = typeof parsed.boot === "string" ? parsed.boot : undefined;
        const streamId = typeof parsed.streamId === "string"
          ? parsed.streamId
          : undefined;
        await onFrame({ event: ev, boot, streamId });
        continue;
      }
      if (opts.includeChats && parsed.chat && typeof parsed.chat === "object") {
        const chatsRevision = typeof parsed.chatsRevision === "number"
          ? parsed.chatsRevision
          : undefined;
        const boot = typeof parsed.boot === "string" ? parsed.boot : undefined;
        await onFrame({
          chat: parsed.chat as Record<string, unknown>,
          chatsRevision,
          boot,
        });
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      conn.close();
    } catch { /* closed */ }
  }
}

export function defaultSockPath(baseDir: string): string {
  return `${profileStateDir(baseDir, DEFAULT_PROFILE)}/sock`;
}

export function profilePaths(baseDir: string, profile: string): {
  dir: string;
  sock: string;
  statePath: string;
  eventsPath: string;
} {
  const dir = profileStateDir(baseDir, profile);
  return {
    dir,
    sock: `${dir}/sock`,
    statePath: `${dir}/state.json`,
    eventsPath: `${dir}/events.json`,
  };
}

export async function listChatsLocal(
  baseDir: string,
  profile: string,
  opts: ChatListOptions = {},
): Promise<{
  profile: string;
  total: number;
  returned: number;
  chats: ChatSummaryRow[];
}> {
  const { statePath } = profilePaths(baseDir, profile);
  const raw = JSON.parse(await Deno.readTextFile(statePath)) as {
    chats?: unknown[];
  };
  const all = Array.isArray(raw.chats) ? raw.chats as ChatSummaryRow[] : [];
  const q = (opts.query ?? "").trim().toLowerCase();
  let filtered = all.filter((row) =>
    Boolean(row.hidden) === (opts.hidden === true)
  );
  if (opts.unreadOnly) {
    filtered = filtered.filter((row) => Number(row.unread ?? 0) > 0);
  }
  if (q) {
    filtered = filtered.filter((row) =>
      String(row.name ?? "").toLowerCase().includes(q) ||
      String(row.lastText ?? "").toLowerCase().includes(q) ||
      String(row.lastFrom ?? "").toLowerCase().includes(q) ||
      String(row.mid ?? "").toLowerCase().includes(q)
    );
  }
  const limit = opts.limit === undefined ? 50 : opts.limit;
  const chats = limit > 0 ? filtered.slice(0, limit) : filtered;
  return {
    profile,
    total: filtered.length,
    returned: chats.length,
    chats,
  };
}
