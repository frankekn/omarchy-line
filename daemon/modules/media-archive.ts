/**
 * Background media archival planning and bounded queue.
 *
 * Pure policy + queue mechanics with no direct imports from env/state/session
 * so unit tests can exercise all planning branches, concurrency caps, dedup,
 * and restriction halts without a live LINE session.
 */

export const INCOMING_MEDIA_QUEUE_MAX = 32;

export type MediaAutoDownloadMode = "default" | "all" | "off";

export interface AutoDownloadPolicy {
  mode: MediaAutoDownloadMode;
  videoMaxBytes: number;
}

export interface AutoDownloadTarget {
  id: string;
  contentType: string;
  mediaState: string;
  previewable: boolean;
  fileSize?: number;
  isE2ee: boolean;
  hasCachedPreview?: boolean;
  hasCachedOriginal?: boolean;
}

export function isE2eeRaw(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const chunks = (raw as { chunks?: unknown }).chunks;
  return Array.isArray(chunks) && chunks.length > 0;
}

export function planAutoDownloads(
  target: AutoDownloadTarget,
  policy: AutoDownloadPolicy,
): { preview: boolean; original: boolean } {
  if (target.mediaState !== "ok") return { preview: false, original: false };

  if (policy.mode === "off") {
    return {
      preview: target.contentType === "IMAGE" &&
        target.previewable &&
        !target.hasCachedPreview,
      original: false,
    };
  }

  switch (target.contentType) {
    case "IMAGE":
      if (target.isE2ee) {
        return {
          preview: false,
          original: !target.hasCachedOriginal && !target.hasCachedPreview,
        };
      }
      return {
        preview: target.previewable && !target.hasCachedPreview,
        original: !target.hasCachedOriginal,
      };
    case "FILE":
    case "AUDIO":
      return {
        preview: false,
        original: !target.hasCachedOriginal,
      };
    case "VIDEO": {
      const preview = target.previewable && !target.hasCachedPreview;
      // A finite cap requires a known positive size. Manual downloads and
      // genuine thumbnails do not depend on the original's size.
      const size = target.fileSize;
      const withinLimit = policy.mode === "all" ||
        policy.videoMaxBytes === Infinity ||
        (size !== undefined && Number.isFinite(size) && size > 0 &&
          size <= policy.videoMaxBytes);
      return {
        preview,
        original: !target.hasCachedOriginal && withinLimit,
      };
    }
    default:
      return { preview: false, original: false };
  }
}

export interface MediaArchiveQueueDeps<TOwner, TMsg> {
  maxQueued?: number;
  limit: <T>(fn: () => Promise<T>) => Promise<T>;
  isRestricted: () => boolean;
  isSessionCurrent: (owner: TOwner, generation: number) => boolean;
  workSignal: (owner: TOwner, generation: number) => AbortSignal;
  isRecalled?: (id: string) => boolean;
  fetchMedia: (
    tm: TMsg,
    id: string,
    preview: boolean,
    signal: AbortSignal,
  ) => Promise<{ path: string } | { error: Error }>;
  classifyError: (error: unknown) => string;
  onRestricted: (error: unknown) => void;
  onGone?: (id: string, error: Error) => void;
}

export interface MediaArchiveQueue<TOwner, TMsg> {
  enqueue(
    tm: TMsg,
    id: string,
    preview: boolean,
    owner: TOwner,
    generation: number,
  ): boolean;
  pendingCount(): number;
}

export function createMediaArchiveQueue<TOwner, TMsg>(
  deps: MediaArchiveQueueDeps<TOwner, TMsg>,
): MediaArchiveQueue<TOwner, TMsg> {
  const maxQueued = deps.maxQueued ?? INCOMING_MEDIA_QUEUE_MAX;
  const activeKeys = new Map<string, AbortSignal>();
  let queued = 0;

  function enqueue(
    tm: TMsg,
    id: string,
    preview: boolean,
    owner: TOwner,
    generation: number,
  ): boolean {
    if (!id) return false;
    if (
      deps.isRestricted() || !deps.isSessionCurrent(owner, generation) ||
      deps.isRecalled?.(id)
    ) {
      return false;
    }
    if (queued >= maxQueued) return false;
    const key = `${id}:${preview ? "p" : "o"}`;
    const signal = deps.workSignal(owner, generation);
    if (
      signal.aborted || activeKeys.has(key) && !activeKeys.get(key)?.aborted
    ) return false;
    const live = () =>
      !signal.aborted && !deps.isRestricted() &&
      deps.isSessionCurrent(owner, generation);
    function failed(error: unknown) {
      if (
        deps.isSessionCurrent(owner, generation) &&
        deps.classifyError(error) === "restricted"
      ) {
        deps.onRestricted(error);
      } else if (live() && error instanceof Error) deps.onGone?.(id, error);
    }
    activeKeys.set(key, signal);
    queued++;
    void deps.limit(async () => {
      try {
        if (!live() || deps.isRecalled?.(id)) return;
        const cached = await deps.fetchMedia(tm, id, preview, signal);
        if ("error" in cached) failed(cached.error);
      } catch (error) {
        failed(error);
      } finally {
        if (activeKeys.get(key) === signal) activeKeys.delete(key);
        queued = Math.max(0, queued - 1);
      }
    }).catch(() => {});

    return true;
  }

  return {
    enqueue,
    pendingCount: () => queued,
  };
}

export const MEDIA_BACKFILL_WINDOW_MS = 7 * 86_400_000;

export interface BackfillCandidate<TRaw> {
  id: string;
  contentType: string;
  createdTime: number;
  needPreview: boolean;
  needOriginal: boolean;
  raw: TRaw;
}

/**
 * Prioritize attachments that lack any local fallback (`FILE`, `VIDEO`, `AUDIO`)
 * before `IMAGE`, and within each tier download oldest-unexpired items first so
 * attachments closest to LINE's 7-day expiry are rescued first.
 */
export function rankBackfillCandidates<TRaw>(
  candidates: readonly BackfillCandidate<TRaw>[],
  maxItems: number,
): BackfillCandidate<TRaw>[] {
  const cap = Number.isInteger(maxItems) && maxItems > 0 ? maxItems : 0;
  if (cap === 0 || candidates.length === 0) return [];
  const seen = new Set<string>();
  const unique: BackfillCandidate<TRaw>[] = [];
  for (const item of candidates) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  const priority = (contentType: string) => contentType === "IMAGE" ? 1 : 0;
  unique.sort((a, b) => {
    const tierDiff = priority(a.contentType) - priority(b.contentType);
    if (tierDiff !== 0) return tierDiff;
    return a.createdTime - b.createdTime;
  });
  return unique.slice(0, cap);
}
