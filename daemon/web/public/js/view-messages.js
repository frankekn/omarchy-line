// Message list DOM, actions and scroll anchoring. Uses protocol and DOM
// helpers.
import { $, el, icon, stopMediaIn } from "./dom.js";
import { compareMessages, trimHistory } from "./protocol.js";
import { placeKeyedNodes, planKeyChanges } from "./keyed.js";
import { continuesMessageRun } from "./message-grouping.js";
import { makeMessageNodeBuilder, mediaSignatureFor } from "./message-node.js";
import { makeMessageMenu } from "./view-message-menu.js";
export { mediaSignatureFor };
const HISTORY_LIMIT = 500, TRIM_BATCH = 200;
export function createMessagesView(ctx) {
  const model = ctx.model, t = ctx.t, english = ctx.english;
  const records = new Map();
  const actionMenu = makeMessageMenu(t, resumeMenuFollowing);
  const rowMessages = new WeakMap();
  const selectionVisibility = new Map();
  let order = [], renderedChat = "", renderedAccount = "", renderedTail = null;
  let renderedRows = [], renderedDesired = [], renderedToday = "";
  let renderedUnread = "";
  let followedTop = null, menuWasFollowing = false;
  let followFrame = 0, trimFrame = 0, quoteFrame = 0;
  let suppressPaging = false, pagingTimer = 0;
  let touchX = null, touchY = null, touchStartX = null, touchStartY = null;
  let programmaticScroll = false, programmaticMoved = false;
  let programmaticTop = 0, programmaticTimer = 0;
  let quoteJumpTarget = "";
  let followAfterProgrammatic = false;
  let touchPhase = "idle", touchTimer = 0;
  let touchPaging = false;
  let trimAfterTouch = false, followAfterTouch = false;
  const command = (...args) => ctx.command(...args);
  // Like LINE: a mention opens the 1:1 chat with that person. Without a chat
  // row yet, the header shows the mentioned name until the first send adds one.
  function openMention(mid, name) {
    model.newChat = { mid, name };
    ctx.openChat(mid);
  }
  const displayError = (error) => ctx.displayError(error);
  const pendingFor = (...args) => ctx.pendingFor(...args);
  const addMedia = (...args) => ctx.addMedia(...args);
  const retrySend = (...args) => ctx.retrySend(...args);
  const {
    messageNode,
    updateMessageParts,
    updateReadLabel,
    actionFocus,
    populateActions,
    setContinuation,
  } = makeMessageNodeBuilder({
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
    copyText: (text) => ctx.copyText(text),
    canShareMessage: (chat, message) => ctx.canShareMessage(chat, message),
    downloadMessage: (chat, message) => ctx.downloadMessage(chat, message),
    shareMessage: (chat, message) => ctx.shareMessage(chat, message),
    forwardText: (text, focus) => ctx.forwardText(text, focus),
    startReply: (message) => ctx.startReply(message),
    closeReactionPicker: (id) => ctx.closeReactionPicker(id),
    toggleReactionPicker: (id) => ctx.toggleReactionPicker(id),
    toast: (text, polite) => ctx.toast(text, polite),
  });
  function alignQuoteTarget(target) {
    if (quoteFrame) cancelAnimationFrame(quoteFrame);
    const chat = renderedChat, account = renderedAccount;
    const id = target.dataset.messageId;
    let frames = 3;
    function align() {
      quoteFrame = 0;
      if (
        !target.isConnected || chat !== renderedChat ||
        account !== renderedAccount || !programmaticScroll ||
        quoteJumpTarget !== id
      ) return;
      // Deferred rows change height when revealed. Settle locally instead of
      // animating toward an estimate through an unlaid-out history window.
      target.scrollIntoView({ block: "center", behavior: "instant" });
      if (--frames) quoteFrame = requestAnimationFrame(align);
    }
    align();
  }
  function scrollToMessage(id) {
    const list = $("messages");
    const target = [...list.querySelectorAll(".message-row")].find(
      (row) => row.dataset.messageId === String(id || ""),
    );
    if (!id || !target) {
      ctx.toast(t("missingOrigin"));
      return;
    }
    interruptFollowing();
    beginProgrammaticScroll(String(id));
    // A quote jump can pass the paging threshold without the reader scrolling.
    suspendPaging(1000);
    target.classList.add("quote-target");
    alignQuoteTarget(target);
    if (list.scrollHeight <= list.clientHeight) {
      endProgrammaticScroll();
    }
    setTimeout(() => target.classList.remove("quote-target"), 2000);
  }
  function closeOpenReactions() {
    for (const picker of $("messages").querySelectorAll(".reaction-picker")) {
      const trigger = picker.parentElement.querySelector(
        ".message-action[data-action='reaction']",
      );
      trigger?.setAttribute("aria-expanded", "false");
      trigger?.removeAttribute("aria-controls");
      if (picker.contains(document.activeElement)) {
        actionFocus(trigger)?.focus({ preventScroll: true });
      }
      picker.remove();
    }
    ctx.resetReactionPickers();
  }
  // Keep the named button in the tab order. Its decorative SVG only needs
  // a shadow tree once the row is hovered, focused or long-pressed.
  function ensureMenuIcon(button) {
    if (button && !button.firstElementChild) button.append(icon("more"));
  }
  function openMessageMenu(trigger) {
    const row = trigger.closest(".message-row");
    const message = rowMessages.get(row);
    if (!message || !list.contains(row)) return;
    ensureMenuIcon(trigger);
    const actions = trigger.parentElement;
    if (!actions.querySelector(".message-action")) {
      populateActions(actions, message);
    }
    const owner = actionMenu.row;
    const resume = owner ? menuWasFollowing : isFollowing(list);
    if (owner && owner !== row) {
      actionMenu.close(false, false);
    }
    endProgrammaticScroll();
    cancelTouchSettling();
    interruptFollowing();
    menuWasFollowing = resume;
    actionMenu.open(trigger);
    if (renderedChat) ctx.prepareShare?.(renderedChat, message);
    updateNavigation();
  }
  function resumeMenuFollowing(allowed) {
    const resume = allowed && menuWasFollowing;
    menuWasFollowing = false;
    if (!resume) return;
    followBottom(list);
    const focus = document.activeElement;
    if (list.contains(focus)) {
      const rect = focus.getBoundingClientRect(),
        area = list.getBoundingClientRect();
      if (rect.top < area.top || rect.bottom > area.bottom) {
        list.focus({ preventScroll: true });
      }
    }
    updateNavigation();
  }
  function selectionIncludes(row, selection) {
    if (!row.isConnected || !selection || selection.isCollapsed) return false;
    for (let i = 0; i < selection.rangeCount; i++) {
      if (selection.getRangeAt(i).intersectsNode(row)) return true;
    }
    return false;
  }
  function releaseSelectionVisibility() {
    if (!selectionVisibility.size) return;
    const selection = globalThis.getSelection();
    for (const [row, previous] of selectionVisibility) {
      if (selectionIncludes(row, selection)) continue;
      if (previous.value) {
        row.style.setProperty(
          "content-visibility",
          previous.value,
          previous.priority,
        );
      } else row.style.removeProperty("content-visibility");
      selectionVisibility.delete(row);
    }
  }
  // A positional selector invalidates the entire history on each append.
  // Mark only the rows crossing the boundary of the measured tail.
  const tailSize = 30;
  let measuredTail = new Set(), tailTimer = 0;
  function updateMeasuredTail(keys) {
    if (tailTimer) clearTimeout(tailTimer);
    tailTimer = 0;
    const next = new Set();
    for (let i = Math.max(0, keys.length - tailSize); i < keys.length; i++) {
      const record = records.get(keys[i]);
      if (!record?.message) continue;
      next.add(record.node);
      if (!measuredTail.has(record.node)) {
        record.node.setAttribute("data-tail", "");
      }
    }
    for (const node of measuredTail) {
      if (!next.has(node)) node.removeAttribute("data-tail");
    }
    measuredTail = next;
  }
  function restoreMeasuredTail() {
    if (!tailTimer) return;
    keepSelectedNewestVisible();
    updateMeasuredTail(order);
  }
  function keepSelectedNewestVisible() {
    releaseSelectionVisibility();
    const selection = globalThis.getSelection();
    if (!selection || selection.isCollapsed) return;
    // The newest rows stay visible. WebKit can temporarily lose
    // selected text when an append moves one of them back to auto.
    for (const row of measuredTail) {
      if (selectionVisibility.has(row) || !selectionIncludes(row, selection)) {
        continue;
      }
      selectionVisibility.set(row, {
        value: row.style.getPropertyValue("content-visibility"),
        priority: row.style.getPropertyPriority("content-visibility"),
      });
      row.style.setProperty("content-visibility", "visible");
    }
  }
  function protectedMessageIds(list) {
    const protectedIds = new Set();
    if (model.unreadMarkId) protectedIds.add(model.unreadMarkId);
    const pending = pendingFor();
    if (pending.length || model.sent.size) {
      const pendingIds = new Set(pending.map((row) => row.requestId));
      for (const message of model.messages) {
        if (
          message.from === model.account && message.requestId &&
          (model.sent.has(message.requestId) ||
            pendingIds.has(message.requestId))
        ) protectedIds.add(String(message.id || ""));
      }
    }
    function rowOf(node) {
      const element = node instanceof Element ? node : node?.parentElement;
      const row = element?.closest(".message-row");
      return row && list.contains(row) ? row : null;
    }
    function protect(row) {
      if (row?.dataset.messageId) protectedIds.add(row.dataset.messageId);
    }
    protect(rowOf(document.activeElement));
    protect(actionMenu.row);
    for (const video of list.getElementsByTagName("video")) {
      if (!video.paused && !video.ended) protect(rowOf(video));
    }
    for (const audio of list.getElementsByTagName("audio")) {
      if (!audio.paused && !audio.ended) protect(rowOf(audio));
    }
    const selection = globalThis.getSelection();
    if (selection && !selection.isCollapsed) {
      for (let i = 0; i < selection.rangeCount; i++) {
        const range = selection.getRangeAt(i);
        const first = rowOf(range.startContainer),
          last = rowOf(range.endContainer);
        if (first && first === last) {
          protect(first);
        } else {
          for (const record of records.values()) {
            if (record.message && range.intersectsNode(record.node)) {
              protect(record.node);
            }
          }
        }
      }
    }
    return protectedIds;
  }
  function lastConfirmed(rows) {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (!rows[i].pending && rows[i].id) return rows[i];
    }
    return null;
  }
  // The scroll listener clears followedTop when the reader moves away. Until
  // that event, a moved offset comes from layout (a clamp after rows shrank,
  // or Chrome's scroll anchoring), and a picture that loads before the event
  // must still follow.
  function isFollowing(list) {
    if (actionMenu.row) return false;
    return list.scrollHeight - list.scrollTop - list.clientHeight <= 2 ||
      followedTop !== null;
  }
  function followBottom(list) {
    if (actionMenu.row || programmaticScroll || touchPhase !== "idle") return;
    if (followFrame) cancelAnimationFrame(followFrame);
    // A tall last bubble can grow beyond the estimated bottom, so measure
    // before the first scroll even when the reader jumps during a burst.
    restoreMeasuredTail();
    list.scrollTop = list.scrollHeight;
    followedTop = list.scrollTop;
    const chat = renderedChat, account = renderedAccount;
    let frames = 2;
    function settle() {
      followFrame = 0;
      if (
        chat !== renderedChat || account !== renderedAccount ||
        programmaticScroll || touchPhase !== "idle" ||
        followedTop === null || Math.abs(list.scrollTop - followedTop) > 2
      ) return;
      list.scrollTop = list.scrollHeight;
      followedTop = list.scrollTop;
      if (--frames) followFrame = requestAnimationFrame(settle);
    }
    followFrame = requestAnimationFrame(settle);
  }
  function removeRecord(key) {
    const record = records.get(key);
    actionMenu.closeRow(record.node);
    if (record.message) {
      ctx.unobservePreviews(record.node);
      ctx.closeReactionPicker(String(record.message.id || ""));
    }
    stopMediaIn(record.node);
    record.node.remove();
    records.delete(key);
  }
  // LINE's echo has a new id. Hand it the row of the send it answers, so the
  // bubble is updated in place instead of being removed and drawn again.
  function adoptConfirmedRows(desired) {
    const waiting = new Map();
    for (const key of order) {
      const message = records.get(key)?.message;
      if (message?.pending && message.requestId) {
        waiting.set(String(message.requestId), key);
      }
    }
    if (!waiting.size) return;
    const wanted = new Set(desired.map((item) => item.key));
    for (const { type, key, message } of desired) {
      if (
        type !== "message" || message.pending || !message.requestId ||
        message.from !== model.account || records.has(key)
      ) continue;
      const pendingKey = waiting.get(String(message.requestId));
      if (!pendingKey || wanted.has(pendingKey)) continue;
      waiting.delete(String(message.requestId));
      const record = records.get(pendingKey);
      records.delete(pendingKey);
      records.set(key, record);
      record.node.dataset.messageId = String(message.id);
      order[order.indexOf(pendingKey)] = key;
    }
  }
  function setOlderAvailable(node, available) {
    if (node.disabled === !available) return;
    node.disabled = !available;
    node.style.visibility = available ? "" : "hidden";
  }
  function interruptFollowing() {
    menuWasFollowing = false;
    followedTop = null;
    if (followFrame) cancelAnimationFrame(followFrame);
    if (trimFrame) cancelAnimationFrame(trimFrame);
    followFrame = 0;
    trimFrame = 0;
  }
  function endProgrammaticScroll(settle = false) {
    const follow = settle && programmaticScroll && !programmaticMoved &&
      followAfterProgrammatic &&
      Math.abs(list.scrollTop - programmaticTop) <= 2;
    clearTimeout(programmaticTimer);
    if (quoteFrame) cancelAnimationFrame(quoteFrame);
    quoteFrame = 0;
    programmaticTimer = 0;
    programmaticScroll = false;
    programmaticMoved = false;
    quoteJumpTarget = "";
    followAfterProgrammatic = false;
    if (
      follow && touchPhase === "idle" && model.active === renderedChat &&
      model.account === renderedAccount && ctx.isViewingChat()
    ) {
      suspendPaging(200);
      followBottom(list);
      if (model.messages.length > HISTORY_LIMIT) scheduleTrim(list);
    }
  }
  function waitForProgrammaticScroll(delay) {
    clearTimeout(programmaticTimer);
    programmaticTimer = setTimeout(() => endProgrammaticScroll(true), delay);
  }
  function cancelTouchSettling() {
    clearTimeout(touchTimer);
    touchTimer = 0;
    if (touchPhase !== "active") touchPhase = "idle";
    touchPaging = false;
    trimAfterTouch = false;
    followAfterTouch = false;
  }
  function beginProgrammaticScroll(target = "") {
    cancelTouchSettling();
    programmaticScroll = true;
    programmaticMoved = false;
    quoteJumpTarget = target;
    followAfterProgrammatic = false;
    programmaticTop = $("messages").scrollTop;
    // A scrollend is not emitted when the target is already in view.
    waitForProgrammaticScroll(1000);
  }
  function finishTouchScroll() {
    if (touchPhase !== "settling") return;
    clearTimeout(touchTimer);
    touchTimer = 0;
    touchPhase = "idle";
    const shouldFollow = followAfterTouch || isFollowing(list);
    const shouldTrim = trimAfterTouch;
    touchPaging = false;
    followAfterTouch = false;
    trimAfterTouch = false;
    if (!programmaticScroll && shouldFollow) {
      // A short chat can be at both the bottom and the paging threshold.
      suspendPaging(200);
      followBottom(list);
      if (shouldTrim) scheduleTrim(list);
    }
  }
  function waitForTouchScroll() {
    clearTimeout(touchTimer);
    // Safari versions without scrollend settle after scrolling becomes idle.
    touchTimer = setTimeout(finishTouchScroll, 200);
  }
  function scheduleTrim(list) {
    if (touchPhase !== "idle") {
      trimAfterTouch = true;
      return;
    }
    if (trimFrame) return;
    const chat = renderedChat, account = renderedAccount;
    trimFrame = requestAnimationFrame(() => {
      trimFrame = 0;
      if (
        chat !== renderedChat || account !== renderedAccount ||
        chat !== model.active || account !== model.account ||
        model.loading || model.loadingOlder || $("lightbox").open ||
        programmaticScroll || touchPhase !== "idle" ||
        !ctx.isViewingChat()
      ) return;
      const top = list.scrollTop;
      if (
        list.scrollHeight - top - list.clientHeight > 2 &&
        (followedTop === null || Math.abs(top - followedTop) > 2)
      ) return;
      const kept = trimHistory(
        model.messages,
        HISTORY_LIMIT,
        protectedMessageIds(list),
        TRIM_BATCH,
      );
      if (kept === model.messages) return;
      const removed = new Set(model.messages);
      for (const row of kept) removed.delete(row);
      model.messages = kept;
      model.noOlder = false;
      const removedKeys = new Set();
      for (const [key, record] of records) {
        if (record.message && removed.has(record.message)) {
          removeRecord(key);
          removedKeys.add(key);
        }
      }
      // A day heading with no remaining row must leave with its last row.
      let dayKey = "", hasMessage = false;
      function removeEmptyDay() {
        if (dayKey && !hasMessage) {
          removeRecord(dayKey);
          removedKeys.add(dayKey);
        }
      }
      for (const key of order) {
        if (removedKeys.has(key)) continue;
        if (key.startsWith("day:")) {
          removeEmptyDay();
          dayKey = key;
          hasMessage = false;
        } else if (key.startsWith("message:")) hasMessage = true;
      }
      removeEmptyDay();
      order = order.filter((key) => !removedKeys.has(key));
      renderedRows = renderedRows.filter((row) => !removed.has(row));
      let previous = null;
      renderedDesired = renderedDesired.filter((item) => {
        if (removedKeys.has(item.key)) return false;
        if (item.type === "message") {
          const continuation = continuesMessageRun(previous, item);
          if (item.continuation !== continuation) {
            item.continuation = continuation;
            const record = records.get(item.key);
            setContinuation(record, continuation);
          }
        }
        previous = item;
        return true;
      });
      if (!records.has("control:older")) {
        const node = el("button", "text-button", t("older"));
        node.type = "button";
        node.addEventListener("click", () => ctx.loadOlder());
        list.insertBefore(node, list.firstChild);
        records.set("control:older", { node });
        order.unshift("control:older");
        renderedDesired.unshift({ key: "control:older", type: "older" });
      } else setOlderAvailable(records.get("control:older").node, true);
      updateMeasuredTail(order);
      // Let the browser clamp the scroll position after the removals. Read
      // and correct it in the next frame, after layout has caught up.
      trimFrame = requestAnimationFrame(() => {
        trimFrame = 0;
        if (
          chat !== renderedChat || account !== renderedAccount ||
          chat !== model.active || account !== model.account ||
          model.loading || model.loadingOlder || $("lightbox").open ||
          programmaticScroll || touchPhase !== "idle" ||
          !ctx.isViewingChat()
        ) return;
        const current = list.scrollTop;
        const max = Math.max(0, list.scrollHeight - list.clientHeight);
        if (
          max - current > 2 && Math.abs(current - Math.min(top, max)) > 2
        ) return;
        followBottom(list);
        scheduleTrim(list);
      });
    });
  }
  function localPreviewFor(message) {
    const key = message?.pending
      ? String(message.requestId || "")
      : String(message?.id || "");
    return key ? (model.localPreviews.get(key) || "") : "";
  }
  function messageSignature(message, preview, hasPreview) {
    // Receipt metadata has its own patch path. A single group read can
    // advance hundreds of labels without changing the bubbles or actions.
    const content = message.readBy || message.readSeen
      ? { ...message, readBy: undefined, readSeen: undefined }
      : message;
    return JSON.stringify([
      content,
      preview,
      hasPreview,
      localPreviewFor(message),
    ]);
  }
  function mediaKeySignature(message, preview, hasPreview) {
    return mediaSignatureFor(
      message,
      preview,
      hasPreview,
      localPreviewFor(message),
    );
  }
  function suspendPaging(delay) {
    suppressPaging = true;
    clearTimeout(pagingTimer);
    pagingTimer = setTimeout(() => suppressPaging = false, delay);
  }
  function findVisibleAnchor(list, skipNode = null, retainedOnly = false) {
    const area = list.getBoundingClientRect();
    // Children are stacked in document order. Locate the viewport without
    // measuring every deferred row between the start and the reader.
    const nodes = list.children;
    let lo = 0, hi = nodes.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (nodes[mid].getBoundingClientRect().bottom <= area.top) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < nodes.length; i++) {
      const row = nodes[i];
      const rect = row.getBoundingClientRect();
      if (rect.top >= area.bottom) break;
      if (row === skipNode || !row.classList.contains("message-row")) continue;
      if (
        retainedOnly &&
        !model.messages.some((message) =>
          String(message.id) === row.dataset.messageId
        )
      ) continue;
      return { anchor: row, top: rect.top };
    }
    return null;
  }
  function renderMessages(mode = "preserve") {
    const list = $("messages");
    keepSelectedNewestVisible();
    if (model.noOlder) ctx.refreshOlderAvailability();
    // Opening at the bottom discards the old viewport. Reading it here
    // would force layout of the outgoing chat after the header changed.
    const wasFollowing = mode !== "bottom" && isFollowing(list);
    // History can prepend rows above the reader or append to a live tail.
    // Choose at render time: the reader can scroll while the request runs.
    if (mode === "history") {
      mode = wasFollowing && !quoteJumpTarget ? "follow" : "anchor";
    }
    if (mode === "bottom") {
      menuWasFollowing = false;
      actionMenu.close(false);
      endProgrammaticScroll();
    }
    if ((mode === "bottom" || mode === "anchor") && trimFrame) {
      cancelAnimationFrame(trimFrame);
      trimFrame = 0;
    }
    const oldHeight = mode === "anchor" ? list.scrollHeight : 0,
      oldTop = mode === "bottom" ? 0 : list.scrollTop;
    let anchor, anchorTop;
    if (mode === "anchor") {
      suspendPaging(200);
      // A deletion and a tail append may share this paint. Anchor to a
      // surviving row so appended height cannot move the reading position.
      const pinned = findVisibleAnchor(list, null, true);
      anchor = pinned?.anchor;
      anchorTop = pinned?.top;
    }
    // Deferred layout can grow the list without moving its scroll position.
    // A user who moved away from the last pinned position is reading history.
    if (
      mode === "follow" && programmaticScroll && !programmaticMoved &&
      wasFollowing && Math.abs(oldTop - programmaticTop) <= 2
    ) followAfterProgrammatic = true;
    const following = !programmaticScroll && wasFollowing;
    if (following && (touchPhase !== "idle")) followedTop = oldTop;
    const chatChanged = renderedChat !== model.active ||
      renderedAccount !== model.account;
    const bulkUpdate = chatChanged || mode === "history" || mode === "anchor";
    if (bulkUpdate) list.setAttribute("aria-busy", "true");
    if (chatChanged) {
      menuWasFollowing = false;
      actionMenu.close(false);
      suppressPaging = false;
      clearTimeout(pagingTimer);
      endProgrammaticScroll();
      cancelTouchSettling();
      touchPhase = "idle";
      touchY = null;
      if (followFrame) cancelAnimationFrame(followFrame);
      if (trimFrame) cancelAnimationFrame(trimFrame);
      followFrame = 0;
      trimFrame = 0;
      ctx.resetReactionPickers();
      // #messages holds only managed record nodes (no static children).
      ctx.unobservePreviews(list);
      stopMediaIn(list);
      list.replaceChildren();
      records.clear();
      measuredTail.clear();
      releaseSelectionVisibility();
      order = [];
      renderedRows = [];
      renderedDesired = [];
      renderedToday = "";
      renderedUnread = "";
      renderedTail = null;
      followedTop = null;
      wasAtBottom = true;
      arrival = null;
      renderedChat = model.active;
      renderedAccount = model.account;
    }
    const newest = lastConfirmed(model.messages);
    const appended = newest && renderedTail &&
      String(newest.id) !== String(renderedTail.id) &&
      compareMessages(newest, renderedTail) > 0 &&
      !records.has(`message:${newest.id}:0`);
    // Read the outgoing tail before trimming or changing group corners.
    // Measuring it between removal and insertion forces an extra layout.
    const readingHistory = mode === "follow" && !following && appended &&
      !programmaticScroll && !actionMenu.row &&
      list.scrollHeight - oldTop > 2 * list.clientHeight;
    const oldTail = appended && !tailTimer && records.get(order.at(-1));
    const oldTailHeight = oldTail?.message
      ? oldTail.node.getBoundingClientRect().height
      : 0;
    // A local navigation cue only. Never infer a server unread count from
    // the visible window, or count a history page as a live arrival.
    if (
      mode === "follow" && appended && !following && !model.loading &&
      !newest.unsent && newest.from !== model.account
    ) {
      arrival = `message:${newest.id}:0`;
    }
    const beforeTrim = model.messages;
    let deferTrim = false;
    if (
      mode === "follow" && following && appended && !chatChanged &&
      !model.loading && !model.loadingOlder &&
      model.messages.length > HISTORY_LIMIT &&
      !$("lightbox").open && ctx.isViewingChat()
    ) {
      if (touchPhase !== "idle") trimAfterTouch = true;
      else if (model.messages.length > HISTORY_LIMIT + TRIM_BATCH) {
        deferTrim = true;
      } else {
        const kept = trimHistory(
          model.messages,
          HISTORY_LIMIT,
          protectedMessageIds(list),
        );
        if (kept !== model.messages) {
          model.messages = kept;
          model.noOlder = false;
        }
      }
    }
    const olderControl = records.get("control:older");
    if (olderControl) setOlderAvailable(olderControl.node, !model.noOlder);
    const supersededUploads = new Set(
      [...model.uploads.values()].map((u) => u.replacesRequestId).filter(
        Boolean,
      ),
    );
    const rows = supersededUploads.size
      ? model.messages.filter((m) =>
        !(m.pending && m.requestId && supersededUploads.has(m.requestId))
      )
      : model.messages.slice();
    const pendingRows = pendingFor();
    if (pendingRows.length) {
      const requestIds = new Set(
        rows.filter((m) => m.from === model.account && m.requestId).map((m) =>
          m.requestId
        ),
      );
      for (const pending of pendingRows) {
        if (
          (!requestIds.has(pending.requestId) ||
            ((pending.refused || pending.status === "uncertain" ||
              (pending.status === "sending" &&
                !model.sending.has(pending.requestId))) &&
              !rows.some((row) =>
                row.pending && row.requestId === pending.requestId
              ))) &&
          !supersededUploads.has(pending.requestId)
        ) {
          rows.push({
            ...pending,
            status: pending.status === "queued"
              ? "failed"
              : pending.status === "sending"
              ? "uncertain"
              : pending.status,
          });
        }
      }
    }
    const currentDate = new Date();
    const today = currentDate.toDateString();
    const previousDate = new Date(currentDate);
    previousDate.setDate(previousDate.getDate() - 1);
    const yesterday = previousDate.toDateString();
    // Reuse the sorted middle of a sliding window only when every retained
    // message is identical. For a trim, require the older control and first
    // day heading to survive, with no other divider among the removed rows.
    const last = renderedDesired.at(-1);
    const cut = beforeTrim.length - model.messages.length;
    const retained = renderedRows.length - cut;
    const firstMessage = 2; // older button, then day heading
    const head = renderedDesired[firstMessage + cut];
    let desired, changedStart = 0;
    if (
      mode === "follow" && appended && last?.type === "message" && last.day &&
      !pendingRows.length && !model.sent.size && !model.sending?.size &&
      !model.uploads.size && retained > 0 && rows.length > retained &&
      renderedToday === today && renderedUnread === model.unreadMarkId &&
      (model.noOlder || records.has("control:older")) &&
      (!cut || (renderedDesired[0]?.type === "older" &&
        renderedDesired[1]?.type === "day" && head?.message === rows[0] &&
        head.day === renderedDesired[1].day)) &&
      renderedRows.every((row, i) => !row.pending && beforeTrim[i] === row)
    ) {
      const suffix = [], seen = new Set();
      for (let i = retained; i < rows.length; i++) {
        const message = rows[i], id = String(message.id || "");
        const key = `message:${id}:0`, time = Number(message.time || 0);
        if (
          !id || message.pending || id === model.unreadMarkId ||
          seen.has(id) || records.has(key) ||
          compareMessages(rows[i - 1], message) > 0 ||
          new Date(time).toDateString() !== last.day
        ) break;
        seen.add(id);
        const item = { key, type: "message", message, time, day: last.day };
        item.continuation = continuesMessageRun(suffix.at(-1) ?? last, item);
        suffix.push(item);
      }
      if (suffix.length === rows.length - retained) {
        if (cut) {
          for (const key of order.splice(firstMessage, cut)) removeRecord(key);
          renderedDesired.splice(firstMessage, cut);
          if (head.continuation) {
            head.continuation = false;
            setContinuation(records.get(head.key), false);
          }
        }
        changedStart = renderedDesired.length - 1;
        desired = renderedDesired.concat(suffix);
      }
    }
    if (!desired) {
      rows.sort(compareMessages);
      desired = [];
      // Keep the control's space after an empty page: removing it at the top
      // can move a message between pointer down and pointer up.
      if (
        rows.some((m) => !m.pending) &&
        (!model.noOlder || records.has("control:older"))
      ) {
        desired.push({ key: "control:older", type: "older" });
      }
      if (!rows.length) {
        desired.push({
          key: "control:empty",
          type: "empty",
          text: model.loading ? t("loading") : t("noMessages"),
        });
      }
      let previousDay = "", unreadPlaced = false;
      const counts = new Map(), dayCounts = new Map();
      for (const message of rows) {
        const id = String(message.id || ""), count = counts.get(id) || 0;
        counts.set(id, count + 1);
        const key = `message:${id}:${count}`;
        const prior = records.get(key);
        const time = Number(message.time || 0);
        let day = prior?.time === time ? prior.day : undefined;
        if (day === undefined) {
          const date = new Date(time);
          day = Number.isNaN(date.getTime()) ? "" : date.toDateString();
        }
        if (day && day !== previousDay) {
          const dayCount = dayCounts.get(day) || 0;
          dayCounts.set(day, dayCount + 1);
          desired.push({
            key: `day:${day}:${dayCount}`,
            type: "day",
            time,
            day,
          });
          previousDay = day;
        }
        if (
          !unreadPlaced && model.unreadMarkId &&
          String(message.id || "") === model.unreadMarkId
        ) {
          desired.push({ key: "control:unread", type: "unread" });
          unreadPlaced = true;
        }
        const item = { key, type: "message", message, time, day };
        item.continuation = continuesMessageRun(desired.at(-1), item);
        desired.push(item);
      }
    }
    for (let i = changedStart; i < desired.length; i++) {
      if (desired[i].type === "message") {
        const item = desired[i], next = desired[i + 1];
        item.continuesNext = Boolean(next?.continuation);
        item.sharedMinute = item.continuesNext &&
          Math.floor(item.time / 60000) === Math.floor(next.time / 60000);
      }
    }
    renderedTail = lastConfirmed(rows);
    renderedRows = rows;
    renderedDesired = desired;
    const dayChanged = renderedToday !== today;
    renderedToday = today;
    renderedUnread = model.unreadMarkId;
    const keys = changedStart
      ? order.concat(desired.slice(order.length).map((item) => item.key))
      : desired.map((item) => item.key);
    adoptConfirmedRows(desired);
    const changes = planKeyChanges(order, keys);
    for (const key of changes.removed) {
      removeRecord(key);
    }
    for (let i = changedStart; i < desired.length; i++) {
      const item = desired[i];
      const prior = records.get(item.key);
      if (item.type === "message") {
        const id = String(item.message.id || "");
        const preview = model.previews.get(id),
          hasPreview = model.previews.has(id);
        const unchanged = prior?.message === item.message &&
          prior.preview === preview && prior.hasPreview === hasPreview &&
          prior.continuation === item.continuation &&
          prior.continuesNext === item.continuesNext &&
          prior.sharedMinute === item.sharedMinute;
        if (unchanged) continue;
        const signature = messageSignature(item.message, preview, hasPreview);
        if (prior?.signature === signature) {
          if (prior.message !== item.message) {
            if (prior.message.readBy !== item.message.readBy) {
              updateReadLabel(
                prior.node.querySelector(".message-meta"),
                item.message,
              );
            }
            rowMessages.set(prior.node, item.message);
          }
          // Keep the selected text, actions and media when grouping changes.
          if (prior.continuation !== item.continuation) {
            setContinuation(prior, item.continuation);
          }
          if (prior.continuesNext !== item.continuesNext) {
            prior.node.classList.toggle("group-continued", item.continuesNext);
          }
          prior.node.classList.toggle("shared-minute", item.sharedMinute);
          prior.sharedMinute = item.sharedMinute;
          prior.message = item.message;
          prior.continuesNext = item.continuesNext;
          continue;
        }
        const mediaSignature = mediaKeySignature(
          item.message,
          preview,
          hasPreview,
        );
        const keepMedia = prior?.mediaSignature === mediaSignature;
        let node = messageNode(item.message, !keepMedia, item.continuation);
        node.classList.toggle("continuation", item.continuation);
        node.classList.toggle("group-continued", item.continuesNext);
        node.classList.toggle("shared-minute", item.sharedMinute);
        if (prior) {
          if (!keepMedia) ctx.unobservePreviews(prior.node);
          updateMessageParts(
            prior.node,
            node,
            keepMedia,
            id,
            prior.message,
            item.message,
          );
          rowMessages.set(prior.node, item.message);
          node = prior.node;
        }
        records.set(item.key, {
          node,
          message: item.message,
          signature,
          continuation: item.continuation,
          continuesNext: item.continuesNext,
          sharedMinute: item.sharedMinute,
          mediaSignature,
          preview,
          hasPreview,
          time: item.time,
          day: item.day,
        });
      } else if (
        !prior || (item.type === "empty" && prior.text !== item.text) ||
        (item.type === "day" && prior.today !== today)
      ) {
        let node;
        if (item.type === "older") {
          node = el("button", "text-button", t("older"));
          node.type = "button";
          node.addEventListener("click", () => ctx.loadOlder());
        } else if (item.type === "day") {
          const date = new Date(item.time), locale = english ? "en" : "zh-TW";
          const caption = item.day === today
            ? t("today")
            : item.day === yesterday
            ? t("yesterday")
            : date.toLocaleDateString(locale, {
              year: date.getFullYear() === currentDate.getFullYear()
                ? undefined
                : "numeric",
              month: "short",
              day: "numeric",
            });
          node = el("h2", "day-divider", caption);
          node.title = date.toLocaleDateString(locale, {
            weekday: "long",
            year: "numeric",
            month: "long",
            day: "numeric",
          });
          node.setAttribute("aria-label", `${caption} · ${node.title}`);
        } else if (item.type === "unread") {
          node = el("div", "unread-divider", t("unreadDivider"));
        } else node = el("div", "loading-message", item.text);
        if (prior) prior.node.replaceWith(node);
        records.set(item.key, { node, text: item.text, today });
      }
    }
    if (!tailTimer && order.at(-1) !== keys.at(-1)) {
      const formerTail = records.get(order.at(-1));
      if (formerTail?.message) {
        // WebKit can discard the measured size when the visible tail becomes
        // deferred. Preserve its block size before changing the last child.
        // This is a fallback, not fixed sizing. Edits, resizing or text-size
        // changes can leave offscreen estimates stale until the row is laid out.
        const height = formerTail === oldTail
          ? oldTailHeight
          : formerTail.node.getBoundingClientRect().height;
        if (height > 0) {
          formerTail.node.style.containIntrinsicBlockSize = `auto ${height}px`;
        }
      }
    }
    // Keep isolated deliveries measured, including tall replies. Once an
    // offscreen burst starts, measure the tail once after a quiet interval
    // or before returning to the bottom. Never defer edits or prepends.
    if (
      readingHistory && changedStart > 0 &&
      (tailTimer || changes.added.length > 1)
    ) {
      clearTimeout(tailTimer);
      tailTimer = setTimeout(restoreMeasuredTail, 150);
    } else updateMeasuredTail(keys);
    // A top trim followed by an append leaves all retained nodes in order.
    if (
      changes.removed.length && !changes.moved.length &&
      changes.added.length &&
      changes.added.every((key, index) =>
        key === keys[keys.length - changes.added.length + index]
      )
    ) {
      for (const key of changes.added) list.append(records.get(key).node);
    } else placeKeyedNodes(list, keys, records, changes);
    order = keys;
    if (bulkUpdate) list.removeAttribute("aria-busy");
    ctx.refreshLightbox();
    // A late preview redraws in "preserve" mode, often from cache with its
    // size known at once. A reader at the bottom stays there.
    if (
      mode === "bottom" ||
      ((mode === "follow" || mode === "preserve") && following)
    ) {
      if (mode === "bottom" && (touchPhase !== "idle")) {
        followAfterTouch = true;
      }
      followBottom(list);
    } else if (mode === "anchor" && programmaticScroll && quoteJumpTarget) {
      const target = [...list.querySelectorAll(".message-row")].find((row) =>
        row.dataset.messageId === quoteJumpTarget
      );
      if (target) {
        const distance = anchor?.isConnected
          ? anchor.getBoundingClientRect().top - anchorTop
          : list.scrollHeight - oldHeight;
        if (distance) list.scrollTop += distance;
        alignQuoteTarget(target);
      }
    } else if (mode === "anchor") {
      if (!anchor?.isConnected) {
        const position = oldTop + list.scrollHeight - oldHeight;
        if (position !== list.scrollTop) {
          if (touchPhase === "idle") beginProgrammaticScroll();
          list.scrollTop = position;
        }
      } else {
        const chat = renderedChat, account = renderedAccount;
        let expectedTop = list.scrollTop, frames = 3;
        const settleAnchor = () => {
          if (
            chat !== renderedChat || account !== renderedAccount ||
            !anchor.isConnected || Math.abs(list.scrollTop - expectedTop) > 2
          ) return;
          const distance = anchor.getBoundingClientRect().top - anchorTop;
          if (distance) {
            if (!programmaticScroll && touchPhase === "idle") {
              beginProgrammaticScroll();
            }
            list.scrollTop += distance;
          }
          expectedTop = list.scrollTop;
          if (--frames) requestAnimationFrame(settleAnchor);
        };
        settleAnchor();
      }
    } else if (!programmaticScroll && touchPhase === "idle") {
      list.scrollTop = oldTop;
    }
    if (deferTrim) scheduleTrim(list);
    updateNavigation(dayChanged || mode === "anchor");
  }
  const list = $("messages"), jumpLatest = $("jump-latest");
  list.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch" || !(event.target instanceof Element)) {
      return;
    }
    const row = event.target.closest(".message-row");
    if (
      !row ||
      (event.relatedTarget instanceof Node && row.contains(event.relatedTarget))
    ) return;
    ensureMenuIcon(row.querySelector(".message-more"));
  });
  list.addEventListener("focusin", (event) => {
    if (
      event.target instanceof Element && event.target.matches(".message-more")
    ) {
      ensureMenuIcon(event.target);
    }
  });
  let wasAtBottom = true, arrival = null;
  const arrivalLabel = $("latest-arrival"), readingDay = $("reading-day");
  let dayTimer = 0;
  // Only measure after scrolling settles. Reuse the divider's localized
  // date rather than formatting every row or observing the entire history.
  function updateReadingDay() {
    dayTimer = 0;
    if (jumpLatest.hidden) return;
    const row = findVisibleAnchor(list)?.anchor;
    const time = Number(rowMessages.get(row)?.time);
    const date = new Date(time);
    const divider = time && records.get(`day:${date.toDateString()}:0`)?.node;
    if (!divider) {
      readingDay.hidden = true;
      return;
    }
    if (readingDay.title !== divider.title) {
      readingDay.title = divider.title;
      readingDay.dateTime = date.toISOString();
    }
    if (readingDay.textContent !== divider.textContent) {
      readingDay.textContent = divider.textContent;
    }
    readingDay.hidden = false;
  }
  function isAtBottom() {
    return isFollowing(list) ||
      list.scrollHeight - list.scrollTop - list.clientHeight < 120;
  }
  function updateNavigation(refreshDay = false) {
    const atBottom = isAtBottom();
    if (!atBottom) wasAtBottom = false;
    const hidden = !model.active || atBottom;
    if (
      arrival &&
      (hidden || !records.has(arrival) || records.get(arrival).message.unsent)
    ) {
      arrival = null;
    }
    if (arrivalLabel.hidden !== !arrival) {
      arrivalLabel.hidden = !arrival;
      if (arrival) jumpLatest.setAttribute("aria-describedby", arrivalLabel.id);
      else jumpLatest.removeAttribute("aria-describedby");
    }
    if (hidden) {
      if (dayTimer) clearTimeout(dayTimer);
      dayTimer = 0;
      if (!readingDay.hidden) readingDay.hidden = true;
    } else if (
      refreshDay || jumpLatest.hidden || (!dayTimer && readingDay.hidden)
    ) {
      clearTimeout(dayTimer);
      dayTimer = setTimeout(updateReadingDay, 90);
    }
    if (jumpLatest.hidden !== hidden) jumpLatest.hidden = hidden;
  }
  jumpLatest.addEventListener("click", () => {
    const returningToBottom = !wasAtBottom;
    resumePaging(false);
    suspendPaging(200);
    list.focus({ preventScroll: true });
    followBottom(list);
    wasAtBottom = true;
    updateNavigation();
    if (returningToBottom && !model.loading) ctx.markCurrentRead?.();
  });
  document.addEventListener("selectionchange", releaseSelectionVisibility);
  function loadNearTop() {
    if (list.scrollTop < 150 && list.scrollHeight > list.clientHeight + 10) {
      ctx.loadOlder();
    }
  }
  function resumePaging(up, touch = false) {
    endProgrammaticScroll();
    if (!touch) cancelTouchSettling();
    interruptFollowing();
    suppressPaging = false;
    clearTimeout(pagingTimer);
    // A gesture at the top may not produce a scroll event at all.
    if (up) loadNearTop();
  }
  for (const type of ["load", "error"]) {
    list.addEventListener(type, () => {
      if (isFollowing(list)) followBottom(list);
    }, true);
  }
  // A phone keyboard, a growing composer or a reply bar shortens the list
  // without scrolling it. Keep the newest message in view when it was.
  new ResizeObserver(() => {
    if (isFollowing(list)) followBottom(list);
  }).observe(list);
  list.addEventListener("scroll", () => {
    // Settle after a reader reaches the bottom, including deferred layout.
    if (programmaticScroll) {
      if (Math.abs(list.scrollTop - programmaticTop) > 2) {
        programmaticMoved = true;
      }
      waitForProgrammaticScroll(200);
    } else if (list.scrollHeight - list.scrollTop - list.clientHeight <= 2) {
      followedTop = list.scrollTop;
      if (touchPhase === "idle" && !followFrame) followBottom(list);
    } else if (followedTop !== null && list.scrollTop < followedTop - 2) {
      // Only a move up leaves the bottom. Chrome's scroll anchoring can push
      // the offset down when a late preview grows the last row.
      followedTop = null;
      followAfterTouch = false;
    } else if (followedTop !== null) {
      // Track an anchoring nudge down so a later small move up still leaves.
      followedTop = Math.max(followedTop, list.scrollTop);
    }
    updateNavigation(true);
    const atBottomNow = isAtBottom();
    if (atBottomNow && !wasAtBottom && !model.loading) {
      wasAtBottom = true;
      ctx.markCurrentRead?.();
    } else {
      wasAtBottom = atBottomNow;
    }
    if (touchPhase === "settling") waitForTouchScroll();
    // Layout can dispatch scroll during a tap without a paging gesture.
    if (touchPhase !== "idle" && !touchPaging) return;
    if (suppressPaging) {
      suspendPaging(200);
      return;
    }
    loadNearTop();
  });
  list.addEventListener("wheel", (event) => resumePaging(event.deltaY < 0), {
    passive: true,
  });
  list.addEventListener("touchstart", (event) => {
    const first = event.touches[0];
    const startX = first?.clientX ?? null;
    const startY = first?.clientY ?? null;
    touchStartX = startX;
    touchStartY = startY;
    if (touchPhase !== "active") {
      const following = isFollowing(list);
      if (trimFrame) trimAfterTouch = true;
      resumePaging(false, true);
      touchPhase = "active";
      touchPaging = false;
      clearTimeout(touchTimer);
      if (following) followedTop = list.scrollTop;
    }
    touchX = startX;
    touchY = startY;
  }, { passive: true });
  list.addEventListener("touchmove", (event) => {
    const first = event.touches[0];
    const x = first?.clientX;
    const y = first?.clientY;
    const edgeSwipe = touchStartX !== null && touchStartX <= 28 &&
      touchStartY !== null && x !== undefined && y !== undefined &&
      x - touchStartX > 12 &&
      x - touchStartX > Math.abs(y - touchStartY) * 1.2;
    const horizontalStep = x !== undefined && y !== undefined &&
      touchX !== null && touchY !== null &&
      Math.abs(x - touchX) > Math.abs(y - touchY) * 1.2;
    if (edgeSwipe || horizontalStep) {
      touchX = x ?? null;
      touchY = y ?? null;
      return;
    }
    const up = touchY !== null && y > touchY;
    const following = isFollowing(list);
    if (up) touchPaging = true;
    resumePaging(up, true);
    if (up) followAfterTouch = false;
    else if (following) followedTop = list.scrollTop;
    touchX = x ?? null;
    touchY = y ?? null;
  }, { passive: true });
  for (const type of ["touchend", "touchcancel"]) {
    document.addEventListener(type, (event) => {
      if (event.touches.length) return;
      touchX = null;
      touchStartX = null;
      touchStartY = null;
      if (touchPhase !== "active") return;
      touchPhase = "settling";
      touchY = null;
      waitForTouchScroll();
    }, { passive: true });
  }
  list.addEventListener("scrollend", () => {
    if (programmaticScroll && programmaticMoved) endProgrammaticScroll();
    finishTouchScroll();
  });
  let lastPointer = "", lastPointerId = 0;
  list.addEventListener("pointerdown", (event) => {
    lastPointer = event.pointerType;
    lastPointerId = event.pointerId;
    if (event.target === list && event.pointerType === "mouse") {
      resumePaging(false);
    }
  });
  // Like LINE: a long press on a bubble opens its actions. Links, controls
  // and players keep the browser's own menu; a mouse keeps it everywhere.
  list.addEventListener("contextmenu", (event) => {
    const pointer = event.pointerType ?? lastPointer;
    if (pointer !== "touch" || !(event.target instanceof Element)) return;
    if (
      event.target.closest(
        "a[href], button, input, textarea, audio, video, " +
          '[contenteditable]:not([contenteditable="false"])',
      )
    ) return;
    const more = event.target.closest(".message-row")?.querySelector(
      ".message-more",
    );
    if (!more) return;
    event.preventDefault();
    globalThis.getSelection()?.removeAllRanges();
    openMessageMenu(more);
    // The finger is still down. Its release outside the menu would
    // light-dismiss it, so let the menu receive that release.
    try {
      $("message-action-menu").setPointerCapture(lastPointerId);
    } catch {
      // The browser already cancelled the touch; nothing will be released.
    }
  });
  document.addEventListener("keydown", (event) => {
    if (
      !ctx.isViewingChat() || $("lightbox").open || event.defaultPrevented ||
      event.isComposing || event.ctrlKey || event.metaKey || event.altKey ||
      event.shiftKey ||
      !(event.target === document.body || list.contains(event.target))
    ) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(
        target.tagName,
      ))
    ) return;
    if (event.key === "j" || event.key === "k") {
      if (!(target instanceof Element) || !list.contains(target)) return;
      const control = target.closest(
        'a[href], button, input, select, textarea, [role="button"], ' +
          '[contenteditable]:not([contenteditable="false"]), [tabindex], ' +
          "audio[controls], video[controls]",
      );
      if (control && control !== list) return;
    }
    if (["ArrowUp", "PageUp", "Home", "k"].includes(event.key)) {
      resumePaging(true);
    } else if (["ArrowDown", "PageDown", "End", "j"].includes(event.key)) {
      resumePaging(false);
    }
  }, true);
  function updatePreviewRow(id) {
    const key = String(id || "");
    if (!key) return;
    let targetRecord = null;
    for (const record of records.values()) {
      if (record.message && String(record.message.id || "") === key) {
        targetRecord = record;
        break;
      }
    }
    if (!targetRecord) return;
    const message = targetRecord.message;
    const preview = model.previews.get(key),
      hasPreview = model.previews.has(key);
    if (
      targetRecord.preview === preview &&
      targetRecord.hasPreview === hasPreview
    ) return;
    const following = !programmaticScroll && isFollowing(list);
    const pinned = !following && !quoteJumpTarget
      ? findVisibleAnchor(list, targetRecord.node) || findVisibleAnchor(list)
      : null;
    ctx.unobservePreviews(targetRecord.node);
    const bubble = targetRecord.node.querySelector(".message-column > .bubble");
    const oldMedia = bubble?.querySelector(":scope > .message-media");
    if (bubble) {
      if (message.unsent) {
        stopMediaIn(oldMedia);
        oldMedia?.remove();
      } else {
        const freshMedia = el("div", "message-media");
        addMedia(freshMedia, message, renderedChat);
        if (!freshMedia.childElementCount) {
          stopMediaIn(oldMedia);
          oldMedia?.remove();
        } else if (oldMedia) {
          const failed = freshMedia.querySelector(
            ".media-placeholder.failed:not(.note-preview)",
          );
          if (
            failed &&
            oldMedia.querySelector(
              ".media-placeholder:not(.failed), .media-image",
            )
          ) {
            const area = list.getBoundingClientRect(),
              box = oldMedia.getBoundingClientRect();
            if (box.bottom > area.top && box.top < area.bottom) {
              failed.classList.add("keep-space");
            }
          }
          stopMediaIn(oldMedia);
          oldMedia.replaceWith(freshMedia);
        } else {
          bubble.append(freshMedia);
        }
      }
    }
    targetRecord.preview = preview;
    targetRecord.hasPreview = hasPreview;
    targetRecord.signature = messageSignature(message, preview, hasPreview);
    targetRecord.mediaSignature = mediaKeySignature(
      message,
      preview,
      hasPreview,
    );
    ctx.refreshLightbox();
    if (following) followBottom(list);
    else if (pinned?.anchor.isConnected) {
      const distance = pinned.anchor.getBoundingClientRect().top - pinned.top;
      if (distance) {
        if (!programmaticScroll && touchPhase === "idle") {
          beginProgrammaticScroll();
        }
        list.scrollTop += distance;
      }
    }
    updateNavigation();
  }
  function updateUploadProgress(requestId, percent) {
    const id = String(requestId || "");
    if (!id) return;
    const box = [...list.querySelectorAll(".media-upload-progress")].find(
      (node) => node.dataset.uploadId === id,
    );
    if (!box) return;
    const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    const bar = box.querySelector(".media-upload-bar");
    const label = box.querySelector(".media-upload-pct");
    if (bar) bar.style.width = `${pct}%`;
    if (label) label.textContent = `${pct}%`;
  }
  return {
    isAtBottom,
    renderMessages,
    updatePreviewRow,
    updateUploadProgress,
    closeOpenReactions,
    scrollToMessage,
  };
}
