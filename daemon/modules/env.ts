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
  envInt,
  legyMode,
  loadDaemonConfig,
  type LogLevel,
  parseLogLevel,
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
  MESSAGES_DIR,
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
  RESTRICTION_PATH,
  LOGS_DIR,
} = paths;

const {
  MEDIA_RETENTION_MAX_AGE_MS,
  MEDIA_RETENTION_MAX_BYTES,
  MEDIA_AUTO_DOWNLOAD_MODE,
  MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
  READ_RECEIPT_MODE,
  LOG_LEVEL,
  DEVICE,
  LEGY,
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
  guardedFetch,
  publicFetch,
  linejsInit,
} = loadDaemonConfig(Deno.env);

const services = createDaemonServices(paths, { logLevel: LOG_LEVEL });
const {
  debugLog,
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
  sentRequests,
} = services;

const BOOT_ID = crypto.randomUUID();

export { errorSummary } from "./debuglog.ts";

export {
  AVATAR_DIR,
  AVATAR_INDEX_PATH,
  BASE_STATE_DIR,
  BOOT_ID,
  CATEGORIES_PATH,
  CHAT_LIMIT,
  debugLog,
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
  LOG_LEVEL,
  LOGS_DIR,
  MEDIA_AUTO_DOWNLOAD_MODE,
  MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
  MEDIA_DIR,
  MEDIA_RETENTION_MAX_AGE_MS,
  MEDIA_RETENTION_MAX_BYTES,
  messageIndex,
  MESSAGES_DIR,
  messageStore,
  MUTED_PATH,
  NAMES_PATH,
  NOTICES_PATH,
  panelMediaLane,
  parseLogLevel,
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
  RESTRICTION_PATH,
  RESUME_DELAY_MS,
  sentRequests,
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

export { envInt, guardedFetch, publicFetch };
export type { LogLevel, ReadReceiptMode };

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
