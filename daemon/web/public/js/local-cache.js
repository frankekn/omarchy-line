// Persistent IndexedDB cache for last signed-in snapshot and recent chat
// histories, plus bounded media CacheStorage clearing helpers. Failure-safe:
// unavailable or quota-limited storage falls back silently to no-ops.
const DB_NAME = "enil-cache-v1";
const DB_VERSION = 1;
const STORE_META = "meta";
const STORE_SNAPSHOTS = "snapshots";
const STORE_HISTORIES = "histories";
const MEDIA_CACHE_NAME = "enil-media-v1";

export const MAX_CACHED_CHATS = 20;
export const MAX_CACHED_MESSAGES = 50;

function idbRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("idb error"));
  });
}

function txDone(tx) {
  const promise = new Promise((resolve, reject) => {
    if (!tx) {
      resolve();
      return;
    }
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };
    tx.oncomplete = () => finish(null);
    tx.onerror = () => finish(tx.error || new Error("idb tx error"));
    tx.onabort = () => finish(tx.error || new Error("idb tx aborted"));
  });
  // If an individual request rejects first, awaiting it skips `await done`;
  // mark `done` observed while still propagating rejection when awaited.
  promise.catch(() => {});
  return promise;
}

export function createLocalCache(
  profile = "default",
  idb = globalThis.indexedDB,
) {
  const scope = String(profile || "default");
  const metaKey = `lastAccount:${scope}`;
  let dbPromise = null;
  let epoch = 0;
  let writeSeq = 0;
  const activeWrites = new Map();

  function openDb() {
    if (!idb || typeof idb.open !== "function") return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      try {
        const req = idb.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          for (
            const name of [STORE_META, STORE_SNAPSHOTS, STORE_HISTORIES]
          ) {
            if (!db.objectStoreNames.contains(name)) {
              db.createObjectStore(name, { keyPath: "key" });
            }
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          if (typeof db.addEventListener === "function") {
            db.addEventListener("versionchange", () => {
              try {
                db.close();
              } catch { /* ignore */ }
              dbPromise = null;
            });
            db.addEventListener("close", () => {
              dbPromise = null;
            });
          } else {
            db.onversionchange = () => {
              try {
                db.close();
              } catch { /* ignore */ }
              dbPromise = null;
            };
          }
          resolve(db);
        };
        req.onerror = () => {
          dbPromise = null;
          resolve(null);
        };
        req.onblocked = () => {
          dbPromise = null;
          resolve(null);
        };
      } catch {
        dbPromise = null;
        resolve(null);
      }
    });
    return dbPromise;
  }

  function runCoalesced(coalesceKey, fn) {
    const existing = activeWrites.get(coalesceKey);
    if (existing) {
      existing.next = fn;
      return existing.promise;
    }
    const entry = { next: fn, promise: null };
    entry.promise = (async () => {
      while (entry.next) {
        const current = entry.next;
        entry.next = null;
        try {
          await current();
        } catch { /* ignore storage errors */ }
      }
    })().finally(() => {
      if (activeWrites.get(coalesceKey) === entry) {
        activeWrites.delete(coalesceKey);
      }
    });
    activeWrites.set(coalesceKey, entry);
    return entry.promise;
  }

  async function settlePendingWrites(prefix = "") {
    const waiting = [];
    for (const [key, entry] of activeWrites) {
      if (prefix && !key.startsWith(prefix)) continue;
      entry.next = null;
      waiting.push(entry.promise);
    }
    if (waiting.length) await Promise.allSettled(waiting);
  }

  function snapshotKey(account) {
    return `${scope}\0${String(account)}`;
  }

  function historyKey(account, chat) {
    return `${scope}\0${String(account)}\0${String(chat)}`;
  }

  async function loadCachedSnapshot() {
    try {
      const db = await openDb();
      if (!db) return null;
      const tx = db.transaction([STORE_META, STORE_SNAPSHOTS], "readonly");
      const done = txDone(tx);
      const meta = await idbRequest(tx.objectStore(STORE_META).get(metaKey));
      if (!meta || !meta.account) {
        await done;
        return null;
      }
      const account = String(meta.account);
      const snap = await idbRequest(
        tx.objectStore(STORE_SNAPSHOTS).get(snapshotKey(account)),
      );
      await done;
      if (!snap || typeof snap !== "object") return null;
      return {
        account,
        me: snap.me || null,
        chats: Array.isArray(snap.chats) ? snap.chats.slice() : [],
        chatList: snap.chatList || null,
      };
    } catch {
      return null;
    }
  }

  function saveCachedSnapshot(account, snapshot) {
    const acct = String(account || "");
    if (!acct || !snapshot || typeof snapshot !== "object") {
      return Promise.resolve();
    }
    const payload = {
      key: snapshotKey(acct),
      profile: scope,
      account: acct,
      me: snapshot.me || null,
      chats: Array.isArray(snapshot.chats) ? snapshot.chats.slice() : [],
      chatList: snapshot.chatList || null,
      updatedAt: Date.now(),
    };
    const capturedEpoch = epoch;
    return runCoalesced(`snapshot:${acct}`, async () => {
      if (capturedEpoch !== epoch) return;
      const db = await openDb();
      if (!db || capturedEpoch !== epoch) return;
      const tx = db.transaction([STORE_META, STORE_SNAPSHOTS], "readwrite");
      const done = txDone(tx);
      await Promise.all([
        idbRequest(
          tx.objectStore(STORE_META).put({
            key: metaKey,
            profile: scope,
            account: acct,
          }),
        ),
        idbRequest(tx.objectStore(STORE_SNAPSHOTS).put(payload)),
      ]);
      await done;
    });
  }

  async function loadCachedHistory(account, chat) {
    const acct = String(account || "");
    const chatId = String(chat || "");
    if (!acct || !chatId) return null;
    try {
      const db = await openDb();
      if (!db) return null;
      const tx = db.transaction([STORE_HISTORIES], "readonly");
      const done = txDone(tx);
      const rec = await idbRequest(
        tx.objectStore(STORE_HISTORIES).get(historyKey(acct, chatId)),
      );
      await done;
      return Array.isArray(rec?.messages) ? rec.messages.slice() : null;
    } catch {
      return null;
    }
  }

  function saveCachedHistory(account, chat, messages) {
    const acct = String(account || "");
    const chatId = String(chat || "");
    if (!acct || !chatId || !Array.isArray(messages)) return Promise.resolve();
    const confirmed = messages.filter((m) => m && !m.pending).slice(
      -MAX_CACHED_MESSAGES,
    );
    const key = historyKey(acct, chatId);
    const capturedEpoch = epoch;
    const seq = ++writeSeq;
    const now = Date.now();
    return runCoalesced(`history:${acct}\0${chatId}`, async () => {
      if (capturedEpoch !== epoch) return;
      const db = await openDb();
      if (!db || capturedEpoch !== epoch) return;
      const tx = db.transaction([STORE_HISTORIES], "readwrite");
      const done = txDone(tx);
      const store = tx.objectStore(STORE_HISTORIES);
      if (!confirmed.length) {
        await idbRequest(store.delete(key));
        await done;
        return;
      }
      await idbRequest(
        store.put({
          key,
          profile: scope,
          account: acct,
          chat: chatId,
          messages: confirmed,
          updatedAt: now,
          seq,
        }),
      );
      const all = await idbRequest(store.getAll());
      const mine = (Array.isArray(all) ? all : []).filter((r) =>
        r && r.profile === scope && r.account === acct
      );
      if (mine.length > MAX_CACHED_CHATS) {
        mine.sort((a, b) =>
          (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0) ||
          (Number(a.seq) || 0) - (Number(b.seq) || 0)
        );
        const deletions = [];
        while (mine.length > MAX_CACHED_CHATS) {
          const evicted = mine.shift();
          if (evicted?.key) {
            deletions.push(idbRequest(store.delete(evicted.key)));
          }
        }
        if (deletions.length) await Promise.all(deletions);
      }
      await done;
    });
  }

  async function clearAccountCache(account) {
    const acct = String(account || "");
    if (!acct) return;
    epoch++;
    await settlePendingWrites(`snapshot:${acct}`);
    await settlePendingWrites(`history:${acct}\0`);
    try {
      const db = await openDb();
      if (!db) return;
      const tx = db.transaction(
        [STORE_META, STORE_SNAPSHOTS, STORE_HISTORIES],
        "readwrite",
      );
      const done = txDone(tx);
      const metaStore = tx.objectStore(STORE_META);
      const meta = await idbRequest(metaStore.get(metaKey));
      if (meta?.account === acct) {
        await idbRequest(metaStore.delete(metaKey));
      }
      await idbRequest(
        tx.objectStore(STORE_SNAPSHOTS).delete(snapshotKey(acct)),
      );
      const histStore = tx.objectStore(STORE_HISTORIES);
      const all = await idbRequest(histStore.getAll());
      const deletions = [];
      for (const rec of Array.isArray(all) ? all : []) {
        if (rec && rec.profile === scope && rec.account === acct && rec.key) {
          deletions.push(idbRequest(histStore.delete(rec.key)));
        }
      }
      if (deletions.length) await Promise.all(deletions);
      await done;
    } catch { /* ignore storage errors */ }
  }

  async function clearAllLocalCache() {
    epoch++;
    await settlePendingWrites();
    try {
      const db = await openDb();
      if (!db) return;
      const tx = db.transaction(
        [STORE_META, STORE_SNAPSHOTS, STORE_HISTORIES],
        "readwrite",
      );
      const done = txDone(tx);
      await idbRequest(tx.objectStore(STORE_META).delete(metaKey));
      for (const storeName of [STORE_SNAPSHOTS, STORE_HISTORIES]) {
        const store = tx.objectStore(storeName);
        const all = await idbRequest(store.getAll());
        const deletions = [];
        for (const rec of Array.isArray(all) ? all : []) {
          if (rec && rec.profile === scope && rec.key) {
            deletions.push(idbRequest(store.delete(rec.key)));
          }
        }
        if (deletions.length) await Promise.all(deletions);
      }
      await done;
    } catch { /* ignore storage errors */ }
  }

  async function clearMediaCache() {
    try {
      await globalThis.caches?.delete?.(MEDIA_CACHE_NAME);
    } catch { /* ignore cache errors */ }
    try {
      const sw = globalThis.navigator?.serviceWorker;
      if (!sw) return;
      if (sw.controller?.postMessage) {
        sw.controller.postMessage({ type: "clear-media-cache" });
        return;
      }
      const reg = await sw.getRegistration?.();
      reg?.active?.postMessage?.({ type: "clear-media-cache" });
    } catch { /* ignore worker errors */ }
  }

  return {
    loadCachedSnapshot,
    saveCachedSnapshot,
    loadCachedHistory,
    saveCachedHistory,
    clearAccountCache,
    clearAllLocalCache,
    clearMediaCache,
  };
}
