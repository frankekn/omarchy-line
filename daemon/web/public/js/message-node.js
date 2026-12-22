// Message row DOM construction and surgical patching for view-messages.js.
import {
  $,
  el,
  formatClock,
  icon,
  richText,
  setAvatar,
  stopMediaIn,
} from "./dom.js";

export const reactionTypes = {
  NICE: "👍",
  LOVE: "❤️",
  FUN: "😆",
  AMAZING: "😲",
  SAD: "😢",
  OMG: "😱",
};

export function mediaSignatureFor(
  message,
  preview,
  hasPreview,
  localPreview = "",
) {
  return JSON.stringify([
    message.contentType,
    message.unsent,
    message.pending,
    Boolean(message.pending && message.status === "uploading"),
    message.mediaState,
    message.previewable,
    message.mediaPath,
    Boolean(message.mediaCached),
    message.hasMedia,
    message.stickerUrl,
    message.flexImages,
    message.flexLinks,
    message.fileName,
    message.fileSize,
    message.audioMs,
    message.location,
    localPreview,
    preview,
    hasPreview,
  ]);
}

export function makeMessageNodeBuilder(deps) {
  const {
    model,
    t,
    english,
    actionMenu,
    rowMessages,
    command,
    openMention,
    openMessageMenu,
    scrollToMessage,
    displayError,
    addMedia,
    retrySend,
    suspendPaging,
    copyText,
    canShareMessage,
    downloadMessage,
    shareMessage,
    forwardText,
    startReply,
    closeReactionPicker,
    toggleReactionPicker,
    toast,
  } = deps;

  const actionFocus = (button) =>
    button?.closest(".message-actions")?.querySelector(".message-more");

  function locationCard(place) {
    const card = el("div", "location-card");
    const title = String(place.title || ""),
      address = String(place.address || "");
    card.append(el("strong", "location-title", title || t("location")));
    if (address) card.append(el("span", "location-address", address));
    const lat = Number(place.latitude), lng = Number(place.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      const link = el("a", "location-link", t("openInMaps"));
      link.href = `https://www.google.com/maps?q=${lat},${lng}`;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      card.append(link);
    }
    return card;
  }

  function messageAction(label, symbol) {
    // Only the open popover needs SVGs. Keep the original handlers on the
    // row so updates, focus restoration and reaction state still share them.
    const title = t(label);
    const button = el("button", "message-action", title);
    button.type = "button";
    button.dataset.action = label;
    button.dataset.symbol = symbol;
    button.title = title;
    return button;
  }

  function appendMessageActions(actions, chat, message, text) {
    if (text) {
      const copy = messageAction("copy", "copy");
      copy.addEventListener(
        "click",
        () => void copyText(actionText(copy)),
      );
      actions.append(copy);
    }
    if (
      ["IMAGE", "VIDEO", "FILE", "AUDIO"].includes(message.contentType) &&
      message.hasMedia && (!message.mediaState || message.mediaState === "ok")
    ) {
      const save = messageAction("save", "download");
      save.addEventListener("click", () => {
        const current = rowMessages.get(save.closest(".message-row"));
        void downloadMessage(chat, current || message);
      });
      actions.append(save);
      if (canShareMessage?.(chat, message)) {
        const share = messageAction("shareFile", "forward");
        share.addEventListener("click", () => {
          const current = rowMessages.get(share.closest(".message-row"));
          void shareMessage(chat, current || message);
        });
        actions.append(share);
      }
    }
    if (
      text && message.contentType === "NONE" && !message.decryptFailed
    ) {
      const forward = messageAction("forward", "forward");
      forward.addEventListener(
        "click",
        () =>
          forwardText(
            actionText(forward),
            actionFocus(forward),
          ),
      );
      actions.append(forward);
    }
  }

  function actionText(button) {
    const current = rowMessages.get(button.closest(".message-row"));
    return current ? messageBody(current) : "";
  }

  function messageBody(message) {
    if (message.unsent) return t("unsent");
    if (message.decryptFailed) return t("decryptFailed");
    if (
      message.contentType === "CHATEVENT" &&
      message.chatEvent?.kind === "announcement"
    ) {
      return t("announcementSet").replace(
        "{actor}",
        () => message.chatEvent.actor || t("eventMember"),
      );
    }
    const post = message.contentType === "POSTNOTIFICATION"
      ? message.postEvent
      : null;
    if (post?.kind === "album") {
      // Function replacers: a `$` in an album name is not a pattern.
      if (post.count === 1) {
        return t("postAlbumAddOne").replace("{album}", () => post.album);
      }
      return post.count > 0
        ? t("postAlbumAdd").replace("{count}", () => String(post.count))
          .replace("{album}", () => post.album)
        : t("postAlbum").replace("{album}", () => post.album);
    }
    if (post?.kind === "note") {
      return post.text
        ? t("postNote").replace("{text}", () => post.text)
        : t("postNoteBare");
    }
    const body = message.contentType === "FLEX"
      ? String(message.flexText || message.altText || message.text || "")
      : String(message.text || "");
    // LINE repeats a place's title as the message text.
    if (
      message.contentType === "LOCATION" && message.location &&
      body.trim() === String(message.location.title || "")
    ) return "";
    if (
      ["CHATEVENT", "POSTNOTIFICATION"].includes(message.contentType) &&
      (!body || body.toUpperCase() === message.contentType)
    ) {
      return t(
        message.contentType === "CHATEVENT" ? "systemEvent" : "postEvent",
      );
    }
    return body;
  }

  function senderAvatar(message) {
    const avatar = el("span", "avatar message-avatar");
    avatar.setAttribute("aria-hidden", "true");
    setAvatar(avatar, message.fromAvatar, message.fromName);
    return avatar;
  }

  function setContinuation(record, continuation) {
    record.continuation = continuation;
    const row = record.node;
    row.classList.toggle("continuation", continuation);
    if (!row.classList.contains("group-sender")) return;
    if (continuation) row.querySelector(":scope > .message-avatar")?.remove();
    else row.prepend(senderAvatar(record.message));
  }

  function updateReadLabel(meta, message) {
    const label = meta.querySelector(".message-read");
    if (
      message.from !== model.account || !(message.readBy?.count > 0) ||
      message.pending || message.unsent ||
      (message.contentType === "CHATEVENT" && !message.decryptFailed)
    ) {
      label?.remove();
      return;
    }
    const text = message.readBy.all && model.active.startsWith("u")
      ? t("read")
      : `${t("read")} ${message.readBy.count}`;
    if (!label) meta.prepend(el("span", "message-read", text));
    else if (label.firstChild.data !== text) label.firstChild.data = text;
  }

  function messageNode(message, includeMedia = true, continuation = false) {
    const chat = model.active,
      own = message.from === model.account,
      eventNotice = message.contentType === "CHATEVENT" &&
        !message.unsent && !message.decryptFailed,
      row = el(
        "article",
        `message-row${own ? " own" : ""}${message.unsent ? " unsent" : ""}${
          eventNotice ? " event-notice" : ""
        }`,
      ),
      column = el("div", "message-column"),
      footer = el("div", "message-footer");
    rowMessages.set(row, message);
    row.dataset.messageId = String(message.id || "");
    const system = message.unsent || message.decryptFailed ||
      ["CHATEVENT", "POSTNOTIFICATION"].includes(message.contentType);
    const showGroupSender = !own && !(eventNotice && message.chatEvent) &&
      (chat.startsWith("c") || chat.startsWith("r")) && message.fromName;
    if (showGroupSender) {
      if (!system) {
        row.classList.add("group-sender");
        if (!continuation) row.append(senderAvatar(message));
      }
      column.append(el("div", "sender", message.fromName));
    }
    const bubble = el("div", `bubble${system ? " system" : ""}`);
    if (message.replyTo && !message.unsent) {
      const quote = message.replyTo;
      const button = el("button", "quote");
      if (quote.fromName) {
        button.append(el("span", "quote-author", quote.fromName));
      }
      button.append(el("span", "quote-excerpt", quote.text || t("message")));
      button.type = "button";
      button.title = t("jumpToOrigin");
      button.addEventListener("click", () => scrollToMessage(quote.id));
      bubble.append(button);
    }
    const body = messageBody(message);
    const place = message.contentType === "LOCATION" && !message.unsent
      ? message.location
      : null;
    if (body) {
      const content = el("div", "message-text");
      content.append(
        richText(
          body,
          message.mentions,
          openMention,
          [model.account, chat],
          message.unsent || message.decryptFailed ? [] : message.sticons,
        ),
      );
      bubble.append(content);
    }
    if (
      !message.unsent &&
      (["STICKER", "FLEX", "IMAGE", "VIDEO", "FILE", "AUDIO"].includes(
        message.contentType,
      ) || (message.contentType === "POSTNOTIFICATION" && message.postEvent))
    ) {
      const media = el("div", "message-media");
      if (includeMedia) addMedia(media, message, chat);
      bubble.append(media);
    } else if (place) {
      const media = el("div", "message-media");
      if (includeMedia) media.append(locationCard(place));
      bubble.append(media);
    }
    column.append(bubble);
    if (
      !message.unsent && Array.isArray(message.reactions) &&
      message.reactions.length
    ) {
      const reactions = el("div", "reactions");
      for (const reaction of message.reactions) {
        const type = String(reaction.type || ""),
          known = Object.hasOwn(reactionTypes, type),
          reactionName = known ? t(`reaction${type}`) : type,
          button = el(
            "button",
            `reaction-pill${reaction.mine ? " mine" : ""}`,
            `${known ? reactionTypes[type] : type} ${
              Number(reaction.count || 0)
            }`,
          );
        button.type = "button";
        button.dataset.reactionType = type;
        button.setAttribute("aria-pressed", String(Boolean(reaction.mine)));
        button.setAttribute(
          "aria-label",
          `${reactionName} ${Number(reaction.count || 0)}`,
        );
        button.title = reaction.mine ? t("undoReaction") : t("reaction");
        button.addEventListener(
          "click",
          () =>
            command("react", {
              chat,
              messageId: String(message.id),
              type: button.classList.contains("mine") ? "UNDO" : type,
            }).catch(displayError),
        );
        reactions.append(button);
      }
      footer.append(reactions);
    }
    const meta = el("div", "message-meta");
    if (message.readBy) updateReadLabel(meta, message);
    if (message.pending) {
      const status = message.status === "failed"
        ? t("failed")
        : message.status === "uncertain"
        ? t("uncertain")
        : message.status === "queued"
        ? t("queued")
        : message.status === "uploading"
        ? t("uploading")
        : message.status === "sent"
        ? t("sent")
        : t("sending");
      const label = el(
        "span",
        `message-state${message.status === "failed" ? " failed" : ""}`,
      );
      // An ordinary send needs no caption: the bubble is already there. The
      // clock only appears when LINE is slow to answer.
      if (message.status === "sending" || message.status === "sent") {
        label.append(el("span", "sr-only", status));
        if (message.status === "sending") {
          label.classList.add("sending");
          label.title = status;
          label.append(icon("clock"));
        }
      } else label.textContent = status;
      meta.append(label);
      if (message.status === "failed" || message.status === "uncertain") {
        const retry = el("button", "retry-button", t("retry"));
        retry.type = "button";
        retry.addEventListener("click", () => retrySend(chat, message));
        meta.append(retry);
      }
    }
    meta.append(el("time", "", formatClock(message.time, english)));
    if (
      !message.pending && !message.unsent &&
      !["CHATEVENT", "POSTNOTIFICATION"].includes(message.contentType)
    ) {
      meta.append(messageActions());
    }
    footer.append(meta);
    column.append(footer);
    row.append(column);
    return row;
  }

  // Most rows never open a menu. Build their backing buttons only on use,
  // from the current message rather than the one that created the row.
  function populateActions(actions, message) {
    const chat = model.active;
    const reply = messageAction("reply", "reply");
    reply.addEventListener("click", () => {
      const current = rowMessages.get(reply.closest(".message-row"));
      if (current) startReply(current);
    });
    actions.append(reply);
    const react = messageAction("reaction", "sticker");
    const reactionId = encodeURIComponent(String(message.id));
    react.id = `reaction-trigger-${reactionId}`;
    react.setAttribute("aria-expanded", "false");
    const closePicker = (picker) => {
      closeReactionPicker(String(message.id));
      react.setAttribute("aria-expanded", "false");
      react.removeAttribute("aria-controls");
      actionFocus(react)?.focus({ preventScroll: true });
      picker?.remove();
    };
    react.addEventListener("click", () => {
      const currentColumn = react.closest(".message-column");
      if (!currentColumn) return;
      const id = String(message.id);
      if (!toggleReactionPicker(id)) {
        closePicker(currentColumn.querySelector(".reaction-picker"));
        return;
      }
      const picker = el("div", "reaction-picker");
      picker.id = `reaction-picker-${reactionId}`;
      picker.setAttribute("role", "group");
      picker.setAttribute("aria-labelledby", react.id);
      react.setAttribute("aria-expanded", "true");
      react.setAttribute("aria-controls", picker.id);
      for (const [type, emoji] of Object.entries(reactionTypes)) {
        const button = el("button", "", emoji);
        button.type = "button";
        button.title = t(`reaction${type}`);
        button.setAttribute("aria-label", t(`reaction${type}`));
        button.addEventListener("click", () => {
          closePicker(picker);
          command("react", { chat, messageId: String(message.id), type })
            .catch(
              displayError,
            );
        });
        picker.append(button);
      }
      const undo = el("button");
      undo.append(icon("close"));
      undo.type = "button";
      undo.title = t("undoReaction");
      undo.setAttribute("aria-label", t("undoReaction"));
      undo.addEventListener("click", () => {
        closePicker(picker);
        command("react", {
          chat,
          messageId: String(message.id),
          type: "UNDO",
        })
          .catch(displayError);
      });
      picker.append(undo);
      currentColumn.append(picker);
      picker.firstElementChild.focus({ preventScroll: true });
      suspendPaging(200);
      picker.scrollIntoView({ block: "nearest", behavior: "instant" });
    });
    actions.append(react);
    appendMessageActions(
      actions,
      chat,
      message,
      message.decryptFailed ? "" : messageBody(message),
    );
    if (message.from === model.account) {
      const unsend = messageAction("unsend", "unsend");
      unsend.addEventListener("click", () => {
        if (confirm(t("confirmUnsend"))) {
          command("unsend", { chat, messageId: String(message.id) }).catch(
            displayError,
          );
        }
      });
      actions.append(unsend);
    }
    const remove = messageAction("deleteMessage", "trash");
    remove.addEventListener("click", () => {
      if (confirm(t("confirmDeleteMessage"))) {
        command("deleteMessage", { chat, messageId: String(message.id) })
          .then(() => toast(t("messageDeleted"), true))
          .catch(displayError);
      }
    });
    actions.append(remove);
  }

  function messageActions() {
    const actions = el("span", "message-actions");
    const more = el("button", "message-more");
    more.type = "button";
    more.title = t("messageActions");
    more.setAttribute("aria-label", t("messageActions"));
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    more.setAttribute("aria-controls", "message-action-menu");
    more.setAttribute("popovertarget", "message-action-menu");
    more.addEventListener("click", (event) => {
      event.preventDefault();
      openMessageMenu(more);
    });
    more.addEventListener("keydown", (event) => {
      if (
        event.isComposing || event.ctrlKey || event.metaKey || event.altKey
      ) {
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        openMessageMenu(more);
      }
    });
    actions.append(more);
    return actions;
  }

  function updateReactions(oldReactions, newReactions) {
    const oldButtons = [...oldReactions.children];
    const available = new Map();
    for (const button of oldButtons) {
      const type = button.dataset.reactionType;
      if (!available.has(type)) available.set(type, []);
      available.get(type).push(button);
    }
    const buttons = [...newReactions.children].map((next) => {
      const button = available.get(next.dataset.reactionType)?.shift();
      if (!button) return next;
      if (button.className !== next.className) {
        button.className = next.className;
      }
      if (button.textContent !== next.textContent) {
        button.textContent = next.textContent;
      }
      if (button.title !== next.title) button.title = next.title;
      for (const attribute of ["aria-pressed", "aria-label"]) {
        const value = next.getAttribute(attribute);
        if (button.getAttribute(attribute) !== value) {
          button.setAttribute(attribute, value);
        }
      }
      return button;
    });
    const focused = oldButtons.includes(document.activeElement)
      ? document.activeElement
      : null;
    const retained = new Set(buttons);
    for (const button of oldButtons) {
      if (!retained.has(button)) button.remove();
    }
    let next = null;
    for (let i = buttons.length - 1; i >= 0; i--) {
      const button = buttons[i];
      if (button.parentNode !== oldReactions || button.nextSibling !== next) {
        oldReactions.insertBefore(button, next);
      }
      next = button;
    }
    if (
      focused && retained.has(focused) && document.activeElement !== focused
    ) {
      focused.focus({ preventScroll: true });
    }
  }

  // Keep unchanged interactive and media nodes connected across updates.
  function updateMessageParts(
    oldRow,
    newRow,
    keepMedia,
    id,
    oldMessage,
    message,
  ) {
    const oldColumn = oldRow.querySelector(":scope > .message-column");
    const newColumn = newRow.querySelector(":scope > .message-column");
    const oldAvatar = oldRow.querySelector(":scope > .message-avatar");
    const newAvatar = newRow.querySelector(":scope > .message-avatar");
    if (oldAvatar && newAvatar) {
      setAvatar(oldAvatar, message.fromAvatar, message.fromName);
    } else if (oldAvatar) {
      oldAvatar.remove();
    } else if (newAvatar) {
      oldRow.insertBefore(newAvatar, oldColumn);
    }
    const oldBubble = oldColumn.querySelector(":scope > .bubble");
    const newBubble = newColumn.querySelector(":scope > .bubble");
    const oldFooter = oldColumn.querySelector(":scope > .message-footer");
    const newFooter = newColumn.querySelector(":scope > .message-footer");
    const oldMeta = oldFooter.querySelector(":scope > .message-meta");
    const newMeta = newFooter.querySelector(":scope > .message-meta");
    const oldActions = oldMeta.querySelector(":scope > .message-actions");
    const newActions = newMeta.querySelector(":scope > .message-actions");
    if (oldActions?.querySelector(".message-action") && newActions) {
      populateActions(newActions, message);
    }
    const keepActions = oldActions && newActions &&
      oldActions.children.length === newActions.children.length &&
      [...oldActions.children].every((button, index) =>
        button.textContent === newActions.children[index].textContent
      );
    const picker = oldColumn.querySelector(":scope > .reaction-picker");
    if (!keepActions) {
      actionMenu.closeRow(oldRow);
      if (oldActions?.contains(document.activeElement)) {
        $("messages").focus({ preventScroll: true });
      }
      closeReactionPicker(id);
      picker?.remove();
    }
    const highlighted = oldRow.classList.contains("quote-target");
    oldRow.className = newRow.className;
    if (highlighted) oldRow.classList.add("quote-target");
    oldBubble.className = newBubble.className;
    function updateBubblePart(selector, keep, before) {
      const old = oldBubble.querySelector(`:scope > ${selector}`);
      const fresh = newBubble.querySelector(`:scope > ${selector}`);
      if (old && fresh && keep) return old;
      if (old && fresh) {
        stopMediaIn(old);
        old.replaceWith(fresh);
      } else if (old) {
        stopMediaIn(old);
        old.remove();
      } else if (fresh) oldBubble.insertBefore(fresh, before);
      return fresh;
    }
    const oldText = oldBubble.querySelector(":scope > .message-text");
    const newText = newBubble.querySelector(":scope > .message-text");
    const oldQuote = oldBubble.querySelector(":scope > .quote");
    const newQuote = newBubble.querySelector(":scope > .quote");
    const keepText = oldText && newText && oldText.isEqualNode(newText) &&
      Boolean(oldMessage.unsent) === Boolean(message.unsent) &&
      Boolean(oldMessage.decryptFailed) === Boolean(message.decryptFailed) &&
      JSON.stringify(oldMessage.mentions || []) ===
        JSON.stringify(message.mentions || []) &&
      JSON.stringify(oldMessage.sticons || []) ===
        JSON.stringify(message.sticons || []);
    const keepQuote = oldQuote && newQuote && oldQuote.isEqualNode(newQuote) &&
      String(oldMessage.replyTo?.id || "") ===
        String(message.replyTo?.id || "");
    const media = updateBubblePart(".message-media", keepMedia, null);
    const text = updateBubblePart(".message-text", keepText, media);
    updateBubblePart(".quote", keepQuote, text || media);
    if (keepActions) {
      for (const child of [...oldMeta.children]) {
        if (child !== oldActions) child.remove();
      }
      for (const child of [...newMeta.children]) {
        if (child !== newActions) oldMeta.insertBefore(child, oldActions);
      }
    } else {
      oldMeta.replaceWith(newMeta);
    }
    const oldReactions = oldFooter.querySelector(":scope > .reactions");
    const newReactions = newFooter.querySelector(":scope > .reactions");
    if (oldReactions && newReactions) {
      updateReactions(oldReactions, newReactions);
    } else if (oldReactions) oldReactions.remove();
    else if (newReactions) {
      oldFooter.insertBefore(newReactions, keepActions ? oldMeta : newMeta);
    }
    for (const child of [...oldColumn.children]) {
      if (
        child !== oldBubble && child !== oldFooter &&
        (!keepActions || child !== picker)
      ) child.remove();
    }
    for (const child of [...newColumn.children]) {
      if (child === newBubble || child === newFooter) {
        continue;
      }
      if (child.classList.contains("sender")) {
        oldColumn.insertBefore(child, oldBubble);
      } else oldColumn.insertBefore(child, oldFooter);
    }
  }

  return {
    messageNode,
    updateMessageParts,
    updateReadLabel,
    actionFocus,
    populateActions,
    setContinuation,
  };
}
