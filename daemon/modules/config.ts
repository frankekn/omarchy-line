/**
 * Pure configuration parsing and state path resolution for `enil`.
 *
 * No module-level environment reads, timers, SQLite opens, or filesystem I/O:
 * callers supply an `EnvReader` (defaulting to `Deno.env`) and invoke
 * `resolveStatePaths()` / `loadDaemonConfig()` explicitly.
 */
import type { MediaAutoDownloadMode } from "./media-archive.ts";
import { parseProfileName, profileStateDir } from "../profiles.ts";

export interface EnvReader {
  get(name: string): string | undefined;
}

export type ReadReceiptMode = "default" | "manual" | "off";
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface DaemonPaths {
  BASE_STATE_DIR: string;
  PROFILE: string;
  STATE_DIR: string;
  STATE_PATH: string;
  EVENTS_PATH: string;
  EVENT_LOG_PATH: string;
  NOTICES_PATH: string;
  SOCK_PATH: string;
  LOCK_PATH: string;
  MEDIA_DIR: string;
  IMAGE_DIR: string;
  AVATAR_DIR: string;
  AVATAR_INDEX_PATH: string;
  NAMES_PATH: string;
  STORAGE_PATH: string;
  INDEX_PATH: string;
  DELETES_PATH: string;
  SENT_REQUESTS_PATH: string;
  MESSAGES_DIR: string;
  HIDDEN_PATH: string;
  PINNED_PATH: string;
  MUTED_PATH: string;
  CATEGORIES_PATH: string;
  DRAFTS_PATH: string;
  RESTRICTION_PATH: string;
  LOGS_DIR: string;
}

export interface DaemonConfig {
  MEDIA_RETENTION_MAX_AGE_MS: number;
  MEDIA_RETENTION_MAX_BYTES: number;
  MEDIA_AUTO_DOWNLOAD_MODE: MediaAutoDownloadMode;
  MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES: number;
  READ_RECEIPT_MODE: ReadReceiptMode;
  LOG_LEVEL: LogLevel;
  DEVICE: never;
  LEGY: { encrypted: false | "auto" };
  HEARTBEAT_MS: number;
  CHAT_LIMIT: number;
  PUSH_STALE_MS: number;
  WATCHDOG_MS: number;
  RECONNECT_BASE_MS: number;
  RECONNECT_CAP_MS: number;
  PUSH_REINIT_GRACE_MS: number;
  RESUME_DELAY_MS: number;
  POLL_MS: number;
  REQUEST_TIMEOUT_MS: number;
  UPLOAD_TIMEOUT_MS: number;
  REFRESH_RETRY_MS: number;
  INCREMENTAL_REFRESH: boolean;
  DECRYPT_WIDTH: number;
  guardedFetch: typeof fetch;
  publicFetch: typeof fetch;
  linejsInit<S>(storage: S): {
    device: never;
    storage: S;
    fetch: typeof fetch;
    legy: { encrypted: false | "auto" };
  };
}

/**
 * Positive integer parser for `ENIL_*` tuning settings.
 * Refuses `0`, negatives, floats, and `NaN` so a typo falls back safely.
 * Never logs the raw value.
 */
export function parsePositiveInt(
  name: string,
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    console.error(`[env] ${name} ignored`);
    return fallback;
  }
  return n;
}

export function envInt(
  name: string,
  fallback: number,
  env: EnvReader = Deno.env,
): number {
  return parsePositiveInt(name, env.get(name), fallback);
}

/** Non-negative integer parser (0 means unlimited / disabled where documented). */
export function parseNonNegInt(
  name: string,
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    console.error(`[env] ${name} ignored`);
    return fallback;
  }
  return n;
}

export function parseMediaAutoDownloadMode(
  raw: string | undefined,
): MediaAutoDownloadMode {
  if (raw === undefined || raw === "default") return "default";
  if (raw === "all" || raw === "off") return raw;
  console.error("[env] ENIL_MEDIA_AUTO_DOWNLOAD ignored");
  return "default";
}

export function parseReadReceiptMode(raw: string | undefined): ReadReceiptMode {
  if (raw === undefined || raw === "default") return "default";
  if (raw === "manual" || raw === "off") return raw;
  console.error("[env] ENIL_READ_RECEIPT_MODE ignored");
  return "default";
}

