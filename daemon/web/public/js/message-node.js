// Message row DOM construction and surgical patching for view-messages.js.
import { isBarePicture } from "./message-grouping.js";
import {
  $,
  el,
  emojiImage,
  fileUrl,
  formatClock,
  httpsUrl,
  icon,
  richText,
  safeImage,
  setAvatar,
  stopMediaIn,
} from "./dom.js";
import { personName, quoteExcerpt } from "./protocol.js";
import { isEmojiOnly } from "./text.js";
import { stickerShopUrl } from "./view-media.js";
import { stillUrl } from "./view-stickers.js";

export const reactionTypes = {
  NICE: "👍",
  LOVE: "❤️",
  FUN: "😆",
  AMAZING: "😲",
  SAD: "😢",
  OMG: "😱",
};

/** The face and the spoken name of a reaction row. One this page does not know
    shows as LINE's own word for it. */
export function reactionLabel(t, { type, url }, emojiName) {
  if (Object.hasOwn(reactionTypes, type)) {
    return { face: reactionTypes[type], name: t(`reaction${type}`) };
  }
  if (!String(type).startsWith("sticon:")) return { face: type, name: type };
  const name = emojiName?.(type) || t("lineEmoji");
  return { face: emojiImage(url, name), name };
}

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
    message.stickerSoundUrl,
    message.stickerPackageId,
    message.flexImages,
    message.flexLinks,
    message.richImage,
    message.fileName,
    message.fileSize,
    message.audioMs,
    message.location,
    localPreview,
    preview,
    hasPreview,
  ]);
}

