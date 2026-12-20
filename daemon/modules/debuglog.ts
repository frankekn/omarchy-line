/**
 * Structured, privacy-redacted local debug logging with bounded ring buffer
 * and size-rotated JSONL persistence under `<stateDir>/logs/`.
 *
 * Strictly local-only: never performs outbound network requests, never stores
 * user message contents, mids, tokens, QR/PIN secrets, or local file paths,
 * and falls back gracefully if disk writes fail.
 *
 * Dependency direction: imports only ./text.ts and type-only ./config.ts.
 */
import type { LogLevel } from "./config.ts";
import { redactMids } from "./text.ts";

export type { LogLevel };
export type LogSource = "daemon" | "web";
export type LogPrimitive = string | number | boolean | null;
export type LogData = Record<string, LogPrimitive>;

export interface LogRecord {
  seq: number;
  ts: number;
  iso: string;
  level: LogLevel;
  source: LogSource;
  scope: string;
  msg: string;
  data?: LogData;
}

export interface LogConfigSnapshot {
  level: LogLevel;
  baseLevel: LogLevel;
  debugUntil: number | null;
  maxBytes: number;
  maxFiles: number;
  headSeq: number;
  droppedWebEvents: number;
}

export interface LogQueryOptions {
  level?: LogLevel;
  source?: LogSource | "all";
  scope?: string;
  query?: string;
  sinceSeq?: number;
  sinceTs?: number;
  limit?: number;
}

export interface LogQueryResult {
  config: LogConfigSnapshot;
  headSeq: number;
  truncated: boolean;
  entries: LogRecord[];
}

export interface WebLogInput {
  ts?: unknown;
  level?: unknown;
  scope?: unknown;
  msg?: unknown;
  data?: unknown;
}

export interface LogIngestResult {
  accepted: number;
  dropped: number;
  level: LogLevel;
  baseLevel: LogLevel;
  debugUntil: number | null;
}

