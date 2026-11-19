// File picker, clipboard and drop DOM. Sends user actions to upload controller.
import { $ } from "./dom.js";
export function createUploadView(ctx) {
  const model = ctx.model, t = ctx.t;
  function openPicker(id) {
    const input = $(id);
    // Reset before opening instead of right after `change`: clearing `value`
    // synchronously on `change` can invalidate picked File handles on mobile
    // browsers before a multi-file upload finishes reading them.
    input.value = "";
    input.click();
  }
  function openFilePicker() {
    openPicker("file-input");
  }
  function openPhotoPicker() {
    openPicker("photo-input");
  }
  function showUploadStatus(name, percent) {
    $("upload-status").hidden = false;
    $("upload-status").textContent = `${t("uploading")} · ${name}${
      percent === undefined ? "" : ` ${percent}%`
    }`;
  }
  function hideUploadStatus() {
    $("upload-status").hidden = true;
  }
  function showDropOverlay(show) {
    $("drop-overlay").hidden = !show;
  }
  $("attach").addEventListener("click", () => ctx.selectFiles());
  $("attach-photo").addEventListener("click", () => ctx.selectPhotos());
  for (const id of ["file-input", "photo-input"]) {
    $(id).addEventListener("change", (event) => {
      const files = [...event.target.files];
      ctx.filesChosen(files);
    });
    $(id).addEventListener("cancel", () => ctx.cancelFileChoice());
  }
  $("message-input").addEventListener("paste", (event) => {
    const images = [...(event.clipboardData?.items || [])].filter((item) =>
      item.kind === "file" && item.type.startsWith("image/")
    ).map((item) => item.getAsFile()).filter(Boolean);
    if (images.length) {
      event.preventDefault();
      ctx.sendFiles(images);
    }
  });
  $("conversation").addEventListener("dragenter", (event) => {
    if (!event.dataTransfer?.types.includes("Files") || !model.active) return;
    event.preventDefault();
    ctx.dragEnter();
  });
  $("conversation").addEventListener("dragover", (event) => {
    if (event.dataTransfer?.types.includes("Files")) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    }
  });
  $("conversation").addEventListener("dragleave", (event) => {
    event.preventDefault();
    ctx.dragLeave();
  });
  $("conversation").addEventListener("drop", (event) => {
    event.preventDefault();
    ctx.dropFiles([...(event.dataTransfer?.files || [])]);
  });
  return {
    openFilePicker,
    openPhotoPicker,
    showUploadStatus,
    hideUploadStatus,
    showDropOverlay,
  };
}
