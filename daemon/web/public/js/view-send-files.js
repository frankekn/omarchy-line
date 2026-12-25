// The dialog that confirms pasted and dropped files, as in LINE for desktop.
// The upload controller owns the files; this draws them and reports presses.
import { $, el, icon, safeImage, sizeText } from "./dom.js";

export function createSendFilesView(ctx) {
  const t = ctx.t;
  const dialog = $("send-files"), list = $("send-files-list");
  const send = $("send-files-send");
  /** Each file on screen, with the object URL of its picture. */
  const rows = new Map();

  function fileRow(item) {
    const { file, kind } = item;
    const node = el("li", "send-file"), row = { node, url: "" };
    const remove = el("button", "icon-button send-file-remove");
    remove.type = "button";
    remove.title = t("removeFile").replace("{name}", () => file.name);
    remove.setAttribute("aria-label", remove.title);
    remove.append(icon("close"));
    remove.addEventListener("click", () => ctx.removeStagedFile(item));
    function showDetails() {
      const mark = el("span", "file-icon"), info = el("span", "file-details");
      mark.append(icon(kind === "video" ? "play" : "file"));
      info.append(
        el("strong", "", file.name),
        el("small", "", sizeText(file.size)),
      );
      node.classList.remove("picture");
      node.replaceChildren(mark, info, remove);
    }
    if (kind === "image" || kind === "gif") {
      row.url = URL.createObjectURL(file);
      const image = safeImage(row.url, "", file.name);
      // Not every browser can draw a HEIC photo.
      image.addEventListener("error", showDetails, { once: true });
      node.classList.add("picture");
      node.append(image, remove);
    } else showDetails();
    return row;
  }
  function dropRow(item) {
    const row = rows.get(item);
    rows.delete(item);
    row.node.remove();
    if (row.url) URL.revokeObjectURL(row.url);
  }
  /** `reading` says that more files are on their way into the list. */
  function showSendFiles(name, items, reading) {
    for (const item of [...rows.keys()]) {
      if (!items.includes(item)) dropRow(item);
    }
    for (const item of items) {
      if (rows.has(item)) continue;
      const row = fileRow(item);
      rows.set(item, row);
      list.append(row.node);
    }
    $("send-files-title").textContent = t("sendFilesTo")
      .replace("{name}", () => name);
    // A disabled button would lose the focus.
    send.setAttribute("aria-disabled", String(reading));
    if (!dialog.open) {
      if (!items.length) return;
      dialog.showModal();
    }
    send.focus({ preventScroll: true });
  }
  /** Returns whether the dialog was open. */
  function hideSendFiles() {
    for (const item of [...rows.keys()]) dropRow(item);
    if (!dialog.open) return false;
    dialog.close();
    return true;
  }

  $("send-files-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void ctx.sendStagedFiles();
  });
  $("send-files-cancel").addEventListener(
    "click",
    () => ctx.cancelStagedFiles(),
  );
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) ctx.cancelStagedFiles();
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    // A key held down since before the dialog opened confirms nothing.
    if (event.repeat) event.preventDefault();
    else if (!event.target.closest("button")) {
      // A press beside the buttons took the focus from Send.
      event.preventDefault();
      void ctx.sendStagedFiles();
    }
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    ctx.cancelStagedFiles();
  });
  // A browser may close a dialog without asking, as on a second Back press.
  dialog.addEventListener("close", () => {
    if (rows.size && !dialog.open) ctx.cancelStagedFiles();
  });
  // Keep Escape in the open dialog from closing background popups/views.
  globalThis.addEventListener("keydown", (event) => {
    if (!dialog.open || event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    ctx.cancelStagedFiles();
  }, true);

  return { showSendFiles, hideSendFiles };
}
