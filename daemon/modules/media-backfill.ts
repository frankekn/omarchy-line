/**
 * Background media archival planning, warming, and source resolution.
 *
 * Consolidates `mediaSource`, `warmPagePreviews`, `warmRecentChats`, and
 * `backfillArchivedMedia` behind one cache-aware auto-download resolver backed
 * by `planAutoDownloads()` in `./media-archive.ts`.
 */
import type { Client, TalkMessage } from "@evex/linejs";
import { cachedMediaPath } from "./messages.ts";
import {
  type AutoDownloadPolicy,
  type BackfillCandidate,
  isE2eeRaw,
  MEDIA_BACKFILL_WINDOW_MS,
  planAutoDownloads,
  rankBackfillCandidates,
} from "./media-archive.ts";
import {
  cursors,
  mediaStateFor,
  rawsById,
  rememberRaw,
  unsentBeforePublication,
} from "./caches.ts";
import {
  MEDIA_AUTO_DOWNLOAD_MODE,
  MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
  STATE_DIR,
} from "./env.ts";
import { JSONL_FILE_RE, SEGMENT_RE } from "./jsonl.ts";
import { previewableMessage } from "./protocol.ts";
import { haltForRestriction, restriction } from "./restriction.ts";
import {
  automaticWorkSignal,
  sessionIsCurrent,
  waitForAutomaticWork,
} from "./session.ts";
import { chats, me } from "./state.ts";
import {
  classifyLoginError,
  expiresAtOf,
  RESTRICTED_TEXT,
  UNSENT_ERROR,
  unsentOf,
} from "./text.ts";
import type { Json, MessageCursor, PluginMessage, TalkMsg } from "./types.ts";

export type HistoryPageConverter = (
  raws: unknown[],
  chatMid: string,
  owner: Client,
  generation: number,
) => Promise<PluginMessage[] | null>;

export type MessageWrapper = (
  raw: TalkMessage["raw"],
  owner: Client,
) => Promise<TalkMsg>;

let historyConverter: HistoryPageConverter | null = null;
let messageWrapper: MessageWrapper | null = null;

export function configureMediaBackfill(deps: {
  convertHistoryPage: HistoryPageConverter;
  wrap: MessageWrapper;
}): void {
  historyConverter = deps.convertHistoryPage;
  messageWrapper = deps.wrap;
}

function convertHistoryPage(
  raws: unknown[],
  chatMid: string,
  owner: Client,
  generation: number,
): Promise<PluginMessage[] | null> {
  return historyConverter
    ? historyConverter(raws, chatMid, owner, generation)
    : Promise.resolve(null);
}

export interface MediaArchiveQueueLike {
  enqueue(
    tm: TalkMsg,
    id: string,
    preview: boolean,
    owner: Client,
    generation: number,
  ): boolean;
  pendingCount(): number;
}

export interface AutoDownloadNeed {
  id: string;
  contentType: string;
  createdTime: number;
  needPreview: boolean;
  needOriginal: boolean;
}

export function isRecalledOrDeleted(id: string): boolean {
  return Boolean(
    cursors.get(id)?.unsent ||
      cursors.get(id)?.deleted ||
      unsentBeforePublication.has(id),
  );
}

/**
 * Resolve uncached preview/original download needs for one raw message via
 * `planAutoDownloads()` as the single source of truth.
 */
