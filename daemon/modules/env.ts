/**
 * Process environment and infrastructure: the state/media directory paths,
 * the shared ImageCache and media work-lane, the rolling timing/size trackers,
 * the clipboard stage lifecycle (one instance, lent the media dir and the
 * journal line), the ENIL_* tuning constants behind the envint block, the
 * boot id, the decrypt-pool width, and the guardedFetch network guard.
 *
 * Dependency direction: imports only first-party leaf modules (imagecache,
 * runtime, clipboard) and errorLine from text.ts. Every other module may
 * import from it; it reaches for no daemon state.
 */
import {
  loadDaemonConfig,
  parseMediaAutoDownloadMode,
  parseNonNegInt,
  parseReadReceiptMode,
  type ReadReceiptMode,
  resolveStatePaths,
  shouldSendReadReceipt,
} from "./config.ts";
import { createDaemonServices } from "./services.ts";

const paths = resolveStatePaths(Deno.env);
const {
  BASE_STATE_DIR,
  PROFILE,
  STATE_DIR,
  STATE_PATH,
  EVENTS_PATH,
  EVENT_LOG_PATH,
  NOTICES_PATH,
  SOCK_PATH,
  LOCK_PATH,
  MEDIA_DIR,
  IMAGE_DIR,
  AVATAR_DIR,
  AVATAR_INDEX_PATH,
  NAMES_PATH,
  STORAGE_PATH,
  INDEX_PATH,
  DELETES_PATH,
  HIDDEN_PATH,
  PINNED_PATH,
  MUTED_PATH,
  CATEGORIES_PATH,
  DRAFTS_PATH,
} = paths;

const services = createDaemonServices(paths);
const {
  eventLog,
  imageCache,
  panelMediaLane,
  timings,
  stateWriteBytes,
  clipboard: {
    CLIPBOARD_STAGE_TTL_MS,
    claimClipboardStageBinding,
    clipboardStage,
    clipboardStageSessions,
    consumeForSend: consumeClipboardForSend,
    discardBoundClipboardStage,
    discardClipboardStage,
    expireClipboardStage,
    probeForSession: probeClipboardForSession,
    recoverClipboardStages,
    retireClipboardStages,
    sendClipboardImageRequest,
    wlPaste,
  },
  messageIndex,
  localDeletes,
  messageStore,
  draftStore,
} = services;

// The block between the enil:envint markers is sliced out verbatim by
// daemon/envint_test.ts, so it must stay self-contained.
// enil:envint-begin
/**
 * Every ENIL_* number goes through here, because the failure mode of the raw
 * `Number(Deno.env.get(...) ?? n)` was silent and total: a typo made the value
 * NaN, and `setTimeout(..., NaN)` fires immediately -- so a mistyped
 * ENIL_REQUEST_TIMEOUT_MS aborted every request to LINE instead of doing
 * nothing. Zero and negatives are the same class of answer, so one rule covers
 * all three -- anything that is not a whole positive number means "the operator
 * did not actually choose a value", and the default stands. Every one of these
 * is a count or a millisecond count, so a fraction is a mistake too -- but the
 * check is on the parsed value, not its spelling, so "4.5e4" is still 45000.
 *
 * The value is never logged -- an override is the user's business, and the
 * name alone says what to fix.
 */
function envInt(name: string, fallback: number): number {
  const raw = Deno.env.get(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    console.error(`[env] ${name} ignored`);
    return fallback;
  }
  return n;
}
// enil:envint-end

const {
  MEDIA_RETENTION_MAX_AGE_MS,
  MEDIA_RETENTION_MAX_BYTES,
  MEDIA_AUTO_DOWNLOAD_MODE,
  MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
  READ_RECEIPT_MODE,
  DEVICE,
  HEARTBEAT_MS,
  CHAT_LIMIT,
  PUSH_STALE_MS,
  WATCHDOG_MS,
  RECONNECT_BASE_MS,
  RECONNECT_CAP_MS,
  PUSH_REINIT_GRACE_MS,
  RESUME_DELAY_MS,
  POLL_MS,
  REQUEST_TIMEOUT_MS,
  UPLOAD_TIMEOUT_MS,
  REFRESH_RETRY_MS,
  INCREMENTAL_REFRESH,
  DECRYPT_WIDTH,
} = loadDaemonConfig(Deno.env);

