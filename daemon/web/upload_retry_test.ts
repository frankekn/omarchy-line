import { assertEquals } from "@std/assert";
import { createModel } from "./public/js/model.js";
import { createUploadController } from "./public/js/controller-upload.js";

interface Pending {
  chat: string;
  requestId: string;
  status?: string;
  fileName?: string;
}

interface UploadFixture {
  model: { connected: boolean; files: Map<unknown, unknown> };
  controller: { sendFiles(files: File[]): Promise<void> };
  failed: Pending[];
}

/** Answers each upload with the next status, once the test releases it. */
function fakeUploads(statuses: number[], hold = false) {
  const stats = { started: 0, active: 0, peak: 0 };
  const held: (() => void)[] = [];
  class FakeXHR {
    status = 0;
    responseText = "";
    upload = new EventTarget();
    listeners = new Map<string, () => void>();
    open() {}
    abort() {}
    addEventListener(type: string, fn: () => void) {
      this.listeners.set(type, fn);
    }
    send() {
      this.status = statuses[stats.started] ?? 200;
      stats.started++;
      stats.active++;
      stats.peak = Math.max(stats.peak, stats.active);
      this.responseText = JSON.stringify({ path: `/up/${stats.started}` });
      const finish = () => {
        stats.active--;
        this.listeners.get("load")?.();
      };
      if (hold) held.push(finish);
      else queueMicrotask(finish);
    }
  }
  return { stats, held, FakeXHR };
}

function setup() {
  const model = createModel();
  Object.assign(model, { account: "me", active: "c1", connected: true });
  const failed: Pending[] = [];
  const sent: Pending[] = [];
  const errors: string[] = [];
  const payloads: unknown[] = [];
  const dropped: string[][] = [];
  const controller = createUploadController({
    dropReply: (chat: string, id: string) => dropped.push([chat, id]),
    showSendFiles() {},
    hideSendFiles: () => true,
    focusComposer() {},
    model,
    t: (key: string) => key,
    toast() {},
    displayError: (error: Error) => errors.push(error.message),
    showUploadStatus() {},
    hideUploadStatus() {},
    forgetPending() {},
    sendOriginalPhotos: () => false,
    renderMessages() {},
    updateUploadProgress() {},
    waitConnected: () => Promise.resolve(false),
    optimistic: (
      chat: string,
      _cmd: string,
      payload: unknown,
      details: { uploadId: string; status?: string; fileName?: string },
    ) => {
      payloads.push(payload);
      return {
        chat,
        requestId: details.uploadId,
        status: details.status,
        fileName: details.fileName,
      };
    },
    persistOptimistic: (_chat: string, message: Pending) =>
      failed.push(message),
    sendOptimistic: (_chat: string, message: Pending) => sent.push(message),
  });
  return { model, controller, failed, sent, errors, payloads, dropped };
}

const text = (name: string) => new File(["hello"], name);

async function withXhr(FakeXHR: unknown, run: () => Promise<void>) {
  const original = Object.getOwnPropertyDescriptor(
    globalThis,
    "XMLHttpRequest",
  );
  Object.defineProperty(globalThis, "XMLHttpRequest", {
    configurable: true,
    value: FakeXHR,
  });
  try {
    await run();
  } finally {
    if (original) Object.defineProperty(globalThis, "XMLHttpRequest", original);
    else Reflect.deleteProperty(globalThis, "XMLHttpRequest");
  }
}

async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 5);
    await promise;
  }
  assertEquals(done(), true);
}

Deno.test("a file that goes out ends the reply being written; a failed one or a retry does not", async () => {
  const { FakeXHR, held } = fakeUploads([507], true);
  await withXhr(FakeXHR, async () => {
    const { model, controller, sent, dropped } = setup();
    Object.assign(model, { reply: { id: "7", fromName: "Ann", text: "hi" } });
    const refused = controller.sendFiles([text("full.txt")]);
    await until(() => held.length === 1);
    held[0]();
    await refused;
    assertEquals([sent.length, dropped], [0, []]);

    const retried = controller.sendFiles([text("again.txt")], {
      chat: "c1",
      requestId: "old",
    });
    await until(() => held.length === 2);
    held[1]();
    await retried;
    assertEquals([sent.length, dropped], [1, []]);

    const picked = controller.sendFiles([text("a.txt"), text("b.txt")]);
    await until(() => held.length === 4);
    // The reader opens another chat and replies there during the upload.
    Object.assign(model, { active: "c2", reply: { id: "9" } });
    held[2]();
    held[3]();
    await picked;
    assertEquals([sent.length, dropped], [3, [["c1", "7"]]]);
  });
});