/** Whether a row's video goes on playing through an update of its message. */
export function keepsVideo(row, message) {
  return message.contentType === "VIDEO" && !message.unsent &&
    (message.mediaState || "ok") === "ok" &&
    Boolean(row?.querySelector(".video-player"));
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
    openPerson,
    openMessageMenu,
    loadedMessage,
    scrollToMessage,
    displayError,
    addMedia,
    retrySend,
    cancelQueued,
    react,
    openReactions,
    emojiName,
    copyText,
    canShareMessage,
    downloadMessage,
    shareMessage,
    forwardText,
    forwardMedia,
    startReply,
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
    // A tap on one without a sound opens the pack by itself.
    const shop = message.stickerSoundUrl
      ? stickerShopUrl(message.stickerPackageId, english)
      : "";
    if (shop) {
      const open = messageAction("stickerShop", "sticker");
      open.addEventListener(
        "click",
        () => globalThis.open(shop, "_blank", "noopener,noreferrer"),
      );
      actions.append(open);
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
      if (
        message.contentType !== "AUDIO" && !message.pending && !message.unsent
      ) {
        const forward = messageAction("forward", "forward");
        forward.addEventListener("click", () => {
          const current = rowMessages.get(forward.closest(".message-row"));
          forwardMedia(chat, current || message, actionFocus(forward));
        });
        actions.append(forward);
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

  const eventLines = {
    announcement: "announcementSet",
    join: "eventJoin",
    leave: "eventLeave",
    invite: "eventInvite",
    cancelInvite: "eventCancelInvite",
    remove: "eventRemove",
    rename: "eventRename",
  };
  // The people an event happened to. The daemon names the first few.
  function eventPeople(event) {
    const known = (event.members || []).filter(Boolean),
      count = Number(event.count) || known.length;
    const names = known.join(english ? ", " : "、");
    if (known.length && known.length >= count) return names;
    if (known.length) {
      return t("eventMorePeople")
        .replace("{count}", () => String(count))
        .replace("{more}", () => String(count - known.length))
        .replace("{members}", () => names);
    }
    return count > 1
      ? t("eventPeople").replace("{count}", () => String(count))
      : t("eventOnePerson");
  }
  function eventText(event) {
    const line = Object.hasOwn(eventLines, event?.kind || "")
      ? eventLines[event.kind]
      : "";
    // Function replacers, and names last: a name can hold a `$` or a `{`.
    return line && t(line).replace(
      /\{(actor|members|name)\}/g,
      (_, part) =>
        part === "members"
          ? eventPeople(event)
          : part === "name"
          ? String(event.name || "")
          : event.actor || t("eventMember"),
    );
  }

  function messageBody(message) {
    if (message.unsent) return t("unsent");
    if (message.decryptFailed) return t("decryptFailed");
    const event = message.contentType === "CHATEVENT"
      ? eventText(message.chatEvent)
      : "";
    if (event) return event;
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
    // The picture says it all; its file name would come and go with the upload.
    if (
      body && isBarePicture(message) &&
      (message.previewable ||
        model.localPreviews.has(String(message.requestId || "")))
    ) return "";
    // The same for an official account's picture, which has its own fallback.
    if (message.contentType === "RICH" && message.richImage) return "";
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

  // Like LINE: a sender's picture leads to the 1:1 chat with them.
  function senderButton(message) {
    const button = el("button", "sender-open");
    const avatar = el("span", "avatar message-avatar");
    avatar.setAttribute("aria-hidden", "true");
    button.type = "button";
    button.append(avatar);
    updateSender(button, message);
    button.addEventListener("click", () => {
      const current = rowMessages.get(button.closest(".message-row"));
      if (current) openPerson(current);
    });
    return button;
  }
  function updateSender(button, message) {
    const name = personName(message.fromName) || t("eventMember");
    const label = t("openPerson").replace("{name}", () => name);
    if (button.title !== label) {
      button.title = label;
      button.setAttribute("aria-label", label);
    }
    button.disabled = !String(message.from || "").startsWith("u");
    setAvatar(button.firstElementChild, message.fromAvatar, message.fromName);
  }

  function setContinuation(record, continuation) {
    record.continuation = continuation;
    const row = record.node;
    row.classList.toggle("continuation", continuation);
    if (!row.classList.contains("group-sender")) return;
    if (continuation) row.querySelector(":scope > .sender-open")?.remove();
    else row.prepend(senderButton(record.message));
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

  function quotePicture(type, stickerUrl, original) {
    if (type === "STICKER") return stillUrl(httpsUrl(stickerUrl));
    if (
      !["IMAGE", "VIDEO"].includes(type) || !original?.previewable ||
      (original.mediaState || "ok") !== "ok"
    ) return "";
    const path = model.previews.get(String(original.id)) || original.mediaPath;
    return path ? fileUrl(path, false, "", true) : "";
  }
  /**
   * Fills in what a quote shows. The original adds what the reply came
   * without, and its preview when there is one; a quote never asks for one.
   * `retry` loads a picture again that failed before.
   */
  function paintQuote(button, quote, retry = false) {
    const loaded = loadedMessage(quote.id);
    const original = loaded?.unsent ? null : loaded;
    const contentType = quote.contentType || original?.contentType;
    const words = quoteExcerpt({ text: quote.text, contentType }, t);
    const excerpt = button.querySelector(".quote-excerpt");
    if (excerpt.textContent !== words) excerpt.textContent = words;
    const source = quotePicture(
      contentType,
      quote.stickerUrl || original?.stickerUrl,
      original,
    );
    const shown = button.querySelector(".quote-picture");
    if (
      (shown?.getAttribute("src") || "") === source &&
      !(retry && shown?.hidden)
    ) return;
    shown?.remove();
    if (!source) return;
    const picture = safeImage(
      source,
      `quote-picture${contentType === "STICKER" ? " sticker" : ""}`,
      "",
    );
    picture.addEventListener("error", () => picture.hidden = true, {
      once: true,
    });
    button.append(picture);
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
        if (!continuation) row.append(senderButton(message));
      }
      const name = personName(message.fromName);
      const sender = el("div", "sender", name || t("eventMember"));
      // A tap on it is handled in view-messages.js.
      if (!system && name) {
        sender.title = t("mentionPerson").replace("{name}", () => name);
      }
      column.append(sender);
    }
    const bubble = el("div", `bubble${system ? " system" : ""}`);
    if (message.replyTo && !message.unsent) {
      const quote = message.replyTo;
      const button = el("button", "quote");
      if (quote.fromName) {
        button.append(el("span", "quote-author", quote.fromName));
      }
      button.append(el("span", "quote-excerpt"));
      paintQuote(button, quote);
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
      // One that failed to load is words again, and those need the bubble.
      if (
        message.contentType === "NONE" && !message.unsent &&
        !message.decryptFailed &&
        isEmojiOnly(body, message.mentions, message.sticons) &&
        !content.textContent.trim()
      ) {
        content.classList.add("big-emoji");
        content.addEventListener(
          "error",
          () => content.classList.remove("big-emoji"),
          { capture: true, once: true },
        );
      }
      bubble.append(content);
    }
    if (
      !message.unsent &&
      (["STICKER", "FLEX", "RICH", "IMAGE", "VIDEO", "FILE", "AUDIO"]
        .includes(message.contentType) ||
        (message.contentType === "POSTNOTIFICATION" && message.postEvent))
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
          count = Number(reaction.count || 0),
          label = reactionLabel(t, reaction, emojiName),
          button = el(
            "button",
            `reaction-pill${reaction.mine ? " mine" : ""}`,
          );
        button.append(label.face, ` ${count}`);
        button.type = "button";
        button.dataset.reactionType = type;
        button.setAttribute("aria-haspopup", "dialog");
        button.setAttribute(
          "aria-label",
          t(reaction.mine ? "reactionPillMine" : "reactionPill")
            .replace("{name}", () => label.name)
            .replace("{count}", () => String(count)),
        );
        button.title = t("seeReactions");
        button.addEventListener(
          "click",
          () => openReactions(String(message.id), type, button),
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
      } else if (message.status === "queued") {
        const cancel = el("button", "cancel-send", t("cancelSend"));
        cancel.type = "button";
        cancel.addEventListener(
          "click",
          () => cancelQueued(chat, message.requestId),
        );
        meta.append(cancel);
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

  /** The faces above a message's menu. Choosing one's own takes it back. */
  function reactionChoices(row) {
    const isMine = (type) =>
      Boolean(
        rowMessages.get(row)?.reactions?.some((item) =>
          item.mine && item.type === type
        ),
      );
    return Object.entries(reactionTypes).map(([type, emoji]) => ({
      emoji,
      label: t(`reaction${type}`),
      mine: isMine(type),
      choose() {
        const message = rowMessages.get(row);
        if (message) react(String(message.id), isMine(type) ? "UNDO" : type);
      },
    }));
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
        // The count. The face stays, so its picture does not load again.
        button.lastChild.data = next.lastChild.data;
      }
      const label = next.getAttribute("aria-label");
      if (button.getAttribute("aria-label") !== label) {
        button.setAttribute("aria-label", label);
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
    oldMessage,
    message,
  ) {
    const oldColumn = oldRow.querySelector(":scope > .message-column");
    const newColumn = newRow.querySelector(":scope > .message-column");
    const oldSender = oldRow.querySelector(":scope > .sender-open");
    const newSender = newRow.querySelector(":scope > .sender-open");
    if (oldSender && newSender) updateSender(oldSender, message);
    else if (oldSender) oldSender.remove();
    else if (newSender) oldRow.insertBefore(newSender, oldColumn);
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
    if (!keepActions) {
      actionMenu.closeRow(oldRow);
      if (oldActions?.contains(document.activeElement)) {
        $("messages").focus({ preventScroll: true });
      }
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
      if (child !== oldBubble && child !== oldFooter) child.remove();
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
    messageBody,
    messageNode,
    paintQuote,
    updateMessageParts,
    updateReadLabel,
    populateActions,
    reactionChoices,
    setContinuation,
  };
}
