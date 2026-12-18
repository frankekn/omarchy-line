import { applyEvent } from "./protocol.js";

// Persistent IndexedDB cache for last signed-in snapshot and recent chat
// histories, plus bounded media CacheStorage clearing helpers.
const DB_NAME = "enil-cache-v1";
const DB_VERSION = 1;
const STORE_META = "meta";
const STORE_SNAPSHOTS = "snapshots";
const STORE_HISTORIES = "histories";
const MEDIA_CACHE_NAME = "enil-media-v1";

export const MAX_CACHED_CHATS = 20;
export const MAX_CACHED_MESSAGES = 50;
// At most one bridge replay page of version transitions, never bodies.
const MAX_REDACTIONS = 1_000;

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

async function storeKeys(store) {
  if (typeof store.getAllKeys !== "function") return [];
  const keys = await idbRequest(store.getAllKeys());
  return Array.isArray(keys) ? keys : [];
}

export function createLocalCache(
  profile = "default",
  idb = globalThis.indexedDB,
  markerStorage = undefined,
) {
  const scope = String(profile || "default");
  const metaKey = `lastAccount:${scope}`;
  const lruPrefix = `lru:${scope}\0`;
  const scopePrefix = `${scope}\0`;
  let dbPromise = null;
  let globalEpoch = 0;
  let writeSeq = 0;
  const accountEpochs = new Map();
  const activeWrites = new Map();
  const accountTxQueues = new Map();
  const historyClears = new Map();
  const markerPrefix = "enil.historyClear.v1:";
  const markerKey = (acct) => `${markerPrefix}${scopePrefix}${acct}`;
  // A tab may adopt a different version only if it retired its own rows
  // at exactly the same durable replay position.
  const nonce = () => crypto.getRandomValues(new Uint32Array(4)).join("-");
  const unobserved = Symbol("history metadata unavailable");
  const historyVersions = new Map();

  function forgetMarkers(matches, allProfiles = false) {
    const prefix = allProfiles ? markerPrefix : markerKey("");
    const pending = new Map();
    try {
      const storage = markerStorage ?? globalThis.localStorage;
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(prefix) && matches(key.slice(prefix.length))) {
          pending.set(key, storage.getItem(key));
        }
      }
    } catch { /* In-memory protection still applies. */ }
    const captured = new Map(historyClears);
    return () => {
      for (const [acct, gap] of captured) {
        if (matches(acct) && historyClears.get(acct) === gap) {
          historyClears.delete(acct);
        }
      }
      for (const acct of historyVersions.keys()) {
        if (matches(acct)) historyVersions.delete(acct);
      }
      try {
        const storage = markerStorage ?? globalThis.localStorage;
        for (const [key, token] of pending) {
          if (storage.getItem(key) === token) storage.removeItem(key);
        }
      } catch { /* Another sweep is safe on the next load. */ }
    };
  }

  // IndexedDB itself may be unavailable when a gap is detected. Keep a
  // separate, content-free marker until the history transaction commits.
  function historyGap(acct) {
    let gap = historyClears.get(acct);
    try {
      const token = (markerStorage ?? globalThis.localStorage).getItem(
        markerKey(acct),
      );
      if (token && token !== gap?.token) {
        // Concurrent tabs may both start a sweep before either observes
        // the other's marker. Only join a matching, locally retired gap.
        if (
          gap?.prefix && token.startsWith(gap.prefix)
        ) {
          gap.pending = true;
          gap.token = token;
        } else {
          gap = { pending: true, token };
          historyClears.set(acct, gap);
        }
      } else if (!token && gap?.token) {
        // Another page finished the same sweep. Do not delete its fresh rows.
        gap.pending = false;
      }
    } catch { /* Storage denied: retain the in-page guard. */ }
    return gap;
  }

  function accountEpoch(acct) {
    return accountEpochs.get(acct) || 0;
  }

  function captureEpoch(acct) {
    return { global: globalEpoch, account: accountEpoch(acct) };
  }

  function isStale(acct, captured) {
    return captured.global !== globalEpoch ||
      accountEpoch(acct) !== captured.account;
  }

  function openDb() {
    if (!idb || typeof idb.open !== "function") return Promise.resolve(null);
    if (dbPromise) return dbPromise;
    let req;
    try {
      req = idb.open(DB_NAME, DB_VERSION);
    } catch {
      // A synchronous open failure must not cache a permanently null DB.
      return Promise.resolve(null);
    }
    dbPromise = new Promise((resolve) => {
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

  function withAccountTx(acct, fn) {
    const prev = accountTxQueues.get(acct) || Promise.resolve();
    const job = prev.then(fn, fn).finally(() => {
      if (accountTxQueues.get(acct) === job) accountTxQueues.delete(acct);
    });
    accountTxQueues.set(acct, job);
    return job;
  }

  async function settlePendingWrites(prefix = "", acct = "") {
    const waiting = [];
    for (const [key, entry] of activeWrites) {
      if (prefix && !key.startsWith(prefix)) continue;
      entry.next = null;
      waiting.push(entry.promise);
    }
    if (acct) {
      const txPending = accountTxQueues.get(acct);
      if (txPending) waiting.push(txPending);
    } else if (!prefix) {
      for (const txPending of accountTxQueues.values()) {
        waiting.push(txPending);
      }
    }
    if (waiting.length) await Promise.allSettled(waiting);
  }

  function lruKey(account) {
    return `${lruPrefix}${String(account)}`;
  }

  function snapshotKey(account) {
    return `${scopePrefix}${String(account)}`;
  }

  function historyKey(account, chat) {
    return `${scopePrefix}${String(account)}\0${String(chat)}`;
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
    const captured = captureEpoch(acct);
    return runCoalesced(`snapshot:${acct}\0`, async () => {
      if (isStale(acct, captured)) return;
      const db = await openDb();
      if (!db || isStale(acct, captured)) return;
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
      const captured = captureEpoch(acct);
      // A message following deleteChat in one replay must not project onto
      // the pre-delete row while the deletion is still waiting for IndexedDB.
      const preceding = accountTxQueues.get(acct);
      if (preceding) await preceding.catch(() => {});
      const gap = historyGap(acct);
      if (gap?.pending) {
        await withAccountTx(acct, () => sweepHistories(acct, gap));
      }
      if (
        gap?.pending || gap !== historyClears.get(acct) ||
        isStale(acct, captured)
      ) return null;
      const db = await openDb();
      if (!db) return null;
      const tx = db.transaction([STORE_META, STORE_HISTORIES], "readonly");
      const done = txDone(tx);
      const [rec, lru] = await Promise.all([
        idbRequest(
          tx.objectStore(STORE_HISTORIES).get(historyKey(acct, chatId)),
        ),
        idbRequest(tx.objectStore(STORE_META).get(lruKey(acct))),
      ]);
      await done;
      if (gap !== historyGap(acct) || isStale(acct, captured)) {
        return null;
      }
      if ((lru || rec) && !historyVersions.has(acct)) {
        historyVersions.set(acct, diskVersion(lru) ?? unobserved);
      }
      return Array.isArray(rec?.messages) ? rec.messages.slice() : null;
    } catch {
      return null;
    }
  }

  // A missing metadata row is itself a baseline, distinct from a legacy
  // row with an empty version and from a version minted by a failed put.
  function diskVersion(lru) {
    return lru ? lru.version ?? "" : null;
  }

  function ownsVersion(acct, gap, version) {
    const owned = historyVersions.get(acct);
    return !historyVersions.has(acct) || owned === version ||
      (gap?.prefix && typeof owned === "string" &&
        owned.startsWith(gap.prefix) &&
        typeof version === "string" && version.startsWith(gap.prefix));
  }

  // Reserve an identity before the first snapshot. Otherwise an absent
  // metadata row after logout is indistinguishable from the original empty
  // database after an aborted put. No history is written in this transaction.
  async function reserveHistoryVersion(db, acct) {
    const tx = db.transaction([STORE_META], "readwrite");
    const done = txDone(tx);
    const meta = tx.objectStore(STORE_META);
    const key = lruKey(acct);
    const record = await idbRequest(meta.get(key));
    const version = diskVersion(record) ?? nonce();
    if (!record) {
      await idbRequest(
        meta.put({ key, account: acct, profile: scope, version }),
      );
    }
    await done;
    return version;
  }

  function saveCachedHistory(account, chat, messages) {
    const acct = String(account || "");
    const chatId = String(chat || "");
    if (!acct || !chatId || !Array.isArray(messages)) return Promise.resolve();
    const confirmed = messages.filter((m) => m && !m.pending).slice(
      -MAX_CACHED_MESSAGES,
    );
    const key = historyKey(acct, chatId);
    const acctHistPrefix = `${scopePrefix}${acct}\0`;
    const captured = captureEpoch(acct);
    const gap = historyGap(acct);
    const seq = ++writeSeq;
    const now = Date.now();
    return runCoalesced(
      `history:${acct}\0${chatId}`,
      () =>
        withAccountTx(acct, async () => {
          if (isStale(acct, captured)) return;
          // A failed first write must not leave the next attempt free to
          // adopt a version created by another tab in the meantime.
          const firstWrite = !historyVersions.has(acct);
          if (firstWrite) historyVersions.set(acct, unobserved);
          if (gap !== historyClears.get(acct)) return;
          if (gap?.pending) await sweepHistories(acct, gap);
          const db = await openDb();
          if (
            !db || gap?.pending || gap !== historyGap(acct) ||
            isStale(acct, captured)
          ) return;
          if (firstWrite) {
            const baseline = await reserveHistoryVersion(db, acct);
            if (isStale(acct, captured) || gap !== historyGap(acct)) return;
            historyVersions.set(acct, baseline);
          }
          const tx = db.transaction([STORE_META, STORE_HISTORIES], "readwrite");
          const done = txDone(tx);
          const metaStore = tx.objectStore(STORE_META);
          const histStore = tx.objectStore(STORE_HISTORIES);
          const lruRecord = await idbRequest(metaStore.get(lruKey(acct)));
          // Check under the same write lock as the put. A different tab may
          // have completed a sweep since this tab loaded the visible rows.
          if (isStale(acct, captured) || gap !== historyClears.get(acct)) {
            return;
          }
          const version = diskVersion(lruRecord);
          if (version === null || !ownsVersion(acct, gap, version)) return;
          const rememberVersion = () => {
            if (
              !isStale(acct, captured) && historyClears.get(acct) === gap
            ) historyVersions.set(acct, version);
          };
          let chats;
          if (Array.isArray(lruRecord?.chats)) {
            chats = lruRecord.chats.map((id) => String(id));
          } else {
            const existingKeys = await storeKeys(histStore);
            chats = existingKeys
              .filter((k) =>
                typeof k === "string" && k.startsWith(acctHistPrefix)
              )
              .map((k) => k.slice(acctHistPrefix.length));
          }
          chats = chats.filter((id) => id && id !== chatId);
          const ops = [];
          if (!confirmed.length) {
            ops.push(idbRequest(histStore.delete(key)));
            if (chats.length || version) {
              ops.push(
                idbRequest(metaStore.put({
                  key: lruKey(acct),
                  redactions: redactionLog(lruRecord),
                  version,
                  profile: scope,
                  account: acct,
                  chats,
                })),
              );
            } else {
              ops.push(idbRequest(metaStore.delete(lruKey(acct))));
            }
            await Promise.all(ops);
            await done;
            rememberVersion();
            return;
          }
          ops.push(
            idbRequest(
              histStore.put({
                key,
                profile: scope,
                account: acct,
                chat: chatId,
                messages: confirmed,
                updatedAt: now,
                seq,
              }),
            ),
          );
          chats.push(chatId);
          while (chats.length > MAX_CACHED_CHATS) {
            const evicted = chats.shift();
            if (evicted) {
              ops.push(idbRequest(histStore.delete(historyKey(acct, evicted))));
            }
          }
          ops.push(
            idbRequest(metaStore.put({
              key: lruKey(acct),
              redactions: redactionLog(lruRecord),
              version,
              profile: scope,
              account: acct,
              chats,
            })),
          );
          await Promise.all(ops);
          await done;
          rememberVersion();
        }),
    );
  }

  function redactionLog(lru) {
    if (Array.isArray(lru?.redactions)) return lru.redactions;
    // Upgrade the single [boot, stream, seq] position stored by older pages.
    const last = lru?.redaction;
    if (!last?.position) return [];
    try {
      const [boot, stream, seq] = JSON.parse(last.position);
      const position = redactionPosition({ seq }, boot, stream);
      if (position) {
        return [{ position, previous: last.previous, version: lru.version }];
      }
    } catch { /* An invalid legacy position cannot grant write access. */ }
    return [];
  }

  // Durable events can be replayed under a later boot. Live-only events
  // have no durable stream and may reuse a sequence after a restart.
  function redactionPosition(event, boot, stream) {
    if (!Number.isSafeInteger(event.seq) || event.seq <= 0) return null;
    if (stream) return JSON.stringify(["stream", stream, event.seq]);
    if (boot) return JSON.stringify(["boot", boot, event.seq]);
    return Number.isSafeInteger(event.at)
      ? JSON.stringify(["legacy", event.at, event.seq])
      : null;
  }

  // A page barred from replacing a newer snapshot still has to remove
  // recalled/deleted content. Project only that operation onto the row
  // currently on disk, under the write lock, without adopting its version.
  function redactCachedHistory(account, event, boot = "", stream = "") {
    const acct = String(account || "");
    const chat = String(event?.chat || "");
    if (
      !acct || !chat ||
      !["unsend", "deleteMessage", "deleteChat"].includes(event.kind)
    ) return Promise.resolve();
    const key = historyKey(acct, chat);
    // The active transaction is already ahead of this redaction. Drop any
    // snapshot it would otherwise enqueue after the redaction commits.
    const waiting = activeWrites.get(`history:${acct}\0${chat}`);
    if (waiting) waiting.next = null;
    const captured = captureEpoch(acct);
    const gap = historyGap(acct);
    async function redact() {
      const db = await openDb();
      if (isStale(acct, captured)) return;
      if (!db) throw new Error("History storage unavailable");
      const tx = db.transaction([STORE_META, STORE_HISTORIES], "readwrite");
      const done = txDone(tx);
      const store = tx.objectStore(STORE_HISTORIES);
      const meta = tx.objectStore(STORE_META);
      const [row, lru] = await Promise.all([
        idbRequest(store.get(key)),
        idbRequest(meta.get(lruKey(acct))),
      ]);
      const position = redactionPosition(event, boot, stream);
      const log = redactionLog(lru);
      const duplicate = position &&
        log.find((entry) => entry.position === position);
      if (duplicate) {
        // A peer may already have applied the entire batch. Advance exactly
        // one link, without re-deleting a chat that has since been revived.
        await done;
        if (
          !isStale(acct, captured) && historyClears.get(acct) === gap &&
          historyVersions.has(acct) &&
          ownsVersion(acct, gap, duplicate.previous)
        ) {
          historyVersions.set(acct, duplicate.version);
        }
        if (
          !historyVersions.has(acct) && !isStale(acct, captured) &&
          historyClears.get(acct) === gap
        ) {
          // With no prior baseline, seeing one duplicate proves nothing
          // about which other redactions this page has already applied.
          historyVersions.set(acct, unobserved);
        }
        return;
      }
      // An older page can lag beyond our bounded replay window. An already
      // removed target must not revoke the leading page's write permission.
      if (
        position && log.length >= MAX_REDACTIONS &&
        !ownsVersion(acct, gap, diskVersion(lru))
      ) {
        const [source, scopeId, seq] = JSON.parse(position);
        const [oldSource, oldScope, oldest] = JSON.parse(log[0].position);
        if (
          source === oldSource && scopeId === oldScope && seq < oldest &&
          !row?.messages?.some((m) =>
            event.kind === "deleteChat" ||
            (String(m.id) === String(event.messageId) &&
              (event.kind !== "unsend" || !m.unsent))
          )
        ) {
          await done;
          return;
        }
      }
      const messages = Array.isArray(row?.messages)
        ? applyEvent(row.messages, event, acct)
        : [];
      const previous = diskVersion(lru);
      const owned = ownsVersion(acct, gap, previous);
      const version = nonce();
      const redactions = position ? log.slice(1 - MAX_REDACTIONS) : log;
      if (position) redactions.push({ position, previous, version });
      const chats = (lru?.chats ?? []).filter((id) =>
        messages.length || id !== chat
      );
      await Promise.all([
        idbRequest(
          messages.length ? store.put({ ...row, messages }) : store.delete(key),
        ),
        idbRequest(
          meta.put({
            key: lruKey(acct),
            profile: scope,
            account: acct,
            chats,
            version,
            redactions,
          }),
        ),
        done,
      ]);
      if (
        owned && !isStale(acct, captured) && historyClears.get(acct) === gap
      ) historyVersions.set(acct, version);
    }
    return withAccountTx(acct, async () => {
      try {
        await redact();
      } catch {
        if (isStale(acct, captured) || historyClears.get(acct) !== gap) return;
        // Retry once in the same queue. If storage is still unavailable,
        // require a sweep before the next read without granting this stale
        // tab permission to write snapshots from before the deletion.
        try {
          await redact();
        } catch {
          if (!isStale(acct, captured) && historyClears.get(acct) === gap) {
            markHistoryGap(acct, null, false);
          }
        }
      }
    }).catch(() => {});
  }

  function markHistoryGap(acct, position, retired) {
    // The token also invalidates reads and writes started before this gap.
    const prefix =
      position?.boot && position.streamId && Number.isSafeInteger(position.seq)
        ? JSON.stringify([position.boot, position.streamId, position.seq]) + ":"
        : "";
    const token = prefix + nonce();
    const gap = { pending: true, token: "", prefix, version: token };
    try {
      const storage = markerStorage ?? globalThis.localStorage;
      const existing = storage.getItem(markerKey(acct));
      if (prefix && existing?.startsWith(prefix)) {
        gap.token = existing;
      } else {
        storage.setItem(markerKey(acct), token);
        gap.token = token;
      }
    } catch { /* Storage denied: still invalidate this page. */ }
    historyVersions.set(acct, retired ? gap.token || token : unobserved);
    historyClears.set(acct, gap);
    return gap;
  }

  /** @param {{boot: string, streamId: string, seq: number}} [position] */
  function clearCachedHistories(account, position) {
    const acct = String(account || "");
    if (!acct) return Promise.resolve();
    const gap = markHistoryGap(acct, position, true);
    void settlePendingWrites(`history:${acct}\0`, acct);
    return withAccountTx(acct, () => sweepHistories(acct, gap)).catch(() => {});
  }

  // Run only inside the account queue. A failed attempt leaves the token
  // pending, so the next read or write retries before touching stale rows.
  async function sweepHistories(acct, gap) {
    if (!gap.pending || historyClears.get(acct) !== gap) return;
    const db = await openDb();
    if (!db) return;
    const tx = db.transaction([STORE_META, STORE_HISTORIES], "readwrite");
    const done = txDone(tx);
    const histories = tx.objectStore(STORE_HISTORIES);
    const prefix = `${scopePrefix}${acct}\0`;
    const keys = await storeKeys(histories);
    // The transaction may have queued behind a sweep in another tab.
    if (historyGap(acct) !== gap || !gap.pending) return;
    const removals = [
      idbRequest(
        tx.objectStore(STORE_META).put({
          key: lruKey(acct),
          profile: scope,
          account: acct,
          chats: [],
          version: gap.token || gap.version,
        }),
      ),
    ];
    for (const key of keys) {
      if (typeof key === "string" && key.startsWith(prefix)) {
        removals.push(idbRequest(histories.delete(key)));
      }
    }
    await Promise.all(removals);
    await done;
    gap.pending = false;
    if (gap.token) {
      try {
        const storage = markerStorage ?? globalThis.localStorage;
        if (storage.getItem(markerKey(acct)) === gap.token) {
          storage.removeItem(markerKey(acct));
        }
      } catch { /* The sweep committed. A new page may repeat it. */ }
    }
  }

  async function clearAccountCache(account) {
    const acct = String(account || "");
    if (!acct) return;
    const forget = forgetMarkers((id) => id === acct);
    accountEpochs.set(acct, accountEpoch(acct) + 1);
    await settlePendingWrites(`snapshot:${acct}\0`, acct);
    await settlePendingWrites(`history:${acct}\0`, acct);
    try {
      const db = await openDb();
      if (!db) return;
      const tx = db.transaction(
        [STORE_META, STORE_SNAPSHOTS, STORE_HISTORIES],
        "readwrite",
      );
      const done = txDone(tx);
      const metaStore = tx.objectStore(STORE_META);
      const deletions = [];
      const meta = await idbRequest(metaStore.get(metaKey));
      if (meta?.account === acct) {
        deletions.push(idbRequest(metaStore.delete(metaKey)));
      }
      deletions.push(idbRequest(metaStore.delete(lruKey(acct))));
      deletions.push(
        idbRequest(tx.objectStore(STORE_SNAPSHOTS).delete(snapshotKey(acct))),
      );
      const histStore = tx.objectStore(STORE_HISTORIES);
      const histPrefix = `${scopePrefix}${acct}\0`;
      const keys = await storeKeys(histStore);
      for (const k of keys) {
        if (typeof k === "string" && k.startsWith(histPrefix)) {
          deletions.push(idbRequest(histStore.delete(k)));
        }
      }
      if (deletions.length) await Promise.all(deletions);
      await done;
      forget();
    } catch { /* ignore storage errors */ }
  }

  // The account a cached key belongs to, or "" when it is not this profile's.
  function keyAccount(key, prefix) {
    if (typeof key !== "string" || !key.startsWith(prefix)) return "";
    return key.slice(prefix.length).split("\0")[0];
  }

  async function otherAccounts(stores, current) {
    const [metaStore, snapStore, histStore] = stores;
    const [meta, metaKeys, snapKeys, histKeys] = await Promise.all([
      idbRequest(metaStore.get(metaKey)),
      storeKeys(metaStore),
      storeKeys(snapStore),
      storeKeys(histStore),
    ]);
    const found = new Set([
      String(meta?.account || ""),
      ...metaKeys.map((k) => keyAccount(k, lruPrefix)),
      ...snapKeys.map((k) => keyAccount(k, scopePrefix)),
      ...histKeys.map((k) => keyAccount(k, scopePrefix)),
    ]);
    found.delete("");
    found.delete(current);
    return {
      accounts: found,
      meta,
      metaKeys,
      snapKeys,
      histKeys,
    };
  }

  // Remove this profile's copies of every account except `account`, which the
  // daemon just confirmed. Resolves true when another account's copies were
  // found. When there are none it only reads keys; other profiles keep their
  // accounts.
  async function clearOtherAccountCaches(account) {
    const current = String(account || "");
    if (!current) return false;
    const forget = forgetMarkers((id) => id !== current);
    const stores = (tx) => [
      tx.objectStore(STORE_META),
      tx.objectStore(STORE_SNAPSHOTS),
      tx.objectStore(STORE_HISTORIES),
    ];
    const db = await openDb();
    if (!db) return false;
    const readTx = db.transaction(
      [STORE_META, STORE_SNAPSHOTS, STORE_HISTORIES],
      "readonly",
    );
    const readDone = txDone(readTx);
    const { accounts } = await otherAccounts(stores(readTx), current);
    await readDone;
    if (!accounts.size) {
      forget();
      return false;
    }
    for (const acct of accounts) {
      await settlePendingWrites(`snapshot:${acct}\0`, acct);
      await settlePendingWrites(`history:${acct}\0`, acct);
    }
    const tx = db.transaction(
      [STORE_META, STORE_SNAPSHOTS, STORE_HISTORIES],
      "readwrite",
    );
    const done = txDone(tx);
    const txStores = stores(tx);
    const [metaStore, snapStore, histStore] = txStores;
    const seen = await otherAccounts(txStores, current);
    const deletions = [];
    if (seen.accounts.has(String(seen.meta?.account || ""))) {
      deletions.push(idbRequest(metaStore.delete(metaKey)));
    }
    const sweep = (store, keys, prefix) => {
      for (const k of keys) {
        if (seen.accounts.has(keyAccount(k, prefix))) {
          deletions.push(idbRequest(store.delete(k)));
        }
      }
    };
    sweep(metaStore, seen.metaKeys, lruPrefix);
    sweep(snapStore, seen.snapKeys, scopePrefix);
    sweep(histStore, seen.histKeys, scopePrefix);
    await Promise.all(deletions);
    await done;
    forget();
    return true;
  }

  async function clearAllLocalCache() {
    const forget = forgetMarkers(() => true);
    globalEpoch++;
    accountEpochs.clear();
    await settlePendingWrites();
    try {
      const db = await openDb();
      if (!db) return;
      const tx = db.transaction(
        [STORE_META, STORE_SNAPSHOTS, STORE_HISTORIES],
        "readwrite",
      );
      const done = txDone(tx);
      const metaStore = tx.objectStore(STORE_META);
      const snapStore = tx.objectStore(STORE_SNAPSHOTS);
      const histStore = tx.objectStore(STORE_HISTORIES);
      const [metaKeys, snapKeys, histKeys] = await Promise.all([
        storeKeys(metaStore),
        storeKeys(snapStore),
        storeKeys(histStore),
      ]);
      const deletions = [idbRequest(metaStore.delete(metaKey))];
      for (const k of metaKeys) {
        if (typeof k === "string" && k.startsWith(lruPrefix)) {
          deletions.push(idbRequest(metaStore.delete(k)));
        }
      }
      for (const k of snapKeys) {
        if (typeof k === "string" && k.startsWith(scopePrefix)) {
          deletions.push(idbRequest(snapStore.delete(k)));
        }
      }
      for (const k of histKeys) {
        if (typeof k === "string" && k.startsWith(scopePrefix)) {
          deletions.push(idbRequest(histStore.delete(k)));
        }
      }
      await Promise.all(deletions);
      await done;
      forget();
    } catch { /* ignore storage errors */ }
  }

  async function clearAllProfilesLocalCache() {
    const forget = forgetMarkers(() => true, true);
    globalEpoch++;
    accountEpochs.clear();
    await settlePendingWrites();
    try {
      const db = await openDb();
      if (!db) return;
      const tx = db.transaction(
        [STORE_META, STORE_SNAPSHOTS, STORE_HISTORIES],
        "readwrite",
      );
      const done = txDone(tx);
      const stores = [
        tx.objectStore(STORE_META),
        tx.objectStore(STORE_SNAPSHOTS),
        tx.objectStore(STORE_HISTORIES),
      ];
      const deletions = [];
      for (const store of stores) {
        if (typeof store.clear === "function") {
          deletions.push(idbRequest(store.clear()));
        } else {
          const keys = await storeKeys(store);
          for (const k of keys) deletions.push(idbRequest(store.delete(k)));
        }
      }
      await Promise.all(deletions);
      await done;
      forget();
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
    redactCachedHistory,
    clearCachedHistories,
    clearAccountCache,
    clearOtherAccountCaches,
    clearAllLocalCache,
    clearAllProfilesLocalCache,
    clearMediaCache,
  };
}