export function parseLogLevel(raw: string | undefined): LogLevel {
  if (raw === undefined || raw === "") return "info";
  const norm = raw.trim().toLowerCase();
  if (
    norm === "debug" || norm === "info" || norm === "warn" || norm === "error"
  ) {
    return norm;
  }
  console.error("[env] ENIL_LOG_LEVEL ignored");
  return "info";
}

export function shouldSendReadReceipt(
  mode: ReadReceiptMode,
  trigger: "history" | "markRead",
  force: boolean,
): boolean {
  if (mode === "off") return false;
  if (mode === "manual") return trigger === "markRead" && force;
  return true;
}

export function legyMode(
  raw: string | undefined,
): { encrypted: false | "auto" } {
  if (raw === undefined || raw === "false") return { encrypted: false };
  if (raw === "auto") return { encrypted: "auto" };
  console.error("[env] ENIL_LEGY ignored");
  return { encrypted: false };
}

export function lineIpv4Only(raw: string | undefined): boolean {
  if (raw === undefined || raw === "0") return false;
  if (raw === "1") return true;
  console.error("[env] ENIL_LINE_IPV4 ignored");
  return false;
}

export const LONG_POLL_GRACE_MS = 15_000;

export function headerTimeoutMs(
  req: Request,
  requestTimeoutMs = 30_000,
  uploadTimeoutMs = 180_000,
): number {
  if (new URL(req.url).hostname.startsWith("obs")) return uploadTimeoutMs;
  const holdMs = Number(req.headers.get("x-lst"));
  if (Number.isFinite(holdMs) && holdMs > 0) {
    return Math.max(requestTimeoutMs, holdMs + LONG_POLL_GRACE_MS);
  }
  return requestTimeoutMs;
}

/**
 * Wraps `fetch` with a response-header timeout while preserving caller abort
 * signals and leaving streaming bodies unbounded once headers arrive.
 */
export function createGuardedFetch(
  requestTimeoutMs = 30_000,
  uploadTimeoutMs = 180_000,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
  createHttpClient: () => Deno.HttpClient = () => Deno.createHttpClient({}),
): typeof fetch {
  let current: { client: Deno.HttpClient; pending: number } | undefined;
  return async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const req = new Request(input, init);
    const ctrl = new AbortController();
    const timer = setTimeout(
      () => ctrl.abort(new Error("timed out waiting for response headers")),
      headerTimeoutMs(req, requestTimeoutMs, uploadTimeoutMs),
    );
    const signal = AbortSignal.any([req.signal, ctrl.signal]);
    const connection = current ??= { client: createHttpClient(), pending: 0 };
    connection.pending++;
    try {
      return await fetchImpl(new Request(req, { signal }), {
        client: connection.client,
      });
    } catch (e) {
      const timedOut = ctrl.signal.aborted ||
        (req.signal.reason instanceof DOMException &&
          req.signal.reason.name === "TimeoutError");
      if (timedOut && current === connection) current = undefined;
      throw e;
    } finally {
      clearTimeout(timer);
      connection.pending--;
      if (connection.pending === 0 && current !== connection) {
        connection.client.close();
      }
    }
  };
}

export function resolveStatePaths(env: EnvReader = Deno.env): DaemonPaths {
  const home = env.get("HOME")!;
  const baseStateDir = `${
    env.get("XDG_STATE_HOME") || `${home}/.local/state`
  }/enil`;
  const profile = parseProfileName(env.get("ENIL_PROFILE"));
  const stateDir = profileStateDir(baseStateDir, profile);
  const mediaDir = `${stateDir}/media`;
  return {
    BASE_STATE_DIR: baseStateDir,
    PROFILE: profile,
    STATE_DIR: stateDir,
    STATE_PATH: `${stateDir}/state.json`,
    EVENTS_PATH: `${stateDir}/events.json`,
    EVENT_LOG_PATH: `${stateDir}/eventlog.db`,
    NOTICES_PATH: `${stateDir}/notices.json`,
    SOCK_PATH: `${stateDir}/sock`,
    LOCK_PATH: `${stateDir}/lock`,
    MEDIA_DIR: mediaDir,
    IMAGE_DIR: `${mediaDir}/public-images`,
    AVATAR_DIR: `${mediaDir}/avatars`,
    AVATAR_INDEX_PATH: `${stateDir}/avatars.json`,
    NAMES_PATH: `${stateDir}/names.json`,
    STORAGE_PATH: `${stateDir}/storage.json`,
    INDEX_PATH: `${stateDir}/index.db`,
    DELETES_PATH: `${stateDir}/deleted.json`,
    SENT_REQUESTS_PATH: `${stateDir}/sent-requests.json`,
    MESSAGES_DIR: `${stateDir}/messages`,
    HIDDEN_PATH: `${stateDir}/hidden.json`,
    PINNED_PATH: `${stateDir}/pinned.json`,
    MUTED_PATH: `${stateDir}/muted.json`,
    CATEGORIES_PATH: `${stateDir}/categories.json`,
    DRAFTS_PATH: `${stateDir}/drafts.json`,
    RESTRICTION_PATH: `${stateDir}/restriction.json`,
    LOGS_DIR: `${stateDir}/logs`,
  };
}