Deno.test("a dropped file ends the reply only once it is confirmed and sent", async () => {
  const { FakeXHR } = fakeUploads([]);
  await withXhr(FakeXHR, async () => {
    const { model, controller, sent, dropped } = setup();
    Object.assign(model, { reply: { id: "7" } });
    await controller.stageFiles([text("a.txt")]);
    assertEquals([sent.length, dropped], [0, []]);
    await controller.sendStagedFiles();
    assertEquals([sent.length, dropped], [1, [["c1", "7"]]]);
  });
});

Deno.test("a refused or offline upload keeps its file for Retry", async () => {
  const { FakeXHR } = fakeUploads([507]);
  await withXhr(FakeXHR, async () => {
    const { model, controller, failed, sent, errors } = setup();
    await controller.sendFiles([text("full.txt")]);
    assertEquals(failed.map((row) => [row.fileName, row.status]), [
      ["full.txt", "failed"],
    ]);
    assertEquals(model.uploads.size, 0);
    assertEquals(errors.length, 1);
    const files = model.files as Map<string, File>;
    assertEquals(files.get(failed[0].requestId)?.name, "full.txt");

    model.connected = false;
    await controller.sendFiles([text("a.txt"), text("b.txt")]);
    assertEquals(failed.map((row) => row.fileName), [
      "full.txt",
      "a.txt",
      "b.txt",
    ]);
    assertEquals(sent, []);
  });
});

Deno.test("a failed retry keeps only the row it was replacing", async () => {
  const { FakeXHR } = fakeUploads([507]);
  await withXhr(FakeXHR, async () => {
    const { model, controller, failed } = setup();
    await controller.sendFiles([text("again.txt")], {
      chat: "c1",
      requestId: "old",
    });
    assertEquals(failed, []);
    const files = model.files as Map<string, File>;
    assertEquals(files.get("old")?.name, "again.txt");
  });
});

Deno.test("a retry keeps the original-photo choice of the first attempt", async () => {
  const { FakeXHR } = fakeUploads([]);
  await withXhr(FakeXHR, async () => {
    const { controller, payloads } = setup();
    for (const original of [true, false]) {
      await controller.sendFiles([text("photo.txt")], {
        chat: "c1",
        requestId: "old",
        original,
      });
    }
    assertEquals(payloads, [
      { path: "/up/1", original: true },
      { path: "/up/2" },
    ]);
  });
});

async function withFetch(
  run: (deleted: string[]) => Promise<void>,
) {
  const original = globalThis.fetch;
  const deleted: string[] = [];
  globalThis.fetch = (input, init) => {
    const url = new URL(String(input), "http://box");
    if (init?.method === "DELETE") {
      deleted.push(url.searchParams.get("path") ?? "");
    }
    return Promise.resolve(new Response(null, { status: 204 }));
  };
  try {
    await run(deleted);
  } finally {
    globalThis.fetch = original;
  }
}

/** Uploads one file fully, then loses the connection before its send. */
async function strandUpload(
  fixture: UploadFixture,
  held: (() => void)[],
  name: string,
) {
  const { model, controller, failed } = fixture;
  const sending = controller.sendFiles([text(name)]);
  await until(() => held.length > 0);
  model.connected = false;
  held.pop()?.();
  await sending;
  const row = failed.at(-1)!;
  assertEquals([row.fileName, row.status], [name, "failed"]);
  const files = model.files as Map<string, File>;
  return { requestId: row.requestId, file: files.get(row.requestId)! };
}