export interface DebugLoggerOptions {
  dir: string;
  baseLevel?: LogLevel;
  maxBytes?: number;
  maxFiles?: number;
  ringSize?: number;
  flushIntervalMs?: number;
  maxQueue?: number;
  webRateLimit?: number;
  webRateWindowMs?: number;
  now?: () => number;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_FILES = 3;
const DEFAULT_RING_SIZE = 500;
const DEFAULT_FLUSH_MS = 100;
const DEFAULT_MAX_QUEUE = 2000;
const DEFAULT_WEB_RATE_LIMIT = 120;
const DEFAULT_WEB_RATE_WINDOW_MS = 60_000;
const MAX_WEB_BATCH = 30;
export const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_MSG_CHARS = 300;
const MAX_DATA_KEYS = 12;
const MAX_DATA_STRING_CHARS = 160;
const ACTIVE_FILE = "debug.jsonl";

const EXTRA_MID_RE = /[ucr][0-9a-f]{32}/gi;
const LINE_URL_RE = /\bline:\/\/[^\s"'<>]+/gi;
const DQ_FILE_URL_RE =
  /(^|[\s(\[=:,])"file:\/\/(?:\\[\s\S]|\\$|[^"\\\r\n])+(?:"|$)/gi;
const SQ_FILE_URL_RE =
  /(^|[\s(\[=:,])'file:\/\/(?:\\[\s\S]|\\$|[^'\\\r\n])+(?:'|$)/gi;
const FILE_URL_RE = /\bfile:\/\/[^\s"'<>]+/gi;
const URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi;
const QUERY_SECRET_RE =
  /([?&](?:key|token|auth|access_token|refresh_token|ticket|pin|code|secret|sig)=)[^&\s"'#]+/gi;
const BEARER_RE =
  /\b(authorization\s*[:=]\s*(?:(?:bearer|basic|digest|token)\s+)?|bearer\s+|basic\s+)(?:"(?:\\[\s\S]|\\$|[^"\\])*(?:"|$)|'(?:\\[\s\S]|\\$|[^'\\])*(?:'|$)|[^\s"',;]+)/gi;
const COOKIE_VAL_RE = /\b(enil_(?:web|push)=)[^\s;"']+/gi;
const TOKEN_FIELD_SECRET_RE =
  /(^|[^A-Za-z0-9_-])(["']?(?:x-line-access|authorization|enil_web_key|enil_push_key|enil_remote_key|enil_web|enil_push|web_token|session|session_id|sessionId|session_token|sessionToken|token|access_token|refresh_token|auth_token|id_token|authToken|refreshToken|accessToken|idToken|certificate|privateKey|private_key|publicKey|public_key|sharedKey|shared_key|webKey|web_key|apiKey|api_key|pin|pinCode|pin_code|qr|qrCode|qr_code|password|passwd|secret|url|href)["']?\s*[:=]\s*)(?:"(?:\\[\s\S]|\\$|[^"\\])*(?:"|$)|'(?:\\[\s\S]|\\$|[^'\\])*(?:'|$)|(?:(?:bearer|basic|digest|token)\s+)?(?:"(?:\\[\s\S]|\\$|[^"\\])*(?:"|$)|'(?:\\[\s\S]|\\$|[^'\\])*(?:'|$)|(?:(?![,;]\s*["']?[A-Za-z0-9_.-]+\s*[:=])[^\s"'\r\n])+))/gi;
const FREE_TEXT_FIELD_SECRET_RE =
  /(^|[^A-Za-z0-9_-])(["']?(?:cookie|set-cookie|text|content|message|body|displayName|display_name|userName|user_name|fileName|file_name|filePath|file_path|path)["']?\s*[:=]\s*)(?:"(?:\\[\s\S]|\\$|[^"\\])*(?:"|$)|'(?:\\[\s\S]|\\$|[^'\\])*(?:'|$)|[^\r\n]+)/gi;
const DQ_TILDE_PATH_RE =
  /(^|[\s(\[=:,])"~(?:[A-Za-z0-9._-]+)?\/(?:\\[\s\S]|\\$|[^"\\\r\n])+(?:"|$)/g;
const SQ_TILDE_PATH_RE =
  /(^|[\s(\[=:,])'~(?:[A-Za-z0-9._-]+)?\/(?:\\[\s\S]|\\$|[^'\\\r\n])+(?:'|$)/g;
const DQ_POSIX_PATH_RE =
  /(^|[\s(\[=:,])"\/(?!api(?:\/|$)|p\/[a-z0-9_-]+\/api(?:\/|$)|S\d+\b|P\d+\b|EXT\/)(?:\\[\s\S]|[^"\\\r\n/])+\/(?:\\[\s\S]|\\$|[^"\\\r\n])+(?:"|$)/g;
const SQ_POSIX_PATH_RE =
  /(^|[\s(\[=:,])'\/(?!api(?:\/|$)|p\/[a-z0-9_-]+\/api(?:\/|$)|S\d+\b|P\d+\b|EXT\/)(?:\\[\s\S]|[^'\\\r\n/])+\/(?:\\[\s\S]|\\$|[^'\\\r\n])+(?:'|$)/g;
const DQ_WIN_PATH_RE =
  /(^|[\s(\[=:,])"[A-Za-z]:(?:\\\\|\\)(?:\\\\|\\"|[^"\r\n])*(?:"|$)/g;
const SQ_WIN_PATH_RE =
  /(^|[\s(\[=:,])'[A-Za-z]:(?:\\\\|\\)(?:\\\\|\\'|[^'\r\n])*(?:'|$)/g;
const TILDE_PATH_RE = /(^|[\s(\[=:,])~(?:[A-Za-z0-9._-]+)?\/[^\s"`,;)}\]]+/g;
const POSIX_ROOT_PATH_RE =
  /(^|[\s(\[=:,])\/(?:home|Users|tmp|var|etc|mnt|srv|opt|root|data|media|Volumes|storage|run)(?:\/[^\s"`,;)}\]]*)+/g;
const POSIX_FILE_PATH_RE =
  /(^|[\s(\[=:,])\/(?!api(?:\/|$)|p\/[a-z0-9_-]+\/api(?:\/|$)|EXT\/)(?:[A-Za-z0-9._'-]+\/)+[A-Za-z0-9._'-]+\.[A-Za-z0-9]{1,8}(?=[\s"`,;)}\]]|$)/g;
const WIN_PATH_RE = /[A-Za-z]:\\[^\s"`,;)}\]]+/g;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_.:-]{1,40}$/;

const ALLOWED_DATA_KEYS = new Set([
  "profile",
  "logLevel",
  "reason",
  "terminal",
  "kind",
  "heif",
  "original",
  "sizeBytes",
  "hasPreview",
  "durationMs",
  "mime",
  "hasPreviewError",
  "cmd",
  "background",
  "elapsedMs",
  "status",
  "errorClass",
  "code",
  "hits",
  "miss",
  "failed",
  "noId",
  "width",
  "rss",
  "heapUsed",
  "external",
  "reconnect",
  "quiet",
  "wasReady",
  "compressed",
  "lineno",
  "colno",
  "attempt",
  "latencyMs",
  "count",
  "accepted",
  "dropped",
  "level",
  "source",
]);

export function parseLogTtlMs(
  raw: unknown,
): { ok: true; ttlMs?: number } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (
    typeof raw !== "number" ||
    !Number.isSafeInteger(raw) ||
    raw <= 0 ||
    raw > MAX_TTL_MS
  ) {
    return {
      ok: false,
      error: `ttlMs must be an integer between 1 and ${MAX_TTL_MS}`,
    };
  }
  return { ok: true, ttlMs: raw };
}

export function errorSummary(
  error: unknown,
): { errorClass: string; code?: string } {
  const rawName = error instanceof Error ? error.name : "";
  const cleanName = rawName.trim().replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40);
  const errorClass = cleanName || "Error";
  let rawCode: unknown;
  if (error && typeof error === "object") {
    const obj = error as Record<string, unknown>;
    if (typeof obj.code === "string" || typeof obj.code === "number") {
      rawCode = String(obj.code);
    } else if (obj.data && typeof obj.data === "object") {
      const data = obj.data as Record<string, unknown>;
      if (typeof data.code === "string" || typeof data.code === "number") {
        rawCode = String(data.code);
      } else if (
        typeof data.errorCode === "string" ||
        typeof data.errorCode === "number"
      ) {
        rawCode = String(data.errorCode);
      }
    }
  }
  const code = typeof rawCode === "string" && SAFE_ERROR_CODE_RE.test(rawCode)
    ? rawCode
    : undefined;
  return code ? { errorClass, code } : { errorClass };
}

export function normalizeLogLevel(
  raw: unknown,
  fallback: LogLevel = "info",
): LogLevel {
  if (typeof raw !== "string") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "debug" || v === "info" || v === "warn" || v === "error") return v;
  return fallback;
}

export function sanitizeLogText(
  raw: unknown,
  maxChars = MAX_MSG_CHARS,
): string {
  const s = typeof raw === "string" ? raw : String(raw ?? "");
  // deno-lint-ignore no-control-regex
  const collapsed = s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ")
    .trim();
  const redacted = redactMids(collapsed)
    .replace(EXTRA_MID_RE, "<mid>")
    .replace(LINE_URL_RE, "<line-url>")
    .replace(DQ_FILE_URL_RE, '$1"<path>"')
    .replace(SQ_FILE_URL_RE, "$1'<path>'")
    .replace(FILE_URL_RE, "<path>")
    .replace(URL_USERINFO_RE, "$1<redacted>@")
    .replace(DQ_TILDE_PATH_RE, '$1"<path>"')
    .replace(SQ_TILDE_PATH_RE, "$1'<path>'")
    .replace(DQ_POSIX_PATH_RE, '$1"<path>"')
    .replace(SQ_POSIX_PATH_RE, "$1'<path>'")
    .replace(DQ_WIN_PATH_RE, '$1"<path>"')
    .replace(SQ_WIN_PATH_RE, "$1'<path>'")
    .replace(QUERY_SECRET_RE, "$1<redacted>")
    .replace(BEARER_RE, "$1<redacted>")
    .replace(COOKIE_VAL_RE, "$1<redacted>")
    .replace(FREE_TEXT_FIELD_SECRET_RE, "$1$2<redacted>")
    .replace(TOKEN_FIELD_SECRET_RE, "$1$2<redacted>")
    .replace(TILDE_PATH_RE, "$1<path>")
    .replace(POSIX_ROOT_PATH_RE, "$1<path>")
    .replace(POSIX_FILE_PATH_RE, "$1<path>")
    .replace(WIN_PATH_RE, "<path>");
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, Math.max(0, maxChars - 3))}...`;
}

export function sanitizeScope(raw: unknown): string {
  if (typeof raw !== "string") return "general";
  const safe = sanitizeLogText(raw, 120)
    .replace(/^<path>[\s\S]*$/i, "path")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "url")
    .replace(/=.*$/, "=redacted")
    .replace(/[/\\][\s\S]*$/, "-path");
  const cleaned = safe.trim().toLowerCase().replace(/[^a-z0-9_.:-]+/g, "-");
  const trimmed = cleaned.replace(/^-+|-+$/g, "").slice(0, 40);
  return trimmed || "general";
}

export function sanitizeLogData(raw: unknown): LogData | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: LogData = {};
  let count = 0;
  for (const [rawKey, value] of Object.entries(raw)) {
    if (count >= MAX_DATA_KEYS) break;
    if (!ALLOWED_DATA_KEYS.has(rawKey)) continue;
    const key = rawKey;
    if (
      typeof value === "number" && Number.isFinite(value)
    ) {
      out[key] = value;
      count++;
    } else if (typeof value === "boolean" || value === null) {
      out[key] = value;
      count++;
    } else if (typeof value === "string") {
      out[key] = sanitizeLogText(value, MAX_DATA_STRING_CHARS);
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

function formatDataInline(data: LogData | undefined): string {
  if (!data) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(data)) {
    parts.push(`${k}=${String(v)}`);
  }
  return parts.length ? ` (${parts.join(" ")})` : "";
}

function fileNameForIndex(idx: number): string {
  return idx === 0 ? ACTIVE_FILE : `debug.${idx}.jsonl`;
}

function parseJsonlLine(line: string): LogRecord | null {
  if (!line.trim()) return null;
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (
      typeof parsed.seq !== "number" ||
      typeof parsed.ts !== "number" ||
      typeof parsed.msg !== "string"
    ) return null;
    const level = normalizeLogLevel(parsed.level, "info");
    const source: LogSource = parsed.source === "web" ? "web" : "daemon";
    const scope = sanitizeScope(parsed.scope);
    const data = sanitizeLogData(parsed.data);
    return {
      seq: parsed.seq,
      ts: parsed.ts,
      iso: typeof parsed.iso === "string"
        ? parsed.iso
        : new Date(parsed.ts).toISOString(),
      level,
      source,
      scope,
      msg: sanitizeLogText(parsed.msg),
      ...(data ? { data } : {}),
    };
  } catch {
    return null;
  }
}

export class DebugLogger {
  readonly #dir: string;
  readonly #baseLevel: LogLevel;
  readonly #maxBytes: number;
  readonly #maxFiles: number;
  readonly #ringSize: number;
  readonly #flushIntervalMs: number;
  readonly #maxQueue: number;
  readonly #webRateLimit: number;
  readonly #webRateWindowMs: number;
  readonly #now: () => number;
  readonly #stdout: (line: string) => void;
  readonly #stderr: (line: string) => void;

  #overrideLevel: LogLevel | null = null;
  #debugUntil: number | null = null;
  #ring: LogRecord[] = [];
  #queued: LogRecord[] = [];
  #inFlight: LogRecord[] = [];
  #headSeq = 0;
  #flushedSeq = 0;
  #currentBytes = 0;
  #droppedWebEvents = 0;
  #webHits: number[] = [];
  #readyPromise: Promise<void> | null = null;
  #diskReady = false;
  #tailNeedsRepair = false;
  #rotationGen = 0;
  #rotatePromise: Promise<void> | null = null;
  #writing: Promise<void> = Promise.resolve();
  #flushTimer: ReturnType<typeof setTimeout> | null = null;
  #flushScheduled = false;
  #closed = false;

  constructor(opts: DebugLoggerOptions) {
    this.#dir = opts.dir;
    this.#baseLevel = opts.baseLevel ?? "info";
    this.#maxBytes = Math.max(512, opts.maxBytes ?? DEFAULT_MAX_BYTES);
    this.#maxFiles = Math.max(
      1,
      Math.min(10, opts.maxFiles ?? DEFAULT_MAX_FILES),
    );
    this.#ringSize = Math.max(
      10,
      Math.min(2000, opts.ringSize ?? DEFAULT_RING_SIZE),
    );
    this.#flushIntervalMs = Math.max(
      10,
      opts.flushIntervalMs ?? DEFAULT_FLUSH_MS,
    );
    this.#maxQueue = Math.max(64, opts.maxQueue ?? DEFAULT_MAX_QUEUE);
    this.#webRateLimit = Math.max(
      1,
      opts.webRateLimit ?? DEFAULT_WEB_RATE_LIMIT,
    );
    this.#webRateWindowMs = Math.max(
      1_000,
      opts.webRateWindowMs ?? DEFAULT_WEB_RATE_WINDOW_MS,
    );
    this.#now = opts.now ?? Date.now;
    this.#stdout = opts.stdout ?? ((line) => console.log(line));
    this.#stderr = opts.stderr ?? ((line) => console.error(line));
  }

  effectiveLevel(): LogLevel {
    if (this.#debugUntil !== null && this.#now() >= this.#debugUntil) {
      this.#overrideLevel = null;
      this.#debugUntil = null;
    }
    return this.#overrideLevel ?? this.#baseLevel;
  }

  shouldLog(level: LogLevel): boolean {
    return LEVEL_RANK[level] >= LEVEL_RANK[this.effectiveLevel()];
  }

  async ready(): Promise<void> {
    await this.#ensureReady();
  }

  setLevel(level: LogLevel, ttlMs?: number): LogConfigSnapshot {
    const parsedTtl = parseLogTtlMs(ttlMs);
    if (!parsedTtl.ok) throw new RangeError(parsedTtl.error);
    this.#overrideLevel = level;
    this.#debugUntil = parsedTtl.ttlMs !== undefined
      ? this.#now() + parsedTtl.ttlMs
      : null;
    return this.getConfig();
  }

  resetLevel(): LogConfigSnapshot {
    this.#overrideLevel = null;
    this.#debugUntil = null;
    return this.getConfig();
  }

  getConfig(): LogConfigSnapshot {
    const level = this.effectiveLevel();
    return {
      level,
      baseLevel: this.#baseLevel,
      debugUntil: this.#debugUntil,
      maxBytes: this.#maxBytes,
      maxFiles: this.#maxFiles,
      headSeq: this.#headSeq,
      droppedWebEvents: this.#droppedWebEvents,
    };
  }

  emit(level: LogLevel, scope: string, msg: string, data?: unknown): void {
    if (!this.shouldLog(level)) return;
    const rec = this.#record("daemon", level, scope, msg, data);
    const formatted = `[${rec.level}][${rec.scope}] ${rec.msg}${
      formatDataInline(rec.data)
    }`;
    if (level === "warn" || level === "error") this.#stderr(formatted);
    else this.#stdout(formatted);
  }

  /**
   * Record to local debug logs without writing to stdout/stderr again
   * (for call sites that already logged via console.* to journalctl).
   */
  capture(level: LogLevel, scope: string, msg: string, data?: unknown): void {
    if (!this.shouldLog(level)) return;
    this.#record("daemon", level, scope, msg, data);
  }

  ingest(rawEntries: unknown, source: LogSource = "web"): LogIngestResult {
    const current = this.effectiveLevel();
    if (!Array.isArray(rawEntries)) {
      return {
        accepted: 0,
        dropped: 0,
        level: current,
        baseLevel: this.#baseLevel,
        debugUntil: this.#debugUntil,
      };
    }
    const now = this.#now();
    if (source === "web") this.#pruneWebRate(now);
    let accepted = 0;
    let dropped = 0;
    const slice = rawEntries.slice(0, MAX_WEB_BATCH);
    if (rawEntries.length > MAX_WEB_BATCH) {
      dropped += rawEntries.length - MAX_WEB_BATCH;
    }
    for (const item of slice) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        dropped++;
        continue;
      }
      const entry = item as WebLogInput;
      const level = normalizeLogLevel(entry.level, "info");
      if (LEVEL_RANK[level] < LEVEL_RANK[current]) continue;
      if (source === "web" && this.#webHits.length >= this.#webRateLimit) {
        dropped++;
        continue;
      }
      const msg = sanitizeLogText(entry.msg);
      if (!msg) {
        dropped++;
        continue;
      }
      const rawTs = typeof entry.ts === "number" && Number.isFinite(entry.ts)
        ? Math.trunc(entry.ts)
        : now;
      // Bound client-reported timestamps within +-5 minutes of daemon clock.
      const ts = Math.abs(rawTs - now) <= 5 * 60_000 ? rawTs : now;
      const rec = this.#record(source, level, entry.scope, msg, entry.data, ts);
      if (source === "web") this.#webHits.push(now);
      accepted++;
      if (level === "warn" || level === "error") {
        const line = source === "web"
          ? `[web-client][${rec.scope}] ${rec.msg}${formatDataInline(rec.data)}`
          : `[${rec.level}][${rec.scope}] ${rec.msg}${
            formatDataInline(rec.data)
          }`;
        this.#stderr(line);
      }
    }
    if (source === "web") this.#droppedWebEvents += dropped;
    return {
      accepted,
      dropped,
      level: current,
      baseLevel: this.#baseLevel,
      debugUntil: this.#debugUntil,
    };
  }

  async query(opts: LogQueryOptions = {}): Promise<LogQueryResult> {
    await this.#ensureReady();
    const minLevel = normalizeLogLevel(opts.level, "debug");
    const minRank = LEVEL_RANK[minLevel];
    const sourceFilter = opts.source === "daemon" || opts.source === "web"
      ? opts.source
      : "all";
    const scopeFilter = opts.scope ? sanitizeScope(opts.scope) : "";
    const queryFilter = typeof opts.query === "string"
      ? opts.query.trim().toLowerCase()
      : "";
    const sinceSeq = typeof opts.sinceSeq === "number" &&
        Number.isSafeInteger(opts.sinceSeq) &&
        opts.sinceSeq >= 0
      ? opts.sinceSeq
      : 0;
    const sinceTs =
      typeof opts.sinceTs === "number" && Number.isFinite(opts.sinceTs) &&
        opts.sinceTs > 0
        ? opts.sinceTs
        : 0;
    const limit =
      typeof opts.limit === "number" && Number.isInteger(opts.limit) &&
        opts.limit > 0
        ? Math.min(500, opts.limit)
        : 200;

    const matches = (rec: LogRecord): boolean => {
      if (rec.seq <= sinceSeq) return false;
      if (sinceTs > 0 && rec.ts < sinceTs) return false;
      if (LEVEL_RANK[rec.level] < minRank) return false;
      if (sourceFilter !== "all" && rec.source !== sourceFilter) return false;
      if (scopeFilter && rec.scope !== scopeFilter) return false;
      if (queryFilter) {
        const hay = `${rec.scope} ${rec.msg} ${
          rec.data ? JSON.stringify(rec.data) : ""
        }`.toLowerCase();
        if (!hay.includes(queryFilter)) return false;
      }
      return true;
    };

    const ringMinSeq = this.#ring.length > 0
      ? this.#ring[0].seq
      : this.#headSeq + 1;
    const canServeFromRing = sinceSeq > 0 && sinceSeq >= ringMinSeq - 1;

    let snapHeadSeq: number;
    let pool: LogRecord[];
    if (canServeFromRing) {
      snapHeadSeq = this.#headSeq;
      pool = this.#ring.slice();
    } else {
      snapHeadSeq = this.#headSeq;
      const snapInFlight = this.#inFlight.slice();
      const snapQueued = this.#queued.slice();
      const snapRing = this.#ring.slice();
      const map = new Map<number, LogRecord>();
      for (let attempt = 0; attempt < 4; attempt++) {
        if (this.#rotatePromise) await this.#rotatePromise;
        const rotBefore = this.#rotationGen;
        const disk = await this.#readAllDiskRecords(false);
        for (const rec of disk) {
          if (rec.seq <= snapHeadSeq) map.set(rec.seq, rec);
        }
        if (!this.#rotatePromise && this.#rotationGen === rotBefore) break;
      }
      for (const rec of snapInFlight) map.set(rec.seq, rec);
      for (const rec of snapQueued) map.set(rec.seq, rec);
      for (const rec of snapRing) map.set(rec.seq, rec);
      pool = [...map.values()].sort((a, b) => a.seq - b.seq);
    }

    const filtered: LogRecord[] = [];
    for (const rec of pool) {
      if (matches(rec)) filtered.push(rec);
    }
    const truncated = filtered.length > limit;
    const entries = truncated
      ? filtered.slice(filtered.length - limit)
      : filtered;
    return {
      config: { ...this.getConfig(), headSeq: snapHeadSeq },
      headSeq: snapHeadSeq,
      truncated,
      entries,
    };
  }

  async flush(): Promise<void> {
    if (this.#flushTimer !== null) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    if (this.#queued.length > 0) {
      this.#enqueueFlush();
    }
    await this.#writing;
  }

  close(): Promise<void> {
    this.#closed = true;
    if (this.#flushTimer !== null) {
      clearTimeout(this.#flushTimer);
      this.#flushTimer = null;
    }
    if (this.#queued.length > 0) {
      this.#enqueueFlush();
    }
    return this.#writing;
  }

  #pruneWebRate(now: number): void {
    const cutoff = now - this.#webRateWindowMs;
    while (this.#webHits.length > 0 && this.#webHits[0] < cutoff) {
      this.#webHits.shift();
    }
  }

  #record(
    source: LogSource,
    level: LogLevel,
    rawScope: unknown,
    rawMsg: unknown,
    rawData?: unknown,
    explicitTs?: number,
  ): LogRecord {
    const ts = explicitTs ?? this.#now();
    this.#headSeq++;
    const data = sanitizeLogData(rawData);
    const rec: LogRecord = {
      seq: this.#headSeq,
      ts,
      iso: new Date(ts).toISOString(),
      level,
      source,
      scope: sanitizeScope(rawScope),
      msg: sanitizeLogText(rawMsg),
      ...(data ? { data } : {}),
    };
    this.#ring.push(rec);
    if (this.#ring.length > this.#ringSize) this.#ring.shift();
    if (!this.#closed) {
      if (this.#queued.length >= this.#maxQueue) this.#queued.shift();
      this.#queued.push(rec);
      this.#scheduleFlush();
    }
    return rec;
  }

  #enqueueFlush(): void {
    if (this.#flushScheduled) return;
    this.#flushScheduled = true;
    this.#writing = this.#writing.then(async () => {
      this.#flushScheduled = false;
      await this.#flushBatch();
    });
  }

  #scheduleFlush(): void {
    if (this.#queued.length >= 32) {
      if (this.#flushTimer !== null) {
        clearTimeout(this.#flushTimer);
        this.#flushTimer = null;
      }
      this.#enqueueFlush();
      return;
    }
    if (this.#flushTimer !== null) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = null;
      this.#enqueueFlush();
    }, this.#flushIntervalMs);
  }

  #ensureReady(): Promise<void> {
    if (this.#diskReady) return Promise.resolve();
    return this.#readyPromise ??= (async () => {
      try {
        await Deno.mkdir(this.#dir, { recursive: true, mode: 0o700 });
        await Deno.chmod(this.#dir, 0o700).catch(() => {});
        await this.#repairActiveTail();
        const disk = await this.#readAllDiskRecords(true);
        await this.#refreshCurrentBytes();
        if (disk.length > 0) {
          let maxDiskSeq = 0;
          for (const r of disk) {
            if (r.seq > maxDiskSeq) maxDiskSeq = r.seq;
          }
          this.#flushedSeq = Math.max(this.#flushedSeq, maxDiskSeq);
          // Rebase any pre-init queued/ring entries onto the recovered sequence.
          const preInit = [...new Set([...this.#queued, ...this.#ring])]
            .filter((rec) => !rec.seq || rec.seq <= this.#headSeq)
            .sort((a, b) => a.seq - b.seq);
          if (preInit.length > 0 && preInit[0].seq <= maxDiskSeq) {
            for (const rec of preInit) rec.seq += maxDiskSeq;
            this.#headSeq += maxDiskSeq;
          } else {
            this.#headSeq = Math.max(this.#headSeq, maxDiskSeq);
          }
          const combined = [...disk, ...this.#ring];
          this.#ring = combined.slice(
            Math.max(0, combined.length - this.#ringSize),
          );
        }
        this.#diskReady = true;
      } catch {
        this.#diskReady = false;
      } finally {
        if (!this.#diskReady) this.#readyPromise = null;
      }
    })();
  }

  async #refreshCurrentBytes(): Promise<void> {
    try {
      const st = await Deno.stat(`${this.#dir}/${ACTIVE_FILE}`);
      this.#currentBytes = st.size;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        this.#currentBytes = 0;
        return;
      }
      throw error;
    }
  }

  async #safeRefreshCurrentBytes(): Promise<void> {
    try {
      await this.#refreshCurrentBytes();
    } catch {
      this.#tailNeedsRepair = true;
    }
  }

  async #repairActiveTail(): Promise<void> {
    const activePath = `${this.#dir}/${ACTIVE_FILE}`;
    let file: Deno.FsFile;
    try {
      file = await Deno.open(activePath, { read: true, write: true });
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    try {
      const st = await file.stat();
      if (st.size === 0) return;
      const tail = new Uint8Array(1);
      await file.seek(st.size - 1, Deno.SeekMode.Start);
      const got = await file.read(tail);
      if (got === null || got === 0 || tail[0] === 0x0a) return;

      const chunk = new Uint8Array(4096);
      let cut = 0;
      let pos = st.size;
      while (pos > 0) {
        const start = Math.max(0, pos - chunk.byteLength);
        const len = pos - start;
        await file.seek(start, Deno.SeekMode.Start);
        let filled = 0;
        while (filled < len) {
          const n = await file.read(chunk.subarray(filled, len));
          if (n === null || n === 0) break;
          filled += n;
        }
        let found = false;
        for (let i = filled - 1; i >= 0; i--) {
          if (chunk[i] === 0x0a) {
            cut = start + i + 1;
            found = true;
            break;
          }
        }
        if (found || filled === 0) break;
        pos = start;
      }

      const tailLen = st.size - cut;
      let validTail = false;
      if (tailLen > 0 && tailLen <= 65_536) {
        const sliceBuf = new Uint8Array(tailLen);
        await file.seek(cut, Deno.SeekMode.Start);
        let off = 0;
        while (off < tailLen) {
          const n = await file.read(sliceBuf.subarray(off));
          if (n === null || n === 0) break;
          off += n;
        }
        if (off < tailLen) throw new Error("short tail read");
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(
            sliceBuf.subarray(0, off),
          );
          validTail = parseJsonlLine(text) !== null;
        } catch {
          validTail = false;
        }
      }

      if (validTail) {
        await file.seek(0, Deno.SeekMode.End);
        const written = await file.write(new Uint8Array([0x0a]));
        if (written !== 1) throw new Error("short newline write");
        return;
      }

      await file.truncate(cut);
    } finally {
      file.close();
    }
  }

  async #readAllDiskRecords(strict = false): Promise<LogRecord[]> {
    const out: LogRecord[] = [];
    for (let idx = this.#maxFiles - 1; idx >= 0; idx--) {
      const path = `${this.#dir}/${fileNameForIndex(idx)}`;
      let text = "";
      try {
        text = await Deno.readTextFile(path);
      } catch (error) {
        if (strict && !(error instanceof Deno.errors.NotFound)) throw error;
        continue;
      }
      for (const line of text.split("\n")) {
        const parsed = parseJsonlLine(line);
        if (parsed) out.push(parsed);
      }
    }
    return out;
  }

  async #rotateFiles(): Promise<boolean> {
    let done!: () => void;
    this.#rotatePromise = new Promise<void>((resolve) => {
      done = resolve;
    });
    this.#rotationGen++;
    try {
      const activePath = `${this.#dir}/${ACTIVE_FILE}`;
      if (this.#maxFiles <= 1) {
        try {
          await Deno.remove(activePath);
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) {
            await this.#safeRefreshCurrentBytes();
            return false;
          }
        }
        this.#currentBytes = 0;
        return true;
      }
      let vacant = -1;
      for (let slot = 1; slot < this.#maxFiles; slot++) {
        try {
          await Deno.stat(`${this.#dir}/${fileNameForIndex(slot)}`);
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) {
            vacant = slot;
            break;
          }
          await this.#safeRefreshCurrentBytes();
          return false;
        }
      }
      if (vacant === -1) {
        const oldest = `${this.#dir}/${fileNameForIndex(this.#maxFiles - 1)}`;
        try {
          await Deno.remove(oldest);
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) {
            await this.#safeRefreshCurrentBytes();
            return false;
          }
        }
        vacant = this.#maxFiles - 1;
      }
      for (let idx = vacant - 1; idx >= 0; idx--) {
        const from = `${this.#dir}/${fileNameForIndex(idx)}`;
        const to = `${this.#dir}/${fileNameForIndex(idx + 1)}`;
        try {
          await Deno.rename(from, to);
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) {
            await this.#safeRefreshCurrentBytes();
            return false;
          }
        }
      }
      this.#currentBytes = 0;
      return true;
    } finally {
      this.#rotationGen++;
      this.#rotatePromise = null;
      done();
    }
  }

  async #flushBatch(): Promise<void> {
    await this.#ensureReady();
    if (!this.#diskReady || this.#queued.length === 0) return;
    if (this.#tailNeedsRepair) {
      try {
        await this.#repairActiveTail();
        await this.#refreshCurrentBytes();
        this.#tailNeedsRepair = false;
      } catch {
        return;
      }
    }
    const batch = this.#queued.splice(0, this.#queued.length);
    this.#inFlight = batch;
    const encoder = new TextEncoder();
    const activePath = `${this.#dir}/${ACTIVE_FILE}`;
    let file: Deno.FsFile | null = null;
    let needsChmod = false;
    const closeActiveFile = () => {
      if (file) {
        try {
          file.close();
        } catch {
          // Ignore close failures during cleanup.
        }
        file = null;
      }
    };
    try {
      for (const rec of batch) {
        if (rec.seq <= this.#flushedSeq) continue;
        const line = `${JSON.stringify(rec)}\n`;
        const bytes = encoder.encode(line);
        if (
          this.#currentBytes > 0 &&
          this.#currentBytes + bytes.byteLength > this.#maxBytes
        ) {
          closeActiveFile();
          if (needsChmod) {
            await Deno.chmod(activePath, 0o600).catch(() => {});
            needsChmod = false;
          }
          const rotated = await this.#rotateFiles();
          if (!rotated) break;
        }
        if (!file) {
          file = await Deno.open(activePath, {
            write: true,
            create: true,
            append: true,
            mode: 0o600,
          });
          needsChmod = true;
        }
        const startBytes = this.#currentBytes;
        let offset = 0;
        let writeAttempted = false;
        try {
          while (offset < bytes.byteLength) {
            writeAttempted = true;
            const written = await file.write(bytes.subarray(offset));
            if (written <= 0) throw new Error("short write");
            offset += written;
          }
        } catch (err) {
          closeActiveFile();
          if (writeAttempted && offset < bytes.byteLength) {
            try {
              await Deno.truncate(activePath, startBytes);
              this.#currentBytes = startBytes;
            } catch {
              this.#tailNeedsRepair = true;
            }
          }
          throw err;
        }
        this.#currentBytes += bytes.byteLength;
        this.#flushedSeq = Math.max(this.#flushedSeq, rec.seq);
      }
    } catch {
      // Keep running in memory if disk persistence fails.
    } finally {
      closeActiveFile();
      if (needsChmod) {
        await Deno.chmod(activePath, 0o600).catch(() => {});
      }
      const remaining = this.#inFlight.filter((rec) =>
        rec.seq > this.#flushedSeq
      );
      if (remaining.length > 0) {
        const merged = [...remaining, ...this.#queued];
        this.#queued = merged.length > this.#maxQueue
          ? merged.slice(merged.length - this.#maxQueue)
          : merged;
      }
      this.#inFlight = [];
    }
  }
}

export function createDebugLogger(opts: DebugLoggerOptions): DebugLogger {
  return new DebugLogger(opts);
}
