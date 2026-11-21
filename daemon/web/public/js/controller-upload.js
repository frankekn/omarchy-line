// Browser file upload and retry state. Uses the shared model and injected view
// actions.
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

export function createUploadController(ctx) {
  const model = ctx.model, t = ctx.t;
  function uploadFile(file, progress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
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
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new Error(`${t("uploadFailed")} (${xhr.status})`));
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
      xhr.addEventListener("error", () => reject(new Error(t("uploadFailed"))));
      xhr.addEventListener("abort", () => reject(new Error(t("uploadFailed"))));
      xhr.send(file);
    });
  }
  async function prepareFiles(files) {
    const prepared = [];
    let snapshotBytes = 0;
    const keepOriginal = ctx.sendOriginalPhotos();
    for (const file of files) {
      try {
        const head = new Uint8Array(
          await file.slice(0, COMPRESS_HEAD_BYTES).arrayBuffer(),
        );
        const kind = mediaKind(file.name, head);
        let candidate = file;
        if (!keepOriginal && shouldCompressPhoto(kind, file.size, head)) {
          candidate = await compressPhoto(file, head);
        }
        const refusal = sizeRefusal(kind, candidate.size);
        if (refusal) {
          ctx.toast(`${file.name}: ${t(refusal)}`);
          continue;
        }
        let ready = candidate;
        if (
          candidate === file &&
          candidate.size <= SNAPSHOT_MAX_FILE_BYTES &&
          snapshotBytes + candidate.size <= SNAPSHOT_MAX_TOTAL_BYTES
        ) {
          const bytes = await candidate.arrayBuffer();
          ready = new File([bytes], candidate.name || "image.png", {
            type: candidate.type,
            lastModified: candidate.lastModified,
          });
          snapshotBytes += bytes.byteLength;
        }
        prepared.push({ file: ready, kind });
      } catch (error) {
        ctx.displayError(error);
      }
    }
    return prepared;
  }
  async function ensureConnected(account) {
    if (!model.connected && !await ctx.waitConnected()) return false;
    return model.connected && model.account === account;
  }
  async function sendFiles(files, retry = null) {
    const chat = retry?.chat || model.active, account = model.account;
    if (!chat) {
      ctx.toast(t("offlineAction"));
      return;
    }
    const prepared = await prepareFiles(files);
    if (!prepared.length) return;
    if (!await ensureConnected(account)) {
      ctx.toast(t("offlineAction"));
      return;
    }
    let nextIndex = 0;
    let sendGate = Promise.resolve();
    const uploadOne = async (index) => {
      const { file, kind } = prepared[index];
      const previousGate = sendGate;
      let releaseGate;
      sendGate = new Promise((resolve) => releaseGate = resolve);
      try {
        model.uploadCount++;
        ctx.showUploadStatus(file.name);
        try {
          const path = await uploadFile(
            file,
            (percent) => ctx.showUploadStatus(file.name, percent),
          );
          await previousGate;
          if (!await ensureConnected(account)) {
            throw new Error(t("offlineAction"));
          }
          const type = kind === "image" || kind === "gif"
            ? "IMAGE"
            : kind === "video"
            ? "VIDEO"
            : "FILE";
          if (retry) {
            ctx.forgetPending(chat, retry.requestId);
            if (model.active === chat) {
              model.messages = model.messages.filter((m) =>
                !(m.pending && m.requestId === retry.requestId)
              );
            }
          }
          const message = ctx.optimistic(chat, "sendFile", { path }, {
            contentType: type,
            text: file.name,
            fileName: file.name,
            fileSize: file.size,
          });
          model.files.set(message.requestId, file);
          ctx.sendOptimistic(chat, message);
        } finally {
          model.uploadCount--;
          if (!model.uploadCount) ctx.hideUploadStatus();
        }
      } catch (error) {
        await previousGate;
        ctx.displayError(error);
      } finally {
        releaseGate();
      }
    };
    const workers = Math.min(UPLOAD_CONCURRENCY, prepared.length);
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (nextIndex < prepared.length) {
          const index = nextIndex++;
          await uploadOne(index);
        }
      }),
    );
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
    if (files.length) sendFiles(files);
  }
  return {
    sendFiles,
    selectFiles,
    selectPhotos,
    filesChosen,
    cancelFileChoice,
    dragEnter,
    dragLeave,
    dropFiles,
  };
}
