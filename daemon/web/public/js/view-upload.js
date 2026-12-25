// File picker, clipboard and drop DOM. Sends user actions to upload controller.
import { $, makeBackButton } from "./dom.js";
export function createUploadView(ctx) {
  const model = ctx.model, t = ctx.t;
  const attach = $("attach");
  const attachMenu = $("attach-menu");
  const closeOnBack = makeBackButton(() => setAttachMenuOpen(false));
  const narrowScreen = typeof globalThis.matchMedia === "function"
    ? globalThis.matchMedia("(max-width: 700px)")
    : null;
  function setAttachMenuOpen(open, { focusAttach = false } = {}) {
    if (!attachMenu) return;
    const narrow = Boolean(narrowScreen?.matches);
    const next = Boolean(open && narrow);
    if (next) {
      ctx.closeStickerPicker?.();
      ctx.setMentionOpen?.(false);
    }
    attachMenu.hidden = !next;
    closeOnBack(next);
    if (narrow) {
      attach?.setAttribute("aria-controls", "attach-menu");
      attach?.setAttribute("aria-expanded", String(next));
    } else {
      attach?.removeAttribute("aria-controls");
      attach?.removeAttribute("aria-expanded");
    }
    if (!next && focusAttach) attach?.focus();
  }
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
  attach.addEventListener("click", () => {
    if (attachMenu && narrowScreen?.matches) {
      setAttachMenuOpen(attachMenu.hidden);
      return;
    }
    ctx.selectFiles();
  });
  $("attach-menu-photo")?.addEventListener("click", () => {
    setAttachMenuOpen(false);
    ctx.selectPhotos();
  });
  $("attach-menu-file")?.addEventListener("click", () => {
    setAttachMenuOpen(false);
    ctx.selectFiles();
  });
  document.addEventListener("click", (event) => {
    if (!attachMenu || attachMenu.hidden) return;
    const target = event.target;
    if (
      target instanceof Node &&
      !attachMenu.contains(target) && !attach.contains(target)
    ) setAttachMenuOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (
      !attachMenu || attachMenu.hidden || event.key !== "Escape" ||
      event.isComposing
    ) return;
    event.preventDefault();
    event.stopPropagation();
    setAttachMenuOpen(false, { focusAttach: true });
  }, true);
  const syncNarrowMenu = () => {
    setAttachMenuOpen(Boolean(narrowScreen?.matches && !attachMenu?.hidden));
  };
  narrowScreen?.addEventListener?.("change", syncNarrowMenu);
  syncNarrowMenu();
  $("attach-photo").addEventListener("click", () => ctx.selectPhotos());
  for (const id of ["file-input", "photo-input"]) {
    $(id).addEventListener("change", (event) => {
      const files = [...event.target.files];
      ctx.filesChosen(files);
    });
    $(id).addEventListener("cancel", () => ctx.cancelFileChoice());
  }
  function pasteImages(event) {
    const clipboard = event.clipboardData;
    // Office apps add a picture of the copied cells or text. Paste the words.
    // A copied image file may carry its name as text, but no HTML.
    if (
      clipboard?.types.includes("text/html") &&
      clipboard.getData("text/plain").trim()
    ) return;
    const images = [...(clipboard?.items || [])].filter((item) =>
      item.kind === "file" && item.type.startsWith("image/")
    ).map((item) => item.getAsFile()).filter(Boolean);
    if (images.length) {
      event.preventDefault();
      void ctx.stageFiles(images);
    }
  }
  $("message-input").addEventListener("paste", pasteImages);
  // The send dialog covers the page and takes more files. It has no text
  // field, so a paste may go to the page itself.
  const sendDialog = $("send-files");
  document.addEventListener("paste", (event) => {
    if (sendDialog.open && !event.defaultPrevented) pasteImages(event);
  });
  sendDialog.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  });
  sendDialog.addEventListener("drop", (event) => {
    event.preventDefault();
    ctx.dropFiles([...(event.dataTransfer?.files || [])]);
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
  // A file released outside the conversation would replace the page.
  for (const type of ["dragover", "drop"]) {
    document.addEventListener(type, (event) => {
      if (
        event.defaultPrevented || !event.dataTransfer?.types.includes("Files")
      ) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "none";
    });
  }
  function closeAttachMenu() {
    setAttachMenuOpen(false);
  }
  return {
    openFilePicker,
    openPhotoPicker,
    showUploadStatus,
    hideUploadStatus,
    showDropOverlay,
    closeAttachMenu,
  };
}