export async function resolveAutoDownloadNeed(
  raw: TalkMessage["raw"],
  now: number,
  policy: AutoDownloadPolicy,
  lookupCached: (id: string, preview?: boolean) => Promise<string | null> =
    cachedMediaPath,
): Promise<AutoDownloadNeed | null> {
  const id = String(raw?.id ?? "");
  if (!id || isRecalledOrDeleted(id)) return null;
  const meta = (raw.contentMetadata ?? {}) as Json;
  const mediaState = mediaStateFor(
    id,
    unsentOf(meta),
    expiresAtOf(meta),
    now,
  );
  if (mediaState !== "ok") return null;

  const contentType = String(raw.contentType ?? "NONE");
  const previewable = previewableMessage(raw);
  const rawFileSize = meta.FILE_SIZE ? Number(meta.FILE_SIZE) : undefined;
  const isE2ee = isE2eeRaw(raw);

  // Pre-filter before touching the filesystem for messages the policy skips.
  const initialPlan = planAutoDownloads(
    {
      id,
      contentType,
      mediaState,
      previewable,
      fileSize: Number.isFinite(rawFileSize) ? rawFileSize : undefined,
      isE2ee,
    },
    policy,
  );
  if (!initialPlan.preview && !initialPlan.original) return null;

  const [hasCachedPreview, hasCachedOriginal] = await Promise.all([
    initialPlan.preview || isE2ee
      ? lookupCached(id, true)
      : Promise.resolve(null),
    initialPlan.original ? lookupCached(id, false) : Promise.resolve(null),
  ]);
  const finalPlan = planAutoDownloads(
    {
      id,
      contentType,
      mediaState,
      previewable,
      fileSize: Number.isFinite(rawFileSize) ? rawFileSize : undefined,
      isE2ee,
      hasCachedPreview: Boolean(hasCachedPreview),
      hasCachedOriginal: Boolean(hasCachedOriginal),
    },
    policy,
  );
  if (!finalPlan.preview && !finalPlan.original) return null;
  const createdTime = Number(raw?.createdTime ?? 0);
  return {
    id,
    contentType,
    createdTime: Number.isFinite(createdTime) ? createdTime : 0,
    needPreview: finalPlan.preview,
    needOriginal: finalPlan.original,
  };
}

/**
 * preview/download need the TalkMessage an id came from. Lookup ladder:
 * memory (`rawsById`) -> disk (`messageStore`) -> LINE.
 */
export async function mediaSource(
  id: string,
  cursor: MessageCursor,
  owner: Client,
  generation: number,
  messageStore: {
    get(myMid: string, chat: string, id: string): Promise<Json | null>;
    append(myMid: string, chat: string, raws: unknown[]): Json[];
  },
  wrapFn: MessageWrapper,
  signal?: AbortSignal,
): Promise<{ tm: TalkMsg } | { error: string }> {
  // Wrapping a raw message may itself fetch decryption keys. Check again
  // after each await, before wrapping, touching shared state or asking LINE.
  const blocked = () => {
    signal?.throwIfAborted();
    if (!sessionIsCurrent(owner, generation)) return "尚未登入";
    if (restriction) return RESTRICTED_TEXT;
    if (isRecalledOrDeleted(id)) return UNSENT_ERROR;
    return null;
  };
  const before = blocked();
  if (before) return { error: before };
  const cached = rawsById.get(id);
  if (cached) {
    if (unsentOf((cached.contentMetadata ?? {}) as Json)) {
      return { error: UNSENT_ERROR };
    }
    return { tm: await wrapFn(cached, owner) };
  }
  const myMid = String(me.mid ?? "");
  const stored = await messageStore.get(myMid, cursor.chat, id);
  const afterDisk = blocked();
  if (afterDisk) return { error: afterDisk };
  if (stored) {
    if (unsentOf((stored.contentMetadata ?? {}) as Json)) {
      return { error: UNSENT_ERROR };
    }
    const raw = stored as unknown as TalkMessage["raw"];
    rememberRaw(id, raw);
    return { tm: await wrapFn(raw, owner) };
  }
  const raws = await owner.base.talk.getPreviousMessagesV2WithRequest({
    request: {
      messageBoxId: cursor.chat,
      endMessageId: {
        messageId: cursor.messageId,
        deliveredTime: cursor.deliveredTime,
      },
      messagesCount: 1,
    },
  });
  const afterFetch = blocked();
  if (afterFetch) return { error: afterFetch };
  if (!raws.length || String(raws[0].id) !== id) return { error: "找不到訊息" };
  if (unsentOf((raws[0].contentMetadata ?? {}) as Json)) {
    return { error: UNSENT_ERROR };
  }
  messageStore.append(myMid, cursor.chat, raws);
  return { tm: await wrapFn(raws[0], owner) };
}

const PREVIEW_WARM_MAX = 12;

