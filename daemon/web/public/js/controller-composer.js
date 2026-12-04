// Draft, reply, mention, and collaborative suggestion state for the composer.
// Uses the injected draft store and view actions.
const DRAFT_SYNC_DELAY_MS = 400;

export function createComposerController(ctx) {
  const model = ctx.model;
  const syncTimers = new Map();
  const lastSynced = new Map();
  const pendingSigs = new Map();
  const syncAttempts = new Map();
  // draftSet writes still awaiting their own "set" event echo, per chat. The
  // echo can arrive after the composer was sent and cleared; it must not
  // restore the text that was just sent.
  const ownEchoes = new Map();
  const pendingSync = new Map();
  let syncSeq = 0;
  let refreshing = null;

  function syncDraftToDaemon(chat, text, replyTo) {
    const account = model.account;
    if (!chat || !account || typeof ctx.command !== "function") return;
    const key = `${account}\0${chat}`;
    const sig = `${account}\0${text}\0${replyTo}`;
    if (pendingSigs.get(chat) === sig && pendingSync.get(key)?.sig === sig) {
      return;
    }
    const pendingTimer = syncTimers.get(chat);
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      syncTimers.delete(chat);
      pendingSigs.delete(chat);
    }
    if (lastSynced.get(chat) === sig && !pendingSync.has(key)) {
      return;
    }
    pendingSync.set(key, { account, chat, text, replyTo, sig });
    if (!model.connected || model.hydrated) return;
    pendingSigs.set(chat, sig);
    const attemptId = ++syncSeq;
    syncAttempts.set(chat, attemptId);
    if (!text && !replyTo) {
      lastSynced.delete(chat);
      const clearPromise = ctx.command("draftClear", { chat }).then(() => {
        if (syncAttempts.get(chat) !== attemptId) return;
        pendingSigs.delete(chat);
        if (pendingSync.get(key)?.sig === sig) pendingSync.delete(key);
        if (model.account === account) lastSynced.set(chat, sig);
      }).catch(() => {
        if (syncAttempts.get(chat) === attemptId) {
          pendingSigs.delete(chat);
          if (pendingSync.get(key)?.sig === sig) {
            pendingSync.set(key, { account, chat, text, replyTo, sig });
          }
        }
      });
      pendingSync.set(key, {
        account,
        chat,
        text,
        replyTo,
        sig,
        inFlight: true,
        promise: clearPromise,
      });
      return;
    }
    const timer = setTimeout(() => {
      syncTimers.delete(chat);
      if (
        model.account !== account || !model.connected ||
        ctx.isStoredEditorCurrent?.(account, chat) === false
      ) {
        if (syncAttempts.get(chat) === attemptId) pendingSigs.delete(chat);
        if (
          ctx.isStoredEditorCurrent?.(account, chat) === false &&
          pendingSync.get(key)?.sig === sig
        ) {
          pendingSync.delete(key);
        }
        return;
      }
      const echoes = ownEchoes.get(chat) ?? [];
      echoes.push(sig);
      ownEchoes.set(chat, echoes);
      // Once this write is in flight, reverting to the last acknowledged
      // value needs a new write too.
      lastSynced.delete(chat);
      const setPromise = ctx.command("draftSet", {
        chat,
        text,
        ...(replyTo ? { replyTo } : {}),
        source: "human",
      }).then(() => {
        if (syncAttempts.get(chat) !== attemptId) return;
        pendingSigs.delete(chat);
        if (pendingSync.get(key)?.sig === sig) pendingSync.delete(key);
        if (model.account === account) lastSynced.set(chat, sig);
      }).catch(() => {
        takeOwnEcho(chat, sig);
        if (syncAttempts.get(chat) === attemptId) {
          pendingSigs.delete(chat);
          if (pendingSync.get(key)?.sig === sig) {
            pendingSync.set(key, { account, chat, text, replyTo, sig });
          }
        }
      });
      if (
        syncAttempts.get(chat) === attemptId &&
        pendingSync.get(key)?.sig === sig
      ) {
        pendingSync.set(key, {
          account,
          chat,
          text,
          replyTo,
          sig,
          inFlight: true,
          promise: setPromise,
        });
      }
    }, DRAFT_SYNC_DELAY_MS);
    syncTimers.set(chat, timer);
  }

  async function flushPendingDraftSync({ immediate = false } = {}) {
    const account = model.account;
    if (
      !model.connected || model.hydrated || !account ||
      typeof ctx.command !== "function"
    ) return;
    const jobs = [];
    for (const [key, entry] of [...pendingSync.entries()]) {
      if (entry.account !== account) continue;
      if (entry.inFlight && entry.promise) {
        refreshing?.add(entry.chat);
        jobs.push(entry.promise);
        continue;
      }
      const timer = syncTimers.get(entry.chat);
      if (timer !== undefined) {
        if (!immediate) continue;
        clearTimeout(timer);
        syncTimers.delete(entry.chat);
      }
      if (ctx.isStoredEditorCurrent?.(entry.account, entry.chat) === false) {
        pendingSync.delete(key);
        pendingSigs.delete(entry.chat);
        continue;
      }
      const attemptId = ++syncSeq;
      syncAttempts.set(entry.chat, attemptId);
      pendingSigs.set(entry.chat, entry.sig);
      lastSynced.delete(entry.chat);
      refreshing?.add(entry.chat);
      if (!entry.text && !entry.replyTo) {
        const clearPromise = ctx.command("draftClear", { chat: entry.chat })
          .then(() => {
            if (syncAttempts.get(entry.chat) !== attemptId) return;
            pendingSigs.delete(entry.chat);
            if (pendingSync.get(key)?.sig === entry.sig) {
              pendingSync.delete(key);
            }
            if (model.account === entry.account) {
              lastSynced.set(entry.chat, entry.sig);
            }
          }).catch(() => {
            if (syncAttempts.get(entry.chat) === attemptId) {
              pendingSigs.delete(entry.chat);
              if (pendingSync.get(key)?.sig === entry.sig) {
                pendingSync.set(key, {
                  account: entry.account,
                  chat: entry.chat,
                  text: entry.text,
                  replyTo: entry.replyTo,
                  sig: entry.sig,
                });
              }
            }
          });
        pendingSync.set(key, {
          account: entry.account,
          chat: entry.chat,
          text: entry.text,
          replyTo: entry.replyTo,
          sig: entry.sig,
          inFlight: true,
          promise: clearPromise,
        });
        jobs.push(clearPromise);
      } else {
        const echoes = ownEchoes.get(entry.chat) ?? [];
        echoes.push(entry.sig);
        ownEchoes.set(entry.chat, echoes);
        const setPromise = ctx.command("draftSet", {
          chat: entry.chat,
          text: entry.text,
          ...(entry.replyTo ? { replyTo: entry.replyTo } : {}),
          source: "human",
        }).then(() => {
          if (syncAttempts.get(entry.chat) !== attemptId) return;
          pendingSigs.delete(entry.chat);
          if (pendingSync.get(key)?.sig === entry.sig) {
            pendingSync.delete(key);
          }
          if (model.account === entry.account) {
            lastSynced.set(entry.chat, entry.sig);
          }
        }).catch(() => {
          takeOwnEcho(entry.chat, entry.sig);
          if (syncAttempts.get(entry.chat) === attemptId) {
            pendingSigs.delete(entry.chat);
            if (pendingSync.get(key)?.sig === entry.sig) {
              pendingSync.set(key, {
                account: entry.account,
                chat: entry.chat,
                text: entry.text,
                replyTo: entry.replyTo,
                sig: entry.sig,
              });
            }
          }
        });
        pendingSync.set(key, {
          account: entry.account,
          chat: entry.chat,
          text: entry.text,
          replyTo: entry.replyTo,
          sig: entry.sig,
          inFlight: true,
          promise: setPromise,
        });
        jobs.push(setPromise);
      }
    }
    if (jobs.length) await Promise.allSettled(jobs);
  }

  function resetComposerSync() {
    for (const timer of syncTimers.values()) clearTimeout(timer);
    syncTimers.clear();
    lastSynced.clear();
    pendingSigs.clear();
    syncAttempts.clear();
    ownEchoes.clear();
    pendingSync.clear();
    refreshing = null;
  }

  function clearComposerOwnEchoes() {
    ownEchoes.clear();
  }

  function flushOnHide() {
    if (syncTimers.size || pendingSync.size) {
      void flushPendingDraftSync({ immediate: true });
    }
  }
  if (typeof globalThis.addEventListener === "function") {
    globalThis.addEventListener("pagehide", flushOnHide);
  }
  if (typeof globalThis.document?.addEventListener === "function") {
    globalThis.document.addEventListener("visibilitychange", () => {
      if (globalThis.document.visibilityState === "hidden") flushOnHide();
    });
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

  function saveComposer({ allowComposing = false, replyOnly = false } = {}) {
    const { text, cursor, composing } = ctx.readComposer();
    if (composing && !allowComposing && !replyOnly) return;
    const existing = ctx.chatDraft(undefined, undefined, false);
    const effectiveText = replyOnly && composing
      ? (existing?.text || "")
      : text;
    if (!existing && !effectiveText && !model.reply) return;
    const draft = existing || ctx.chatDraft();
    if (!draft) return;
    if (allowComposing && effectiveText !== model.mentionText) {
      adjustMentions(model.mentionText, effectiveText, cursor);
    }
    const changed = draft.text !== effectiveText ||
      draft.reply?.id !== model.reply?.id;
    // A different tab may have edited or cleared this chat since it opened.
    // Only a content edit may replace that newer draft.
    if (ctx.isStoredEditorCurrent?.(model.account, model.active) === false) {
      lastSynced.delete(model.active);
      if (!changed) return;
    }
    if (changed) {
      delete draft.fromShared;
      refreshing?.add(model.active);
    }
    if (
      changed || draft.cursor !== cursor || draft.mentions !== model.mentions
    ) {
      draft.text = effectiveText;
      draft.reply = model.reply;
      draft.mentions = model.mentions;
      draft.cursor = cursor;
      ctx.saveStorage(model.account, model.active);
    }
    if (draft.fromShared) return;
    syncDraftToDaemon(
      model.active,
      effectiveText,
      model.reply?.id ? String(model.reply.id) : "",
    );
  }
  function restoreComposer() {
    const draft = ctx.chatDraft(undefined, undefined, false),
      text = draft?.text || "";
    model.reply = draft?.reply || null;
    model.mentionText = text;
    model.mentions = Array.isArray(draft?.mentions)
      ? draft.mentions.filter((item) =>
        Number.isInteger(item.start) && Number.isInteger(item.end) &&
        item.start >= 0 &&
        item.end > item.start && text.slice(item.start, item.end) === item.label
      )
      : [];
    const pos = Math.min(Number(draft?.cursor ?? text.length), text.length);
    ctx.writeComposer(text, pos);
    ctx.updateReply();
    ctx.resizeComposer();
    closedAt = "";
    ctx.updateMentionPicker();
  }
  function adjustMentions(previous, next, caret) {
    model.mentionText = next;
    if (!model.mentions.length) return;
    const bounded = typeof caret === "number" && Number.isFinite(caret) &&
      caret >= 0 && caret <= next.length;
    const delta = next.length - previous.length;
    const maxPrefix = bounded
      ? Math.min(
        previous.length,
        next.length,
        Math.max(0, caret - Math.max(0, delta)),
      )
      : Math.min(previous.length, next.length);
    let start = 0;
    while (start < maxPrefix && previous[start] === next[start]) start++;
    const maxSuffix = bounded
      ? Math.min(
        previous.length - start,
        next.length - start,
        next.length - caret,
      )
      : Math.min(previous.length - start, next.length - start);
    let suffix = 0;
    while (
      suffix < maxSuffix &&
      previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
    ) suffix++;
    const oldEnd = previous.length - suffix;
    model.mentions = model.mentions.flatMap((item) => {
      let shifted = null;
      if (oldEnd <= item.start) {
        shifted = {
          ...item,
          start: item.start + delta,
          end: item.end + delta,
        };
      } else if (start >= item.end) {
        shifted = item;
      }
      if (
        shifted && shifted.start >= 0 && shifted.end <= next.length &&
        next.slice(shifted.start, shifted.end) === shifted.label
      ) {
        return [shifted];
      }
      return [];
    });
  }
  function composerInput() {
    const { text, cursor, composing } = ctx.readComposer();
    ctx.resizeComposer();
    if (composing) return;
    if (text !== model.mentionText) {
      adjustMentions(model.mentionText, text, cursor);
    }
    saveComposer();
    closedAt = "";
    ctx.updateMentionPicker();
  }
  function setMentionChoices(start, choices) {
    model.mentionStart = start;
    model.mentionChoices = choices;
    model.mentionIndex = Math.min(
      model.mentionIndex,
      Math.max(0, choices.length - 1),
    );
  }
  function showMentions(open) {
    model.mentionOpen = open;
    ctx.setMentionVisibility(open);
  }
  // The composer state at which something outside the picker (Escape, another
  // picker, send, closing the chat) closed it. selectionchange is queued and
  // the member list can arrive late, so either can call updateMentionPicker()
  // after that close with nothing changed; without this they reopen the
  // picker under the user. Typing, a click and a restored draft are the
  // user's own moves and go through reopenMentionPicker() instead.
  let closedAt = "";
  function setMentionOpen(open) {
    const { text, cursor, end } = ctx.readComposer();
    closedAt = open ? "" : `${model.active}\n${cursor}\n${end}\n${text}`;
    showMentions(open);
  }
  function updateMentionPicker() {
    const { text, cursor, end } = ctx.readComposer();
    if (closedAt) {
      if (closedAt === `${model.active}\n${cursor}\n${end}\n${text}`) return;
      closedAt = "";
    }
    if (
      !(model.active.startsWith("c") || model.active.startsWith("r")) ||
      cursor !== end
    ) {
      showMentions(false);
      return;
    }
    const match = text.slice(0, cursor).match(/(?:^|\s)@([^\s@]*)$/u);
    const start = match ? cursor - match[1].length - 1 : -1;
    if (
      !match ||
      model.mentions.some((item) => start >= item.start && start < item.end)
    ) {
      showMentions(false);
      return;
    }
    const query = match[1].toLocaleLowerCase();
    const choices = "all".includes(query) ? [{ name: "All", all: true }] : [];
    for (const item of model.members) {
      if (
        item.name && /^u[0-9a-f]{32}$/.test(String(item.mid || "")) &&
        String(item.name).toLocaleLowerCase().includes(query)
      ) {
        choices.push(item);
        if (choices.length === 20) break;
      }
    }
    setMentionChoices(start, choices);
    ctx.renderMentionChoices(choices);
    showMentions(choices.length > 0 || !!model.membersError);
  }
  function reopenMentionPicker() {
    closedAt = "";
    updateMentionPicker();
  }
  function moveMention(step) {
    const n = model.mentionChoices.length;
    if (!n) return;
    model.mentionIndex = (model.mentionIndex + (step > 0 ? 1 : n - 1)) % n;
  }
  function chooseMention(index) {
    const item = model.mentionChoices[index];
    if (!item) return;
    const { text, cursor } = ctx.readComposer(), start = model.mentionStart;
    if (
      start < 0 || start >= text.length || start > cursor ||
      cursor > text.length || text[start] !== "@"
    ) {
      showMentions(false);
      return;
    }
    const label = `@${item.name}`;
    ctx.replaceComposerRange(`${label} `, start, cursor);
    const after = ctx.readComposer();
    adjustMentions(text, after.text, after.cursor);
    model.mentions.push({
      start,
      end: start + label.length,
      label,
      ...(item.all ? { all: true } : { mid: String(item.mid) }),
    });
    model.mentionIndex = 0;
    showMentions(false);
    ctx.resizeComposer();
    saveComposer();
    ctx.focusComposer();
  }
  function removeSuggestionLocal(chat, draftId) {
    if (!model.suggestions || !chat || !draftId) return;
    const list = model.suggestions.get(chat);
    if (!list) return;
    const next = list.filter((item) => item.id !== draftId);
    if (next.length > 0) model.suggestions.set(chat, next);
    else model.suggestions.delete(chat);
    ctx.renderSuggestions?.();
  }

  function upsertSuggestionLocal(item) {
    if (!model.suggestions || !item?.chat || !item?.id) return;
    const list = model.suggestions.get(item.chat) ?? [];
    const next = list.filter((existing) => existing.id !== item.id);
    next.push(item);
    model.suggestions.set(item.chat, next);
    ctx.renderSuggestions?.();
  }

  function adoptRemoteSync(chat, sig) {
    const pendingTimer = syncTimers.get(chat);
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      syncTimers.delete(chat);
    }
    if (model.account) pendingSync.delete(`${model.account}\0${chat}`);
    pendingSigs.delete(chat);
    syncAttempts.set(chat, ++syncSeq);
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
      (!live || pending.text || pending.replyTo || !pending.inFlight)
    ) {
      return;
    }
    const existing = ctx.chatDraft(model.account, draft.chat, false);
    // Adopt further edits to an imported draft until this client actually
    // changes its content. Moving the cursor does not take ownership.
    if (!existing?.fromShared && (existing?.text || existing?.reply)) return;
    if (
      !existing || existing.fromShared ||
      ctx.isStoredEditorCurrent?.(model.account, draft.chat) === false
    ) {
      const stored = ctx.readStoredEditor?.(model.account, draft.chat);
      if (stored && !stored.fromShared && (stored.text || stored.reply)) {
        return;
      }
    }
    const active = draft.chat === model.active;
    if (active && ctx.readComposer().composing) return;
    const hasContent = Boolean(text || replyTo);
    if (!hasContent && !existing) return;
    adoptRemoteSync(draft.chat, sig);
    if (
      existing && existing.text === text &&
      (existing.reply?.id || "") === replyTo
    ) return;
    const target = existing || ctx.chatDraft(model.account, draft.chat, true);
    target.text = text;
    target.reply = replyTo ? { id: replyTo, fromName: "", text: "" } : null;
    target.fromShared = hasContent;
    target.mentions = [];
    target.cursor = text.length;
    ctx.saveStorage(model.account, draft.chat);
    if (active) restoreComposer();
  }

  function applyDaemonDrafts(data, newer) {
    if (!model.suggestions) model.suggestions = new Map();
    model.suggestions.clear();
    const suggestions = Array.isArray(data?.suggestions)
      ? data.suggestions
      : [];
    for (const item of suggestions) {
      if (!item?.chat || !item?.id) continue;
      const list = model.suggestions.get(item.chat) ?? [];
      list.push(item);
      model.suggestions.set(item.chat, list);
    }
    if (Array.isArray(data?.drafts)) {
      for (const draft of data.drafts) {
        if (!draft?.chat) continue;
        if (!newer.has(draft.chat)) hydrateRemoteDraft(draft);
        newer.add(draft.chat);
      }
      // Clears can be missed while disconnected. Only reconcile drafts
      // originally imported from the shared store.
      for (
        const [chat, saved] of Object.entries(model.drafts[model.account] || {})
      ) {
        if (saved?.fromShared && !newer.has(chat)) hydrateRemoteDraft({ chat });
      }
    }
    ctx.renderSuggestions?.();
  }

  function applyDraftEvent(event) {
    if (!event) return;
    if (event.draftAction === "suggest" && event.suggestion) {
      upsertSuggestionLocal(event.suggestion);
    } else if (
      (event.draftAction === "dismiss" || event.draftAction === "approve") &&
      event.draftId
    ) {
      removeSuggestionLocal(event.chat, event.draftId);
    } else if (event.draftAction === "set" && event.draft) {
      refreshing?.add(event.draft.chat);
      hydrateRemoteDraft(event.draft, true);
    } else if (event.draftAction === "clear" && event.chat) {
      refreshing?.add(event.chat);
      hydrateRemoteDraft({ chat: event.chat });
    }
  }

  async function refreshDaemonDrafts() {
    if (
      !model.connected || !model.account || typeof ctx.command !== "function"
    ) return false;
    const account = model.account;
    const newer = new Set();
    refreshing = newer;
    try {
      await flushPendingDraftSync({ immediate: true });
      if (
        refreshing !== newer || model.account !== account || !model.connected
      ) return false;
      const data = await ctx.command("draftsList", {});
      if (refreshing !== newer || model.account !== account) return false;
      if (data) applyDaemonDrafts(data, newer);
      return true;
    } catch {
      return false;
    } finally {
      if (refreshing === newer) refreshing = null;
    }
  }

  function useSuggestion(item) {
    if (!item || !item.chat || item.chat !== model.active) return;
    const text = String(item.text || "");
    ctx.writeComposer(text, text.length);
    model.mentionText = text;
    model.mentions = [];
    showMentions(false);
    if (item.replyTo) {
      const targetId = String(item.replyTo);
      const hit = Array.isArray(model.messages)
        ? model.messages.find((m) => String(m.id || "") === targetId)
        : null;
      model.reply = {
        id: targetId,
        fromName: hit ? String(hit.fromName || "") : "",
        text: hit ? String(hit.text || hit.altText || "") : "",
      };
    } else model.reply = null;
    ctx.updateReply();
    ctx.resizeComposer();
    saveComposer();
    ctx.focusComposer();
    removeSuggestionLocal(item.chat, item.id);
    ctx.command?.("draftDismiss", { chat: item.chat, draftId: item.id }).catch(
      () => {},
    );
  }

  async function approveSuggestion(item, button) {
    if (!item?.chat || !item?.id) return;
    if (!model.connected) {
      ctx.toast?.(ctx.t("offlineAction"));
      return;
    }
    const account = model.account;
    if (button) button.disabled = true;
    try {
      await ctx.command("draftApprove", { chat: item.chat, draftId: item.id });
      if (model.account !== account) return;
      removeSuggestionLocal(item.chat, item.id);
      ctx.toast?.(ctx.t("suggestionSent"));
    } catch (error) {
      if (model.account !== account) return;
      if (button) button.disabled = false;
      ctx.displayError?.(error);
    }
  }

  async function dismissSuggestion(item, button) {
    if (!item?.chat || !item?.id) return;
    const account = model.account;
    if (button) button.disabled = true;
    try {
      await ctx.command("draftDismiss", { chat: item.chat, draftId: item.id });
      if (model.account !== account) return;
      removeSuggestionLocal(item.chat, item.id);
    } catch (error) {
      if (model.account !== account) return;
      if (button) button.disabled = false;
      ctx.displayError?.(error);
    }
  }

  return {
    saveComposer,
    restoreComposer,
    composerInput,
    setMentionOpen,
    updateMentionPicker,
    reopenMentionPicker,
    moveMention,
    chooseMention,
    applyDraftEvent,
    refreshDaemonDrafts,
    useSuggestion,
    approveSuggestion,
    dismissSuggestion,
    resetComposerSync,
    clearComposerOwnEchoes,
  };
}
