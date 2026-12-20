// Client-side redacted diagnostic ring buffer and authenticated batch uploader.
import { profileApiBase } from "./dom.js";

const MAX_LOCAL_RING = 200;
const MAX_UPLOAD_QUEUE = 120;
const BATCH_SIZE = 20;
const MAX_BATCH_BYTES = 24_000;
const FLUSH_DELAY_MS = 1500;
const FETCH_TIMEOUT_MS = 8000;
const MAX_MSG_CHARS = 300;
const MAX_DATA_KEYS = 10;
const MAX_DATA_STR = 140;

const TEXT_ENCODER = new TextEncoder();

const LEVEL_RANK = { debug: 10, info: 20, warn: 30, error: 40 };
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
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_.:-]{1,40}$/;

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

function makeNormalizeLevel(raw, fallback = "info") {
  if (typeof raw !== "string") return fallback;
  const v = raw.trim().toLowerCase();
  return v === "debug" || v === "info" || v === "warn" || v === "error"
    ? v
    : fallback;
}

function makeSanitizeText(raw, maxChars = MAX_MSG_CHARS) {
  const s = typeof raw === "string" ? raw : String(raw ?? "");
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    out += code < 0x20 || code === 0x7f ? " " : s[i];
  }
  const clean = out.replace(/\s+/g, " ").trim()
    .replace(/[ucr][0-9a-f]{32}/gi, "<mid>")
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
  return clean.length <= maxChars
    ? clean
    : `${clean.slice(0, Math.max(0, maxChars - 3))}...`;
}

function makeSanitizeScope(raw) {
  if (typeof raw !== "string") return "web";
  const safe = makeSanitizeText(raw, 120)
    .replace(/^<path>[\s\S]*$/i, "path")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "url")
    .replace(/=.*$/, "=redacted")
    .replace(/[/\\][\s\S]*$/, "-path");
  const clean = safe.trim().toLowerCase().replace(/[^a-z0-9_.:-]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 40);
  return clean || "web";
}