export function warmPagePreviews(
  raws: unknown[],
  owner: Client,
  generation: number,
  archiveQueue: MediaArchiveQueueLike,
): void {
  if (restriction || !sessionIsCurrent(owner, generation) || !messageWrapper) {
    return;
  }
  const wrapFn = messageWrapper;
  const policy: AutoDownloadPolicy = {
    mode: MEDIA_AUTO_DOWNLOAD_MODE,
    videoMaxBytes: MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
  };
  const candidates: TalkMessage["raw"][] = [];
  for (
    let i = raws.length - 1;
    i >= 0 && candidates.length < PREVIEW_WARM_MAX;
    i--
  ) {
    const raw = raws[i] as TalkMessage["raw"];
    const id = String(raw?.id ?? "");
    if (!id || isRecalledOrDeleted(id)) continue;
    const meta = (raw.contentMetadata ?? {}) as Json;
    if (
      mediaStateFor(id, unsentOf(meta), expiresAtOf(meta), Date.now()) !== "ok"
    ) {
      continue;
    }
    const rawFileSize = meta.FILE_SIZE ? Number(meta.FILE_SIZE) : undefined;
    const plan = planAutoDownloads(
      {
        id,
        contentType: String(raw.contentType ?? "NONE"),
        mediaState: "ok",
        previewable: previewableMessage(raw),
        fileSize: Number.isFinite(rawFileSize) ? rawFileSize : undefined,
        isE2ee: isE2eeRaw(raw),
      },
      policy,
    );
    if (plan.preview || plan.original) candidates.push(raw);
  }
  if (!candidates.length) return;
  const signal = automaticWorkSignal(owner, generation);
  void (async () => {
    for (const raw of candidates) {
      if (signal.aborted || restriction) return;
      try {
        const need = await resolveAutoDownloadNeed(raw, Date.now(), policy);
        if (signal.aborted || restriction) return;
        if (!need) continue;
        if (isRecalledOrDeleted(need.id)) continue;
        const tm = await wrapFn(raw, owner);
        if (signal.aborted || restriction) return;
        if (isRecalledOrDeleted(need.id)) continue;
        if (need.needPreview) {
          archiveQueue.enqueue(tm, need.id, true, owner, generation);
        }
        if (need.needOriginal) {
          archiveQueue.enqueue(tm, need.id, false, owner, generation);
        }
      } catch (error) {
        if (
          sessionIsCurrent(owner, generation) &&
          classifyLoginError(error) === "restricted"
        ) {
          haltForRestriction(error);
          return;
        }
      }
    }
  })();
}

// Keep messageStore available in module scope for enil:warmrecent below.
let configuredMessageStore: {
  tail(myMid: string, chat: string, count: number): Promise<Json[] | null>;
} | null = null;

const messageStore = {
  tail(myMid: string, chat: string, count: number): Promise<Json[] | null> {
    return configuredMessageStore
      ? configuredMessageStore.tail(myMid, chat, count)
      : Promise.resolve(null);
  },
};

export function setWarmMessageStore(
  store: {
    tail(myMid: string, chat: string, count: number): Promise<Json[] | null>;
  },
): void {
  configuredMessageStore = store;
}

// The block between the enil:warmrecent markers is sliced out verbatim by
// warmrecent_test.ts.
// enil:warmrecent-begin
/** How many of the most recent chats a new session prepares ahead of a click. */
const WARM_RECENT_CHATS = 12;
/** Messages per chat: the panel's usual page, not the protocol's ceiling. */
const WARM_PAGE = 100;
let warmedGeneration = -1;

/**
 * What LINE's own app has ready before you tap a chat: its newest messages
 * decrypted and its senders named. Once per session, after the first full
 * round has sorted the list, the store's tail of each of the most recent chats
 * goes through the same conversion an open would run -- so the first open of
 * the day is a cache hit instead of a decrypt and a name lookup per sender.
 * Store-only: no message is fetched from LINE, and only the name and key
 * lookups an open would have made anyway can reach it. One chat at a time,
 * behind anything the panel asks for.
 */
async function warmRecentChats(owner: Client, generation: number) {
  if (warmedGeneration === generation || restriction) return;
  const signal = automaticWorkSignal(owner, generation);
  if (signal.aborted) return;
  warmedGeneration = generation;
  const myMid = String(me.mid ?? "");
  const recent = [...chats]
    .sort((a, b) => Number(b.lastTime || 0) - Number(a.lastTime || 0))
    .slice(0, WARM_RECENT_CHATS);
  for (const row of recent) {
    if (signal.aborted || restriction) return;
    const tail = await messageStore.tail(myMid, row.mid, WARM_PAGE);
    if (signal.aborted || restriction) return;
    if (!tail?.length) continue;
    await convertHistoryPage(tail, row.mid, owner, generation);
  }
}
// enil:warmrecent-end

