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
  let syncSeq = 0;
  let refreshing = null;

  function syncDraftToDaemon(chat, text, replyTo) {
    if (!chat || typeof ctx.command !== "function") return;
    const account = model.account;
    const sig = `${account}\0${text}\0${replyTo}`;
    if (pendingSigs.get(chat) === sig) return;
    const pendingTimer = syncTimers.get(chat);
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      syncTimers.delete(chat);
      pendingSigs.delete(chat);
    }
    if (!model.connected || model.hydrated || lastSynced.get(chat) === sig) {
      return;
    }
    pendingSigs.set(chat, sig);
    const attemptId = ++syncSeq;
    syncAttempts.set(chat, attemptId);
    if (!text && !replyTo) {
      lastSynced.delete(chat);
      ctx.command("draftClear", { chat }).then(() => {
        if (syncAttempts.get(chat) !== attemptId) return;
        pendingSigs.delete(chat);
        if (model.account === account) lastSynced.set(chat, sig);
      }).catch(() => {
        if (syncAttempts.get(chat) === attemptId) pendingSigs.delete(chat);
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
        return;
      }
      const echoes = ownEchoes.get(chat) ?? [];
      echoes.push(sig);
      ownEchoes.set(chat, echoes);
      // Once this write is in flight, reverting to the last acknowledged
      // value needs a new write too.
      lastSynced.delete(chat);
      ctx.command("draftSet", {
        chat,
        text,
        ...(replyTo ? { replyTo } : {}),
        source: "human",
      }).then(() => {
        if (syncAttempts.get(chat) !== attemptId) return;
        pendingSigs.delete(chat);
        if (model.account === account) lastSynced.set(chat, sig);
      }).catch(() => {
        takeOwnEcho(chat, sig);
        if (syncAttempts.get(chat) === attemptId) pendingSigs.delete(chat);
      });
    }, DRAFT_SYNC_DELAY_MS);
    syncTimers.set(chat, timer);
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

  function saveComposer() {
    const { text, cursor, composing } = ctx.readComposer();
    if (composing) return;
    const existing = ctx.chatDraft(undefined, undefined, false);
    if (!existing && !text && !model.reply) return;
    const draft = existing || ctx.chatDraft();
    if (!draft) return;
    const changed = draft.text !== text || draft.reply?.id !== model.reply?.id;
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
      draft.text = text;
      draft.reply = model.reply;
      draft.mentions = model.mentions;
      draft.cursor = cursor;
      ctx.saveStorage(model.account, model.active);
    }
    if (draft.fromShared) return;
    syncDraftToDaemon(
      model.active,
      text,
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
    ctx.updateMentionPicker();
  }
  function adjustMentions(previous, next) {
    model.mentionText = next;
    if (!model.mentions.length) return;
    let start = 0;
    while (
      start < previous.length && start < next.length &&
      previous[start] === next[start]
    ) start++;
    let suffix = 0;
    while (
      suffix < previous.length - start && suffix < next.length - start &&
      previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
    ) suffix++;
    const oldEnd = previous.length - suffix,
      delta = next.length - previous.length;
    model.mentions = model.mentions.flatMap((item) => {
      if (oldEnd <= item.start) {
        return [{ ...item, start: item.start + delta, end: item.end + delta }];
      }
      if (start >= item.end) return [item];
      return [];
    });
  }
  function composerInput() {
    const { text, composing } = ctx.readComposer();
    ctx.resizeComposer();
    if (composing) return;
    if (text !== model.mentionText) adjustMentions(model.mentionText, text);
    saveComposer();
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
  function setMentionOpen(open) {
    model.mentionOpen = open;
    ctx.setMentionVisibility(open);
  }
  function updateMentionPicker() {
    const { text, cursor, end } = ctx.readComposer();
    if (
      !(model.active.startsWith("c") || model.active.startsWith("r")) ||
      cursor !== end
    ) {
      setMentionOpen(false);
      return;
    }
    const match = text.slice(0, cursor).match(/(?:^|\s)@([^\s@]*)$/u);
    const start = match ? cursor - match[1].length - 1 : -1;
    if (
      !match ||
      model.mentions.some((item) => start >= item.start && start < item.end)
    ) {
      setMentionOpen(false);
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
    setMentionOpen(choices.length > 0 || !!model.membersError);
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
    const label = `@${item.name}`;
    ctx.replaceComposerRange(`${label} `, start, cursor);
    adjustMentions(text, ctx.readComposer().text);
    model.mentions.push({
      start,
      end: start + label.length,
      label,
      ...(item.all ? { all: true } : { mid: String(item.mid) }),
    });
    model.mentionIndex = 0;
    setMentionOpen(false);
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
    const existing = ctx.chatDraft(model.account, draft.chat, false);
    // Adopt further edits to an imported draft until this client actually
    // changes its content. Moving the cursor does not take ownership.
    if (!existing?.fromShared && (existing?.text || existing?.reply)) return;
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

  function refreshDaemonDrafts() {
    if (
      !model.connected || !model.account || typeof ctx.command !== "function"
    ) return Promise.resolve();
    const account = model.account;
    const newer = new Set();
    refreshing = newer;
    return ctx.command("draftsList", {}).then((data) => {
      if (refreshing !== newer || model.account !== account) return;
      if (data) applyDaemonDrafts(data, newer);
    }).catch(() => {}).finally(() => {
      if (refreshing === newer) refreshing = null;
    });
  }

  function useSuggestion(item) {
    if (!item || !item.chat || item.chat !== model.active) return;
    const text = String(item.text || "");
    ctx.writeComposer(text, text.length);
    model.mentionText = text;
    model.mentions = [];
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
    moveMention,
    chooseMention,
    applyDraftEvent,
    refreshDaemonDrafts,
    useSuggestion,
    approveSuggestion,
    dismissSuggestion,
  };
}
