import { assert, assertEquals } from "@std/assert";
import { createChatController } from "./public/js/controller-chat.js";
import { createComposerController } from "./public/js/controller-composer.js";
import { createModel } from "./public/js/model.js";

function previews() {
  const model = createModel();
  Object.assign(model, {
    account: "one",
    active: "c1",
    connected: true,
    everConnected: true,
  });
  const requests: PromiseWithResolvers<{ path: string }>[] = [];
  const deferred: string[] = [];
  const chat = createChatController({
    model,
    command(cmd: string) {
      assertEquals(cmd, "preview");
      const request = Promise.withResolvers<{ path: string }>();
      requests.push(request);
      return request.promise;
    },
    deferPreview: (id: string) => deferred.push(id),
    updatePreviewRow() {},
    closeStickerPicker() {},
    setMentionOpen() {},
    hideChat() {},
    reportFocus() {},
    renderMessages() {},
  });
  return { model, chat, requests, deferred };
}

Deno.test("an unsent preview during quiet resync waits for a usable transport", async () => {
  const { model, chat, requests, deferred } = previews();
  chat.requestPreview("1", "c1");
  requests[0].reject(Object.assign(new Error("resync"), { unsent: true }));
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(deferred, ["1"]);
  assert(!model.previews.has("1"));
  assert(!model.previewPending.has("1"));
  chat.requestPreview("1", "c1");
  requests[1].resolve({ path: "fresh" });
  await Promise.resolve();
  assertEquals(model.previews.get("1"), "fresh");
});

Deno.test("a deferred stale preview still invalidates the daemon cache on reconnect", async () => {
  const model = createModel();
  Object.assign(model, { account: "one", active: "c1", connected: true });
  let ready = false;
  const calls: unknown[] = [];
  const chat = createChatController({
    model,
    isTransportReady: () => ready,
    deferPreview() {},
    updatePreviewRow() {},
    command(_cmd: string, args: unknown) {
      calls.push(args);
      return Promise.resolve({ path: "new" });
    },
  });
  chat.requestPreview("1", "c1", "stale");
  assertEquals(calls, []);
  ready = true;
  chat.requestPreview("1", "c1");
  await Promise.resolve();
  assertEquals(calls, [{ chat: "c1", messageId: "1", invalidate: true }]);
  assertEquals(model.previews.get("1"), "new");
});

Deno.test("late offline rejection cannot spend or reset the next preview retry", async () => {
  const { model, chat, requests } = previews();
  chat.requestPreview("1", "c1", "old");
  chat.closeChat();
  model.active = "c1";
  chat.requestPreview("1", "c1", "new");
  requests[0].reject(Object.assign(new Error("late"), { offline: true }));
  await Promise.resolve();
  await Promise.resolve();
  assert(model.previewPending.has("1"));
  requests[1].resolve({ path: "replacement" });
  await Promise.resolve();
  chat.requestPreview("1", "c1", "replacement");
  assertEquals(requests.length, 2);
});

Deno.test("composition cancellation adopts only the latest shared edit, while a commit keeps local text", () => {
  for (const committed of [false, true]) {
    const model = createModel();
    Object.assign(model, { account: "one", active: "c1", mentionText: "" });
    let composing = true;
    let text = "";
    const draft = { text: "", cursor: 0, mentions: [], reply: null };
    const composer = createComposerController({
      model,
      chatDraft: () => draft,
      saveStorage() {},
      readComposer: () => ({ text, cursor: text.length, composing }),
      writeComposer(value: string) {
        text = value;
      },
      resizeComposer() {},
      updateReply() {},
      updateMentionPicker() {},
    });
    for (const remote of ["earlier", "latest"]) {
      composer.applyDraftEvent({
        draftAction: "set",
        draft: { chat: "c1", text: remote },
      });
    }
    assertEquals(text, "");
    composing = false;
    if (committed) text = "local";
    composer.composerInput({ compositionCancelled: !committed });
    assertEquals(text, committed ? "local" : "latest");
    assertEquals(draft.text, text);
  }
});

Deno.test("a suggestion arriving during refresh evicts the oldest at the daemon cap", async () => {
  const model = createModel();
  Object.assign(model, { account: "one", connected: true });
  const suggestions = Array.from(
    { length: 20 },
    (_, i) => ({ id: String(i), chat: "c1", text: "fixture" }),
  );
  model.suggestions.set("c1", suggestions);
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<unknown>();
  const composer = createComposerController({
    model,
    command() {
      started.resolve();
      return reply.promise;
    },
  });
  const refresh = composer.refreshDaemonDrafts();
  await started.promise;
  composer.applyDraftEvent({
    draftAction: "suggest",
    suggestion: { chat: "c1", id: "20", text: "new" },
  });
  assertEquals(model.suggestions.get("c1").length, 20);
  composer.applyDraftEvent({
    draftAction: "dismiss",
    chat: "c1",
    draftId: "20",
  });
  reply.resolve({ drafts: [], suggestions });
  assert(await refresh);
  assertEquals(model.suggestions.get("c1"), suggestions.slice(1));
});

Deno.test("replay does not evict twice when the list already includes the latest addition", async () => {
  const model = createModel();
  Object.assign(model, { account: "one", connected: true });
  const suggestions = Array.from(
    { length: 20 },
    (_, i) => ({ chat: "c1", id: String(i), text: "fixture" }),
  );
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<unknown>();
  const composer = createComposerController({
    model,
    command() {
      started.resolve();
      return reply.promise;
    },
  });
  const refresh = composer.refreshDaemonDrafts();
  await started.promise;
  composer.applyDraftEvent({
    draftAction: "suggest",
    suggestion: { chat: "c1", id: "gone", text: "unused" },
  });
  composer.applyDraftEvent({
    draftAction: "dismiss",
    chat: "c1",
    draftId: "gone",
  });
  composer.applyDraftEvent({
    draftAction: "suggest",
    suggestion: suggestions.at(-1),
  });
  reply.resolve({ drafts: [], suggestions });
  assert(await refresh);
  assertEquals(model.suggestions.get("c1"), suggestions);
});

Deno.test("live suggestion changes survive an older draftsList response", async () => {
  const model = createModel();
  Object.assign(model, { account: "one", connected: true });
  const old = { chat: "c1", id: "old", text: "old" };
  const fresh = { chat: "c1", id: "new", text: "new" };
  const other = { chat: "c2", id: "other", text: "other" };
  const kept = { chat: "c1", id: "kept", text: "kept" };
  const approved = { chat: "c1", id: "approved", text: "approved" };
  model.suggestions.set("c1", [old]);
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<unknown>();
  const composer = createComposerController({
    model,
    command(cmd: string) {
      assertEquals(cmd, "draftsList");
      started.resolve();
      return reply.promise;
    },
  });
  const refresh = composer.refreshDaemonDrafts();
  await started.promise;
  composer.applyDraftEvent({
    draftAction: "dismiss",
    chat: "c1",
    draftId: "old",
  });
  composer.applyDraftEvent({
    draftAction: "suggest",
    chat: "c1",
    suggestion: fresh,
  });
  // A delayed list may also contain an unrelated suggestion for the same
  // chat and a now-approved item this page never had in its local map.
  composer.applyDraftEvent({
    draftAction: "approve",
    chat: "c1",
    draftId: "approved",
  });
  reply.resolve({ drafts: [], suggestions: [old, kept, other, approved] });
  await refresh;
  assertEquals(model.suggestions.get("c1"), [kept, fresh]);
  assertEquals(model.suggestions.get("c2"), [other]);
});
