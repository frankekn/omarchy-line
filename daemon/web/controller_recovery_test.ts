import { assert, assertEquals } from "@std/assert";
import { createChatController } from "./public/js/controller-chat.js";
import { createComposerController } from "./public/js/controller-composer.js";
import { createModel } from "./public/js/model.js";
import { makeDraftSync } from "./public/js/draft-sync.js";
import { createSyncEngine } from "./public/js/sync-engine.js";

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

Deno.test("a preview seen during a restriction is requested after it lifts", async () => {
  const { model, chat, requests, deferred } = previews();
  Object.assign(model, { state: { link: { reason: "restricted" } } });
  chat.requestPreview("1", "c1");
  assertEquals(requests.length, 0);
  assertEquals(deferred, ["1"]);
  Object.assign(model, { state: { link: { push: "up" } } });
  chat.requestPreview("1", "c1");
  requests[0].resolve({ path: "fresh" });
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

for (const ime of [false, true]) {
  Deno.test(`draft events are ordered relative to the list request, IME=${ime}`, async () => {
    for (
      const [during, after, expected] of [
        ["set", "", "latest"],
        ["clear", "", "latest"],
        ["set", "missing", ""],
        ["set", "replay", ""],
        ["set", "set", "newer"],
        ["set", "clear", ""],
        ["local-clear", "", ""],
      ]
    ) {
      const model = createModel();
      Object.assign(model, { account: "one", active: "c1", connected: true });
      const row = { text: "initial", fromShared: true };
      model.drafts.one = { c1: row };
      const flush = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const list = Promise.withResolvers<unknown>();
      let composing = ime;
      const sync = makeDraftSync({
        model,
        sync: createSyncEngine(),
        chatDraft: () => row,
        isComposing: () => composing,
        onActiveDraftHydrated() {},
        onSuggestions() {},
        command(cmd: string) {
          if (cmd === "draftSet") return flush.promise;
          if (cmd === "draftClear") return Promise.resolve();
          assertEquals(cmd, "draftsList");
          started.resolve();
          return list.promise;
        },
      });
      const event = (draftAction: string, text: string) =>
        sync.applyDraftEvent({
          chat: "c1",
          draftAction,
          draft: { chat: "c1", text },
        });
      sync.syncDraftToDaemon("c2", "other", "");
      const refresh = sync.refreshDaemonDrafts();
      if (during === "local-clear") {
        row.text = "";
        row.fromShared = false;
        sync.markLocalChange("c1");
        sync.syncDraftToDaemon("c1", "", "");
      } else event(during, "stale");
      flush.resolve();
      await started.promise;
      if (after === "set" || after === "clear") event(after, "newer");
      if (after === "replay") {
        sync.applyDraftEvent({
          chat: "c1",
          draftAction: "set",
          draft: { chat: "c1", text: "evicted" },
        }, true);
      }
      list.resolve({
        drafts: after === "missing" || after === "replay"
          ? []
          : [{ chat: "c1", text: "latest" }],
      });
      assert(await refresh);
      if (ime) {
        composing = false;
        sync.finishComposition(true);
      }
      assertEquals(row.text, expected, `${during} / ${after}`);
      sync.reset();
    }
  });
}

for (const newer of [false, true]) {
  Deno.test(`an empty reconnect list retires deferred IME text unless a newer edit arrived (${newer})`, async () => {
    const model = createModel();
    Object.assign(model, {
      account: "one",
      active: "c1",
      connected: true,
      mentionText: "",
    });
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<unknown>();
    let composing = true;
    let text = "";
    const draft = { text: "", cursor: 0, mentions: [], reply: null };
    const composer = createComposerController({
      model,
      chatDraft: () => draft,
      command(cmd: string) {
        assertEquals(cmd, "draftsList");
        started.resolve();
        return reply.promise;
      },
      readComposer: () => ({ text, cursor: text.length, composing }),
      writeComposer(value: string) {
        text = value;
      },
      saveStorage() {},
      resizeComposer() {},
      updateReply() {},
      updateMentionPicker() {},
    });
    const remote = (value: string) =>
      composer.applyDraftEvent({
        draftAction: "set",
        draft: { chat: "c1", text: value },
      });
    remote("stale");
    const refresh = composer.refreshDaemonDrafts();
    await started.promise;
    if (newer) remote("newer");
    reply.resolve({ drafts: [], suggestions: [] });
    assert(await refresh);
    assertEquals(text, "");
    composing = false;
    composer.composerInput({ compositionCancelled: true });
    assertEquals(text, newer ? "newer" : "");
  });
}

Deno.test("a shared draft set invalidates the cached list even during a refresh", async () => {
  const model = createModel();
  Object.assign(model, { account: "one", connected: true });
  let fresh = false;
  const sync = {
    invalidateDrafts() {
      fresh = false;
    },
    onDraftsLoaded() {
      fresh = true;
    },
  };
  const rows: Record<string, { text: string; fromShared?: boolean }> = {};
  model.drafts.one = rows;
  const started = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<unknown>();
  let calls = 0;
  const composer = createComposerController({
    model,
    sync,
    saveStorage() {},
    chatDraft: (_account: string, chat: string, create: boolean) =>
      create ? rows[chat] ??= { text: "" } : rows[chat],
    command() {
      if (++calls === 2) {
        started.resolve();
        return delayed.promise;
      }
      return Promise.resolve({
        drafts: calls === 1
          ? [{ chat: "old", text: "evicted" }]
          : [{ chat: "new", text: "live" }],
        suggestions: [],
      });
    },
  });
  assert(await composer.refreshDaemonDrafts());
  assert(fresh);
  const set = (text: string) =>
    composer.applyDraftEvent({
      draftAction: "set",
      draft: { chat: "new", text },
    });
  set("first");
  assert(!fresh);
  const refresh = composer.refreshDaemonDrafts(fresh);
  await started.promise;
  set("live");
  delayed.resolve({
    drafts: [{ chat: "old", text: "evicted" }],
    suggestions: [],
  });
  assert(await refresh);
  assert(!fresh);
  assertEquals(rows.new.text, "live");
  assert(await composer.refreshDaemonDrafts(fresh));
  assertEquals(rows.old.text, "");
  assert(fresh);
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