Deno.test("Retry sends a finished upload without transferring it again", async () => {
  const { stats, held, FakeXHR } = fakeUploads([], true);
  await withFetch((deleted) =>
    withXhr(FakeXHR, async () => {
      const fixture = setup();
      const { model, controller, sent, payloads } = fixture;
      const { requestId, file } = await strandUpload(fixture, held, "big.txt");
      const retry = { chat: "c1", requestId };
      // The picker handle may be revoked by now.
      file.slice = () => {
        throw new Error("revoked");
      };
      // Still offline: the retry fails but keeps the upload.
      await controller.sendFiles([file], retry);
      assertEquals(sent, []);
      model.connected = true;
      await controller.sendFiles([file], retry);
      assertEquals(stats.started, 1);
      assertEquals(sent.length, 1);
      assertEquals(payloads.at(-1), { path: "/up/1" });
      assertEquals(deleted, []);

      // That send used the path up, so another retry needs a new upload.
      const again = controller.sendFiles([text("big.txt")], {
        chat: "c1",
        requestId: sent[0].requestId,
      });
      await until(() => held.length > 0);
      held.pop()?.();
      await again;
      assertEquals(stats.started, 2);
      assertEquals(payloads.at(-1), { path: "/up/2" });
    })
  );
});

Deno.test("a file counts as unsent from the moment it is chosen until its row is gone", async () => {
  const { held, FakeXHR } = fakeUploads([], true);
  await withFetch(() =>
    withXhr(FakeXHR, async () => {
      const { model, controller, sent } = setup();
      assertEquals(controller.hasUnsentFiles(), false);
      const sending = controller.sendFiles([text("a.txt")]);
      assertEquals(controller.hasUnsentFiles(), true, "still being read");
      await until(() => held.length > 0);
      assertEquals(controller.hasUnsentFiles(), true, "uploading");
      held.pop()?.();
      await sending;
      assertEquals(controller.hasUnsentFiles(), true, "no answer yet");
      (model.files as Map<string, File>).delete(sent[0].requestId);
      assertEquals(controller.hasUnsentFiles(), false);

      // Dropped or pasted files wait in the dialog until Send or Cancel.
      await controller.stageFiles([text("b.txt")]);
      assertEquals(controller.hasUnsentFiles(), true, "not confirmed yet");
      controller.cancelStagedFiles();
      assertEquals(controller.hasUnsentFiles(), false);
    })
  );
});

Deno.test("an unsent upload is freed once nothing can retry it", async () => {
  const { held, FakeXHR } = fakeUploads([], true);
  await withFetch((deleted) =>
    withXhr(FakeXHR, async () => {
      const fixture = setup();
      const { model, controller } = fixture;
      const first = await strandUpload(fixture, held, "a.txt");
      controller.abortUploads();
      assertEquals(deleted, [], "a row with Retry keeps its upload");
      (model.files as Map<string, File>).delete(first.requestId);
      controller.abortUploads();
      assertEquals(deleted, ["/up/1"]);

      model.connected = true;
      await strandUpload(fixture, held, "b.txt");
      const hide = (persisted: boolean) =>
        globalThis.dispatchEvent(
          Object.assign(new Event("pagehide"), { persisted }),
        );
      hide(true);
      assertEquals(deleted, ["/up/1"], "a cached page can come back");
      hide(false);
      assertEquals(deleted, ["/up/1", "/up/2"]);
    })
  );
});

Deno.test("a busy server is asked again before the upload fails", async () => {
  const { stats, FakeXHR } = fakeUploads([503, 200]);
  await withXhr(FakeXHR, async () => {
    const { controller, failed, sent } = setup();
    await controller.sendFiles([text("busy.txt")]);
    assertEquals(stats.started, 2);
    assertEquals(sent.length, 1);
    assertEquals(failed, []);
  });
});

Deno.test("overlapping batches share the upload slots and all finish", async () => {
  const { stats, held, FakeXHR } = fakeUploads([], true);
  await withXhr(FakeXHR, async () => {
    const { controller, sent } = setup();
    const batches = Promise.all(
      [1, 2, 3].map((n) =>
        controller.sendFiles([text(`${n}a.txt`), text(`${n}b.txt`)])
      ),
    );
    for (let done = 0; done < 6; done++) {
      await until(() => held.length > 0);
      // Finish the newest first: an earlier file must not hold up its slot.
      held.pop()?.();
    }
    await batches;
    assertEquals(stats.peak, 2);
    assertEquals(sent.length, 6);
  });
});
