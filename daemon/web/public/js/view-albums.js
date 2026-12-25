// Chat album list, lazy thumbnail grid, and single-photo/video viewer.
import {
  $,
  el,
  fileUrl,
  formatTime,
  icon,
  probeImageRetry,
  safeImage,
  stopMediaIn,
} from "./dom.js";

export function createAlbumsView(ctx) {
  const model = ctx.model, t = ctx.t, english = ctx.english;
  const dialog = $("album-dialog");
  const titleEl = $("album-dialog-title");
  const backBtn = $("album-back");
  const refreshBtn = $("album-refresh");
  const closeBtn = $("album-close");
  const statusEl = $("album-status");
  const listEl = $("album-list");
  const listMoreBtn = $("album-list-more");
  const photosEl = $("album-photos");
  const moreBtn = $("album-more");
  const photoViewEl = $("album-photo-view");
  const photoBackBtn = $("album-photo-back");
  const photoPrevBtn = $("album-photo-prev");
  const photoNextBtn = $("album-photo-next");
  const photoCounterEl = $("album-photo-counter");
  const photoDownloadEl = $("album-photo-download");
  const photoStageEl = $("album-photo-stage");

  let activeChat = "";
  let activeAlbum = null; // { albumId, title }
  let albums = [];
  let albumsNextCursor = null;
  let photos = [];
  let nextCursor = null;
  let activePhotoIndex = -1;
  let gridScrollTop = 0;
  let generation = 0;
  let returnFocus = null;
  let mode = "albums"; // "albums" | "photos" | "detail"
  const GRID_CONCURRENCY = 4;
  let gridQueue = [];
  let gridActive = 0;
  const photoPaths = new Map(); // `${chat}\0${albumId}\0${oid}` -> local path
  const photoPromises = new Map();
  let gridRetryAbort = new AbortController();
  let detailRetryAbort = new AbortController();
  function resetGridRetries() {
    gridRetryAbort.abort();
    gridRetryAbort = new AbortController();
  }
  function resetDetailRetries() {
    detailRetryAbort.abort();
    detailRetryAbort = new AbortController();
  }

  function cacheKey(chat, albumId, oid) {
    return `${model.account}\0${chat}\0${albumId}\0${oid}`;
  }

  function clearAlbumGridQueue() {
    gridQueue = [];
  }

  function pumpGridQueue() {
    while (gridActive < GRID_CONCURRENCY && gridQueue.length) {
      const task = gridQueue.shift();
      gridActive++;
      Promise.resolve().then(task).finally(() => {
        gridActive--;
        pumpGridQueue();
      });
    }
  }

  function enqueueGridPhoto(tile, photo, chat, albumId, run) {
    gridQueue.push(() => {
      if (
        run !== generation || !dialog.open || activeChat !== chat ||
        activeAlbum?.albumId !== albumId
      ) return Promise.resolve();
      return ensurePhotoPath(chat, albumId, photo).then((path) => {
        if (
          run !== generation || !path || !dialog.open ||
          activeChat !== chat || activeAlbum?.albumId !== albumId
        ) return;
        fillTilePreview(tile, photo, path, chat, albumId);
      }).catch(() => {
        if (
          run !== generation || activeChat !== chat ||
          activeAlbum?.albumId !== albumId
        ) return;
        tile.classList.add("failed");
      });
    });
    pumpGridQueue();
  }

  function setStatus(text = "") {
    statusEl.textContent = text;
    statusEl.hidden = !text;
  }

  function showMode(nextMode) {
    mode = nextMode;
    listEl.hidden = mode !== "albums";
    if (listMoreBtn) {
      listMoreBtn.hidden = mode !== "albums" || !albumsNextCursor;
    }
    photosEl.hidden = mode !== "photos";
    moreBtn.hidden = mode !== "photos" || !nextCursor;
    photoViewEl.hidden = mode !== "detail";
    backBtn.hidden = mode !== "photos";
    refreshBtn.hidden = mode === "detail";
    if (mode === "albums") {
      const chatRow = model.chats.find((c) => String(c.mid) === activeChat);
      titleEl.textContent = chatRow
        ? `${String(chatRow.name || activeChat)} · ${t("albums")}`
        : t("albums");
    } else if (mode === "photos" || mode === "detail") {
      titleEl.textContent = activeAlbum?.title || t("albums");
    }
  }

  function ensurePhotoPath(chat, albumId, photo) {
    const key = cacheKey(chat, albumId, photo.oid);
    if (photo.localPath) {
      photoPaths.set(key, photo.localPath);
      return Promise.resolve(photo.localPath);
    }
    const existing = photoPaths.get(key);
    if (existing) return Promise.resolve(existing);
    const inflight = photoPromises.get(key);
    if (inflight) return inflight;
    const job = ctx.command("albumPhoto", {
      chat,
      albumId,
      oid: photo.oid,
      sid: photo.sid,
    }).then((res) => {
      const path = String(res?.path || "");
      if (path) photoPaths.set(key, path);
      return path;
    }).finally(() => {
      if (photoPromises.get(key) === job) photoPromises.delete(key);
    });
    photoPromises.set(key, job);
    return job;
  }

  const tileObserver = typeof IntersectionObserver === "function"
    ? new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const tile = entry.target;
        tileObserver.unobserve(tile);
        const idx = Number(tile.dataset.index);
        const photo = photos[idx];
        const albumId = activeAlbum?.albumId;
        const chat = activeChat;
        const run = generation;
        if (!photo || photo.isVideo || !albumId || !chat) continue;
        enqueueGridPhoto(tile, photo, chat, albumId, run);
      }
    }, { root: dialog, rootMargin: "120px" })
    : null;

  function attachAlbumThumbError(
    img,
    tile,
    photo,
    chat,
    albumId,
    thumbUrl,
    maxRetries = 2,
  ) {
    const run = generation;
    const isAlive = () =>
      run === generation && img.isConnected && dialog.open &&
      activeChat === chat && activeAlbum?.albumId === albumId;
    img.addEventListener("error", async () => {
      if (!isAlive()) return;
      const outcome = await probeImageRetry(thumbUrl, {
        maxRetries,
        signal: gridRetryAbort.signal,
        isAlive,
      });
      if (outcome === "aborted" || !isAlive()) return;
      if (outcome === "ready") {
        img.addEventListener(
          "error",
          () => {
            if (isAlive()) tile.classList.add("failed");
          },
          { once: true },
        );
        img.removeAttribute("src");
        img.src = thumbUrl;
        return;
      }
      photo.localPath = "";
      if (albumId) photoPaths.delete(cacheKey(chat, albumId, photo.oid));
      if (tile.dataset.retried || !albumId || !chat) {
        tile.classList.add("failed");
        return;
      }
      tile.dataset.retried = "1";
      ensurePhotoPath(chat, albumId, photo).then((freshPath) => {
        if (
          run !== generation || !freshPath || !dialog.open ||
          activeChat !== chat || activeAlbum?.albumId !== albumId
        ) return;
        tile.replaceChildren();
        const retryUrl = fileUrl(freshPath, false, "", true);
        const retryImg = safeImage(retryUrl, "album-thumb", "");
        attachAlbumThumbError(
          retryImg,
          tile,
          photo,
          chat,
          albumId,
          retryUrl,
          1,
        );
        tile.append(retryImg);
      }).catch(() => {
        if (
          run === generation && activeChat === chat &&
          activeAlbum?.albumId === albumId
        ) tile.classList.add("failed");
      });
    }, { once: true });
  }

  function fillTilePreview(
    tile,
    photo,
    path,
    chat = activeChat,
    albumId = activeAlbum?.albumId || "",
  ) {
    if (tile.querySelector("img, .album-video-badge")) return;
    tile.replaceChildren();
    if (photo.isVideo) {
      const badge = el("span", "album-video-badge", t("albumVideo"));
      tile.append(badge);
      return;
    }
    const thumbUrl = fileUrl(path, false, "", true);
    const img = safeImage(thumbUrl, "album-thumb", "");
    attachAlbumThumbError(img, tile, photo, chat, albumId, thumbUrl);
    tile.append(img);
  }

  function renderAlbums() {
    listEl.replaceChildren();
    if (listMoreBtn) {
      listMoreBtn.hidden = mode !== "albums" || !albumsNextCursor;
    }
    if (!albums.length) {
      setStatus(albumsNextCursor ? t("noAlbumsLoadedYet") : t("noAlbums"));
      return;
    }
    setStatus("");
    for (const album of albums) {
      const btn = el("button", "album-card");
      btn.type = "button";
      const name = el(
        "strong",
        "album-card-title",
        album.title || album.albumId,
      );
      const countText = t("albumPhotoCount").replace(
        "{count}",
        () => String(album.photoCount || 0),
      );
      const when = album.updateTime || album.createTime
        ? ` · ${formatTime(album.updateTime || album.createTime, english)}`
        : "";
      const meta = el("span", "album-card-meta", `${countText}${when}`);
      btn.append(name, meta);
      btn.addEventListener("click", () => {
        loadPhotos(activeChat, album.albumId, album.title || album.albumId);
      });
      listEl.append(btn);
    }
  }

  function renderPhotosGrid(startIndex = 0) {
    if (startIndex === 0) {
      tileObserver?.disconnect();
      photosEl.replaceChildren();
    }
    if (!photos.length) {
      setStatus(t("noAlbumPhotos"));
      moreBtn.hidden = true;
      return;
    }
    setStatus("");
    for (let i = startIndex; i < photos.length; i++) {
      const photo = photos[i];
      const btn = el("button", "album-tile");
      btn.type = "button";
      btn.dataset.index = String(i);
      btn.dataset.photoOid = photo.oid;
      btn.setAttribute(
        "aria-label",
        photo.isVideo
          ? `${t("albumVideo")} ${i + 1}`
          : `${t("image")} ${i + 1}`,
      );
      const cachedPath = photo.localPath ||
        photoPaths.get(
          cacheKey(activeChat, activeAlbum?.albumId || "", photo.oid),
        );
      if (photo.isVideo) {
        fillTilePreview(btn, photo, cachedPath || "");
      } else if (cachedPath) {
        fillTilePreview(btn, photo, cachedPath);
      } else if (tileObserver) {
        btn.append(el("span", "album-tile-loading", t("loading")));
        tileObserver.observe(btn);
      } else {
        btn.append(el("span", "album-tile-loading", t("loading")));
        const run = generation;
        const chat = activeChat;
        const albumId = activeAlbum?.albumId;
        if (albumId && chat) enqueueGridPhoto(btn, photo, chat, albumId, run);
      }
      btn.addEventListener("click", () => openPhotoDetail(i));
      photosEl.append(btn);
    }
    moreBtn.hidden = mode !== "photos" || !nextCursor;
  }

  async function loadAlbumsList(chat, refresh = false, cursor = null) {
    const run = ++generation;
    resetGridRetries();
    clearAlbumGridQueue();
    tileObserver?.disconnect();
    activeChat = chat;
    activeAlbum = null;
    photos = [];
    nextCursor = null;
    if (!cursor) {
      albums = [];
      albumsNextCursor = null;
      showMode("albums");
      setStatus(t("loading"));
      listEl.replaceChildren();
    } else if (listMoreBtn) {
      listMoreBtn.disabled = true;
    }
    try {
      const data = await ctx.command("albumsList", {
        chat,
        refresh,
        ...(cursor ? { cursor } : {}),
      });
      if (run !== generation || !dialog.open || activeChat !== chat) return;
      const incoming = Array.isArray(data?.albums) ? data.albums : [];
      if (cursor) {
        const merged = new Map(albums.map((a) => [a.albumId, a]));
        for (const a of incoming) merged.set(a.albumId, a);
        albums = [...merged.values()].sort((a, b) =>
          (b.updateTime || b.createTime || 0) -
          (a.updateTime || a.createTime || 0)
        );
      } else {
        albums = incoming;
      }
      albumsNextCursor =
        data?.hasMore && typeof data?.nextCursor === "string" && data.nextCursor
          ? data.nextCursor
          : null;
      renderAlbums();
    } catch (error) {
      if (run !== generation || !dialog.open) return;
      setStatus(error?.message || t("albumUnavailable"));
    } finally {
      if (listMoreBtn) listMoreBtn.disabled = false;
    }
  }

  async function loadPhotos(chat, albumId, title = "", append = false) {
    // Another page extends the same grid, whose tiles may still be loading.
    const run = append ? generation : ++generation;
    activeChat = chat;
    if (!append) {
      resetGridRetries();
      clearAlbumGridQueue();
      tileObserver?.disconnect();
      activeAlbum = { albumId, title: title || albumId };
      photos = [];
      nextCursor = null;
      showMode("photos");
      photosEl.replaceChildren();
      setStatus(t("loading"));
    } else {
      moreBtn.disabled = true;
    }
    try {
      const data = await ctx.command("albumPhotos", {
        chat,
        albumId,
        ...(append && nextCursor ? { cursor: nextCursor } : {}),
      });
      if (
        run !== generation || !dialog.open || activeChat !== chat ||
        activeAlbum?.albumId !== albumId
      ) return;
      const incoming = Array.isArray(data?.photos) ? data.photos : [];
      let startIndex = 0;
      if (append) {
        startIndex = photos.length;
        const seen = new Set(photos.map((p) => p.oid));
        const added = incoming.filter((p) => p?.oid && !seen.has(p.oid));
        photos = photos.concat(added);
      } else {
        photos = incoming;
      }
      nextCursor = typeof data?.nextCursor === "string" && data.nextCursor
        ? data.nextCursor
        : null;
      renderPhotosGrid(startIndex);
    } catch (error) {
      if (run !== generation || !dialog.open) return;
      setStatus(error?.message || t("albumUnavailable"));
    } finally {
      moreBtn.disabled = false;
    }
  }

  async function openPhotoDetail(index) {
    const photo = photos[index];
    const albumId = activeAlbum?.albumId;
    if (!photo || !albumId) return;
    resetGridRetries();
    resetDetailRetries();
    const run = ++generation;
    activePhotoIndex = index;
    // Hiding the grid drops its scroll position.
    if (mode === "photos") gridScrollTop = photosEl.parentElement.scrollTop;
    showMode("detail");
    setStatus(t("loading"));
    photoCounterEl.textContent = `${index + 1} / ${photos.length}`;
    const focused = document.activeElement;
    photoPrevBtn.disabled = index <= 0;
    photoNextBtn.disabled = index >= photos.length - 1;
    if (focused === photoPrevBtn && photoPrevBtn.disabled) {
      (photoNextBtn.disabled ? photoBackBtn : photoNextBtn).focus({
        preventScroll: true,
      });
    } else if (focused === photoNextBtn && photoNextBtn.disabled) {
      (photoPrevBtn.disabled ? photoBackBtn : photoPrevBtn).focus({
        preventScroll: true,
      });
    }
    photoDownloadEl.hidden = true;
    stopMediaIn(photoStageEl);
    photoStageEl.replaceChildren();
    try {
      const path = await ensurePhotoPath(activeChat, albumId, photo);
      if (
        run !== generation || mode !== "detail" || !dialog.open ||
        activePhotoIndex !== index
      ) return;
      if (!path) {
        setStatus(t("mediaFailed"));
        return;
      }
      setStatus("");
      if (photo.isVideo) {
        const video = el("video", "album-detail-video");
        video.controls = true;
        video.playsInline = true;
        video.src = fileUrl(path);
        photoStageEl.append(video);
      } else {
        const chat = activeChat;
        const detailUrl = fileUrl(path);
        const img = el("img", "album-detail-image");
        img.alt = "";
        img.loading = "lazy";
        img.decoding = "async";
        const isAlive = () =>
          run === generation && mode === "detail" && dialog.open &&
          activePhotoIndex === index && activeChat === chat &&
          activeAlbum?.albumId === albumId;
        const failDetail = () => {
          photo.localPath = "";
          photoPaths.delete(cacheKey(chat, albumId, photo.oid));
          if (isAlive()) setStatus(t("mediaFailed"));
        };
        img.addEventListener("error", async () => {
          if (!isAlive()) return;
          const outcome = await probeImageRetry(detailUrl, {
            signal: detailRetryAbort.signal,
            isAlive,
          });
          if (outcome === "aborted" || !isAlive()) return;
          if (outcome === "ready") {
            img.addEventListener("error", failDetail, { once: true });
            img.removeAttribute("src");
            img.src = detailUrl;
            return;
          }
          failDetail();
        }, { once: true });
        img.src = detailUrl;
        photoStageEl.append(img);
      }
      const ext = photo.isVideo ? "mp4" : "jpg";
      photoDownloadEl.href = fileUrl(
        path,
        true,
        `${albumId}-${photo.id || index + 1}.${ext}`,
      );
      photoDownloadEl.hidden = false;
    } catch (error) {
      if (run !== generation || mode !== "detail") return;
      setStatus(error?.message || t("mediaFailed"));
    }
  }

  function openAlbums(chat, opts = {}) {
    if (!chat || $("workspace").hidden) return;
    if (!dialog.open) returnFocus = document.activeElement;
    if (!dialog.open) dialog.showModal();
    if (opts.albumId) {
      loadPhotos(chat, opts.albumId, opts.title || opts.albumId, false);
    } else {
      loadAlbumsList(chat, false);
    }
  }

  function closeAlbums() {
    if (!dialog.open) return;
    generation++;
    resetGridRetries();
    resetDetailRetries();
    clearAlbumGridQueue();
    tileObserver?.disconnect();
    stopMediaIn(photoStageEl);
    photoStageEl.replaceChildren();
    dialog.close();
    if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    returnFocus = null;
  }

  backBtn.addEventListener("click", () => {
    if (activeChat) loadAlbumsList(activeChat, false);
  });
  photoBackBtn.addEventListener("click", () => {
    resetDetailRetries();
    stopMediaIn(photoStageEl);
    photoStageEl.replaceChildren();
    showMode("photos");
    renderPhotosGrid();
    photosEl.parentElement.scrollTop = gridScrollTop;
    const tile = photosEl.children[activePhotoIndex];
    tile?.focus({ preventScroll: true });
    tile?.scrollIntoView({ block: "nearest" });
  });
  photoPrevBtn.addEventListener("click", () => {
    if (activePhotoIndex > 0) openPhotoDetail(activePhotoIndex - 1);
  });
  photoNextBtn.addEventListener("click", () => {
    if (activePhotoIndex < photos.length - 1) {
      openPhotoDetail(activePhotoIndex + 1);
    }
  });
  refreshBtn.addEventListener("click", () => {
    if (!activeChat) return;
    if (mode === "photos" && activeAlbum) {
      loadPhotos(activeChat, activeAlbum.albumId, activeAlbum.title, false);
    } else {
      loadAlbumsList(activeChat, true);
    }
  });
  moreBtn.addEventListener("click", () => {
    if (activeChat && activeAlbum && nextCursor) {
      loadPhotos(activeChat, activeAlbum.albumId, activeAlbum.title, true);
    }
  });
  listMoreBtn?.addEventListener("click", () => {
    if (activeChat && albumsNextCursor) {
      loadAlbumsList(activeChat, false, albumsNextCursor);
    }
  });
  closeBtn.addEventListener("click", () => closeAlbums());
  let lastEscapeAt = 0;
  function handleAlbumEscape(event) {
    const now = performance.now();
    if (now - lastEscapeAt < 100) {
      event.preventDefault();
      return;
    }
    lastEscapeAt = now;
    event.preventDefault();
    if (mode === "detail") {
      photoBackBtn.click();
    } else {
      closeAlbums();
    }
  }
  dialog.addEventListener("cancel", (event) => {
    handleAlbumEscape(event);
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeAlbums();
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      handleAlbumEscape(event);
      return;
    }
    if (mode !== "detail") return;
    if (event.key === "ArrowLeft" && activePhotoIndex > 0) {
      event.preventDefault();
      openPhotoDetail(activePhotoIndex - 1);
    } else if (
      event.key === "ArrowRight" && activePhotoIndex < photos.length - 1
    ) {
      event.preventDefault();
      openPhotoDetail(activePhotoIndex + 1);
    }
  });
  globalThis.addEventListener("keydown", (event) => {
    if (!dialog.open || event.isComposing || event.key !== "Escape") return;
    event.stopPropagation();
    handleAlbumEscape(event);
  }, true);

  // Back icon uses the shared sprite if empty.
  if (!backBtn.childElementCount) backBtn.append(icon("left"));
  if (!photoBackBtn.childElementCount) photoBackBtn.append(icon("left"));
  if (!closeBtn.childElementCount) closeBtn.append(icon("close"));

  return { openAlbums, closeAlbums };
}
