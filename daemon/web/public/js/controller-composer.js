// Draft, reply, mention, and collaborative suggestion state for the composer.
// Uses the injected draft store and view actions.
import { makeDraftSync } from "./draft-sync.js";
import { personName, quoteOf } from "./protocol.js";
import { createSyncEngine, isGroupChat } from "./sync-engine.js";

// Match DRAFT_SUGGESTIONS_PER_CHAT_MAX in daemon/modules/drafts.ts.
const MAX_SUGGESTIONS = 20;
// The only shape the daemon accepts for a mentioned person.
const MEMBER_MID = /^u[0-9a-f]{32}$/;

export function createComposerController(ctx) {
  const model = ctx.model;
  const sync = ctx.sync ?? createSyncEngine();
  const draftSync = makeDraftSync({
    model,
    sync,
    get command() {
      return typeof ctx.command === "function"
        ? (cmd, args) => ctx.command(cmd, args)
        : undefined;
    },
    chatDraft: (account, chat, create) => ctx.chatDraft(account, chat, create),
    saveStorage: (account, chat) => ctx.saveStorage(account, chat),
    isStoredEditorCurrent: (account, chat) =>
      ctx.isStoredEditorCurrent?.(account, chat),
    readStoredEditor: (account, chat) => ctx.readStoredEditor?.(account, chat),
    isComposing: () => Boolean(ctx.readComposer().composing),
    onActiveDraftHydrated: restoreComposer,
    onSuggestions: replaceSuggestions,
  });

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
      draftSync.forgetLastSynced(model.active);
      if (!changed) return;
    }
    if (changed) {
      delete draft.fromShared;
      draftSync.markLocalChange(model.active);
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
    draftSync.syncDraftToDaemon(
      model.active,
      effectiveText,
      model.reply?.id ? String(model.reply.id) : "",
    );
  }
  /** Ends the reply to `id` in a chat, which need not be the open one. Another
      reply started since then stays, and so does one that already has words. */
  function dropReply(chat, id) {
    if (chat === model.active) {
      if (
        String(model.reply?.id || "") !== id || ctx.readComposer().text.trim()
      ) return;
      model.reply = null;
      ctx.updateReply();
      saveComposer({ replyOnly: true });
      return;
    }
    const draft = ctx.chatDraft(model.account, chat, false);
    if (
      String(draft?.reply?.id || "") !== id || draft.text?.trim() ||
      ctx.isStoredEditorCurrent?.(model.account, chat) === false
    ) return;
    draft.reply = null;
    draftSync.markLocalChange(chat);
    ctx.saveStorage(model.account, chat);
    draftSync.syncDraftToDaemon(chat, draft.text || "", "");
  }
  function restoreComposer() {
    draftSync.finishComposition(false);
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
  /** Unchanged prefix and suffix lengths, assuming the edit ended at `caret`. */
  function unchangedEnds(previous, next, caret) {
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
    return { start, suffix };
  }
  function adjustMentions(previous, next, caret) {
    model.mentionText = next;
    if (!model.mentions.length) return;
    const delta = next.length - previous.length;
    // The caret tells repeated text apart, but undo and some IMEs leave it
    // away from the end of the edit. A smaller change found without it is
    // then the real one.
    const atCaret = unchangedEnds(previous, next, caret);
    const anywhere = unchangedEnds(previous, next);
    const { start, suffix } =
      anywhere.start + anywhere.suffix > atCaret.start + atCaret.suffix
        ? anywhere
        : atCaret;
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
  function composerInput({ compositionCancelled = false } = {}) {
    const { text, cursor, composing } = ctx.readComposer();
    ctx.resizeComposer();
    if (composing) {
      // Android keyboards compose Latin words too. Only the picker's choices
      // follow the preedit; the draft and mentions wait for the commit.
      closedAt = "";
      ctx.updateMentionPicker();
      return;
    }
    if (
      draftSync.finishComposition(
        compositionCancelled && text === model.mentionText,
      )
    ) return;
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
        item.name && MEMBER_MID.test(String(item.mid || "")) &&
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
    // Text still being composed has not moved the earlier mentions yet.
    if (text !== model.mentionText) {
      adjustMentions(model.mentionText, text, cursor);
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
  /** Like LINE: mention someone at the cursor, from a tap on their name. */
  function mentionMember(mid, name) {
    if (!isGroupChat(model.active) || !MEMBER_MID.test(mid)) return;
    // An id in place of a name must not end up in the message.
    if (!personName(name)) return;
    const { text, cursor, end, composing } = ctx.readComposer();
    if (composing) return;
    const lead = cursor > 0 && !/\s/u.test(text[cursor - 1]) ? " " : "";
    const label = `@${name}`, start = cursor + lead.length;
    ctx.replaceComposerRange(`${lead}${label} `, cursor, end);
    const after = ctx.readComposer();
    adjustMentions(text, after.text, after.cursor);
    model.mentions.push({ start, end: start + label.length, label, mid });
    showMentions(false);
    ctx.resizeComposer();
    saveComposer();
    ctx.focusComposer();
  }
  function mergeSuggestion(chat, id, item) {
    const list = model.suggestions.get(chat) ?? [];
    const next = list.filter((existing) => existing.id !== id);
    if (item) next.push(item);
    if (next.length) model.suggestions.set(chat, next.slice(-MAX_SUGGESTIONS));
    else model.suggestions.delete(chat);
  }

  function changeSuggestion(chat, id, item = null, replay = false) {
    if (!model.suggestions || !chat || !id) return;
    if (!replay) draftSync.noteSuggestion(chat, id, item);
    mergeSuggestion(chat, id, item);
    ctx.renderSuggestions?.();
  }

  function replaceSuggestions(suggestions, changes) {
    if (!model.suggestions) model.suggestions = new Map();
    model.suggestions.clear();
    for (const item of suggestions) {
      if (item?.chat && item.id) mergeSuggestion(item.chat, item.id, item);
    }
    // A returned UUID proves the daemon already applied earlier additions
    // for that chat. Replaying those can evict a second item at the cap.
    const included = new Map();
    for (const change of changes) {
      if (
        change.item &&
        model.suggestions.get(change.chat)?.some((item) =>
          item.id === change.id
        )
      ) {
        included.set(change.chat, change);
      }
    }
    for (const change of changes) {
      const { chat, id, item } = change;
      if (item && included.has(chat)) {
        if (included.get(chat) === change) included.delete(chat);
        continue;
      }
      mergeSuggestion(chat, id, item);
    }
    ctx.renderSuggestions?.();
  }

  function applyDraftEvent(event, replay = false) {
    if (!event) return;
    if (event.draftAction === "suggest" && event.suggestion) {
      // The daemon may have evicted an older suggestion at its per-chat cap.
      sync.invalidateDrafts();
      changeSuggestion(
        event.suggestion.chat,
        event.suggestion.id,
        event.suggestion,
        replay,
      );
    } else if (
      (event.draftAction === "dismiss" || event.draftAction === "approve") &&
      event.draftId
    ) {
      changeSuggestion(event.chat, event.draftId, null, replay);
    } else {
      draftSync.applyDraftEvent(event, replay);
    }
  }

  function fillComposer(text, reply, mentions = []) {
    ctx.writeComposer(text, text.length);
    model.mentionText = text;
    model.mentions = mentions;
    showMentions(false);
    model.reply = reply;
    ctx.updateReply();
    ctx.resizeComposer();
    saveComposer();
  }
  /** Put a cancelled text back to edit, unless another one was begun. */
  function restoreUnsent(message) {
    const { text, composing } = ctx.readComposer();
    if (!text && !composing && !model.reply) {
      fillComposer(
        message.text,
        message.replyTo || null,
        (message.payload.mentions ?? []).map((item) => ({
          ...item,
          label: message.text.slice(item.start, item.end),
        })),
      );
    }
    ctx.focusComposer(true);
  }

  function useSuggestion(item) {
    if (!item || !item.chat || item.chat !== model.active) return;
    let reply = null;
    if (item.replyTo) {
      const targetId = String(item.replyTo);
      const hit = Array.isArray(model.messages)
        ? model.messages.find((m) => String(m.id || "") === targetId)
        : null;
      reply = quoteOf(hit || { id: targetId });
    }
    fillComposer(String(item.text || ""), reply);
    ctx.focusComposer();
    changeSuggestion(item.chat, item.id);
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
      changeSuggestion(item.chat, item.id);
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
      changeSuggestion(item.chat, item.id);
    } catch (error) {
      if (model.account !== account) return;
      if (button) button.disabled = false;
      ctx.displayError?.(error);
    }
  }

  const {
    refreshDaemonDrafts,
    reset: resetComposerSync,
    clearOwnEchoes: clearComposerOwnEchoes,
  } = draftSync;
  return {
    saveComposer,
    dropReply,
    restoreComposer,
    composerInput,
    setMentionOpen,
    updateMentionPicker,
    reopenMentionPicker,
    moveMention,
    chooseMention,
    mentionMember,
    applyDraftEvent,
    refreshDaemonDrafts,
    restoreUnsent,
    useSuggestion,
    approveSuggestion,
    dismissSuggestion,
    resetComposerSync,
    clearComposerOwnEchoes,
  };
}