const MEDIA_BACKFILL_DELAY_MS = 15_000;
const MEDIA_BACKFILL_STEP_MS = 750;
const MEDIA_BACKFILL_MAX_ITEMS = 250;
const MEDIA_BACKFILL_TAIL_PER_CHAT = 200;
let backfilledGeneration = -1;

export function resetMediaBackfillSession(): void {
  warmedGeneration = -1;
  backfilledGeneration = -1;
}

export async function backfillArchivedMedia(
  owner: Client,
  generation: number,
  archiveQueue: MediaArchiveQueueLike,
): Promise<void> {
  if (
    MEDIA_AUTO_DOWNLOAD_MODE === "off" ||
    backfilledGeneration === generation ||
    !sessionIsCurrent(owner, generation) ||
    restriction ||
    !messageWrapper
  ) {
    return;
  }
  const wrapFn = messageWrapper;
  const myMid = String(me.mid ?? "");
  if (!SEGMENT_RE.test(myMid)) return;
  const signal = automaticWorkSignal(owner, generation);
  const canContinue = () =>
    !signal.aborted && sessionIsCurrent(owner, generation) && !restriction;
  if (!canContinue()) return;
  backfilledGeneration = generation;

  if (!await waitForAutomaticWork(signal, MEDIA_BACKFILL_DELAY_MS)) return;
  if (!canContinue()) return;

  const dir = `${STATE_DIR}/messages/${myMid}`;
  const chatMids: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (!canContinue()) return;
      if (!entry.isFile || entry.isSymlink) continue;
      const m = JSONL_FILE_RE.exec(entry.name);
      if (m) chatMids.push(m[1]);
    }
  } catch {
    return;
  }
  if (!canContinue() || !chatMids.length) return;

  const now = Date.now();
  const cutoff = now - MEDIA_BACKFILL_WINDOW_MS;
  const policy: AutoDownloadPolicy = {
    mode: MEDIA_AUTO_DOWNLOAD_MODE,
    videoMaxBytes: MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
  };
  const candidates: BackfillCandidate<TalkMessage["raw"]>[] = [];

  for (const chatMid of chatMids) {
    if (!canContinue()) return;
    const tail = await messageStore.tail(
      myMid,
      chatMid,
      MEDIA_BACKFILL_TAIL_PER_CHAT,
    ).catch(() => null);
    if (!canContinue()) return;
    if (!tail?.length) continue;

    for (const item of tail) {
      const raw = item as unknown as TalkMessage["raw"];
      const createdTime = Number(raw?.createdTime ?? 0);
      if (!Number.isFinite(createdTime) || createdTime < cutoff) continue;
      const need = await resolveAutoDownloadNeed(raw, now, policy);
      if (!canContinue()) return;
      if (!need) continue;
      candidates.push({
        id: need.id,
        contentType: need.contentType,
        createdTime: need.createdTime,
        needPreview: need.needPreview,
        needOriginal: need.needOriginal,
        raw,
      });
    }
  }

  const ranked = rankBackfillCandidates(candidates, MEDIA_BACKFILL_MAX_ITEMS);
  if (!ranked.length) return;
  console.log(`[media] backfill: queued=${ranked.length}`);

  for (const item of ranked) {
    if (!canContinue()) return;
    while (archiveQueue.pendingCount() >= 2) {
      if (!await waitForAutomaticWork(signal, 250)) return;
      if (!canContinue()) return;
    }
    try {
      const need = await resolveAutoDownloadNeed(item.raw, Date.now(), policy);
      if (!canContinue()) return;
      if (!need || isRecalledOrDeleted(need.id)) continue;
      const tm = await wrapFn(item.raw, owner);
      if (!canContinue()) return;
      if (isRecalledOrDeleted(need.id)) continue;
      if (need.needPreview) {
        archiveQueue.enqueue(tm, need.id, true, owner, generation);
      }
      if (need.needOriginal && canContinue()) {
        archiveQueue.enqueue(tm, need.id, false, owner, generation);
      }
    } catch (error) {
      if (
        sessionIsCurrent(owner, generation) &&
        classifyLoginError(error) === "restricted"
      ) {
        haltForRestriction(error);
        return;
      }
    }
    if (!canContinue()) return;
    if (!await waitForAutomaticWork(signal, MEDIA_BACKFILL_STEP_MS)) return;
  }
}

export { warmRecentChats };