export function loadDaemonConfig(env: EnvReader = Deno.env): DaemonConfig {
  const mediaMaxAgeDays = parseNonNegInt(
    "ENIL_MEDIA_MAX_AGE_DAYS",
    env.get("ENIL_MEDIA_MAX_AGE_DAYS"),
    0,
  );
  const mediaMaxMb = parseNonNegInt(
    "ENIL_MEDIA_MAX_MB",
    env.get("ENIL_MEDIA_MAX_MB"),
    0,
  );
  const mediaAutoDownloadVideoMaxMb = parseNonNegInt(
    "ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB",
    env.get("ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB"),
    50,
  );
  const READ_RECEIPT_MODE = parseReadReceiptMode(
    env.get("ENIL_READ_RECEIPT_MODE"),
  );
  const LOG_LEVEL = parseLogLevel(env.get("ENIL_LOG_LEVEL"));
  const DEVICE = (env.get("ENIL_DEVICE") ?? "ANDROIDSECONDARY") as never;
  const LEGY = legyMode(env.get("ENIL_LEGY"));
  const CHAT_LIMIT = envInt("ENIL_CHAT_LIMIT", 500, env);
  const PUSH_STALE_MS = envInt("ENIL_PUSH_STALE_MS", 180_000, env);
  const REQUEST_TIMEOUT_MS = envInt("ENIL_REQUEST_TIMEOUT_MS", 30_000, env);
  const UPLOAD_TIMEOUT_MS = 180_000;
  const INCREMENTAL_REFRESH = (env.get("ENIL_INCREMENTAL") ?? "") !== "0";
  const LINE_IPV4 = lineIpv4Only(env.get("ENIL_LINE_IPV4"));
  const lineFetch = () =>
    createGuardedFetch(
      REQUEST_TIMEOUT_MS,
      UPLOAD_TIMEOUT_MS,
      undefined,
      () => Deno.createHttpClient(LINE_IPV4 ? { localAddress: "0.0.0.0" } : {}),
    );
  const guardedFetch = lineFetch();
  const publicFetch = lineFetch();

  return {
    MEDIA_RETENTION_MAX_AGE_MS: mediaMaxAgeDays === 0
      ? Infinity
      : mediaMaxAgeDays * 24 * 60 * 60 * 1000,
    MEDIA_RETENTION_MAX_BYTES: mediaMaxMb === 0
      ? Infinity
      : mediaMaxMb * 1024 * 1024,
    MEDIA_AUTO_DOWNLOAD_MODE: parseMediaAutoDownloadMode(
      env.get("ENIL_MEDIA_AUTO_DOWNLOAD"),
    ),
    MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES: mediaAutoDownloadVideoMaxMb === 0
      ? Infinity
      : mediaAutoDownloadVideoMaxMb * 1024 * 1024,
    READ_RECEIPT_MODE,
    LOG_LEVEL,
    DEVICE,
    LEGY,
    HEARTBEAT_MS: 90_000,
    CHAT_LIMIT,
    PUSH_STALE_MS,
    WATCHDOG_MS: 60_000,
    RECONNECT_BASE_MS: 1_000,
    RECONNECT_CAP_MS: 60_000,
    PUSH_REINIT_GRACE_MS: 8_000,
    RESUME_DELAY_MS: 3_000,
    POLL_MS: 5 * 60_000,
    REQUEST_TIMEOUT_MS,
    UPLOAD_TIMEOUT_MS,
    REFRESH_RETRY_MS: 15_000,
    INCREMENTAL_REFRESH,
    DECRYPT_WIDTH: 8,
    guardedFetch,
    publicFetch,
    linejsInit<S>(storage: S) {
      return { device: DEVICE, storage, fetch: guardedFetch, legy: LEGY };
    },
  };
}
