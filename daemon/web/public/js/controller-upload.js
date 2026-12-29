// Browser file upload and retry state. Uses the shared model and injected view
// actions.
import { uuid } from "./ids.js";
import { mergeMessage } from "./protocol.js";
import { mediaKind, sizeRefusal } from "./media-kind.js";
import {
  COMPRESS_HEAD_BYTES,
  compressPhoto,
  shouldCompressPhoto,
} from "./image-compress.js";
import { profileApiBase } from "./dom.js";

// Eagerly snapshot files up to the image size cap (within a per-batch budget)
// so mobile browsers cannot invalidate later picked File handles while earlier
// uploads or a WebSocket reconnect are still in flight.
const SNAPSHOT_MAX_FILE_BYTES = 20 * 1024 * 1024;
const SNAPSHOT_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
// Match the daemon's SEND_FILE_MAX_READS=2 and stay under server's UPLOAD_MAX_ACTIVE=4.
const UPLOAD_CONCURRENCY = 2;
// Other tabs and devices share the server's limit, which answers 503.
const UPLOAD_BUSY_DELAYS_MS = [1000, 2000, 4000];
const LOCAL_PREVIEW_MAX = 50;
// The server sweeps unsent uploads after 24 hours.
const UNSENT_MAX_AGE_MS = 23 * 3600 * 1000;

