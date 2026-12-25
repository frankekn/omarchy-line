// A chat's photos and videos by month. The lightbox steps through this list.
import {
  $,
  el,
  fileUrl,
  formatDateTime,
  formatMonth,
  icon,
  probeImageRetry,
  safeImage,
} from "./dom.js";

const PAGE = 60;
/** Previews asked for at a time; the daemon refuses a connection's 17th. */
const PREVIEW_WIDTH = 4;

export function createChatMediaView(ctx) {
  const model = ctx.model, t = ctx.t, english = ctx.english;
  const dialog = $("chat-media-dialog"),
    body = $("chat-media-body"),
    grid = $("chat-media-grid"),
    status = $("chat-media-status"),
    retry = $("chat-media-retry"),
    end = $("chat-media-end");
  let chat = "", account = "", generation = 0;
  // Newest first, like the grid: message id -> { item, node, path }.
  const entries = new Map();
  // Recalled or deleted while the dialog is open. A page may still name them.
  const gone = new Set();
  // "" before the first page, null after the last one.
  let cursor = "";
  let loading = null, failure = "", stale = false;
  // Previews wanted by tiles in view.
  const visible = new Set(), waiting = new Set();
  let asking = 0;
  let imageAbort = new AbortController();

  const tileObserver = new IntersectionObserver((changes) => {
    for (const { target, isIntersecting } of changes) {
      const id = target.dataset.messageId;
      if (isIntersecting) {
        visible.add(id);
        want(id);
      } else {
        visible.delete(id);
        waiting.delete(id);
      }
    }
  }, { root: body, rootMargin: "200px 0px" });
  const endObserver = new IntersectionObserver((changes) => {
    if (changes.some((change) => change.isIntersecting)) void loadMore();
  }, { root: body, rootMargin: "800px 0px" });

  const isPicture = (item) =>
    item.contentType === "IMAGE" && item.mediaState === "ok";

  function want(id) {
    const entry = entries.get(id);
    if (!entry || entry.path || entry.item.mediaState !== "ok") return;
    if (
      model.previews.has(id) || entry.item.mediaPath || !entry.item.previewable
    ) {
      paint(entry);
      return;
    }
    waiting.add(id);
    pump();
  }
  function pump() {
    while (dialog.open && asking < PREVIEW_WIDTH && waiting.size) {
      const id = waiting.values().next().value;
      waiting.delete(id);
      asking++;
      Promise.resolve(ctx.requestPreview(id, chat)).finally(() => {
        asking--;
        pump();
      });
    }
  }

  /** Draws what is known of a tile; an unchanged picture stays in place. */
  function paint(entry) {
    const { item } = entry;
    const path = item.mediaState === "ok"
      ? model.previews.get(item.id) || item.mediaPath || ""
      : "";
    if (path && path === entry.path) return;
    draw(entry, path);
  }
  function draw(entry, path) {
    const { item, node } = entry;
    entry.path = path;
    const parts = [];
    if (path) {
      const url = fileUrl(path, false, "", true);
      const image = safeImage(url, "album-thumb", "");
      watchImage(entry, image, path, url);
      parts.push(image);
    } else if (item.mediaState !== "ok") {
      parts.push(el("span", "album-tile-loading", t("mediaExpired")));
    } else if (
      item.contentType === "IMAGE" && model.previews.get(item.id) === ""
    ) {
      parts.push(icon("photo"));
    }
    if (item.contentType === "VIDEO") {
      const mark = el("span", "video-play-mark");
      mark.append(icon("play"));
      parts.push(mark);
    }
    node.replaceChildren(...parts);
  }
  function watchImage(entry, image, path, url, again = true) {
    const id = entry.item.id, signal = imageAbort.signal;
    const isAlive = () => image.isConnected && !signal.aborted;
    image.addEventListener("error", async () => {
      if (!isAlive()) return;
      const outcome = await probeImageRetry(url, { signal, isAlive });
      if (outcome === "aborted" || !isAlive()) return;
      if (outcome === "ready" && again) {
        watchImage(entry, image, path, url, false);
        image.removeAttribute("src");
        image.src = url;
        return;
      }
      if (outcome !== "not-found") {
        image.replaceWith(icon("photo"));
        return;
      }
      // The file is gone from the daemon's disk: have it fetched again.
      if (entry.item.mediaPath === path) entry.item.mediaPath = "";
      ctx.requestPreview(id, chat, path);
      paint(entry);
    }, { once: true });
  }

  function makeTile(item) {
    const node = el("button", "album-tile");
    node.type = "button";
    node.dataset.messageId = item.id;
    node.setAttribute(
      "aria-label",
      [
        t(item.contentType === "VIDEO" ? "video" : "image"),
        item.fromName,
        formatDateTime(item.time, english),
        item.mediaState === "ok" ? "" : t("mediaExpired"),
      ].filter(Boolean).join(", "),
    );
    return node;
  }
  function append(items) {
    for (const row of items) {
      const id = String(row?.id || "");
      if (!id || gone.has(id) || entries.has(id)) continue;
      const item = { ...row, id };
      const entry = { item, node: makeTile(item), path: "" };
      entries.set(id, entry);
      const label = formatMonth(item.time, english);
      let month = grid.lastElementChild;
      if (month?.firstElementChild.textContent !== label) {
        month = el("section", "media-month");
        month.append(el("h3", "", label), el("div", "album-grid"));
        grid.append(month);
      }
      month.lastElementChild.append(entry.node);
      // Even a picture on the daemon's disk waits until it is in view.
      draw(entry, "");
      tileObserver.observe(entry.node);
    }
  }
  function clearTiles() {
    tileObserver.disconnect();
    imageAbort.abort();
    imageAbort = new AbortController();
    entries.clear();
    visible.clear();
    waiting.clear();
    grid.replaceChildren();
  }

  function paintStatus() {
    const empty = cursor === null && !entries.size;
    status.textContent = loading
      ? t("loading")
      : failure || (empty ? t("noChatMedia") : "");
    status.classList.toggle("waiting", Boolean(loading));
    status.hidden = !status.textContent;
    retry.hidden = Boolean(loading) || !failure;
    // Observing again reports at once whether the end is still in view.
    endObserver.unobserve(end);
    if (!loading && !failure && cursor !== null) endObserver.observe(end);
  }
  function ask(before) {
    return ctx.command("chatMedia", {
      chat,
      limit: PAGE,
      ...(before ? { before } : {}),
    }).then((page) => ({
      items: Array.isArray(page?.items) ? page.items : [],
      next: page?.nextCursor ? String(page.nextCursor) : null,
    }));
  }
  /** One request at a time; `work` gets a check that it is still wanted. */
  function load(work) {
    const run = generation;
    const isCurrent = () =>
      run === generation && dialog.open && model.account === account &&
      model.active === chat;
    failure = "";
    const job = work(isCurrent).catch((error) => {
      if (!isCurrent()) return;
      failure = error?.message || t("chatMediaFailed");
      if ($("lightbox").open) ctx.displayError(error);
    }).finally(() => {
      if (loading !== job) return;
      loading = null;
      if (!isCurrent()) return;
      paintStatus();
      if (!failure) ctx.refreshLightbox();
    });
    loading = job;
    paintStatus();
    return job;
  }
  /** The next page. After a failure only the reader asks again. */
  function loadMore(again = false) {
    if (loading) return loading;
    if (!dialog.open || cursor === null || (failure && !again)) {
      return Promise.resolve();
    }
    return load(async (isCurrent) => {
      const page = await ask(cursor);
      if (!isCurrent()) return;
      cursor = page.next;
      append(page.items);
    });
  }
  /** Events were missed, so a recall may be among them: read the list again. */
  function refreshChatMedia() {
    if (!dialog.open) return;
    generation++;
    stale = true;
    const count = entries.size;
    void load(async (isCurrent) => {
      const items = [];
      let next = "";
      do {
        const page = await ask(next);
        if (!isCurrent()) return;
        items.push(...page.items);
        next = page.next;
      } while (next && items.length < count);
      const top = body.scrollTop;
      const focused = grid.contains(document.activeElement)
        ? document.activeElement.dataset.messageId
        : "";
      stale = false;
      cursor = next;
      clearTiles();
      append(items);
      body.scrollTop = top;
      entries.get(focused)?.node.focus({ preventScroll: true });
    });
  }
  function tryAgain() {
    if (stale) refreshChatMedia();
    else void loadMore(true);
  }
  /** The connection is back, or a restriction was lifted. */
  function resumeChatMedia() {
    if (!dialog.open) return;
    if (stale || failure) tryAgain();
    for (const id of visible) want(id);
  }

  function removeChatMedia(ids) {
    if (!dialog.open) return;
    for (const id of ids) {
      gone.add(id);
      const entry = entries.get(id);
      if (!entry) continue;
      const { node } = entry, month = node.closest(".media-month");
      const nodes = [...grid.querySelectorAll(".album-tile")];
      const at = nodes.indexOf(node);
      const focused = document.activeElement === node;
      entries.delete(id);
      visible.delete(id);
      waiting.delete(id);
      tileObserver.unobserve(node);
      node.remove();
      if (!month.lastElementChild.childElementCount) month.remove();
      if (focused) {
        (nodes[at + 1] ?? nodes[at - 1] ?? $("chat-media-close")).focus({
          preventScroll: true,
        });
      }
    }
    paintStatus();
    ctx.refreshLightbox();
  }
  function updateChatMediaPreview(id) {
    const entry = entries.get(id);
    if (!entry) return;
    paint(entry);
    // Dropped from the preview cache while it is in view.
    if (!entry.path && visible.has(id) && !model.previewPending.has(id)) {
      want(id);
    }
    ctx.refreshLightbox();
  }

  const visibleChatMediaIds = () => visible;
  function openChatMedia(mid) {
    if (!mid || dialog.open) return;
    chat = mid;
    account = model.account;
    generation++;
    cursor = "";
    stale = false;
    loading = null;
    dialog.showModal();
    body.scrollTop = 0;
    void loadMore(true);
  }
  function closeChatMedia() {
    if (!dialog.open) return;
    generation++;
    loading = null;
    if ($("lightbox").open) $("lightbox").close();
    dialog.close();
    endObserver.disconnect();
    clearTiles();
    gone.clear();
    // The menu item that opened this is hidden again.
    $("chat-options").firstElementChild?.focus({ preventScroll: true });
  }
  const pictures = {
    items: () =>
      [...entries.values()].map((entry) => entry.item).filter(isPicture),
    hasMore: () => cursor !== null,
    loadMore,
  };
  grid.addEventListener("click", (event) => {
    const tile = event.target.closest(".album-tile");
    const item = entries.get(tile?.dataset.messageId)?.item;
    if (!item) return;
    if (isPicture(item)) {
      // Safari does not focus a clicked button, and closing returns here.
      tile.focus({ preventScroll: true });
      ctx.openPictures(chat, item.id, pictures);
      return;
    }
    closeChatMedia();
    ctx.jumpToMessage(chat, item.id);
  });
  retry.addEventListener("click", () => {
    // The button goes away while the page loads.
    $("chat-media-close").focus({ preventScroll: true });
    tryAgain();
  });
  $("chat-media-close").addEventListener("click", closeChatMedia);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeChatMedia();
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeChatMedia();
  });
  return {
    openChatMedia,
    closeChatMedia,
    refreshChatMedia,
    resumeChatMedia,
    removeChatMedia,
    updateChatMediaPreview,
    visibleChatMediaIds,
  };
}
