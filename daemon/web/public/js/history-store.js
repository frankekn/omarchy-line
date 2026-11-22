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
  const writeChains = new Map();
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
    const rawRead = pendingWrite
      ? pendingWrite.then(() =>
        cache.get(account, chat) || loadCachedHistory(account, chat)
      )
      : Promise.resolve(loadCachedHistory(account, chat));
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
    const key = keyFor(account, chat);
    const rc = readerCountFor(account, chat);
    const g = globalEpoch;
    const c = chatEpoch(key);
    if (!hydratingReads.has(key) && !(pendingProjections.get(key) > 0)) {
      const updated = cache.apply(account, chat, event, rc);
      if (updated?.length) {
        const prevWrite = writeChains.get(key);
        if (!prevWrite) {
          const write = saveCachedHistory(account, chat, updated);
          trackWrite(key, write);
          return Promise.resolve(write).catch(() => {});
        }
        const job = prevWrite.then(async () => {
          if (!isCurrent(key, g, c)) return;
          await saveCachedHistory(account, chat, updated);
        }).catch(() => {}).finally(() => {
          if (writeChains.get(key) === job) writeChains.delete(key);
        });
        writeChains.set(key, job);
        return job;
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
      const currentRc = readerCountFor(account, chat);
      let updated = cache.apply(account, chat, event, currentRc);
      if (!updated) {
        const stored = await loadCachedHistory(account, chat);
        if (!isCurrent(key, g, c) || !Array.isArray(stored) || !stored.length) {
          return;
        }
        const projected = projectEvent(stored, event, account, currentRc)
          .filter((m) => m && !m.pending);
        if (!projected.length) return;
        cache.set(account, chat, projected);
        updated = cache.get(account, chat) || projected;
      }
      finishProjection();
      if (updated?.length) {
        onUpdated?.(updated.slice());
        await saveCachedHistory(account, chat, updated);
      }
    })().catch(() => {}).finally(() => {
      finishProjection();
      if (writeChains.get(key) === job) writeChains.delete(key);
    });
    writeChains.set(key, job);
    return job;
  }

  function replace(account, chat, messages) {
    if (!account || !chat || !Array.isArray(messages)) return Promise.resolve();
    const key = keyFor(account, chat);
    bumpChatEpoch(key);
    hydratingReads.delete(key);
    pendingProjections.delete(key);
    cache.set(account, chat, messages);
    const confirmed = messages.filter((m) => m && !m.pending);
    const g = globalEpoch;
    const c = chatEpoch(key);
    const prevWrite = writeChains.get(key);
    if (!prevWrite) {
      const write = saveCachedHistory(account, chat, confirmed);
      trackWrite(key, write);
      return Promise.resolve(write).catch(() => {});
    }
    const job = prevWrite.then(async () => {
      if (!isCurrent(key, g, c)) return;
      await saveCachedHistory(account, chat, confirmed);
    }).catch(() => {}).finally(() => {
      if (writeChains.get(key) === job) writeChains.delete(key);
    });
    writeChains.set(key, job);
    return job;
  }

  function clearMediaPath(account, chat, id, stalePath) {
    const rows = cache.get(account, chat);
    if (!Array.isArray(rows)) return;
    for (const message of rows) {
      if (
        String(message?.id || "") === id && message.mediaPath === stalePath
      ) {
        message.mediaPath = "";
      }
    }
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
    getSync,
    isHydrating,
    hydrate,
    applyEvent,
    replace,
    clearMediaPath,
    clear,
  };
}