export function createUploadController(ctx) {
  const model = ctx.model, t = ctx.t;
  function revokeBlobUrl(url) {
    if (!url) return;
    try {
      URL.revokeObjectURL(url);
    } catch { /* ignore */ }
  }
  function setLocalPreview(key, url) {
    if (!url) return;
    const prev = model.localPreviews.get(key);
    if (prev && prev !== url) revokeBlobUrl(prev);
    model.localPreviews.delete(key);
    model.localPreviews.set(key, url);
    while (model.localPreviews.size > LOCAL_PREVIEW_MAX) {
      const oldestKey = model.localPreviews.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestUrl = model.localPreviews.get(oldestKey);
      model.localPreviews.delete(oldestKey);
      revokeBlobUrl(oldestUrl);
    }
  }
  function clearLocalPreview(key) {
    const url = model.localPreviews.get(key);
    model.localPreviews.delete(key);
    revokeBlobUrl(url);
  }
  function removeUploadingBubble(requestId, chat) {
    model.uploads.delete(requestId);
    model.uploadProgress.delete(requestId);
    clearLocalPreview(requestId);
    if (model.active === chat) {
      model.messages = model.messages.filter((m) =>
        !(m.pending && m.requestId === requestId)
      );
    }
  }
  /**
   * Keeps a file that could not be uploaded as a failed row with Retry. A
   * failed retry leaves the row it was replacing.
   */
  function keepFailedUpload(item, chat, original, retry) {
    if (retry) {
      removeUploadingBubble(item.requestId, chat);
      model.files.set(retry.requestId, item.file);
      if (model.active === chat) ctx.renderMessages("preserve");
      return;
    }
    model.uploads.delete(item.requestId);
    model.uploadProgress.delete(item.requestId);
    model.files.set(item.requestId, item.file);
    ctx.persistOptimistic(
      chat,
      ctx.optimistic(chat, "sendFile", {
        path: "",
        ...(original ? { original: true } : {}),
      }, {
        uploadId: item.requestId,
        time: item.time,
        contentType: messageTypeFor(item.kind),
        text: item.file.name,
        fileName: item.file.name,
        fileSize: item.file.size,
        status: "failed",
      }),
      "preserve",
    );
  }
  // Overlapping sendFiles() calls share these slots. A slot covers only the
  // transfer, never the wait for an earlier file, so batches cannot deadlock.
  let freeSlots = UPLOAD_CONCURRENCY;
  const slotWaiters = [];
  async function withUploadSlot(run) {
    if (freeSlots > 0) freeSlots--;
    else await new Promise((resolve) => slotWaiters.push(resolve));
    try {
      return await run();
    } finally {
      const next = slotWaiters.shift();
      if (next) next();
      else freeSlots++;
    }
  }
  async function uploadWhenFree(file, progress, signal) {
    for (let attempt = 0;; attempt++) {
      try {
        return await uploadFile(file, progress, signal);
      } catch (error) {
        const delay = UPLOAD_BUSY_DELAYS_MS[attempt];
        if (error?.status !== 503 || delay === undefined) throw error;
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, delay);
          signal.addEventListener("abort", done, { once: true });
        });
      }
    }
  }
  // Uploads the server holds that no sendFile has named yet, by the exact
  // File that was uploaded. Retry sends these without another transfer.
  // `held` marks one that a running sendFiles() call is using.
  const unsent = new Map();
  const discarding = new Set();
  function discardUpload(file) {
    const { path } = unsent.get(file);
    unsent.delete(file);
    const request = fetch(
      `${profileApiBase()}/api/upload?path=${encodeURIComponent(path)}`,
      { method: "DELETE", keepalive: true, credentials: "same-origin" },
    ).catch(() => {/* the server's sweep takes it */}).finally(() =>
      discarding.delete(request)
    );
    discarding.add(request);
  }
  /** Frees server space for files that no failed row can retry any more. */
  function pruneUploads() {
    if (!unsent.size) return;
    const kept = new Set(model.files.values());
    for (const [file, entry] of [...unsent]) {
      if (entry.held) continue;
      if (!kept.has(file) || Date.now() - entry.at > UNSENT_MAX_AGE_MS) {
        discardUpload(file);
      }
    }
  }
  function releaseUpload(item) {
    const entry = unsent.get(item.file);
    if (entry) entry.held = false;
    pruneUploads();
  }
  globalThis.addEventListener?.("pagehide", (event) => {
    // A page kept for Back can still retry. Otherwise its files are lost.
    if (event.persisted) return;
    for (const file of [...unsent.keys()]) discardUpload(file);
  });
  let preparing = 0;
  /** Files that only this page holds, so a reload would lose them. */
  function hasUnsentFiles() {
    return preparing > 0 || staged !== null || model.uploads.size > 0 ||
      model.files.size > 0;
  }
  const activeUploads = new Map();
  function abortUploads({ chat = "" } = {}) {
    let changed = false;
    for (const [id, entry] of [...activeUploads.entries()]) {
      if (chat && entry.chat !== chat) continue;
      activeUploads.delete(id);
      entry.controller.abort();
      removeUploadingBubble(id, entry.chat);
      changed = true;
    }
    if (changed && (!chat || model.active === chat)) {
      ctx.renderMessages("preserve");
    }
    pruneUploads();
  }
  function messageTypeFor(kind) {
    return kind === "image" || kind === "gif"
      ? "IMAGE"
      : kind === "video"
      ? "VIDEO"
      : "FILE";
  }
  function uploadFile(file, progress, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(Object.assign(new Error(t("uploadFailed")), { aborted: true }));
        return;
      }
      const xhr = new XMLHttpRequest();
      const onAbort = () => xhr.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      xhr.open(
        "POST",
        `${profileApiBase()}/api/upload?name=${
          encodeURIComponent(file.name || "image.png")
        }`,
      );
      xhr.upload.addEventListener("progress", (event) => {
        if (event.lengthComputable) {
          progress(Math.floor(event.loaded / event.total * 100));
        }
      });
      xhr.addEventListener("load", () => {
        cleanup();
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(
            Object.assign(new Error(`${t("uploadFailed")} (${xhr.status})`), {
              status: xhr.status,
            }),
          );
          return;
        }
        try {
          const data = JSON.parse(xhr.responseText);
          if (!data.path) throw new Error();
          resolve(String(data.path));
        } catch {
          reject(new Error(t("uploadFailed")));
        }
      });
      xhr.addEventListener("error", () => {
        cleanup();
        reject(new Error(t("uploadFailed")));
      });
      xhr.addEventListener("abort", () => {
        cleanup();
        reject(Object.assign(new Error(t("uploadFailed")), { aborted: true }));
      });
      xhr.send(file);
    });
  }
  /** `budget.bytes` counts the copies one batch holds in memory. */
  async function readFiles(files, keepOriginal, budget = { bytes: 0 }) {
    const items = [];
    for (const file of files) {
      try {
        // Already uploaded: do not read it, its picker handle may be gone.
        const uploaded = unsent.get(file);
        if (uploaded) {
          uploaded.held = true;
          const { head, kind } = uploaded;
          items.push({ file, head, kind, compressible: false });
          continue;
        }
        const head = new Uint8Array(
          await file.slice(0, COMPRESS_HEAD_BYTES).arrayBuffer(),
        );
        const kind = mediaKind(file.name, head);
        let compressible = !keepOriginal &&
          shouldCompressPhoto(kind, file.size, head);
        if (!compressible) {
          const refusal = sizeRefusal(kind, file.size);
          if (refusal) {
            ctx.logWarn?.("upload", "file refused before snapshot", {
              kind,
              sizeBytes: file.size,
              reason: refusal,
            });
            ctx.toast(`${file.name}: ${t(refusal)}`);
            continue;
          }
        }
        let snapshot = file;
        if (
          file.size <= SNAPSHOT_MAX_FILE_BYTES &&
          budget.bytes + file.size <= SNAPSHOT_MAX_TOTAL_BYTES
        ) {
          budget.bytes += file.size;
          const bytes = await file.arrayBuffer();
          snapshot = new File([bytes], file.name || "image.png", {
            type: file.type,
            lastModified: file.lastModified,
          });
        } else if (compressible) {
          // Compress large photos (20-50 MB) or photos past the raw snapshot
          // budget up front so mobile picker handles cannot be revoked while
          // earlier uploads run.
          snapshot = await compressPhoto(file, head);
          const refusal = sizeRefusal(kind, snapshot.size);
          if (refusal) {
            ctx.toast(`${file.name}: ${t(refusal)}`);
            continue;
          }
          compressible = false;
        }
        items.push({ file: snapshot, head, kind, compressible });
      } catch (error) {
        ctx.logError?.("upload", "snapshot failed", {
          errorClass: error instanceof Error ? error.name : "Error",
        });
        ctx.displayError(error);
      }
    }
    return items;
  }
  async function ensureConnected(account) {
    const ready = () =>
      ctx.isTransportReady ? ctx.isTransportReady() : model.connected;
    if (!ready() && !await ctx.waitConnected()) return false;
    return ready() && model.account === account;
  }
  /**
   * @param {File[] | FileList} files
   * @param {{ chat?: string, requestId?: string, original?: boolean } | null} [retry]
   */
  async function sendFiles(files, retry = null) {
    const chat = retry?.chat || model.active, account = model.account;
    const replyId = retry ? "" : String(model.reply?.id || "");
    if (retry?.account && retry.account !== account) return;
    if (!chat) {
      ctx.toast(t("offlineAction"));
      return;
    }
    pruneUploads();
    // A retry keeps the choice made for the first attempt.
    const original = retry?.original ?? ctx.sendOriginalPhotos();
    let items;
    preparing++;
    try {
      items = await readFiles(files, original);
    } finally {
      preparing--;
    }
    await sendItems(items, { chat, account, original, retry, replyId });
  }
  /**
   * A file cannot carry a quote. The reply being written (`replyId`) ends with
   * the first one that goes out, so that it does not attach to a later text.
   */
  async function sendItems(
    items,
    { chat, account, original, retry = null, replyId = "" },
  ) {
    if (!items.length) return;
    if (model.account !== account) {
      for (const item of items) releaseUpload(item);
      return;
    }
    const baseTime = Date.now();
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      item.requestId = uuid();
      item.time = baseTime + i;
      if (
        (item.kind === "image" || item.kind === "gif") &&
        typeof URL?.createObjectURL === "function"
      ) setLocalPreview(item.requestId, URL.createObjectURL(item.file));
      const type = messageTypeFor(item.kind);
      const uploading = {
        id: `pending-${item.requestId}`,
        chat,
        from: account,
        fromName: model.state?.me?.displayName || "",
        text: item.file.name || "",
        time: item.time,
        contentType: type,
        pending: true,
        status: "uploading",
        requestId: item.requestId,
        fileName: item.file.name,
        fileSize: item.file.size,
        ...(retry && i === 0 ? { replacesRequestId: retry.requestId } : {}),
      };
      model.uploads.set(item.requestId, uploading);
      model.uploadProgress.set(item.requestId, 0);
      if (model.account === account && model.active === chat) {
        model.messages = mergeMessage(model.messages, uploading, account);
      }
    }
    if (model.account === account && model.active === chat) {
      ctx.cancelJump?.();
      ctx.renderMessages("bottom");
    }
    if (!await ensureConnected(account)) {
      for (let i = 0; i < items.length; i++) {
        if (model.account !== account) {
          removeUploadingBubble(items[i].requestId, chat);
        } else {
          keepFailedUpload(items[i], chat, original, i === 0 ? retry : null);
        }
        releaseUpload(items[i]);
      }
      ctx.toast(t("offlineAction"));
      return;
    }
    let nextIndex = 0;
    let sendGate = Promise.resolve();
    const uploadOne = async (index) => {
      const item = items[index];
      const previousGate = sendGate;
      let releaseGate;
      sendGate = new Promise((resolve) => releaseGate = resolve);
      try {
        let ready = item.file;
        if (item.compressible) {
          ready = await compressPhoto(item.file, item.head);
        }
        if (model.account !== account) {
          removeUploadingBubble(item.requestId, chat);
          return;
        }
        const refusal = sizeRefusal(item.kind, ready.size);
        if (refusal) {
          removeUploadingBubble(item.requestId, chat);
          await previousGate;
          if (model.account === account && model.active === chat) {
            ctx.renderMessages("preserve");
          }
          ctx.toast(`${item.file.name}: ${t(refusal)}`);
          return;
        }
        model.uploadCount++;
        ctx.showUploadStatus(ready.name);
        ctx.logDebug?.("upload", "staging upload started", {
          kind: item.kind,
          sizeBytes: ready.size,
          compressed: item.compressible,
          ...(ready.type ? { mime: ready.type } : {}),
        });
        const controller = new AbortController();
        activeUploads.set(item.requestId, { chat, account, controller });
        try {
          let path = unsent.get(ready)?.path;
          if (!path) {
            let at = 0;
            path = await withUploadSlot(async () => {
              // Let freed space count before asking for more.
              await Promise.all(discarding);
              at = Date.now();
              return await uploadWhenFree(ready, (percent) => {
                if (controller.signal.aborted || model.account !== account) {
                  return;
                }
                model.uploadProgress.set(item.requestId, percent);
                if (model.active === chat) {
                  ctx.updateUploadProgress(item.requestId, percent);
                }
                ctx.showUploadStatus(ready.name, percent);
              }, controller.signal);
            });
            // A failed row must keep the bytes that `path` holds.
            item.file = ready;
            unsent.set(ready, {
              path,
              at,
              head: item.head,
              kind: item.kind,
              held: true,
            });
          }
          await previousGate;
          if (controller.signal.aborted || model.account !== account) {
            removeUploadingBubble(item.requestId, chat);
            return;
          }
          if (!await ensureConnected(account)) {
            throw new Error(t("offlineAction"));
          }
          if (controller.signal.aborted || model.account !== account) {
            removeUploadingBubble(item.requestId, chat);
            return;
          }
          const type = messageTypeFor(item.kind);
          model.uploads.delete(item.requestId);
          model.uploadProgress.delete(item.requestId);
          if (retry && index === 0) {
            ctx.forgetPending(chat, retry.requestId);
            clearLocalPreview(retry.requestId);
            if (model.active === chat) {
              model.messages = model.messages.filter((m) =>
                !(m.pending && m.requestId === retry.requestId)
              );
            }
          }
          const message = ctx.optimistic(chat, "sendFile", {
            path,
            ...(original ? { original: true } : {}),
          }, {
            uploadId: item.requestId,
            time: item.time,
            contentType: type,
            text: ready.name,
            fileName: ready.name,
            fileSize: ready.size,
          });
          ctx.logInfo?.("upload", "staging upload complete", {
            kind: item.kind,
            sizeBytes: ready.size,
          });
          model.files.set(message.requestId, ready);
          // From here the send owns the upload. If its outcome is unknown,
          // the path cannot be used again.
          unsent.delete(ready);
          ctx.sendOptimistic(chat, message);
          if (replyId) {
            ctx.dropReply(chat, replyId);
            replyId = "";
          }
        } finally {
          activeUploads.delete(item.requestId);
          model.uploadCount--;
          if (!model.uploadCount) ctx.hideUploadStatus();
        }
      } catch (error) {
        await previousGate;
        if (error?.aborted || model.account !== account) {
          removeUploadingBubble(item.requestId, chat);
          return;
        }
        ctx.logError?.("upload", "upload failed", {
          kind: item.kind,
          sizeBytes: item.file.size,
          ...(typeof error?.status === "number"
            ? { status: error.status }
            : {}),
          errorClass: error instanceof Error ? error.name : "Error",
        });
        keepFailedUpload(item, chat, original, index === 0 ? retry : null);
        ctx.displayError(error);
      } finally {
        releaseUpload(item);
        releaseGate();
      }
    };
    const workers = Math.min(UPLOAD_CONCURRENCY, items.length);
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (nextIndex < items.length) {
          const index = nextIndex++;
          await uploadOne(index);
        }
      }),
    );
  }
  // Pasted and dropped files wait here until Send in the dialog. They belong
  // to the chat and account that were open when the first one arrived.
  let staged = null;
  async function stageFiles(files) {
    const chat = model.active, account = model.account;
    if (!chat) {
      ctx.toast(t("offlineAction"));
      return;
    }
    const batch = staged ??= {
      chat,
      account,
      original: ctx.sendOriginalPhotos(),
      budget: { bytes: 0 },
      items: [],
      reading: 0,
      tail: Promise.resolve(),
    };
    batch.reading++;
    if (batch.items.length) showStaged();
    // Read at once, while the browser still allows it. A later drop that is
    // read sooner still goes behind the earlier one.
    const read = readFiles(files, batch.original, batch.budget);
    const turn = batch.tail.then(() => read);
    batch.tail = turn;
    const items = await turn;
    batch.reading--;
    if (staged !== batch) return;
    batch.items.push(...items);
    showStaged();
  }
  function showStaged() {
    const { chat, items, reading } = staged;
    if (!items.length && !reading) {
      cancelStagedFiles();
      return;
    }
    const row = model.chats.find((item) => String(item.mid) === chat) ??
      (model.newChat?.mid === chat ? model.newChat : null);
    ctx.showSendFiles(String(row?.name || ""), items, reading > 0);
  }
  function removeStagedFile(item) {
    if (!staged) return;
    staged.items = staged.items.filter((other) => other !== item);
    showStaged();
  }
  /** The chat or the account is changing: nothing goes out. */
  function discardStagedFiles() {
    staged = null;
    return ctx.hideSendFiles();
  }
  function cancelStagedFiles() {
    if (discardStagedFiles()) ctx.focusComposer();
  }
  async function sendStagedFiles() {
    const batch = staged;
    // Files still being read are not on screen yet, so they are not confirmed.
    if (!batch || batch.reading) return;
    cancelStagedFiles();
    if (model.active !== batch.chat) return;
    const { chat, account, original } = batch;
    const replyId = String(model.reply?.id || "");
    await sendItems(batch.items, { chat, account, original, replyId });
  }
  function selectFiles() {
    model.retryFile = null;
    ctx.openFilePicker();
  }
  function selectPhotos() {
    model.retryFile = null;
    ctx.openPhotoPicker();
  }
  function filesChosen(files) {
    const retry = model.retryFile;
    model.retryFile = null;
    if (retry?.account && retry.account !== model.account) return;
    if (files.length) sendFiles(retry ? files.slice(0, 1) : files, retry);
  }
  function cancelFileChoice() {
    model.retryFile = null;
  }
  function dragEnter() {
    model.dragDepth++;
    ctx.showDropOverlay(true);
  }
  function dragLeave() {
    model.dragDepth = Math.max(0, model.dragDepth - 1);
    if (!model.dragDepth) ctx.showDropOverlay(false);
  }
  function dropFiles(files) {
    model.dragDepth = 0;
    ctx.showDropOverlay(false);
    if (files.length) void stageFiles(files);
  }
  return {
    sendFiles,
    hasUnsentFiles,
    abortUploads,
    stageFiles,
    removeStagedFile,
    discardStagedFiles,
    cancelStagedFiles,
    sendStagedFiles,
    selectFiles,
    selectPhotos,
    filesChosen,
    cancelFileChoice,
    dragEnter,
    dragLeave,
    dropFiles,
  };
}
