// Pasted and dropped files wait for Send in a dialog.
import { assertEquals } from "@std/assert";
import { createModel } from "./public/js/model.js";
import { createUploadController } from "./public/js/controller-upload.js";

interface Item {
  file: File;
}

function setup() {
  const model = createModel();
  Object.assign(model, {
    account: "me",
    active: "c1",
    connected: true,
    chats: [{ mid: "c1", name: "Family" }, { mid: "c2", name: "Work" }],
  });
  const sent: string[] = [];
  const dialog = {
    open: false,
    name: "",
    items: [] as Item[],
    reading: false,
  };
  const dropped: string[] = [];
  let composerFocused = 0;
  const controller = createUploadController({
    model,
    t: (key: string) => key,
    toast() {},
    displayError() {},
    showUploadStatus() {},
    hideUploadStatus() {},
    showDropOverlay() {},
    sendOriginalPhotos: () => false,
    renderMessages() {},
    updateUploadProgress() {},
    dropReply: (chat: string, id: string) => dropped.push(`${chat}:${id}`),
    focusComposer: () => composerFocused++,
    showSendFiles(name: string, items: Item[], reading: boolean) {
      Object.assign(dialog, { name, items: [...items], reading });
      if (items.length) dialog.open = true;
    },
    hideSendFiles() {
      const open = dialog.open;
      dialog.open = false;
      dialog.items = [];
      return open;
    },
    optimistic: (
      chat: string,
      _cmd: string,
      _payload: unknown,
      details: { uploadId: string; fileName: string },
    ) => ({ chat, requestId: details.uploadId, fileName: details.fileName }),
    sendOptimistic: (chat: string, message: { fileName: string }) =>
      sent.push(`${chat}:${message.fileName}`),
  });
  const shown = () => dialog.items.map((item) => item.file.name);
  return {
    model,
    controller,
    sent,
    dropped,
    dialog,
    shown,
    focused: () => composerFocused,
  };
}

/** Counts uploads; each one succeeds. */
async function withUploads(run: (count: () => number) => Promise<void>) {
  let uploads = 0;
  class FakeXHR {
    status = 200;
    responseText = '{"path":"/up/1"}';
    upload = new EventTarget();
    load = () => {};
    open() {}
    abort() {}
    addEventListener(type: string, fn: () => void) {
      if (type === "load") this.load = fn;
    }
    send() {
      uploads++;
      queueMicrotask(() => this.load());
    }
  }
  const original = Object.getOwnPropertyDescriptor(
    globalThis,
    "XMLHttpRequest",
  );
  Object.defineProperty(globalThis, "XMLHttpRequest", {
    configurable: true,
    value: FakeXHR,
  });
  try {
    await run(() => uploads);
  } finally {
    if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
    else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
  }
}

const text = (name: string) => new File(["hello"], name);

/** A file whose contents arrive only when the test says so. */
function slowFile(name: string) {
  const gate = Promise.withResolvers<void>();
  const file = text(name);
  const read = file.arrayBuffer.bind(file);
  file.arrayBuffer = async () => {
    await gate.promise;
    return await read();
  };
  return { file, arrive: gate.resolve };
}

Deno.test("a dropped file goes out only after Send, to the chat it was dropped on", async () => {
  await withUploads(async (uploads) => {
    const { controller, dialog, shown, sent, focused } = setup();
    await controller.stageFiles([text("a.txt")]);
    await controller.stageFiles([text("b.txt")]);
    assertEquals([dialog.open, dialog.name], [true, "Family"]);
    assertEquals(shown(), ["a.txt", "b.txt"]);
    assertEquals(uploads(), 0);
    await controller.sendStagedFiles();
    assertEquals(sent, ["c1:a.txt", "c1:b.txt"]);
    assertEquals([dialog.open, focused()], [false, 1]);
    // A second press has nothing left to send.
    await controller.sendStagedFiles();
    assertEquals(uploads(), 2);
  });
});

Deno.test("a reply being written ends when the files go out, not when they are cancelled", async () => {
  await withUploads(async () => {
    const { model, controller, dropped } = setup();
    Object.assign(model, { reply: { id: "7" } });
    await controller.stageFiles([text("a.txt")]);
    controller.cancelStagedFiles();
    assertEquals(dropped, []);
    await controller.stageFiles([text("a.txt"), text("b.txt")]);
    await controller.sendStagedFiles();
    assertEquals(dropped, ["c1:7"]);
  });
});

Deno.test("cancelled and removed files are never uploaded", async () => {
  await withUploads(async (uploads) => {
    const { controller, dialog, shown, sent, focused } = setup();
    await controller.stageFiles([text("cancelled.txt")]);
    controller.cancelStagedFiles();
    assertEquals([dialog.open, focused()], [false, 1]);
    await controller.sendStagedFiles();
    assertEquals(uploads(), 0);

    await controller.stageFiles([text("a.txt"), text("b.txt")]);
    controller.removeStagedFile(dialog.items[0]);
    assertEquals(shown(), ["b.txt"]);
    await controller.sendStagedFiles();
    assertEquals(sent, ["c1:b.txt"]);

    await controller.stageFiles([text("last.txt")]);
    controller.removeStagedFile(dialog.items[0]);
    assertEquals(dialog.open, false);
    assertEquals(uploads(), 1);
  });
});

Deno.test("another chat or account gets none of the waiting files", async () => {
  await withUploads(async (uploads) => {
    const { model, controller, dialog, sent } = setup();
    for (const change of [{ active: "c2" }, { account: "other" }]) {
      Object.assign(model, { active: "c1", account: "me" });
      // Even if the page did not close the dialog, Send refuses.
      await controller.stageFiles([text("a.txt")]);
      Object.assign(model, change);
      await controller.sendStagedFiles();
      // The chat changes while the file is still being read.
      Object.assign(model, { active: "c1", account: "me" });
      const { file, arrive } = slowFile("late.txt");
      const staging = controller.stageFiles([file]);
      controller.discardStagedFiles();
      Object.assign(model, change);
      arrive();
      await staging;
      assertEquals(dialog.open, false);
    }
    assertEquals([uploads(), sent], [0, []]);
  });
});

Deno.test("Send waits for files that are not on screen yet, in the order they came", async () => {
  await withUploads(async (uploads) => {
    const { controller, dialog, shown, sent } = setup();
    await controller.stageFiles([text("a.txt")]);
    const slow = slowFile("b.txt");
    const second = controller.stageFiles([slow.file]);
    const third = controller.stageFiles([text("c.txt")]);
    assertEquals(dialog.reading, true);
    await controller.sendStagedFiles();
    assertEquals([dialog.open, uploads()], [true, 0]);
    slow.arrive();
    await Promise.all([second, third]);
    assertEquals([dialog.reading, shown()], [
      false,
      ["a.txt", "b.txt", "c.txt"],
    ]);
    await controller.sendStagedFiles();
    assertEquals(sent, ["c1:a.txt", "c1:b.txt", "c1:c.txt"]);
  });
});
