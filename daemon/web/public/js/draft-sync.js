// Shared draft synchronization with the daemon: debounced writes, hide flush,
// own-echo suppression, remote hydration, and draftsList merge concurrency.

const DRAFT_SYNC_DELAY_MS = 400;

export function makeDraftSync(deps) {
  const {
    model,
    sync,
    chatDraft,
    saveStorage,
    isStoredEditorCurrent,
    readStoredEditor,
    isComposing,
    onActiveDraftHydrated,
    onSuggestions,
  } = deps;
  const lastSynced = new Map();
  // draftSet writes still awaiting their own "set" event echo, per chat. The
  // echo can arrive after the composer was sent and cleared; it must not
  // restore the text that was just sent.
  const ownEchoes = new Map();
  // One entry owns its debounce timer and write promise. Replacing the
  // entry retires an older completion even if the user retyped the same text.
  const pendingSync = new Map();
  let echoEpoch = 0;
  let refreshing = null;
  let deferredDraft = null;

  function getCommand() {
    const command = deps.command;
    return typeof command === "function" ? command : null;
  }

  // Consumes one pending echo of this client's own draftSet, if any.
  function takeOwnEcho(chat, sig) {
    const echoes = ownEchoes.get(chat);
    const index = echoes ? echoes.indexOf(sig) : -1;
    if (index < 0) return false;
    echoes.splice(index, 1);
    if (!echoes.length) ownEchoes.delete(chat);
    return true;
  }

  function clearDeferredDraft(account, chat) {
    if (
      deferredDraft && deferredDraft.account === account &&
      deferredDraft.draft.chat === chat
    ) {
      deferredDraft = null;
    }
  }

  function dispatchWrite(key, entry, command) {
    const { account, chat, text, replyTo, sig } = entry;
    const isClear = !text && !replyTo;
    const writeEchoEpoch = echoEpoch;
    clearDeferredDraft(account, chat);
    if (!isClear) {
      const echoes = ownEchoes.get(chat) ?? [];
      echoes.push(sig);
      ownEchoes.set(chat, echoes);
    }
    // Once this write is in flight, reverting to the last acknowledged
    // value needs a new write too.
    lastSynced.delete(chat);
    let raw;
    try {
      if (isClear) {
        raw = command("draftClear", { chat });
      } else {
        raw = command("draftSet", {
          chat,
          text,
          ...(replyTo ? { replyTo } : {}),
          source: "human",
        });
      }
    } catch (error) {
      raw = Promise.reject(error);
    }
    entry.promise = Promise.resolve(raw).then(() => {
      if (pendingSync.get(key) !== entry) return;
      pendingSync.delete(key);
      if (model.account === account) lastSynced.set(chat, sig);
    }).catch(() => {
      if (!isClear && echoEpoch === writeEchoEpoch) takeOwnEcho(chat, sig);
      entry.promise = null;
    });
    return entry.promise;
  }

  function syncDraftToDaemon(chat, text, replyTo) {
    const account = model.account;
    const command = getCommand();
    if (!chat || !account || !command) return;
    const key = `${account}\0${chat}`;
    const sig = `${account}\0${text}\0${replyTo}`;
    const previous = pendingSync.get(key);
    if (previous?.sig === sig && (previous.timer != null || previous.promise)) {
      return;
    }
    if (previous?.timer != null) clearTimeout(previous.timer);
    if (lastSynced.get(chat) === sig && !pendingSync.has(key)) {
      return;
    }
    const entry = {
      account,
      chat,
      text,
      replyTo,
      sig,
      timer: null,
      promise: null,
    };
    pendingSync.set(key, entry);
    refreshing?.drafts.add(chat);
    if (!model.connected || model.hydrated) return;
    if (!text && !replyTo) {
      dispatchWrite(key, entry, command);
      return;
    }
    entry.timer = setTimeout(() => {
      if (pendingSync.get(key) !== entry || entry.timer == null) return;
      entry.timer = null;
      const staleEditor = isStoredEditorCurrent?.(account, chat) === false;
      const activeCommand = getCommand();
      if (
        model.account !== account || !model.connected || model.hydrated ||
        !activeCommand || staleEditor
      ) {
        if (staleEditor) pendingSync.delete(key);
        return;
      }
      dispatchWrite(key, entry, activeCommand);
    }, DRAFT_SYNC_DELAY_MS);
  }

  async function flushPendingDraftSync() {
    const account = model.account;
    if (!model.connected || model.hydrated || !account || !getCommand()) return;
    const jobs = [];
    for (const [key, entry] of [...pendingSync.entries()]) {
      if (entry.account !== account || pendingSync.get(key) !== entry) continue;
      if (entry.promise) {
        refreshing?.drafts.add(entry.chat);
        jobs.push(entry.promise);
        continue;
      }
      const activeCommand = getCommand();
      if (
        !activeCommand || !model.connected || model.hydrated ||
        model.account !== account
      ) {
        break;
      }
      if (entry.timer != null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      if (isStoredEditorCurrent?.(entry.account, entry.chat) === false) {
        pendingSync.delete(key);
        continue;
      }
      refreshing?.drafts.add(entry.chat);
      jobs.push(dispatchWrite(key, entry, activeCommand));
    }
    if (jobs.length) await Promise.allSettled(jobs);
  }

  function reset() {
    sync.invalidateDrafts();
    for (const entry of pendingSync.values()) {
      if (entry.timer != null) clearTimeout(entry.timer);
    }
    lastSynced.clear();
    ownEchoes.clear();
    echoEpoch++;
    pendingSync.clear();
    deferredDraft = null;
    refreshing = null;
  }

  function clearOwnEchoes() {
    ownEchoes.clear();
    echoEpoch++;
  }

  function forgetLastSynced(chat) {
    lastSynced.delete(chat);
  }

  function markLocalChange(chat) {
    refreshing?.drafts.add(chat);
    clearDeferredDraft(model.account, chat);
  }

  function flushOnHide() {
    if (pendingSync.size) void flushPendingDraftSync();
  }
  function onVisibilityChange() {
    if (globalThis.document?.visibilityState === "hidden") flushOnHide();
  }
  if (typeof globalThis.addEventListener === "function") {
    globalThis.addEventListener("pagehide", flushOnHide);
  }
  if (typeof globalThis.document?.addEventListener === "function") {
    globalThis.document.addEventListener(
      "visibilitychange",
      onVisibilityChange,
    );
  }

  function adoptRemoteSync(chat, sig) {
    const key = `${model.account}\0${chat}`;
    const timer = pendingSync.get(key)?.timer;
    if (timer != null) clearTimeout(timer);
    pendingSync.delete(key);
    lastSynced.set(chat, sig);
  }

  function hydrateRemoteDraft(draft, live = false) {
    if (!model.account || !draft?.chat) return;
    const text = String(draft.text || "");
    const replyTo = draft.replyTo ? String(draft.replyTo) : "";
    const sig = `${model.account}\0${text}\0${replyTo}`;
    if (live && takeOwnEcho(draft.chat, sig)) return;
    const pending = pendingSync.get(`${model.account}\0${draft.chat}`);
    if (
      pending &&
      (!live || pending.text || pending.replyTo || !pending.promise)
    ) {
      return;
    }
    const existing = chatDraft?.(model.account, draft.chat, false);
    // Adopt further edits to an imported draft until this client actually
    // changes its content. Moving the cursor does not take ownership.
    if (!existing?.fromShared && (existing?.text || existing?.reply)) return;
    if (
      !existing || existing.fromShared ||
      isStoredEditorCurrent?.(model.account, draft.chat) === false
    ) {
      const stored = readStoredEditor?.(model.account, draft.chat);
      if (stored && !stored.fromShared && (stored.text || stored.reply)) {
        return;
      }
    }
    const hasContent = Boolean(text || replyTo);
    // An accepted live set may supersede a local clear during the flush.
    // Only events after the list request take precedence over its reply.
    if (live && hasContent && refreshing && !refreshing.listing) {
      refreshing.drafts.delete(draft.chat);
    }
    const active = draft.chat === model.active;
    if (active && isComposing()) {
      deferredDraft = { account: model.account, draft };
      return;
    }
    clearDeferredDraft(model.account, draft.chat);
    if (!hasContent && !existing) return;
    adoptRemoteSync(draft.chat, sig);
    if (
      existing && existing.text === text &&
      (existing.reply?.id || "") === replyTo
    ) return;
    const target = existing || chatDraft?.(model.account, draft.chat, true);
    if (!target) return;
    target.text = text;
    target.reply = replyTo ? { id: replyTo, fromName: "", text: "" } : null;
    target.fromShared = hasContent;
    target.mentions = [];
    target.cursor = text.length;
    saveStorage?.(model.account, draft.chat);
    if (active) onActiveDraftHydrated();
    return active;
  }

  // Only cancellation may adopt a remote edit. A committed composition,
  // chat switch or account reset always retires the deferred value.
  function finishComposition(unchanged) {
    const pending = deferredDraft;
    deferredDraft = null;
    if (
      unchanged && pending && pending.account === model.account &&
      pending.draft.chat === model.active
    ) {
      return hydrateRemoteDraft(pending.draft);
    }
  }

  function applyRemoteDrafts(drafts, newer) {
    if (!Array.isArray(drafts)) return;
    for (const draft of drafts) {
      if (!draft?.chat) continue;
      if (!newer.has(draft.chat)) hydrateRemoteDraft(draft);
      newer.add(draft.chat);
    }
    if (
      deferredDraft &&
      (deferredDraft.account !== model.account ||
        !newer.has(deferredDraft.draft.chat))
    ) {
      deferredDraft = null;
    }
    // Clears can be missed while disconnected. Only reconcile drafts
    // originally imported from the shared store.
    if (!model.drafts || !Object.hasOwn(model.drafts, model.account)) return;
    for (
      const [chat, saved] of Object.entries(model.drafts[model.account] || {})
    ) {
      if (saved?.fromShared && !newer.has(chat)) hydrateRemoteDraft({ chat });
    }
  }

  function applyDraftEvent(event, replay = false) {
    // The bridge sends replay before it admits the queued list command.
    const afterList = !replay && refreshing?.listing;
    if (!event) return false;
    if (event.draftAction === "set" && event.draft) {
      // A daemon set at the 500-chat cap may silently evict another chat.
      sync.invalidateDrafts();
      if (afterList) {
        refreshing.drafts.add(event.draft.chat);
        refreshing.receivedSet = true;
      }
      hydrateRemoteDraft(event.draft, true);
      return true;
    }
    if (event.draftAction === "clear" && event.chat) {
      if (afterList) refreshing.drafts.add(event.chat);
      hydrateRemoteDraft({ chat: event.chat });
      return true;
    }
    return false;
  }

  // Preserve event order: an insertion at the daemon cap can evict an older
  // suggestion even if the new one is dismissed before the list arrives.
  function noteSuggestion(chat, id, item) {
    if (refreshing?.listing) refreshing.suggestions.push({ chat, id, item });
  }

  async function refreshDaemonDrafts(unchanged = false) {
    if (!model.connected || !model.account || !getCommand()) return false;
    if (unchanged && !pendingSync.size && !refreshing) return true;
    sync.invalidateDrafts();
    const account = model.account;
    const newer = {
      drafts: new Set(),
      suggestions: [],
      receivedSet: false,
      listing: false,
    };
    refreshing = newer;
    try {
      await flushPendingDraftSync();
      const activeCommand = getCommand();
      if (
        refreshing !== newer || model.account !== account || !model.connected ||
        !activeCommand
      ) {
        return false;
      }
      newer.listing = true;
      const data = await activeCommand("draftsList", {});
      if (refreshing !== newer || model.account !== account) return false;
      if (data) {
        applyRemoteDrafts(data.drafts, newer.drafts);
        const list = Array.isArray(data.suggestions) ? data.suggestions : [];
        onSuggestions(list, newer.suggestions);
        if (!newer.suggestions.length && !newer.receivedSet) {
          sync.onDraftsLoaded(account);
        }
      }
      return true;
    } catch {
      return false;
    } finally {
      if (refreshing === newer) refreshing = null;
    }
  }

  return {
    syncDraftToDaemon,
    noteSuggestion,
    finishComposition,
    refreshDaemonDrafts,
    applyDraftEvent,
    reset,
    clearOwnEchoes,
    forgetLastSynced,
    markLocalChange,
  };
}