function makeSanitizeData(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out = {};
  let count = 0;
  for (const [rawKey, value] of Object.entries(raw)) {
    if (count >= MAX_DATA_KEYS) break;
    if (!ALLOWED_DATA_KEYS.has(rawKey)) continue;
    if (typeof value === "number" && Number.isFinite(value)) {
      out[rawKey] = value;
      count++;
    } else if (typeof value === "boolean" || value === null) {
      out[rawKey] = value;
      count++;
    } else if (typeof value === "string") {
      out[rawKey] = makeSanitizeText(value, MAX_DATA_STR);
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

function makeFormatError(error) {
  const rawName = error instanceof Error ? error.name : "";
  const cleanName = rawName.trim().replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40);
  const errorClass = cleanName || "Error";
  let rawCode;
  if (error && typeof error === "object") {
    if (typeof error.code === "string" || typeof error.code === "number") {
      rawCode = String(error.code);
    } else if (error.data && typeof error.data === "object") {
      if (
        typeof error.data.code === "string" ||
        typeof error.data.code === "number"
      ) {
        rawCode = String(error.data.code);
      } else if (
        typeof error.data.errorCode === "string" ||
        typeof error.data.errorCode === "number"
      ) {
        rawCode = String(error.data.errorCode);
      }
    }
  }
  const code = typeof rawCode === "string" && SAFE_ERROR_CODE_RE.test(rawCode)
    ? rawCode
    : undefined;
  return code ? { errorClass, code } : { errorClass };
}

function makeTakeBatch(queue) {
  const cap = Math.min(BATCH_SIZE, queue.length);
  if (cap <= 1) return queue.splice(0, cap);
  let chosen = 1;
  for (let count = 1; count <= cap; count++) {
    const bytes = TEXT_ENCODER.encode(
      JSON.stringify({ entries: queue.slice(0, count) }),
    ).length;
    if (bytes <= MAX_BATCH_BYTES) {
      chosen = count;
    } else {
      break;
    }
  }
  return queue.splice(0, chosen);
}

export function createDebugLog(ctx) {
  let baseLevel = "info";
  let activeLevel = "info";
  let debugUntil = null;
  let configEpoch = 0;
  let localSeq = 0;
  const ring = [];
  const queue = [];
  let flushTimer = null;
  let retryTimer = null;
  let expiryTimer = null;
  let inflight = null;
  let failures = 0;
  let backoffUntil = 0;

  function clearFlushTimer() {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  }

  function clearRetryTimer() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function clearExpiryTimer() {
    if (expiryTimer !== null) {
      clearTimeout(expiryTimer);
      expiryTimer = null;
    }
  }

  function notifyUiConfig() {
    ctx.applyDebugLogConfig?.({
      level: activeLevel,
      baseLevel,
      debugUntil,
    });
  }

  function scheduleExpiry(until) {
    clearExpiryTimer();
    if (typeof until !== "number" || !Number.isFinite(until) || until <= 0) {
      return;
    }
    const delay = Math.max(1, until - Date.now() + 50);
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      if (debugUntil !== null && Date.now() >= debugUntil) {
        activeLevel = baseLevel;
        debugUntil = null;
        configEpoch++;
        notifyUiConfig();
        void ctx.refreshDebugLogConfig?.();
      }
    }, Math.min(delay, 2_147_483_000));
  }

  function effectiveLevel() {
    if (debugUntil !== null && Date.now() >= debugUntil) {
      clearExpiryTimer();
      activeLevel = baseLevel;
      debugUntil = null;
      configEpoch++;
      notifyUiConfig();
      void ctx.refreshDebugLogConfig?.();
    }
    return activeLevel;
  }

  /** @param {boolean} [bump] */
  function debugLogConfigEpoch(bump = false) {
    if (bump) configEpoch++;
    return configEpoch;
  }

  /**
   * @param {string} level
   * @param {number | null} [until]
   * @param {string | null} [nextBase]
   * @param {number | null} [expectedEpoch]
   */
  function syncDebugLogLevel(
    level,
    until = null,
    nextBase = null,
    expectedEpoch = null,
  ) {
    if (expectedEpoch !== null && expectedEpoch !== configEpoch) return false;
    if (nextBase !== null && nextBase !== undefined) {
      baseLevel = makeNormalizeLevel(nextBase, "info");
    }
    activeLevel = makeNormalizeLevel(level, "info");
    debugUntil =
      typeof until === "number" && Number.isFinite(until) && until > Date.now()
        ? until
        : null;
    if (debugUntil !== null && ctx.model?.signedIn) {
      scheduleExpiry(debugUntil);
    } else {
      clearExpiryTimer();
    }
    return true;
  }

  function scheduleRetry(waitMs) {
    clearRetryTimer();
    if (!ctx.model?.signedIn || queue.length === 0) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flushDebugLogs();
    }, waitMs);
  }

  function scheduleFlush(immediate = false) {
    if (!ctx.model?.signedIn || queue.length === 0) return;
    if (immediate) {
      clearFlushTimer();
      void flushDebugLogs();
      return;
    }
    if (flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushDebugLogs();
    }, FLUSH_DELAY_MS);
  }

  function pushEntry(level, scope, msg, data) {
    const normLevel = makeNormalizeLevel(level, "info");
    const ts = Date.now();
    const cleanScope = makeSanitizeScope(scope);
    const cleanMsg = makeSanitizeText(msg);
    if (!cleanMsg) return;
    const cleanData = makeSanitizeData(data);
    localSeq++;
    const entry = {
      seq: localSeq,
      ts,
      iso: new Date(ts).toISOString(),
      level: normLevel,
      source: "web",
      scope: cleanScope,
      msg: cleanMsg,
      ...(cleanData ? { data: cleanData } : {}),
    };
    const minLevel = effectiveLevel();
    const alwaysLocal = LEVEL_RANK[normLevel] >= LEVEL_RANK.warn;
    if (LEVEL_RANK[normLevel] >= LEVEL_RANK[minLevel] || alwaysLocal) {
      ring.push(entry);
      if (ring.length > MAX_LOCAL_RING) ring.shift();
    }
    if (LEVEL_RANK[normLevel] < LEVEL_RANK[minLevel]) return;
    if (!ctx.model?.signedIn) return;
    queue.push({
      ts: entry.ts,
      level: entry.level,
      scope: entry.scope,
      msg: entry.msg,
      ...(entry.data ? { data: entry.data } : {}),
    });
    if (queue.length > MAX_UPLOAD_QUEUE) queue.shift();
    scheduleFlush(normLevel === "error" || queue.length >= BATCH_SIZE);
  }

  function logDebug(scope, msg, data) {
    pushEntry("debug", scope, msg, data);
  }
  function logInfo(scope, msg, data) {
    pushEntry("info", scope, msg, data);
  }
  function logWarn(scope, msg, data) {
    pushEntry("warn", scope, msg, data);
  }
  function logError(scope, msg, errorOrData) {
    const data = errorOrData instanceof Error
      ? makeFormatError(errorOrData)
      : errorOrData;
    pushEntry("error", scope, msg, data);
  }

  function localDebugEntries() {
    return ring.map((rec) =>
      rec.data ? { ...rec, data: { ...rec.data } } : { ...rec }
    );
  }

  async function flushDebugLogs() {
    clearFlushTimer();
    clearRetryTimer();
    if (!ctx.model?.signedIn) {
      clearExpiryTimer();
      queue.length = 0;
      failures = 0;
      backoffUntil = 0;
      return;
    }
    if (inflight) return await inflight;
    if (queue.length === 0) return;
    const now = Date.now();
    if (now < backoffUntil) {
      scheduleRetry(backoffUntil - now);
      return;
    }
    inflight = (async () => {
      while (queue.length > 0 && ctx.model?.signedIn) {
        const currentNow = Date.now();
        if (currentNow < backoffUntil) {
          scheduleRetry(backoffUntil - currentNow);
          break;
        }
        const batch = makeTakeBatch(queue);
        if (batch.length === 0) break;
        const reqEpoch = configEpoch;
        const controller = new AbortController();
        const reqTimer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
        try {
          const response = await fetch(`${profileApiBase()}/api/logs`, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ entries: batch }),
            keepalive: true,
            signal: controller.signal,
          });
          if (response.status === 401) {
            queue.length = 0;
            failures = 0;
            backoffUntil = 0;
            break;
          }
          if (response.status === 400 || response.status === 413) {
            failures = 0;
            backoffUntil = 0;
            continue;
          }
          if (!response.ok) throw new Error(String(response.status));
          failures = 0;
          backoffUntil = 0;
          const json = await response.json().catch(() => null);
          if (json?.data?.level) {
            const prevLevel = activeLevel;
            const prevBase = baseLevel;
            const prevUntil = debugUntil;
            const applied = syncDebugLogLevel(
              json.data.level,
              json.data.debugUntil ?? null,
              json.data.baseLevel ?? baseLevel,
              reqEpoch,
            );
            if (
              applied &&
              (activeLevel !== prevLevel ||
                baseLevel !== prevBase ||
                debugUntil !== prevUntil)
            ) {
              configEpoch++;
              notifyUiConfig();
            }
          }
        } catch {
          if (ctx.model?.signedIn) {
            queue.unshift(...batch);
            if (queue.length > MAX_UPLOAD_QUEUE) {
              queue.splice(0, queue.length - MAX_UPLOAD_QUEUE);
            }
          }
          failures++;
          const wait = Math.min(60_000, 5_000 * Math.pow(2, failures - 1));
          backoffUntil = Date.now() + wait;
          scheduleRetry(wait);
          break;
        } finally {
          clearTimeout(reqTimer);
        }
      }
    })();
    try {
      await inflight;
    } finally {
      inflight = null;
    }
  }

  if (typeof globalThis.addEventListener === "function") {
    globalThis.addEventListener("error", (event) => {
      const data = {
        ...(event.error
          ? makeFormatError(event.error)
          : { errorClass: "Error" }),
        ...(Number.isFinite(event.lineno) ? { lineno: event.lineno } : {}),
        ...(Number.isFinite(event.colno) ? { colno: event.colno } : {}),
      };
      pushEntry("error", "browser", "Unhandled script error", data);
    });
    globalThis.addEventListener("unhandledrejection", (event) => {
      pushEntry(
        "error",
        "browser",
        "Unhandled promise rejection",
        makeFormatError(event.reason),
      );
    });
    globalThis.addEventListener("online", () => {
      pushEntry("info", "network", "browser online");
      void flushDebugLogs();
    });
    globalThis.addEventListener("offline", () => {
      pushEntry("warn", "network", "browser offline");
    });
  }
  if (
    typeof document !== "undefined" &&
    typeof document.addEventListener === "function"
  ) {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        pushEntry("debug", "page", "visibility hidden");
        void flushDebugLogs();
      } else {
        pushEntry("debug", "page", "visibility visible");
      }
    });
  }

  return {
    logDebug,
    logInfo,
    logWarn,
    logError,
    syncDebugLogLevel,
    debugLogConfigEpoch,
    localDebugEntries,
    flushDebugLogs,
  };
}
