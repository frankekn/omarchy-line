/**
 * Explicit runtime service assembly for a daemon instance or test harness.
 *
 * Pure factory: constructing `createDaemonServices(paths)` opens the SQLite/
 * JSONL/draft/delete stores and creates caches/lanes without relying on
 * process-wide module singletons.
 */
import { sendNeverDispatched } from "@evex/linejs/base";
import { createClipboardStages } from "../clipboard.ts";
import { ImageCache } from "../imagecache.ts";
import { LatencyTracker, SizeTracker, WorkLane } from "../runtime.ts";
import type { DaemonPaths, LogLevel } from "./config.ts";
import { createDebugLogger } from "./debuglog.ts";
import { createLocalDeletes } from "./deletes.ts";
import { createDraftStore } from "./drafts.ts";
import { createEventLog } from "./eventlog.ts";
import { wrapEventLogClearRecovery } from "./eventlog-clear.ts";
import { createMessageIndex } from "./index.ts";
import { createSentRequests } from "./sentrequests.ts";
import { createMessageStore } from "./store.ts";
import { errorLine } from "./text.ts";

export function createDaemonServices(
  paths: DaemonPaths,
  opts?: { logLevel?: LogLevel },
) {
  const debugLog = createDebugLogger({
    dir: paths.LOGS_DIR,
    baseLevel: opts?.logLevel ?? "info",
  });
  const eventLog = wrapEventLogClearRecovery(
    createEventLog(paths.EVENT_LOG_PATH),
    paths.EVENT_LOG_PATH,
  );
  const imageCache = new ImageCache(paths.IMAGE_DIR);
  // Downloads must get a turn here as well as in the inner transfer lane.
  const panelMediaLane = new WorkLane(4, 60, 1, "alternate");
  const timings = new LatencyTracker();
  const stateWriteBytes = new SizeTracker();
  const clipboard = createClipboardStages({
    errorLine,
    mediaDir: paths.MEDIA_DIR,
  });
  const localDeletes = createLocalDeletes(paths.DELETES_PATH);
  // A committed delete marker can outlive interrupted physical cleanup.
  const messageIndex = createMessageIndex(paths.INDEX_PATH, {
    isMessageHidden: localDeletes.isMessageHidden,
  });
  const messageStore = createMessageStore(paths.MESSAGES_DIR, {
    onWrite: messageIndex.storeObserver,
    shouldKeep: (myMid, chat, rec) =>
      !localDeletes.isMessageHidden(
        myMid,
        chat,
        String(rec.id ?? ""),
        Number(rec.createdTime ?? 0),
      ),
  });
  const draftStore = createDraftStore(paths.DRAFTS_PATH);
  const sentRequests = createSentRequests(
    paths.SENT_REQUESTS_PATH,
    Date.now,
    sendNeverDispatched,
  );

  return {
    debugLog,
    eventLog,
    imageCache,
    panelMediaLane,
    timings,
    stateWriteBytes,
    clipboard,
    messageIndex,
    localDeletes,
    messageStore,
    draftStore,
    sentRequests,
    close(): void {
      void debugLog.close();
      eventLog.close();
      messageIndex.close();
    },
  };
}

export type DaemonServices = ReturnType<typeof createDaemonServices>;
