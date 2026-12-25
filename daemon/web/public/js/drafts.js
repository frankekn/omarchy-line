// Account-scoped draft and pending storage. The storage and shared model are
// injected.
import { dropQuote, dropQuotedText, dropRowQuote } from "./protocol.js";

const PREFIX = "enil.web.draft.v2:";
const LEGACY_KEY = "enil.web.drafts.v1";
const browserStorage = {
  get length() {
    return globalThis.localStorage.length;
  },
  key: (index) => globalThis.localStorage.key(index),
  getItem: (key) => globalThis.localStorage.getItem(key),
  setItem: (key, value) => globalThis.localStorage.setItem(key, value),
  removeItem: (key) => globalThis.localStorage.removeItem(key),
};
// A composer and each pending request have independent keys. Typing in one
// tab cannot replace another chat or an unrelated request in the same chat.
function editorKey(account, chat) {
  return PREFIX + encodeURIComponent(account) + ":" + encodeURIComponent(chat);
}
function storedKeys(storage) {
  return Array.from({ length: storage.length }, (_, i) => storage.key(i))
    .filter((key) => key?.startsWith(PREFIX));
}

/**
 * @param {ReturnType<typeof import("./model.js").createModel>} model
 * @param {Pick<Storage, "getItem" | "setItem" | "removeItem" | "length" | "key">} [storage]
 * @param {() => void} [onError]
 * @param {string} [profile]
 */
