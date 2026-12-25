// Bounded preview request lifecycle: cache writes, stale path invalidation,
// generation and account guards, single stale retry, and note failure backoff.
import { PREVIEW_CACHE_MAX, putPreview } from "./preview-cache.js";
import { isRestricted } from "./model.js";

const NOTE_RETRY_MS = 5 * 60_000;

function accountKey(account, id) {
  return `${account}\0${id}`;
}

export function makePreviewLoader({
  model,
  command,
  isTransportReady,
  visiblePreviewIds,
  updatePreviewRow,
  deferPreview,
  clearMediaPath,
}) {
  // Remember invalidations across a quiet resync. The view retries by id
  // only, after the stale path has already been cleared from local history.
  const previewRetries = new Map();
  // The daemon returns the same preview failure for inaccessible and missing
  // notes. Avoid requesting the same picture on every quick chat switch.
  const noteFailures = new Map();
  let previewGeneration = 0;

  function isTransportOffline() {
    return Boolean(
      ((model.bootstrapState || model.everConnected) && !model.connected) ||
        (model.connected && isTransportReady?.() === false),
    );
  }

  function reset() {
    previewGeneration++;
    previewRetries.clear();
    noteFailures.clear();
    model.previews.clear();
    model.previewPending.clear();
  }

  function pruneFailures() {
    const currentNow = Date.now();
    for (const [id, path] of model.previews) {
      const key = accountKey(model.account, id);
      if (!path && (noteFailures.get(key) ?? -Infinity) <= currentNow) {
        model.previews.delete(id);
        noteFailures.delete(key);
      }
    }
  }

  function clearStaleMediaPath(account, chat, id, stalePath) {
    clearMediaPath?.(account, chat, id, stalePath);
    if (
      model.account === account && model.active === chat &&
      Array.isArray(model.messages)
    ) {
      model.messages = model.messages.map((message) =>
        message && String(message.id || "") === id &&
          message.mediaPath === stalePath
          ? { ...message, mediaPath: "" }
          : message
      );
    }
  }

  function rememberBounded(map, key, value) {
    map.delete(key);
    map.set(key, value);
    if (map.size > PREVIEW_CACHE_MAX) map.delete(map.keys().next().value);
  }

  function invalidateStalePath(account, chat, id, stalePath, retryKey) {
    if (model.previews.get(id) === stalePath) model.previews.delete(id);
    clearStaleMediaPath(account, chat, id, stalePath);
    if (previewRetries.get(retryKey) === "requested") {
      if (!model.previews.has(id)) model.previews.set(id, "");
      if (model.active === chat) updatePreviewRow?.(id);
      return false;
    }
    return true;
  }

  /** Settles when the answer is in. Nothing to wait for without a request. */
  function requestPreview(id, chat, stalePath = "") {
    if (!id || model.previewPending.has(id)) return;
    const generation = previewGeneration;
    const account = model.account;
    const key = accountKey(account, id);
    if (isRestricted(model.state)) {
      // Ask again after the restriction lifts, still replacing a dead file.
      if (stalePath && previewRetries.get(key) !== "requested") {
        rememberBounded(previewRetries, key, "deferred");
      }
      if (model.active === chat) deferPreview?.(id, chat);
      return;
    }
    const invalidate = Boolean(stalePath) ||
      previewRetries.get(key) === "deferred";
    if (stalePath && !invalidateStalePath(account, chat, id, stalePath, key)) {
      return;
    }
    if (!invalidate && model.previews.has(id)) return;
    if (isTransportOffline()) {
      if (invalidate) rememberBounded(previewRetries, key, "deferred");
      if (model.active === chat) {
        deferPreview?.(id, chat);
        if (stalePath) updatePreviewRow?.(id);
      }
      return;
    }
    if (invalidate) rememberBounded(previewRetries, key, "requested");
    const note = model.active === chat && Array.isArray(model.messages) &&
      model.messages.some((row) =>
        row?.postEvent?.kind === "note" && !row.unsent && String(row.id) === id
      );
    model.previewPending.add(id);
    if (invalidate && model.active === chat) updatePreviewRow?.(id);

    function remember(path) {
      if (generation !== previewGeneration || model.account !== account) {
        return;
      }
      const inActiveChat = model.active === chat;
      const visible = model.previews.size >= PREVIEW_CACHE_MAX
        ? visiblePreviewIds?.() ?? new Set()
        : new Set();
      const evicted = [];
      if (!putPreview(model.previews, id, path, visible, evicted)) {
        if (inActiveChat) deferPreview?.(id, chat);
        return;
      }
      for (const victim of evicted) updatePreviewRow?.(victim);
      if (inActiveChat) updatePreviewRow?.(id);
    }

    const args = invalidate
      ? { chat, messageId: id, invalidate: true }
      : { chat, messageId: id };
    return command("preview", args).then((data) => {
      if (generation !== previewGeneration) return;
      model.previewPending.delete(id);
      if (model.account !== account) return;
      noteFailures.delete(key);
      remember(data?.path ? String(data.path) : "");
    }).catch((error) => {
      if (generation !== previewGeneration) return;
      model.previewPending.delete(id);
      if (model.account !== account) return;
      const offlineOrResync = Boolean(
        error?.offline || error?.resync || error?.unsent || error?.ambiguous ||
          isTransportOffline(),
      );
      if (offlineOrResync) {
        if (invalidate) rememberBounded(previewRetries, key, "deferred");
        if (model.active === chat) {
          deferPreview?.(id, chat);
          updatePreviewRow?.(id);
        }
        return;
      }
      if (note) rememberBounded(noteFailures, key, Date.now() + NOTE_RETRY_MS);
      remember("");
    });
  }

  return {
    requestPreview,
    pruneFailures,
    reset,
  };
}
