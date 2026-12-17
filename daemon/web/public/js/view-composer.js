// Composer DOM and keyboard events. State changes are sent to controller
// actions.
import { $ } from "./dom.js";
export function shouldAutoFocusComposer(
  width = globalThis.innerWidth,
  match = globalThis.matchMedia,
) {
  return width > 700 && !match?.("(pointer: coarse)")?.matches;
}
export function createComposerView(ctx) {
  const model = ctx.model, t = ctx.t;
  let composing = false;
  let selectionBeforeKey = null;
  function readComposer() {
    const input = $("message-input");
    return {
      text: input.value,
      cursor: input.selectionStart,
      end: input.selectionEnd,
      composing,
    };
  }
  function writeComposer(text, pos) {
    const input = $("message-input");
    composing = false;
    input.value = text;
    input.setSelectionRange(pos, pos);
  }
  function replaceComposerRange(text, start, end) {
    $("message-input").setRangeText(text, start, end, "end");
  }
  function resizeComposer() {
    const input = $("message-input");
    input.style.height = "auto";
    // The empty textarea already has rows=1. Avoid measuring the previous
    // conversation just to restore an empty draft during a chat switch.
    if (!input.value) return;
    input.style.height = `${Math.min(input.scrollHeight, 150)}px`;
  }
  function updateReply() {
    $("reply-target").hidden = !model.reply;
    $("reply-label").textContent = model.reply
      ? `${t("reply")} · ${
        model.reply.fromName ? `${model.reply.fromName}: ` : ""
      }${model.reply.text || t("message")}`
      : "";
  }
  function focusComposer(auto = false) {
    if (auto && !shouldAutoFocusComposer()) return;
    $("message-input").focus();
  }
  function clearComposer() {
    composing = false;
    $("message-input").value = "";
    updateReply();
    resizeComposer();
  }
  function renderSuggestions() {
    const container = $("draft-suggestions");
    if (!container) return;
    const list = model.active && model.suggestions
      ? (model.suggestions.get(model.active) || [])
      : [];
    if (!list.length) {
      container.hidden = true;
      container.replaceChildren();
      return;
    }
    const nodes = list.map((item) => {
      const card = document.createElement("div");
      card.className = "draft-suggestion";
      const head = document.createElement("div");
      head.className = "draft-suggestion-head";
      const badge = document.createElement("span");
      badge.className = "draft-suggestion-badge";
      badge.textContent = item.by
        ? `${t("suggestedDrafts")} · ${item.by}`
        : t("suggestedDrafts");
      head.append(badge);
      if (item.note) {
        const note = document.createElement("span");
        note.className = "draft-suggestion-note";
        note.textContent = item.note;
        head.append(note);
      }
      const body = document.createElement("div");
      body.className = "draft-suggestion-text";
      body.textContent = String(item.text || "");
      const actions = document.createElement("div");
      actions.className = "draft-suggestion-actions";
      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.textContent = t("useDraft");
      editBtn.addEventListener("click", () => ctx.useSuggestion?.(item));
      const sendBtn = document.createElement("button");
      sendBtn.type = "button";
      sendBtn.className = "draft-suggestion-send";
      sendBtn.textContent = t("sendSuggestion");
      sendBtn.addEventListener(
        "click",
        () => ctx.approveSuggestion?.(item, sendBtn),
      );
      const dismissBtn = document.createElement("button");
      dismissBtn.type = "button";
      dismissBtn.textContent = t("dismissSuggestion");
      dismissBtn.addEventListener(
        "click",
        () => ctx.dismissSuggestion?.(item, dismissBtn),
      );
      actions.append(editBtn, sendBtn, dismissBtn);
      card.append(head, body, actions);
      return card;
    });
    container.replaceChildren(...nodes);
    container.hidden = false;
  }
  const viewport = globalThis.visualViewport;
  function fitComposerViewport() {
    const app = $("app");
    if (
      !viewport || document.activeElement !== $("message-input") ||
      !globalThis.matchMedia("(max-width: 700px), (pointer: coarse)").matches ||
      viewport.scale !== 1
    ) {
      app.style.height = "";
      return;
    }
    const bottom = viewport.offsetTop + viewport.height;
    const height = Math.min(
      globalThis.innerHeight,
      bottom - app.getBoundingClientRect().top,
    );
    app.style.height = `${Math.max(0, height)}px`;
  }
  viewport?.addEventListener("resize", fitComposerViewport);
  viewport?.addEventListener("scroll", fitComposerViewport);
  $("message-input").addEventListener("focus", fitComposerViewport);
  $("message-input").addEventListener("blur", fitComposerViewport);
  $("cancel-reply").addEventListener("click", () => ctx.cancelReply());
  $("message-input").addEventListener("compositionstart", () => {
    composing = true;
  });
  $("message-input").addEventListener("compositionend", (event) => {
    if (!composing) return;
    composing = false;
    ctx.composerInput({ compositionCancelled: event.data === "" });
  });
  $("message-input").addEventListener("input", () => {
    selectionBeforeKey = null;
    ctx.composerInput();
  });
  $("message-input").addEventListener("click", () => {
    ctx.saveComposer();
    ctx.reopenMentionPicker();
  });
  $("message-input").addEventListener("keyup", (event) => {
    const before = selectionBeforeKey;
    selectionBeforeKey = null;
    const input = event.currentTarget;
    if (
      !before || composing || event.isComposing ||
      (input.selectionStart === before[0] && input.selectionEnd === before[1])
    ) return;
    ctx.saveComposer();
    ctx.updateMentionPicker();
  });
  $("message-input").addEventListener("keydown", (event) => {
    // WebKit can report the confirming key after compositionend with code 229.
    if (composing || event.isComposing || event.keyCode === 229) return;
    if (ctx.handleMentionKey(event)) return;
    if (
      event.key === "Enter" && !event.shiftKey &&
      globalThis.matchMedia("(min-width: 701px) and (pointer: fine)").matches
    ) {
      event.preventDefault();
      $("composer").requestSubmit();
      return;
    }
    // Input handles text edits. A native key can also move just the caret.
    const input = event.currentTarget;
    selectionBeforeKey ??= [input.selectionStart, input.selectionEnd];
  });
  document.addEventListener("selectionchange", () => {
    const input = $("message-input");
    if (composing || document.activeElement !== input) return;
    if (model.mentionOpen || input.value.includes("@")) {
      ctx.updateMentionPicker();
    }
  });
  // Keep focus in the composer when send is pressed: on a phone a blur
  // closes the keyboard, and the refocus after sending opens it again.
  $("send").addEventListener("mousedown", (event) => {
    if (!composing && document.activeElement === $("message-input")) {
      event.preventDefault();
    }
  });
  $("composer").addEventListener("submit", (event) => {
    event.preventDefault();
    if (composing) {
      composing = false;
      ctx.composerInput();
    }
    ctx.submitText($("message-input").value);
  });
  return {
    readComposer,
    writeComposer,
    replaceComposerRange,
    resizeComposer,
    updateReply,
    focusComposer,
    clearComposer,
    renderSuggestions,
  };
}