export function createDraftStore(
  model,
  storage = browserStorage,
  onError = () => {},
  profile = "default",
) {
  const lastKey = profile && profile !== "default"
    ? `enil.web.lastAccount:${profile}`
    : "enil.web.lastAccount";
  model.drafts = Object.create(null);
  const snapshots = new WeakMap();
  function snapshotFor(draft) {
    if (!snapshots.has(draft)) {
      snapshots.set(draft, { values: new Map(), embeddedPending: undefined });
    }
    return snapshots.get(draft);
  }

  function warn(deferred = false) {
    if (model.storageWarningShown) return;
    model.storageWarningShown = true;
    if (deferred) queueMicrotask(onError);
    else onError();
  }

  // Load the v1 fallback first, then overlay records already copied to v2.
  let legacy;
  try {
    legacy = JSON.parse(storage.getItem(LEGACY_KEY));
  } catch { /* A missing or malformed legacy store starts empty. */ }
  if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
    for (const [account, chats] of Object.entries(legacy)) {
      if (
        !account || !chats || typeof chats !== "object" || Array.isArray(chats)
      ) continue;
      for (const [chat, draft] of Object.entries(chats)) {
        if (
          chat && draft && typeof draft === "object" && !Array.isArray(draft)
        ) {
          Object.assign(chatDraft(account, chat), draft);
        }
      }
    }
  }
  try {
    for (const key of storedKeys(storage)) {
      let account, chat, requestId, raw, value;
      try {
        [account, chat, requestId] = key.slice(PREFIX.length).split(":").map(
          decodeURIComponent,
        );
        raw = storage.getItem(key);
        value = JSON.parse(raw);
      } catch {
        continue;
      }
      if (
        !account || !chat || !value || typeof value !== "object" ||
        Array.isArray(value)
      ) continue;
      const draft = chatDraft(account, chat);
      const snapshot = snapshotFor(draft);
      const migrating = Object.hasOwn(legacy?.[account] ?? {}, chat);
      if (requestId) {
        if (!Array.isArray(draft.pending)) draft.pending = [];
        if (migrating) {
          draft.pending = draft.pending.filter((row) =>
            row?.requestId !== requestId
          );
        }
        draft.pending.push(value);
      } else {
        snapshot.embeddedPending = value.pending;
        const pending = draft.pending;
        Object.assign(draft, value);
        if (Array.isArray(value.pending) && Array.isArray(pending)) {
          draft.pending = [
            ...value.pending,
            ...pending.filter((row) => row?.requestId),
          ];
        }
      }
      snapshot.values.set(key, raw);
      if (!migrating) snapshot.pending = draft.pending;
    }
    if (legacy) finishMigration();
  } catch {
    warn(true);
  }

  function persistChat(account, chat, draft) {
    const key = editorKey(account, chat);
    const snapshot = snapshotFor(draft);
    const previous = snapshot.values, next = new Map();
    const { pending, ...editor } = draft;
    // writePending replaces the row list. A keystroke only changes the editor.
    const pendingChanged = snapshot.pending !== pending;
    if (pendingChanged) {
      snapshot.embeddedPending = undefined;
      if (Array.isArray(pending)) {
        for (const row of pending) {
          if (row?.requestId) {
            next.set(
              key + ":" + encodeURIComponent(row.requestId),
              JSON.stringify(row),
            );
          } else (snapshot.embeddedPending ??= []).push(row);
        }
      } else snapshot.embeddedPending = pending;
    }
    if (snapshot.embeddedPending != null) {
      editor.pending = snapshot.embeddedPending;
    }
    if (editor.text || editor.reply || editor.pending) {
      next.set(key, JSON.stringify(editor));
    }
    // A confirmed/cancelled request must disappear even if another record
    // cannot be written because the origin is out of space.
    for (const keyToRemove of pendingChanged ? previous.keys() : [key]) {
      if (!previous.has(keyToRemove) || next.has(keyToRemove)) continue;
      storage.removeItem(keyToRemove);
      previous.delete(keyToRemove);
    }
    for (const [key, value] of next) {
      if (previous.get(key) === value) continue;
      storage.setItem(key, value);
      previous.set(key, value);
    }
    snapshot.pending = pending;
    if (!previous.size) {
      const chats = model.drafts[account];
      delete chats[chat];
      if (!Object.keys(chats).length) delete model.drafts[account];
    }
  }
  function persistAll() {
    for (const [account, chats] of Object.entries(model.drafts)) {
      for (const [chat, draft] of Object.entries(chats)) {
        persistChat(account, chat, draft);
      }
    }
  }
  // Release copied v1 chats in batches. A nearly full origin may have room
  // for some records but not for two complete copies of the old store.
  function finishMigration() {
    let copied = [];
    function checkpoint() {
      if (!copied.length) return;
      const remaining = JSON.parse(storage.getItem(LEGACY_KEY)) ?? {};
      for (const [account, chat] of copied) {
        const chats = remaining[account];
        if (!Object.hasOwn(remaining, account) || !chats) continue;
        delete chats[chat];
        if (!Object.keys(chats).length) delete remaining[account];
      }
      if (Object.keys(remaining).length) {
        storage.setItem(LEGACY_KEY, JSON.stringify(remaining));
      } else storage.removeItem(LEGACY_KEY);
      copied = [];
    }
    for (const [account, chats] of Object.entries(legacy)) {
      for (const chat of Object.keys(chats ?? {})) {
        const draft = model.drafts[account]?.[chat];
        if (draft) {
          try {
            persistChat(account, chat, draft);
          } catch {
            checkpoint();
            try {
              persistChat(account, chat, draft);
            } catch {
              warn(true);
              continue;
            }
          }
        }
        copied.push([account, chat]);
      }
    }
    checkpoint();
    legacy = JSON.parse(storage.getItem(LEGACY_KEY));
  }
  function saveStorage(account, chat) {
    try {
      // If a legacy chat could not migrate (e.g. quota), update that
      // fallback in place before trying again. Other rooms remain writable.
      if (
        account && chat && legacy && Object.hasOwn(legacy, account) &&
        Object.hasOwn(legacy[account] ?? {}, chat)
      ) {
        const remaining = JSON.parse(storage.getItem(LEGACY_KEY));
        if (
          remaining && Object.hasOwn(remaining, account) &&
          Object.hasOwn(remaining[account], chat)
        ) {
          remaining[account][chat] = model.drafts[account]?.[chat] ?? {};
          storage.setItem(LEGACY_KEY, JSON.stringify(remaining));
        }
        legacy = remaining;
        if (legacy) finishMigration();
      }
      if (!account || !chat) persistAll();
      else if (model.drafts[account]?.[chat]) {
        persistChat(account, chat, model.drafts[account][chat]);
      }
    } catch {
      warn();
    }
  }
  function isStoredEditorCurrent(account, chat) {
    const key = editorKey(account, chat);
    const draft = model.drafts[account]?.[chat];
    try {
      const previous = snapshots.get(draft)?.values.get(key) ?? null;
      const current = storage.getItem(key);
      if (previous === current) return true;
      // Another tab can move its caret without superseding a text sync.
      const before = JSON.parse(previous), after = JSON.parse(current);
      return (before?.text || "") === (after?.text || "") &&
        (before?.reply?.id || "") === (after?.reply?.id || "");
    } catch {
      return true;
    }
  }
  function readStoredEditor(account, chat) {
    try {
      const raw = storage.getItem(editorKey(account, chat));
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
  function chatDraft(
    account = model.account,
    chat = model.active,
    create = true,
  ) {
    if (!account || !chat) return null;
    if (!model.drafts[account] && create) {
      model.drafts[account] = Object.create(null);
    }
    const chats = model.drafts[account];
    if (!chats || typeof chats !== "object") return null;
    if (!chats[chat] && create) {
      chats[chat] = Object.assign(Object.create(null), {
        text: "",
        reply: null,
        pending: [],
      });
    }
    return chats[chat] || null;
  }
  function pendingFor(chat = model.active, account = model.account) {
    const pending = chatDraft(account, chat, false)?.pending;
    return Array.isArray(pending) ? pending : [];
  }
  function writePending(chat, rows, account = model.account) {
    const draft = chatDraft(account, chat);
    if (!draft) return;
    const kept = new Set(rows.map((row) => row.requestId));
    for (const old of Array.isArray(draft.pending) ? draft.pending : []) {
      if (old?.requestId && !kept.has(old.requestId)) {
        model.files.delete(old.requestId);
      }
    }
    delete snapshotFor(draft).pending;
    draft.pending = rows;
    saveStorage(account, chat);
  }
  function forgetPending(chat, requestId, account = model.account) {
    model.files.delete(requestId);
    const rows = pendingFor(chat, account);
    if (rows.some((m) => m.requestId === requestId)) {
      writePending(
        chat,
        rows.filter((m) => m.requestId !== requestId),
        account,
      );
    }
  }
  /**
   * Drops recalled or deleted text quoted by a chat's draft and its unsent
   * replies. Stored records are edited in place: another tab may own a newer
   * draft, which saving this tab's copy would replace.
   */
  function dropDraftQuotes(account, chat, ids) {
    const draft = chatDraft(account, chat, false);
    const snapshot = draft && snapshotFor(draft);
    const key = editorKey(account, chat);
    try {
      for (const stored of storedKeys(storage)) {
        if (stored !== key && !stored.startsWith(key + ":")) continue;
        const raw = storage.getItem(stored);
        let value;
        try {
          value = JSON.parse(raw);
        } catch {
          continue;
        }
        const next = { ...dropRowQuote(value, ids) };
        if (next.reply) next.reply = dropQuote(next.reply, ids);
        if (Array.isArray(next.pending)) {
          next.pending = dropQuotedText(next.pending, ids);
        }
        const text = JSON.stringify(next);
        if (text === raw) continue;
        storage.setItem(stored, text);
        if (snapshot?.values.get(stored) === raw) {
          snapshot.values.set(stored, text);
        }
      }
    } catch {
      warn();
    }
    if (!draft) return;
    if (draft.reply) draft.reply = dropQuote(draft.reply, ids);
    if (Array.isArray(draft.pending)) {
      const saved = snapshot.pending === draft.pending;
      draft.pending = dropQuotedText(draft.pending, ids);
      if (saved) snapshot.pending = draft.pending;
    }
    if (Array.isArray(snapshot.embeddedPending)) {
      snapshot.embeddedPending = dropQuotedText(snapshot.embeddedPending, ids);
    }
  }
  function setLastAccount(account) {
    try {
      storage.setItem(lastKey, account);
    } catch { /* saveStorage reports unavailable storage. */ }
  }
  function clearLastAccount(previous) {
    let account = previous;
    try {
      account ||= storage.getItem(lastKey) || "";
    } catch { /* no durable account */ }
    if (account) {
      for (const chat of Object.keys(model.drafts[account] ?? {})) {
        for (const row of pendingFor(chat, account)) {
          if (row?.requestId) model.files.delete(row.requestId);
        }
      }
      delete model.drafts[account];
      try {
        const prefix = PREFIX + encodeURIComponent(account) + ":";
        for (const key of storedKeys(storage)) {
          if (key.startsWith(prefix)) storage.removeItem(key);
        }
        const remaining = JSON.parse(storage.getItem(LEGACY_KEY));
        if (remaining && Object.hasOwn(remaining, account)) {
          delete remaining[account];
          if (Object.keys(remaining).length) {
            storage.setItem(LEGACY_KEY, JSON.stringify(remaining));
          } else storage.removeItem(LEGACY_KEY);
        }
        if (legacy) delete legacy[account];
      } catch {
        warn();
      }
    }
    try {
      storage.removeItem(lastKey);
    } catch { /* storage is unavailable */ }
    return account;
  }
  return {
    saveStorage,
    isStoredEditorCurrent,
    readStoredEditor,
    chatDraft,
    pendingFor,
    writePending,
    forgetPending,
    dropDraftQuotes,
    setLastAccount,
    clearLastAccount,
  };
}