// Talk calls go to the plain /S4 endpoints, never to the LEGY-encrypted
// gateway. linejs's "auto" mode routes every call that carries a v3 JWT
// through POST legy.line-apps.com/enc, and LINE now answers that path with an
// empty 404 on every host (2026-11-18): the QR scan succeeded, then the first
// authenticated call (getProfile) failed, and resume and noop failed the same
// way. The plain endpoints still accept the same JWT and answer with real
// thrift results, including the auth errors resume needs to classify.
//
// ENIL_LEGY=auto puts linejs's own routing back without a rebuild, for the day
// LINE turns /enc on again or starts refusing v3 JWTs on the plain path.
// enil:legymode-begin
function legyMode(raw: string | undefined): { encrypted: false | "auto" } {
  if (raw === undefined || raw === "false") return { encrypted: false };
  if (raw === "auto") return { encrypted: "auto" };
  console.error("[env] ENIL_LEGY ignored");
  return { encrypted: false };
}
// enil:legymode-end
const LEGY = legyMode(Deno.env.get("ENIL_LEGY"));
const BOOT_ID = crypto.randomUUID();

/**
 * The options every linejs client the daemon builds is given: QR login and
 * resume alike. One place, so a new client cannot forget the LEGY mode or the
 * bounded fetch.
 */
function linejsInit<S>(storage: S) {
  return { device: DEVICE, storage, fetch: guardedFetch, legy: LEGY };
}

// ------------------------------------------------------------ network guard

// The block between the enil:fetchguard markers is sliced out verbatim by
// daemon/fetchguard_test.ts, so it must stay self-contained: the only module
// state it may read is REQUEST_TIMEOUT_MS and UPLOAD_TIMEOUT_MS above, which the
// test stubs.
// enil:fetchguard-begin
/**
 * Margin past a long poll's own hold time. linejs aborts the poll itself 5s
 * after `x-lst` (base/login/mod.ts checkQrCodeVerified), and only that abort
 * reads as "no scan yet, poll again"; this ceiling must lose that race.
 */
const LONG_POLL_GRACE_MS = 15_000;

/**
 * Which ceiling a request gets. OBS is the media host -- linejs posts uploads
 * to the `https://obs.line-apps.com/` prefix (3.3.2 base/obs/mod.ts:50) -- and
 * an upload answers only after the whole body is on the wire, so a 30s ceiling
 * would kill every large attachment.
 *
 * A QR or PIN login poll carries `x-lst`: the server holds the request open
 * that long, waiting for the phone (150s as of 2026-10). Cutting it at the talk
 * ceiling ended the whole QR login 60s in, before most people had scanned.
 * Everything else is a talk call.
 */
function headerTimeoutMs(req: Request): number {
  if (new URL(req.url).hostname.startsWith("obs")) return UPLOAD_TIMEOUT_MS;
  const holdMs = Number(req.headers.get("x-lst"));
  if (Number.isFinite(holdMs) && holdMs > 0) {
    return Math.max(REQUEST_TIMEOUT_MS, holdMs + LONG_POLL_GRACE_MS);
  }
  return REQUEST_TIMEOUT_MS;
}

/**
 * Every request to LINE, bounded.
 *
 * linejs sets `signal: AbortSignal.timeout(timeout)` on the Request it builds
 * (base/request/mod.ts), but the Legy-encrypted talk transport, still
 * reachable with ENIL_LEGY=auto, throws that Request away and builds a fresh
 * one without the signal (base/request/legy.ts). Turning LEGY off does not
 * make this guard removable: it is the one bound on every request regardless
 * of transport, and the failure it exists for is Deno reusing a pooled
 * keep-alive connection that a long suspend has silently killed -- no RST, so
 * the write sits in the kernel until tcp_retries2 gives up 15-30 minutes
 * later. One getMessageBoxes hung that way held `refreshing` and silenced
 * every later refresh, while linejs's own pusher loop kept the watchdog
 * happy: link "up", chats frozen.
 *
 * Only the time to the response *headers* is bounded. fetch resolves as soon
 * as they arrive, so clearing the timer in `finally` is the entire point: the
 * push stream (base/push/conn.ts:116-126) and media downloads stream their
 * body for hours through this same function and must never be cut.
 *
 * Nothing about the request is logged: URLs, headers and bodies carry access
 * tokens and mids.
 */
