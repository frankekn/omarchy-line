// Attachment rendering, lightbox and preview observation. Uses DOM helpers and
// injected actions.
import {
  $,
  durationText,
  el,
  fileUrl,
  formatDateTime,
  httpsUrl,
  icon,
  openFileUrl,
  probeImageRetry,
  safeImage,
  sizeText,
  stopMediaIn,
} from "./dom.js";
import { soundMark } from "./sticker-sound.js";
const AUDIO_URL_MAX = 16;
/** Pictures left in a paged list when its next page is asked for. */
const PICTURES_AHEAD = 5;
const MAX_SHARE_BYTES = 25 * 1024 * 1024;
/** The name a saved attachment gets; the cache stores it by message id. */
export function downloadName(message) {
  if (message.fileName) return String(message.fileName);
  const id = String(message.id || "");
  const type = String(message.contentType || "");
  if (type === "AUDIO") return `line-voice-${id}.m4a`;
  if (type === "VIDEO") return `line-video-${id}.mp4`;
  return `line-${type === "IMAGE" ? "image" : "file"}-${id}`;
}
/** The LINE STORE page of a sticker's pack, or "" without a usable id. */
export function stickerShopUrl(packageId, english) {
  const id = String(packageId || "");
  return /^[0-9]+$/.test(id)
    ? `https://store.line.me/stickershop/product/${id}/${
      english ? "en" : "zh-Hant"
    }`
    : "";
}
export function createMediaView(ctx) {
  const model = ctx.model, t = ctx.t;
  const command = (...args) => ctx.command(...args);
  const displayError = (error) => ctx.displayError(error);
  let pictures = [], pictureIndex = 0, scale = 1, panX = 0, panY = 0;
  // The photos and videos page: a list that grows. Otherwise the pictures are
  // those of the loaded messages. A step past its loaded end waits for more.
  let gallery = null, stepWaiting = false;
  let lightboxChat = "", lightboxAccount = "";
  let lightboxGeneration = 0, pictureGeneration = 0;
  let lightboxReturnFocus = null;
  const downloads = new Map(), originals = new Map();
  const cachedFiles = new Set();
  const audioUrls = new Map();
  const previewRetryAborts = new WeakMap();
  const lightboxRetried = new Set();
  let lightboxRetryAbort = null;
  function cancelLightboxRetry() {
    lightboxRetryAbort?.abort();
    lightboxRetryAbort = null;
  }
  let preparedShare = null;
  let pinch = null, touchDrag = null, mouseDrag = null;
  // A gesture that moved the picture must not also count as a dismissing tap;
  // swipe tracks a one-finger drag at normal size, which closes when it is a
  // clear downward flick.
  let gestureMoved = false, swipe = null;
  function formatFileMeta(sizeLabel, cached) {
    if (sizeLabel && cached) return `${sizeLabel} · ${t("cachedFile")}`;
    return cached ? t("cachedFile") : sizeLabel;
  }
  function markFileCached(key) {
    cachedFiles.add(key);
    for (
      const node of $("messages")?.querySelectorAll?.(".file-meta") ?? []
    ) {
      if (node.dataset.fileKey !== key) continue;
      node.textContent = formatFileMeta(node.dataset.sizeLabel || "", true);
      node.hidden = !node.textContent;
    }
  }
  function originalKey(account, chat, message) {
    return JSON.stringify([account, chat, String(message.id)]);
  }
  function requestOriginal(account, chat, message, session) {
    const key = originalKey(account, chat, message);
    const existing = downloads.get(key);
    if (existing) return existing;
    const promise = command("download", {
      chat,
      messageId: String(message.id),
    }).then((data) => {
      if (!data?.path) throw new Error(t("mediaFailed"));
      return String(data.path);
    }).finally(() => {
      if (downloads.get(key)?.promise === promise) downloads.delete(key);
    });
    const request = { promise, session };
    downloads.set(key, request);
    return request;
  }
  async function downloadMessage(chat, message) {
    const account = model.account;
    try {
      const inViewer = $("lightbox").open && lightboxAccount === account &&
        lightboxChat === chat;
      const path =
        (inViewer && originals.get(originalKey(account, chat, message))) ||
        await requestOriginal(
          account,
          chat,
          message,
          inViewer ? lightboxGeneration : null,
        ).promise;
      if (model.account !== account) return;
      markFileCached(originalKey(account, chat, message));
      const link = el("a");
      const name = downloadName(message);
      link.href = fileUrl(path, true, name);
      link.download = name;
      link.hidden = true;
      document.body.append(link);
      link.click();
      link.remove();
    } catch (error) {
      ctx.logWarn?.("media", "download failed", {
        errorClass: error instanceof Error ? error.name : "Error",
      });
      displayError(error);
    }
  }
  function canShareMessage(chat, message) {
    if (
      typeof navigator?.share !== "function" ||
      typeof navigator?.canShare !== "function"
    ) return false;
    if (!chat || !message?.id) return false;
    if (Number(message.fileSize) > MAX_SHARE_BYTES) return false;
    const key = originalKey(model.account, chat, message);
    return Boolean(message.mediaCached || cachedFiles.has(key));
  }
  async function fetchShareFile(account, chat, message, name, key) {
    const response = await fetch(openFileUrl(chat, message.id, name), {
      credentials: "same-origin",
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(text || t("mediaFailed"));
    }
    const blob = await response.blob();
    if (model.account === account) markFileCached(key);
    const rawType = (response.headers.get("content-type") || blob.type || "")
      .split(";")[0]
      .trim();
    return {
      blob,
      file: new File([blob], name, rawType ? { type: rawType } : {}),
    };
  }
  function prepareShare(chat, message) {
    if (!canShareMessage(chat, message)) return;
    const account = model.account;
    const key = originalKey(account, chat, message);
    if (preparedShare?.account === account && preparedShare.key === key) return;
    const entry = { account, key, file: null, promise: null };
    preparedShare = entry;
    entry.promise = fetchShareFile(
      account,
      chat,
      message,
      downloadName(message),
      key,
    ).then((res) => {
      if (preparedShare === entry && model.account === account) {
        entry.file = res.file;
      }
      return res;
    }).catch((error) => {
      if (preparedShare === entry) preparedShare = null;
      throw error;
    });
    entry.promise.catch(() => {});
  }
  async function handleShareError(error, chat, message) {
    if (error?.name === "AbortError") return;
    if (error?.name === "NotAllowedError") {
      await downloadMessage(chat, message);
      return;
    }
    displayError(error);
  }
  async function shareMessageAsync(account, chat, message, name, key) {
    try {
      const pending =
        preparedShare?.account === account && preparedShare.key === key
          ? preparedShare.promise
          : null;
      const { blob, file } = await (pending ||
        fetchShareFile(account, chat, message, name, key));
      if (model.account !== account) return;
      if (
        typeof navigator?.share === "function" &&
        typeof navigator?.canShare === "function" &&
        navigator.canShare({ files: [file] })
      ) {
        await navigator.share({ files: [file], title: name });
        return;
      }
      const blobUrl = URL.createObjectURL(blob);
      try {
        const link = el("a");
        link.href = blobUrl;
        link.download = name;
        link.hidden = true;
        document.body.append(link);
        link.click();
        link.remove();
      } finally {
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
      }
    } catch (error) {
      await handleShareError(error, chat, message);
    }
  }
  function shareMessage(chat, message) {
    const account = model.account;
    const name = downloadName(message);
    const key = originalKey(account, chat, message);
    if (
      preparedShare?.account === account &&
      preparedShare.key === key &&
      preparedShare.file &&
      typeof navigator?.share === "function" &&
      typeof navigator?.canShare === "function" &&
      navigator.canShare({ files: [preparedShare.file] })
    ) {
      return navigator.share({ files: [preparedShare.file], title: name })
        .catch(
          (error) => handleShareError(error, chat, message),
        );
    }
    return shareMessageAsync(account, chat, message, name, key);
  }
  function applyPan(x, y) {
    const image = $("lightbox-image"), stage = $("lightbox-stage");
    const limitX = Math.max(
      0,
      (image.clientWidth * scale - stage.clientWidth) / 2,
    );
    const limitY = Math.max(
      0,
      (image.clientHeight * scale - stage.clientHeight) / 2,
    );
    panX = Math.max(-limitX, Math.min(limitX, x));
    panY = Math.max(-limitY, Math.min(limitY, y));
    image.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
  }
  function setScale(value, x = 0, y = 0) {
    const next = Math.max(1, Math.min(4, value));
    const ratio = next / scale;
    panX = next === 1 ? 0 : x - (x - panX) * ratio;
    panY = next === 1 ? 0 : y - (y - panY) * ratio;
    scale = next;
    applyPan(panX, panY);
    const out = $("lightbox-zoom-out"), zoomIn = $("lightbox-zoom-in");
    const focused = document.activeElement;
    out.disabled = scale <= 1;
    zoomIn.disabled = scale >= 4;
    if (focused === out && out.disabled) zoomIn.focus({ preventScroll: true });
    else if (focused === zoomIn && zoomIn.disabled) {
      out.focus({ preventScroll: true });
    }
  }
  function updatePictureControls() {
    const item = pictures[pictureIndex];
    const more = Boolean(gallery?.hasMore());
    $("lightbox-name").textContent = `${item.name}  ${
      pictureIndex + 1
    } / ${pictures.length}${more ? "+" : ""}`;
    const when = formatDateTime(item.time, ctx.english);
    $("lightbox-sender").textContent = item.fromName || "";
    $("lightbox-date").textContent = when;
    $("lightbox-date").hidden = !when;
    $("lightbox-origin").hidden = !when && !item.fromName;
    $("lightbox-image").alt = item.name;
    $("lightbox-download").hidden = !item.download;
    $("lightbox-download").onclick = item.download;
    const prev = $("lightbox-prev"), next = $("lightbox-next");
    const focused = document.activeElement;
    prev.disabled = pictureIndex === 0;
    next.disabled = pictureIndex === pictures.length - 1 && !more;
    if (focused === prev && prev.disabled) {
      (next.disabled ? $("lightbox-close") : next).focus({
        preventScroll: true,
      });
    } else if (focused === next && next.disabled) {
      (prev.disabled ? $("lightbox-close") : prev).focus({
        preventScroll: true,
      });
    }
  }
  function setPictureSource(url) {
    cancelLightboxRetry();
    $("lightbox-error").hidden = true;
    const image = $("lightbox-image");
    // A picture of the photos page may have no preview yet.
    image.hidden = !url;
    if (url) image.src = url;
    else image.removeAttribute("src");
  }
  function preloadImage(url) {
    if (typeof Image !== "function") return Promise.resolve();
    const img = new Image();
    img.src = url;
    if (typeof img.decode === "function") {
      return img.decode().catch(() => {});
    }
    return new Promise((resolve) => {
      img.addEventListener("load", resolve, { once: true });
      img.addEventListener("error", resolve, { once: true });
    });
  }
  async function loadOriginal(item) {
    if (!item.message) return;
    const session = lightboxGeneration, version = pictureGeneration;
    const account = lightboxAccount, chat = lightboxChat;
    const key = originalKey(account, chat, item.message);
    const isCurrent = () =>
      $("lightbox").open &&
      lightboxGeneration === session && pictureGeneration === version &&
      model.account === account && model.active === chat &&
      pictures[pictureIndex]?.key === item.key;
    const cached = originals.get(key);
    if (cached) {
      const fullUrl = fileUrl(cached);
      if ($("lightbox-image").getAttribute("src") !== fullUrl) {
        await preloadImage(fullUrl);
      }
      if (isCurrent()) setPictureSource(fullUrl);
      return;
    }
    const previous = downloads.get(key);
    if (previous && previous.session !== session) {
      try {
        await previous.promise;
      } catch { /* A new opening can retry. */ }
      if (!isCurrent()) return;
    }
    try {
      const path = await requestOriginal(account, chat, item.message, session)
        .promise;
      if (
        $("lightbox").open && lightboxGeneration === session &&
        model.account === account && model.active === chat
      ) originals.set(key, path);
      const fullUrl = fileUrl(path);
      await preloadImage(fullUrl);
      if (isCurrent()) setPictureSource(fullUrl);
    } catch {
      // Keep the preview; a later opening can retry.
      if (isCurrent() && $("lightbox-image").hidden) {
        $("lightbox-error").hidden = false;
      }
    }
  }
  function prefetchAdjacent() {
    if (typeof Image !== "function") return;
    for (const delta of [1, -1]) {
      const neighbor = pictures[pictureIndex + delta];
      if (!neighbor) continue;
      if (neighbor.url) {
        const warm = new Image();
        warm.src = neighbor.url;
      } else ctx.requestPreview(neighbor.id, lightboxChat);
      if (!neighbor.message) continue;
      const cached = originals.get(
        originalKey(lightboxAccount, lightboxChat, neighbor.message),
      );
      if (cached) {
        const full = new Image();
        full.src = fileUrl(cached);
      }
    }
  }
  function showPicture() {
    cancelLightboxRetry();
    lightboxRetried.clear();
    pictureGeneration++;
    stepWaiting = false;
    pinch = null;
    touchDrag = null;
    mouseDrag = null;
    const item = pictures[pictureIndex];
    updatePictureControls();
    setPictureSource(item.url);
    setScale(1);
    if (!item.url) ctx.requestPreview(item.id, lightboxChat);
    void loadOriginal(item);
    prefetchAdjacent();
    loadPicturesAhead();
  }
  function loadPicturesAhead() {
    if (pictureIndex >= pictures.length - PICTURES_AHEAD) {
      void gallery?.loadMore();
    }
  }
  function stepPicture(delta) {
    const next = pictureIndex + delta;
    if (next >= pictures.length && gallery?.hasMore()) {
      stepWaiting = true;
      void gallery.loadMore(true);
      return;
    }
    if (next < 0 || next >= pictures.length) return;
    pictureIndex = next;
    showPicture();
  }
  function flexPictureKey(id, source, occurrence) {
    return JSON.stringify(["flex", String(id), source, occurrence]);
  }
  function pictureOf(chat, row) {
    const path = model.previews.get(String(row.id)) || row.mediaPath;
    return {
      key: JSON.stringify(["image", String(row.id)]),
      id: String(row.id),
      url: path ? fileUrl(path, false, "", true) : "",
      name: String(row.fileName || t("image")),
      fromName: row.fromName,
      time: row.time,
      message: row,
      download: () => downloadMessage(chat, row),
    };
  }
  function pictureList(chat) {
    if (gallery) return gallery.items().map((row) => pictureOf(chat, row));
    const list = [];
    for (const row of model.messages) {
      if (row.unsent || row.pending) continue;
      const { fromName, time } = row;
      if (row.contentType === "FLEX" && Array.isArray(row.flexImages)) {
        const occurrences = new Map();
        for (const value of row.flexImages) {
          const source = httpsUrl(value);
          if (source) {
            const occurrence = occurrences.get(source) || 0;
            occurrences.set(source, occurrence + 1);
            list.push({
              key: flexPictureKey(row.id, source, occurrence),
              id: String(row.id),
              url: source,
              name: t("image"),
              fromName,
              time,
              download: null,
            });
          }
        }
      } else if (
        row.contentType === "POSTNOTIFICATION" && row.previewable &&
        row.postEvent
      ) {
        const path = model.previews.get(String(row.id)) || row.mediaPath;
        if (path) {
          list.push({
            key: JSON.stringify(["post", String(row.id)]),
            id: String(row.id),
            url: fileUrl(path, false, "", true),
            name: t("image"),
            fromName,
            time,
            download: null,
          });
        }
      } else if (
        row.contentType === "IMAGE" && row.hasMedia &&
        (!row.mediaState || row.mediaState === "ok")
      ) {
        const picture = pictureOf(chat, row);
        if (picture.url) list.push(picture);
      }
    }
    return list;
  }
  function openLightbox(chat, message, url, key = "") {
    showPictures(
      chat,
      null,
      (item) =>
        item.id === String(message.id) && item.url === url &&
        (!key || item.key === key),
    );
  }
  /** Opens one picture of a list that can grow: items, hasMore, loadMore. */
  function openPictures(chat, id, list) {
    showPictures(chat, list, (item) => item.id === id);
  }
  function showPictures(chat, list, isChosen) {
    if (!$("lightbox").open) lightboxReturnFocus = document.activeElement;
    gallery = list;
    pictures = pictureList(chat);
    pictureIndex = pictures.findIndex(isChosen);
    if (pictureIndex < 0) return;
    lightboxChat = chat;
    lightboxAccount = model.account;
    lightboxGeneration++;
    originals.clear();
    showPicture();
    if (!$("lightbox").open) $("lightbox").showModal();
  }
  function refreshLightbox() {
    if (!$("lightbox").open) return;
    if (lightboxChat !== model.active || lightboxAccount !== model.account) {
      $("lightbox").close();
      return;
    }
    const current = pictures[pictureIndex];
    const updated = pictureList(lightboxChat);
    if (!updated.length) {
      $("lightbox").close();
      return;
    }
    const index = updated.findIndex((item) => item.key === current.key);
    pictures = updated;
    if (index < 0) {
      pictureIndex = Math.min(pictureIndex, pictures.length - 1);
      showPicture();
      return;
    }
    pictureIndex = index;
    if (stepWaiting && index < pictures.length - 1) {
      stepPicture(1);
      return;
    }
    updatePictureControls();
    loadPicturesAhead();
    if (
      current.url !== pictures[index].url &&
      (!pictures[index].message ||
        !originals.has(
          originalKey(lightboxAccount, lightboxChat, pictures[index].message),
        ))
    ) {
      setPictureSource(pictures[index].url);
    }
  }
  function clickableImage(image, chat, message, url, key = "") {
    image.tabIndex = 0;
    image.setAttribute("role", "button");
    image.addEventListener(
      "click",
      () => openLightbox(chat, message, url, key),
    );
    image.addEventListener("keydown", (event) => {
      if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openLightbox(chat, message, url, key);
      }
    });
  }
  $("lightbox-date").title = t("goToMessage");
  $("lightbox-date").addEventListener("click", () => {
    const { id } = pictures[pictureIndex], chat = lightboxChat;
    $("lightbox").close();
    ctx.closeChatMedia();
    ctx.jumpToMessage(chat, id);
  });
  $("lightbox-prev").addEventListener("click", () => stepPicture(-1));
  $("lightbox-image").addEventListener("error", () => {
    if (!$("lightbox").open) return;
    const src = $("lightbox-image").getAttribute("src") || "";
    if (!src.includes("/api/file?")) {
      $("lightbox-error").hidden = false;
      return;
    }
    const retryKey = `${lightboxGeneration}:${pictureGeneration}:${src}`;
    if (lightboxRetried.has(retryKey)) {
      $("lightbox-error").hidden = false;
      return;
    }
    lightboxRetried.add(retryKey);
    cancelLightboxRetry();
    const session = lightboxGeneration, version = pictureGeneration;
    const ac = new AbortController();
    lightboxRetryAbort = ac;
    const isAlive = () =>
      $("lightbox").open &&
      lightboxGeneration === session &&
      pictureGeneration === version &&
      $("lightbox-image").getAttribute("src") === src;
    void probeImageRetry(src, {
      signal: ac.signal,
      isAlive,
    }).then((outcome) => {
      if (lightboxRetryAbort === ac) lightboxRetryAbort = null;
      if (ac.signal.aborted || !isAlive()) return;
      if (outcome === "ready") {
        const img = $("lightbox-image");
        img.removeAttribute("src");
        img.src = src;
        return;
      }
      $("lightbox-error").hidden = false;
    });
  });
  $("lightbox-image").addEventListener("load", () => {
    $("lightbox-error").hidden = true;
  });
  $("lightbox-next").addEventListener("click", () => stepPicture(1));
  $("lightbox-zoom-in").addEventListener("click", () => setScale(scale * 1.2));
  $("lightbox-zoom-out").addEventListener("click", () => setScale(scale / 1.2));
  $("lightbox").addEventListener("keydown", (event) => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    if (event.shiftKey && event.key.startsWith("Arrow")) {
      const x = event.key === "ArrowLeft"
        ? 40
        : event.key === "ArrowRight"
        ? -40
        : 0;
      const y = event.key === "ArrowUp"
        ? 40
        : event.key === "ArrowDown"
        ? -40
        : 0;
      applyPan(panX + x, panY + y);
    } else if (event.key === "ArrowLeft") stepPicture(-1);
    else if (event.key === "ArrowRight") stepPicture(1);
    else if (event.key === "+" || event.key === "=") setScale(scale * 1.2);
    else if (event.key === "-") setScale(scale / 1.2);
    else return;
    event.preventDefault();
  });
  function pointInStage(x, y) {
    const bounds = $("lightbox-stage").getBoundingClientRect();
    return {
      x: x - bounds.left - bounds.width / 2,
      y: y - bounds.top - bounds.height / 2,
    };
  }
  $("lightbox-stage").addEventListener("wheel", (event) => {
    event.preventDefault();
    const point = pointInStage(event.clientX, event.clientY);
    if (event.deltaY) {
      setScale(scale * (event.deltaY < 0 ? 1.2 : 1 / 1.2), point.x, point.y);
    }
  }, { passive: false });
  $("lightbox-stage").addEventListener("dblclick", (event) => {
    const point = pointInStage(event.clientX, event.clientY);
    setScale(scale > 1 ? 1 : 2, point.x, point.y);
  });
  $("lightbox-stage").addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "touch") gestureMoved = false;
    if (event.pointerType !== "mouse" || event.button !== 0 || scale <= 1) {
      return;
    }
    mouseDrag = { id: event.pointerId, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  });
  $("lightbox-stage").addEventListener("pointermove", (event) => {
    if (
      event.pointerType !== "mouse" || !mouseDrag ||
      event.pointerId !== mouseDrag.id
    ) return;
    applyPan(
      panX + event.clientX - mouseDrag.x,
      panY + event.clientY - mouseDrag.y,
    );
    mouseDrag = { id: event.pointerId, x: event.clientX, y: event.clientY };
  });
  function endMouse(event) {
    if (event.pointerType === "mouse" && event.pointerId === mouseDrag?.id) {
      mouseDrag = null;
    }
  }
  $("lightbox-stage").addEventListener("pointerup", endMouse);
  $("lightbox-stage").addEventListener("pointercancel", endMouse);
  function touchDistance(first, second) {
    return Math.hypot(
      first.clientX - second.clientX,
      first.clientY - second.clientY,
    );
  }
  function findTouch(touches, id) {
    return Array.from(touches).find((touch) => touch.identifier === id);
  }
  $("lightbox-stage").addEventListener("touchstart", (event) => {
    if (event.touches.length === 1) gestureMoved = false;
    const only = event.touches.length === 1 ? event.touches[0] : null;
    swipe = only && scale <= 1
      ? { id: only.identifier, x: only.clientX, y: only.clientY }
      : null;
    if (event.touches.length === 2) {
      const first = event.touches[0], second = event.touches[1];
      pinch = {
        ids: [first.identifier, second.identifier],
        distance: touchDistance(first, second),
        scale,
      };
      touchDrag = null;
    } else if (event.touches.length === 1 && scale > 1) {
      const touch = event.touches[0];
      touchDrag = { id: touch.identifier, x: touch.clientX, y: touch.clientY };
    }
  }, { passive: true });
  $("lightbox-stage").addEventListener("touchmove", (event) => {
    const first = pinch && findTouch(event.touches, pinch.ids[0]);
    const second = pinch && findTouch(event.touches, pinch.ids[1]);
    const touch = touchDrag && findTouch(event.touches, touchDrag.id);
    if (swipe) {
      const moving = findTouch(event.touches, swipe.id);
      if (
        moving &&
        Math.hypot(moving.clientX - swipe.x, moving.clientY - swipe.y) >
          10
      ) gestureMoved = true;
    }
    if (
      pinch && first && second && event.touches.length === 2 && pinch.distance
    ) {
      gestureMoved = true;
      event.preventDefault();
      const point = pointInStage(
        (first.clientX + second.clientX) / 2,
        (first.clientY + second.clientY) / 2,
      );
      setScale(
        pinch.scale * touchDistance(first, second) / pinch.distance,
        point.x,
        point.y,
      );
    } else if (touchDrag && touch && event.touches.length === 1) {
      gestureMoved = true;
      event.preventDefault();
      applyPan(
        panX + touch.clientX - touchDrag.x,
        panY + touch.clientY - touchDrag.y,
      );
      touchDrag = { id: touch.identifier, x: touch.clientX, y: touch.clientY };
    }
  }, { passive: false });
  function endTouch(event) {
    const lifted = swipe && findTouch(event.changedTouches, swipe.id);
    if (
      event.type === "touchend" && lifted && !event.touches.length && scale <= 1
    ) {
      const dx = lifted.clientX - swipe.x, dy = lifted.clientY - swipe.y;
      swipe = null;
      if (dy > 80 && Math.abs(dx) < dy / 2) {
        $("lightbox").close();
        return;
      }
      if (Math.abs(dx) > 60 && Math.abs(dy) < Math.abs(dx) / 2) {
        stepPicture(dx < 0 ? 1 : -1);
        return;
      }
    }
    if (event.touches.length !== 1) swipe = null;
    if (
      pinch && (!findTouch(event.touches, pinch.ids[0]) ||
        !findTouch(event.touches, pinch.ids[1]))
    ) pinch = null;
    if (touchDrag && !findTouch(event.touches, touchDrag.id)) touchDrag = null;
    if (!pinch && !touchDrag && event.touches.length === 1 && scale > 1) {
      const touch = event.touches[0];
      touchDrag = { id: touch.identifier, x: touch.clientX, y: touch.clientY };
    }
  }
  $("lightbox-stage").addEventListener("touchend", endTouch);
  $("lightbox-stage").addEventListener("touchcancel", endTouch);
  $("lightbox-close").addEventListener("click", () => $("lightbox").close());
  $("lightbox").addEventListener("close", () => {
    cancelLightboxRetry();
    lightboxRetried.clear();
    gestureMoved = false;
    swipe = null;
    stepWaiting = false;
    const target = lightboxReturnFocus;
    lightboxReturnFocus = null;
    const active = document.activeElement;
    if (
      target?.isConnected &&
      (!active || active === document.body ||
        active === document.documentElement ||
        $("lightbox").contains?.(active))
    ) {
      target.focus({ preventScroll: true });
    }
  });
  $("lightbox").addEventListener("click", (event) => {
    // The margin always closes the viewer. At normal size the dark space
    // around the picture does too, unless a touch gesture just moved; zoomed
    // in, it is where you double-click back to size. (A mouse drag only
    // starts zoomed in, so it never reaches this.)
    if (event.target === $("lightbox")) $("lightbox").close();
    else if (
      event.target === $("lightbox-stage") && !gestureMoved && scale <= 1
    ) $("lightbox").close();
  });
  const previewObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      previewObserver.unobserve(entry.target);
      const id = entry.target.dataset.messageId,
        chat = entry.target.dataset.chat;
      ctx.requestPreview(id, chat);
    }
  }, { root: $("messages"), rootMargin: "400px 0px" });
  const deferredPreviews = new Map();
  function visiblePreviewIds() {
    const list = $("messages"), area = list.getBoundingClientRect();
    const visible = new Set();
    for (const image of list.querySelectorAll(".message-row img.media-image")) {
      const rect = image.getBoundingClientRect();
      if (
        rect.width > 0 && rect.height > 0 && rect.bottom > area.top &&
        rect.top < area.bottom && rect.right > area.left &&
        rect.left < area.right
      ) {
        const id = image.closest(".message-row")?.dataset.messageId;
        if (id) visible.add(id);
      }
    }
    return visible;
  }
  function deferPreview(id, chat) {
    deferredPreviews.set(id, chat);
  }
  function retryDeferredPreviews() {
    if (!deferredPreviews.size) return;
    for (
      const node of $("messages").querySelectorAll(
        ".media-placeholder, img[data-message-id]",
      )
    ) {
      const id = node.dataset.messageId, chat = node.dataset.chat;
      if (deferredPreviews.get(id) !== chat || chat !== model.active) continue;
      deferredPreviews.delete(id);
      previewObserver.observe(node);
    }
  }
  $("messages").addEventListener("scroll", retryDeferredPreviews);
  globalThis.addEventListener("resize", retryDeferredPreviews);
  globalThis.visualViewport?.addEventListener("resize", retryDeferredPreviews);
  function attachPreviewError(image, id, chat, path, url, maxRetries = 2) {
    const isAlive = () => image.isConnected && !model.previewPending.has(id);
    image.addEventListener("error", async () => {
      if (!isAlive()) return;
      previewRetryAborts.get(image)?.abort();
      const ac = new AbortController();
      previewRetryAborts.set(image, ac);
      try {
        const outcome = await probeImageRetry(url, {
          maxRetries,
          signal: ac.signal,
          isAlive,
        });
        if (ac.signal.aborted || !isAlive()) return;
        if (outcome === "ready" && maxRetries > 0) {
          attachPreviewError(image, id, chat, path, url, 0);
          image.removeAttribute("src");
          image.src = url;
          return;
        }
        if (outcome === "not-found") {
          ctx.requestPreview(id, chat, path);
        }
      } finally {
        if (previewRetryAborts.get(image) === ac) {
          previewRetryAborts.delete(image);
        }
      }
    }, { once: true });
  }
  // A picture has no width until it loads, so its bubble would shrink to
  // nothing and spring open again. Keep the placeholder's box until then. A
  // failed load keeps it too: the retry reuses this image.
  function holdPictureBox(image) {
    if (image.complete) return;
    image.classList.add("arriving");
    image.addEventListener(
      "load",
      () => image.classList.remove("arriving"),
      { once: true },
    );
  }
  // A post notification: its note picture when the daemon can fetch one,
  // and a link that hands the post to the LINE app (a browser cannot show it).
  function addPost(bubble, message, chat) {
    if (message.decryptFailed || !message.postEvent) return;
    const note = message.postEvent.kind === "note";
    if (message.previewable) {
      const id = String(message.id),
        path = model.previews.get(id) || message.mediaPath;
      if (path) {
        const url = fileUrl(path, false, "", true),
          image = safeImage(url, "media-image", t("image"));
        holdPictureBox(image);
        attachPreviewError(image, id, chat, path, url);
        if (note) image.classList.add("note-preview");
        clickableImage(
          image,
          chat,
          message,
          url,
          JSON.stringify(["post", id]),
        );
        bubble.append(image);
      } else {
        const failed = model.previews.has(id);
        const placeholder = el(
          "div",
          failed ? "media-placeholder failed" : "media-placeholder",
          failed ? t(note ? "notePreviewFailed" : "mediaFailed") : t("loading"),
        );
        if (note) placeholder.classList.add("note-preview");
        placeholder.dataset.messageId = id;
        placeholder.dataset.chat = chat;
        bubble.append(placeholder);
        if (!failed) previewObserver.observe(placeholder);
      }
    }
    if (message.postEvent.kind === "album") {
      const openBtn = el("button", "post-action-button", t("viewAlbum"));
      openBtn.type = "button";
      openBtn.addEventListener("click", () => {
        ctx.openAlbums?.(chat, {
          albumId: message.postEvent.albumId,
          title: message.postEvent.album,
        });
      });
      bubble.append(openBtn);
    }
    const url = lineUrl(message.postEvent.url);
    if (url) {
      const link = el("a", "post-link", t("openInLine"));
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      bubble.append(link);
    }
  }
  // The daemon only sends line.me/R/ links; check again before rendering one.
  function lineUrl(value) {
    try {
      const url = new URL(String(value || ""));
      return url.protocol === "https:" && url.host === "line.me" &&
          url.pathname.startsWith("/R/")
        ? url.href
        : "";
    } catch {
      return "";
    }
  }
  function pageLink(className, url, label) {
    const link = el("a", className, label);
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.title = url;
    return link;
  }
  // An official account's picture whose areas open pages. Its words and links
  // take its place when it does not load.
  function addRich(bubble, message) {
    const rich = message.richImage, source = httpsUrl(rich?.image);
    const width = Number(rich?.width), height = Number(rich?.height);
    if (!source || !(width > 0) || !(height > 0)) return;
    const areas = (Array.isArray(rich.areas) ? rich.areas : []).flatMap(
      (area) => {
        const url = httpsUrl(area?.url);
        return url ? [{ ...area, url, label: String(area.label || url) }] : [];
      },
    );
    const words = String(message.altText || message.text || "");
    const box = el("div", "rich-image");
    // The shape is known before the picture is, so nothing moves later.
    box.style.aspectRatio = `${width} / ${height}`;
    const image = safeImage(source, "", words || t("image"));
    image.addEventListener("error", () => {
      const links = el("div", "flex-links");
      for (const url of new Set(areas.map((area) => area.url))) {
        const area = areas.find((item) => item.url === url);
        links.append(pageLink("flex-link", url, area.label));
      }
      box.replaceWith(
        el("div", "rich-words", words || t("mediaFailed")),
        ...(links.childElementCount ? [links] : []),
      );
    }, { once: true });
    box.append(image);
    for (const area of areas) {
      const link = pageLink("rich-area", area.url);
      link.setAttribute("aria-label", area.label);
      const share = (value, whole) => `${100 * Number(value) / whole}%`;
      link.style.left = share(area.x, width);
      link.style.top = share(area.y, height);
      link.style.width = share(area.width, width);
      link.style.height = share(area.height, height);
      box.append(link);
    }
    bubble.append(box);
  }
  /** An attachment's name, size and download link; `opens` adds the link that
      shows the file in a new tab. */
  function fileCard(message, chat, opens = true) {
    const type = message.contentType;
    const card = el("div", "file-card");
    const info = el("span", "file-details");
    const name = downloadName(message);
    const key = originalKey(model.account, chat, message);
    info.append(
      el(
        "strong",
        "",
        message.fileName ||
          (type === "VIDEO"
            ? t("video")
            : type === "IMAGE"
            ? t("image")
            : t("file")),
      ),
    );
    if (message.mediaCached === false) cachedFiles.delete(key);
    const sizeLabel = message.fileSize !== undefined
      ? sizeText(message.fileSize)
      : "";
    const cached = message.mediaCached === false
      ? false
      : Boolean(message.mediaCached || cachedFiles.has(key));
    const meta = el("small", "file-meta", formatFileMeta(sizeLabel, cached));
    meta.dataset.fileKey = key;
    meta.dataset.sizeLabel = sizeLabel;
    meta.hidden = !meta.textContent;
    info.append(meta);
    if (opens) {
      const openLink = el("a", "file-open-main");
      openLink.href = openFileUrl(chat, message.id, name);
      openLink.target = "_blank";
      openLink.rel = "noopener";
      openLink.addEventListener("click", () => markFileCached(key));
      const mark = el("span", "file-icon");
      mark.append(
        icon(type === "VIDEO" ? "play" : type === "IMAGE" ? "photo" : "file"),
      );
      openLink.append(
        mark,
        info,
        el("span", "file-action-label", t("openFile")),
      );
      card.append(openLink);
    } else card.append(info);

    const saveLink = el("a", "icon-button file-save-link");
    saveLink.href = openFileUrl(chat, message.id, name, true);
    saveLink.download = name;
    saveLink.title = t("download");
    saveLink.setAttribute("aria-label", `${t("download")} ${name}`);
    saveLink.addEventListener("click", () => markFileCached(key));
    saveLink.append(icon("download"));
    card.append(saveLink);
    return card;
  }
  // Like LINE: a video plays in its own place. Only the press asks for the
  // recording; until then there is at most its thumbnail.
  function addVideo(bubble, message, chat) {
    const id = String(message.id);
    const path = message.previewable &&
      (model.previews.get(id) || message.mediaPath);
    let picture;
    if (path) {
      const url = fileUrl(path, false, "", true);
      picture = safeImage(url, "media-image", t("video"));
      holdPictureBox(picture);
      attachPreviewError(picture, id, chat, path, url);
    } else {
      picture = el("div", "media-placeholder video-blank");
      if (message.previewable && !model.previews.has(id)) {
        picture.dataset.messageId = id;
        picture.dataset.chat = chat;
        previewObserver.observe(picture);
      }
    }
    const frame = el("div", "video-frame"), play = el("button", "video-play");
    const mark = el("span", "video-play-mark");
    mark.append(icon("play"));
    play.type = "button";
    play.title = t("playVideo");
    play.setAttribute("aria-label", t("playVideo"));
    play.append(mark);
    const card = fileCard(message, chat, false);
    let failed = false, resumeAt = 0;
    play.addEventListener("click", () => {
      const video = el("video", "video-player");
      // A busy server or a slow download may pass, so the first failure brings
      // the play button back. A second one at the same place, or a video
      // without a picture, leaves the card, whose own link still opens or
      // saves the file.
      const giveUp = (final) => {
        // stopMediaIn takes the source away; that is no failure.
        if (!video.isConnected || !video.getAttribute("src")) return;
        const focused = document.activeElement === video;
        resumeAt = video.currentTime || resumeAt;
        stopMediaIn(video);
        if (!final) {
          failed = true;
          frame.replaceChildren(picture, play);
          if (!path && picture.dataset.messageId) {
            previewObserver.observe(picture);
          }
          if (focused) play.focus({ preventScroll: true });
          ctx.toast(t("mediaFailed"));
          return;
        }
        const full = fileCard(message, chat);
        if (path) {
          video.remove();
          frame.replaceWith(picture);
        } else frame.remove();
        card.replaceWith(full);
        if (focused) full.firstElementChild.focus({ preventScroll: true });
      };
      video.controls = true;
      video.setAttribute("playsinline", "");
      video.setAttribute("aria-label", t("video"));
      if (path) video.poster = picture.src;
      video.addEventListener("error", () => giveUp(failed));
      video.addEventListener("loadeddata", () => {
        // Chromium plays only the sound of a video whose codec it lacks.
        if (!video.videoWidth) {
          giveUp(true);
          return;
        }
        if (resumeAt) video.currentTime = resumeAt;
        markFileCached(originalKey(model.account, chat, message));
      });
      video.addEventListener("timeupdate", () => {
        if (video.currentTime > resumeAt) failed = false;
      });
      video.src = openFileUrl(chat, message.id, downloadName(message));
      const focused = document.activeElement === play;
      previewObserver.unobserve(picture);
      frame.replaceChildren(video);
      if (focused) video.focus({ preventScroll: true });
      video.play().catch(() => {});
    });
    frame.append(picture, play);
    bubble.append(frame, card);
  }
  function pausePlayers(except = null) {
    ctx.stopStickerSound?.();
    for (const player of $("messages").querySelectorAll("video, audio")) {
      if (player !== except) player.pause();
    }
  }
  // One thing plays at a time. `play` does not bubble.
  $("messages").addEventListener(
    "play",
    (event) => pausePlayers(event.target),
    true,
  );
  function addMedia(bubble, message, chat) {
    const type = String(message.contentType || "");
    const state = message.mediaState || "ok";
    if (message.unsent) return;
    if (type === "RICH") addRich(bubble, message);
    if (type === "STICKER") {
      const url = httpsUrl(message.stickerUrl);
      const shop = stickerShopUrl(message.stickerPackageId, ctx.english);
      const sound = httpsUrl(message.stickerSoundUrl);
      if (url) {
        const image = safeImage(url, "sticker-image", t("sticker"));
        if (sound) {
          // Like LINE: a tap plays it. The message menu has its pack.
          const play = el("button", "sticker-play");
          play.type = "button";
          play.title = t("playStickerSound");
          play.setAttribute("aria-label", t("playStickerSound"));
          play.append(image, soundMark());
          play.addEventListener("click", () => {
            ctx.playStickerSound(sound);
            // Starts the animation over from the same cached file. Safari
            // needs an address that differs.
            image.src = image.src === url ? `${url}#again` : url;
          });
          bubble.append(play);
        } else if (shop) {
          // Like LINE: a tap opens the pack. A held finger must reach the
          // message menu instead of starting to drag the link.
          const link = pageLink("sticker-link", shop);
          link.title = t("stickerShop");
          link.draggable = false;
          link.append(image);
          bubble.append(link);
        } else bubble.append(image);
      }
    }
    if (type === "FLEX" && Array.isArray(message.flexImages)) {
      const occurrences = new Map();
      for (const value of message.flexImages) {
        const url = httpsUrl(value);
        if (!url) {
          continue;
        }
        const img = safeImage(url, "media-image flex-image", t("image"));
        const occurrence = occurrences.get(url) || 0;
        occurrences.set(url, occurrence + 1);
        clickableImage(
          img,
          chat,
          message,
          url,
          flexPictureKey(message.id, url, occurrence),
        );
        bubble.append(img);
      }
    }
    if (type === "FLEX" && Array.isArray(message.flexLinks)) {
      const links = el("div", "flex-links");
      for (const item of message.flexLinks) {
        const url = httpsUrl(item?.url);
        if (!url) continue;
        links.append(
          pageLink("flex-link", url, item.label || new URL(url).hostname),
        );
      }
      if (links.children.length) bubble.append(links);
    }
    if (message.pending) {
      if (type === "IMAGE") {
        const reqId = String(message.requestId || "");
        const localUrl = model.localPreviews.get(reqId);
        if (localUrl) {
          const wrap = el("div", "media-upload-wrap");
          const image = safeImage(
            localUrl,
            "media-image media-pending",
            message.fileName || t("image"),
          );
          wrap.append(image);
          if (message.status === "uploading") {
            const pct = Math.max(
              0,
              Math.min(
                100,
                Math.round(Number(model.uploadProgress.get(reqId) || 0)),
              ),
            );
            const barWrap = el("div", "media-upload-progress");
            barWrap.dataset.uploadId = reqId;
            const bar = el("span", "media-upload-bar");
            bar.style.width = `${pct}%`;
            const label = el("span", "media-upload-pct", `${pct}%`);
            barWrap.append(bar, label);
            wrap.append(barWrap);
          }
          bubble.append(wrap);
        }
      }
      return;
    }
    if (type === "POSTNOTIFICATION") {
      addPost(bubble, message, chat);
      return;
    }
    if (!["IMAGE", "VIDEO", "FILE", "AUDIO"].includes(type)) return;
    if (state !== "ok") {
      bubble.append(el("div", "muted", t("mediaExpired")));
      return;
    }
    if (type === "AUDIO") {
      if (message.hasMedia) addVoice(bubble, message, chat);
      return;
    }
    if (type === "VIDEO") {
      addVideo(bubble, message, chat);
      return;
    }
    if (message.previewable) {
      if (type === "IMAGE") bubble.classList.add("photo-preview");
      const id = String(message.id),
        path = model.previews.get(id) || message.mediaPath;
      if (path) {
        const url = fileUrl(path, false, "", true),
          image = safeImage(url, "media-image", t("image"));
        holdPictureBox(image);
        attachPreviewError(image, id, chat, path, url);
        const localUrl = type === "IMAGE" ? model.localPreviews.get(id) : "";
        if (localUrl) {
          const cleanup = () => {
            if (model.localPreviews.get(id) === localUrl) {
              model.localPreviews.delete(id);
              try {
                URL.revokeObjectURL(localUrl);
              } catch { /* ignore */ }
            }
          };
          image.addEventListener("load", cleanup, { once: true });
          image.addEventListener("error", cleanup, { once: true });
        }
        if (type === "IMAGE") {
          clickableImage(image, chat, message, url);
        }
        bubble.append(image);
      } else if (type === "IMAGE" && model.localPreviews.has(id)) {
        const localUrl = model.localPreviews.get(id);
        const image = safeImage(localUrl, "media-image", t("image"));
        image.dataset.messageId = id;
        image.dataset.chat = chat;
        bubble.append(image);
        previewObserver.observe(image);
      } else {
        const failed = model.previews.has(id);
        const placeholder = el(
          "div",
          failed ? "media-placeholder failed" : "media-placeholder",
          failed ? t("mediaFailed") : t("loading"),
        );
        placeholder.dataset.messageId = id;
        placeholder.dataset.chat = chat;
        bubble.append(placeholder);
        if (!failed) previewObserver.observe(placeholder);
      }
    }
    if (type === "FILE" || !message.previewable) {
      bubble.append(fileCard(message, chat));
    }
  }
  // A blob URL plays without range requests, which iOS Safari needs for
  // /api/file, and keeps the auth cookie on a same-origin fetch.
  async function audioSource(chat, message) {
    const account = model.account;
    const key = originalKey(account, chat, message);
    const cached = audioUrls.get(key);
    if (cached) {
      audioUrls.delete(key);
      audioUrls.set(key, cached);
      return cached;
    }
    const path = await requestOriginal(account, chat, message, null).promise;
    const response = await fetch(fileUrl(path));
    if (!response.ok) {
      ctx.logWarn?.("media", "audio fetch failed", { status: response.status });
      throw new Error(t("mediaFailed"));
    }
    const bytes = await response.arrayBuffer();
    const type = response.headers.get("content-type") === "video/mp4"
      ? "audio/mp4"
      : "";
    const url = URL.createObjectURL(new Blob([bytes], type ? { type } : {}));
    audioUrls.set(key, url);
    if (audioUrls.size > AUDIO_URL_MAX) {
      const live = new Set();
      for (const elAudio of document.querySelectorAll("audio")) {
        const src = elAudio.currentSrc || elAudio.getAttribute("src") ||
          elAudio.src;
        if (src) live.add(src);
      }
      for (const [oldest, old] of audioUrls) {
        if (audioUrls.size <= AUDIO_URL_MAX) break;
        if (oldest === key || live.has(old)) continue;
        audioUrls.delete(oldest);
        URL.revokeObjectURL(old);
      }
    }
    return url;
  }
  function addVoice(bubble, message, chat) {
    const card = el("div", "voice-card");
    const length = el(
      "span",
      "voice-length",
      message.audioMs ? durationText(message.audioMs) : "",
    );
    const play = el("button", "voice-play", t("playVoice"));
    play.type = "button";
    play.addEventListener("click", async () => {
      play.disabled = true;
      play.textContent = t("loading");
      try {
        const url = await audioSource(chat, message);
        if (!play.isConnected) return;
        const audio = el("audio", "voice-player");
        audio.controls = true;
        audio.preload = "metadata";
        audio.setAttribute("aria-label", t("voiceMessage"));
        audio.addEventListener("loadedmetadata", () => {
          if (!length.textContent && Number.isFinite(audio.duration)) {
            length.textContent = durationText(audio.duration * 1000);
          }
        });
        audio.src = url;
        const focused = document.activeElement === play;
        play.replaceWith(audio);
        if (focused) audio.focus({ preventScroll: true });
        audio.play().catch(() => {});
      } catch (error) {
        play.disabled = false;
        play.textContent = t("playVoice");
        displayError(error);
      }
    });
    card.append(play, length);
    bubble.append(card);
  }
  function unobservePreviews(row) {
    for (
      const node of row.querySelectorAll(
        ".media-placeholder, img[data-message-id]",
      )
    ) {
      previewObserver.unobserve(node);
      deferredPreviews.delete(node.dataset.messageId);
    }
    for (const img of row.querySelectorAll("img.media-image")) {
      previewRetryAborts.get(img)?.abort();
      previewRetryAborts.delete(img);
    }
  }
  return {
    addMedia,
    canShareMessage,
    downloadMessage,
    pausePlayers,
    prepareShare,
    shareMessage,
    unobservePreviews,
    openPictures,
    refreshLightbox,
    visiblePreviewIds,
    deferPreview,
    retryDeferredPreviews,
  };
}
