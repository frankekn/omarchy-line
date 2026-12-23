// Per-(account, chat) serialized history store unifying the bounded in-memory
// cache, persistent IndexedDB reads/writes, epoch invalidation, and readerCount.
import {
  HISTORY_CACHE_MAX_CHATS,
  HISTORY_CACHE_MAX_MESSAGES,
  makeHistoryCache,
} from "./history-cache.js";
import { applyEvent as projectEvent } from "./protocol.js";

export function makeHistoryStore({
  loadCachedHistory,
  saveCachedHistory,
  maxChats = HISTORY_CACHE_MAX_CHATS,
  maxMessages = HISTORY_CACHE_MAX_MESSAGES,
}) {
  const cache = makeHistoryCache(maxChats, maxMessages);
  const chatEpochs = new Map();
  const hydratingReads = new Map();
  // The disk read behind each hydration, so opening a chat joins the read its
  // press began.
  const diskReads = new WeakMap();
  const writeChains = new Map();
  // Only complete snapshots waiting behind an earlier write are replaceable.
  // Hydration, cold projections and in-flight writes retain their order.
  const queuedSnapshots = new WeakMap();
  const pendingProjections = new Map();
  const readerCounts = new Map();
  let globalEpoch = 0;

  function keyFor(account, chat) {
    return `${account}\0${chat}`;
  }

  function chatEpoch(key) {
    return chatEpochs.get(key) || 0;
  }

  function bumpChatEpoch(key) {
    chatEpochs.set(key, chatEpoch(key) + 1);
  }

  function isCurrent(key, g, c) {
    return g === globalEpoch && chatEpoch(key) === c;
  }

  function readerCountFor(account, chat) {
    if (!chat) return 0;
    if (chat.startsWith("u")) return 1;
    return readerCounts.get(keyFor(account, chat)) || 0;
  }

  function setReaderCount(account, chat, count) {
    if (!account || !chat) return;
    readerCounts.set(keyFor(account, chat), Number(count) || 0);
  }

  function getSync(account, chat) {
    return cache.get(account, chat);
  }

  function isHydrating(account, chat) {
    if (!account || !chat) return false;
    return hydratingReads.has(keyFor(account, chat));
  }

  function trackWrite(key, promise) {
    if (!promise || typeof promise.then !== "function") return;
    const tracked = Promise.resolve(promise).catch(() => {}).finally(() => {
      if (writeChains.get(key) === tracked) writeChains.delete(key);
    });
    writeChains.set(key, tracked);
  }

  function hydrate(account, chat, onRows) {
    if (!account || !chat) return Promise.resolve();
    const key = keyFor(account, chat);
    const g = globalEpoch;
    const c = chatEpoch(key);
    const pendingWrite = writeChains.get(key);
    // A write queued since that read began may hold newer rows.
    const rawRead = pendingWrite
      ? pendingWrite.then(() =>
        cache.get(account, chat) || loadCachedHistory(account, chat)
      )
      : diskReads.get(hydratingReads.get(key)) ??
        Promise.resolve(loadCachedHistory(account, chat));
    const job = rawRead.then((rows) => {
      if (!isCurrent(key, g, c) || !Array.isArray(rows) || !rows.length) {
        return;
      }
      if (hydratingReads.get(key) !== job) return;
      hydratingReads.delete(key);
      cache.set(account, chat, rows);
      const snapshot = cache.get(account, chat) || rows.slice();
      onRows?.(snapshot);
    }).catch(() => {}).finally(() => {
      if (hydratingReads.get(key) === job) hydratingReads.delete(key);
    });
    hydratingReads.set(key, job);
    diskReads.set(job, rawRead);
    return job;
  }

  /**
   * Read a closed chat's saved rows into memory before it opens. This stays in
   * the browser: a daemon read would also ask LINE, and a press is not an open.
   */
  function warm(account, chat) {
    if (isHydrating(account, chat) || cache.get(account, chat)) return;
    void hydrate(account, chat);
  }

  function enqueueWrite(account, chat, key, g, c, rows) {
    const prevWrite = writeChains.get(key);
    if (!prevWrite) {
      const write = saveCachedHistory(account, chat, rows);
      trackWrite(key, write);
      return Promise.resolve(write).catch(() => {});
    }
    const waiting = queuedSnapshots.get(prevWrite);
    if (waiting && waiting.global === g && waiting.chat === c) {
      waiting.rows = rows;
      return prevWrite;
    }
    const snapshot = { global: g, chat: c, rows };
    const job = prevWrite.then(async () => {
      queuedSnapshots.delete(job);
      if (!isCurrent(key, g, c)) return;
      await saveCachedHistory(account, chat, snapshot.rows);
    }).catch(() => {}).finally(() => {
      if (writeChains.get(key) === job) writeChains.delete(key);
    });
    queuedSnapshots.set(job, snapshot);
    writeChains.set(key, job);
    return job;
  }

  function applyCachedTransform(account, chat, source, transform) {
    if (!Array.isArray(source) || !source.length) return null;
    const next = transform(source);
    if (!Array.isArray(next)) return null;
    cache.set(account, chat, next);
    if (!next.length) return [];
    return cache.get(account, chat) || next;
  }

  function mutate(account, chat, transform, onUpdated = null) {
    const key = keyFor(account, chat);
    const g = globalEpoch;
    const c = chatEpoch(key);
    if (!hydratingReads.has(key) && !(pendingProjections.get(key) > 0)) {
      const current = cache.get(account, chat);
      if (current) {
        const bounded = applyCachedTransform(account, chat, current, transform);
        if (!bounded) return Promise.resolve();
        return enqueueWrite(account, chat, key, g, c, bounded);
      }
    }
    const prevRead = hydratingReads.get(key);
    const prevWrite = writeChains.get(key);
    pendingProjections.set(key, (pendingProjections.get(key) || 0) + 1);
    let projectedDone = false;
    function finishProjection() {
      if (projectedDone) return;
      projectedDone = true;
      if (!isCurrent(key, g, c)) return;
      const next = (pendingProjections.get(key) || 0) - 1;
      if (next > 0) pendingProjections.set(key, next);
      else pendingProjections.delete(key);
    }
    const job = (async () => {
      if (prevWrite) await prevWrite;
      if (prevRead) await prevRead;
      if (!isCurrent(key, g, c)) return;
      const cached = cache.get(account, chat);
      let source = cached;
      if (!cached) {
        const stored = await loadCachedHistory(account, chat);
        if (!isCurrent(key, g, c)) {
          finishProjection();
          return;
        }
        source = stored;
      }
      const bounded = applyCachedTransform(account, chat, source, transform);
      finishProjection();
      if (!bounded) return;
      onUpdated?.(bounded.slice());
      await saveCachedHistory(account, chat, bounded);
    })().catch(() => {}).finally(() => {
      finishProjection();
      if (writeChains.get(key) === job) writeChains.delete(key);
    });
    writeChains.set(key, job);
    return job;
  }

  /**
   * @param {string} account
   * @param {string} chat
   * @param {object} event
   * @param {((rows: Array<Record<string, unknown>>) => void) | null} [onUpdated]
   */
  function applyEvent(account, chat, event, onUpdated = null) {
    if (!account || !chat || !event) return Promise.resolve();
    return mutate(
      account,
      chat,
      (rows) => {
        const next = projectEvent(
          rows,
          event,
          account,
          readerCountFor(account, chat),
        );
        if (event.kind === "read" && next === rows) return null;
        return next.filter((m) => m && !m.pending);
      },
      onUpdated,
    );
  }

  function replace(account, chat, messages) {
    if (!account || !chat || !Array.isArray(messages)) return Promise.resolve();
    const key = keyFor(account, chat);
    bumpChatEpoch(key);
    hydratingReads.delete(key);
    pendingProjections.delete(key);
    cache.set(account, chat, messages);
    const confirmed = messages.filter((m) => m && !m.pending);
    return enqueueWrite(
      account,
      chat,
      key,
      globalEpoch,
      chatEpoch(key),
      confirmed,
    );
  }

  function scrubStaleMediaPath(rows, id, stalePath) {
    if (!Array.isArray(rows) || !rows.length) return null;
    let changed = false;
    const next = rows.map((message) => {
      if (
        message && String(message.id || "") === id &&
        message.mediaPath === stalePath
      ) {
        changed = true;
        return { ...message, mediaPath: "" };
      }
      return message;
    });
    return changed ? next : null;
  }

  function clearMediaPath(account, chat, id, stalePath) {
    if (!account || !chat || !id || !stalePath) return Promise.resolve();
    return mutate(
      account,
      chat,
      (rows) => scrubStaleMediaPath(rows, id, stalePath),
    );
  }

  function removeChat(account, chat, persist = true) {
    if (!account || !chat) return Promise.resolve();
    const key = keyFor(account, chat);
    bumpChatEpoch(key);
    hydratingReads.delete(key);
    pendingProjections.delete(key);
    readerCounts.delete(key);
    cache.set(account, chat, []);
    if (!persist) return Promise.resolve();
    return enqueueWrite(account, chat, key, globalEpoch, chatEpoch(key), []);
  }

  function clear() {
    globalEpoch++;
    chatEpochs.clear();
    hydratingReads.clear();
    pendingProjections.clear();
    readerCounts.clear();
    cache.clear();
  }

  return {
    setReaderCount,
    getReaderCount: readerCountFor,
    getSync,
    isHydrating,
    hydrate,
    warm,
    applyEvent,
    replace,
    clearMediaPath,
    removeChat,
    clear,
  };
}