async function guardedFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const req = new Request(input, init);
  const ctrl = new AbortController();
  // Deno rejects the fetch with the abort reason itself, so the reason is an
  // Error whose text classifyLoginError reads as "network" -- the panel's
  // advice and the refresh retry below both hang off that classification.
  const timer = setTimeout(
    () => ctrl.abort(new Error("timed out waiting for response headers")),
    headerTimeoutMs(req),
  );
  // The caller's own signal still has to work: aborting the push stream is how
  // listen() is stopped.
  const signal = AbortSignal.any([req.signal, ctrl.signal]);
  try {
    return await fetch(new Request(req, { signal }));
  } finally {
    clearTimeout(timer);
  }
}
// enil:fetchguard-end

export {
  AVATAR_DIR,
  AVATAR_INDEX_PATH,
  BASE_STATE_DIR,
  BOOT_ID,
  CATEGORIES_PATH,
  CHAT_LIMIT,
  DECRYPT_WIDTH,
  DELETES_PATH,
  DEVICE,
  DRAFTS_PATH,
  draftStore,
  EVENT_LOG_PATH,
  eventLog,
  EVENTS_PATH,
  HEARTBEAT_MS,
  HIDDEN_PATH,
  IMAGE_DIR,
  imageCache,
  INCREMENTAL_REFRESH,
  INDEX_PATH,
  LEGY,
  legyMode,
  linejsInit,
  localDeletes,
  LOCK_PATH,
  MEDIA_AUTO_DOWNLOAD_MODE,
  MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
  MEDIA_DIR,
  MEDIA_RETENTION_MAX_AGE_MS,
  MEDIA_RETENTION_MAX_BYTES,
  messageIndex,
  messageStore,
  MUTED_PATH,
  NAMES_PATH,
  NOTICES_PATH,
  panelMediaLane,
  parseMediaAutoDownloadMode,
  parseNonNegInt,
  parseReadReceiptMode,
  PINNED_PATH,
  POLL_MS,
  PROFILE,
  PUSH_REINIT_GRACE_MS,
  PUSH_STALE_MS,
  READ_RECEIPT_MODE,
  RECONNECT_BASE_MS,
  RECONNECT_CAP_MS,
  REFRESH_RETRY_MS,
  REQUEST_TIMEOUT_MS,
  RESUME_DELAY_MS,
  shouldSendReadReceipt,
  SOCK_PATH,
  STATE_DIR,
  STATE_PATH,
  stateWriteBytes,
  STORAGE_PATH,
  timings,
  UPLOAD_TIMEOUT_MS,
  WATCHDOG_MS,
};

export {
  claimClipboardStageBinding,
  CLIPBOARD_STAGE_TTL_MS,
  clipboardStage,
  clipboardStageSessions,
  consumeClipboardForSend,
  discardBoundClipboardStage,
  discardClipboardStage,
  expireClipboardStage,
  probeClipboardForSession,
  recoverClipboardStages,
  retireClipboardStages,
  sendClipboardImageRequest,
  wlPaste,
};

export { envInt, guardedFetch };
export type { ReadReceiptMode };

// The media lane's retirement signal: one per process, re-armed per logout so
// a retired session's queued media work is aborted at the lane boundary.
let panelMediaRetirementAbort = new AbortController();

/** Moves the lane to a fresh abort controller and retires the old slots. */
export function retirePanelMediaLane(): Promise<void> {
  panelMediaRetirementAbort.abort();
  panelMediaRetirementAbort = new AbortController();
  return panelMediaLane.retire();
}

export function panelMediaRetirementSignal(): AbortSignal {
  return panelMediaRetirementAbort.signal;
}
