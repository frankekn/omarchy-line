import { assertEquals } from "@std/assert";
import { createModel } from "./public/js/model.js";
import { createDraftStore } from "./public/js/drafts.js";
import { createSendController } from "./public/js/controller-send.js";
import { createStateController } from "./public/js/controller-state.js";
import { createChatController } from "./public/js/controller-chat.js";
import { mergeHistory } from "./public/js/protocol.js";

class MemoryStorage {
  #map = new Map<string, string>();
  get length() {
    return this.#map.size;
  }
  key(index: number): string | null {
    return [...this.#map.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.#map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.#map.set(key, value);
  }
  removeItem(key: string): void {
    this.#map.delete(key);
  }
}

interface PendingRow {
  id: string;
  chat: string;
  from: string;
  text?: string;
  time?: number;
  pending?: boolean;
  status?: string;
  requestId?: string;
}

interface Harness {
  model: ReturnType<typeof createModel>;
  store: ReturnType<typeof createDraftStore>;
  send: ReturnType<typeof createSendController>;
  state: ReturnType<typeof createStateController>;
  chat: ReturnType<typeof createChatController>;
  errors: unknown[];
  renders: string[];
  toasts: string[];
  resolveCommand: () => void;
  rejectCommand: (error: unknown) => void;
  setHistoryRows: (rows: Array<Record<string, unknown>>) => void;
  releaseWaitConnected: (ok: boolean) => void;
}

function makeHarness(
  { connected = true, account = "me", active = "chat-1" } = {},
): Harness {
  const model = createModel();
  Object.assign(model, {
    account,
    active,
    chatOpen: Boolean(active),
    boot: "boot-1",
    connected,
    state: {
      bootId: "boot-1",
      login: { status: "ok" },
      me: { mid: account, displayName: "Me" },
      chats: [{ mid: active, name: "Chat 1" }],
    },
  });
  const store = createDraftStore(model, new MemoryStorage());
  const errors: unknown[] = [];
  const renders: string[] = [];
  const toasts: string[] = [];
  let resolveCmd = () => {};
  let rejectCmd = (_err: unknown) => {};
  let historyRows: Array<Record<string, unknown>> = [];
  let releaseWait = (_ok: boolean) => {};
  const noop = () => {};

  const ctx = {
    model,
    t: (key: string) => key,
    ...store,
    renderMessages: (mode: string) => renders.push(mode),
    renderChats: noop,
    renderActiveHeader: noop,
    renderLogin: noop,
    renderAccount: noop,
    renderNotices: noop,
    renderSuggestions: noop,
    isViewingChat: () => false,
    autoReadEnabled: () => false,
    messageSound: noop,
    displayError: (error: unknown) => errors.push(error),
    toast: (message: string) => toasts.push(message),
    sendFiles: noop,
    openFilePicker: noop,
    setMentionOpen: noop,
    clearComposer: noop,
    saveComposer: noop,
    restoreComposer: noop,
    focusComposer: noop,
    updateMentionPicker: noop,
    closeStickerPicker: noop,
    hideChat: noop,
    showChat: noop,
    showChatList: noop,
    reportFocus: noop,
    saveCachedSnapshot: noop,
    clearAccountCache: noop,
    clearOtherAccountCaches: () => Promise.resolve(false),
    clearAllLocalCache: noop,
    clearMediaCache: noop,
    clearHistoryCache: noop,
    cacheHistoryEvent: noop,
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
    loadHistory: noop,
    reloadMembers: noop,
    closeChat: () => {
      model.active = "";
      model.messages = [];
    },
    abortUploads: noop,
    resetComposerSync: noop,
    flushSendQueue: () => send.flushSendQueue(),
    reconcilePending: (c: string, rows: unknown[]) =>
      state.reconcilePending(c, rows),
    applyEvent: (ev: object, render: boolean) => state.applyEvent(ev, render),
    waitConnected: () =>
      new Promise<boolean>((resolve) => {
        releaseWait = resolve;
      }),
    command: (cmd: string) => {
      if (cmd === "history") return Promise.resolve(historyRows);
      return new Promise<void>((resolve, reject) => {
        resolveCmd = resolve;
        rejectCmd = reject;
      });
    },
  };
  const send = createSendController(ctx);
  const state = createStateController(ctx);
  const chat = createChatController(ctx);
  return {
    model,
    store,
    send,
    state,
    chat,
    errors,
    renders,
    toasts,
    resolveCommand: () => resolveCmd(),
    rejectCommand: (error: unknown) => rejectCmd(error),
    setHistoryRows: (rows) => {
      historyRows = rows;
    },
    releaseWaitConnected: (ok) => releaseWait(ok),
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 4; i++) await Promise.resolve();
}

Deno.test("transport failures reported by the daemon keep the outcome uncertain", async () => {
  for (const code of ["LINE_UNREACHABLE", "SEND_FAILED", null]) {
    const h = makeHarness();
    const message = h.send.optimistic("chat-1", "send", { text: "test" }, {
      text: "test",
    });
    const operation = h.send.sendOptimistic("chat-1", message);
    h.rejectCommand(code ? { code, refused: true } : new Error("unknown"));
    await operation;
    assertEquals(h.store.pendingFor("chat-1", "me")[0].status, "uncertain");
  }
});

Deno.test("early own-message echo before LINE refusal keeps pending/sending and surfaces refusal", async () => {
  const h = makeHarness();
  const message = h.send.optimistic("chat-1", "sendFile", { path: "/f" }, {
    text: "photo.jpg",
    contentType: "IMAGE",
    time: 1000,
  });
  const reqId = message.requestId as string;
  h.model.files.set(reqId, new File(["img"], "photo.jpg"));
  h.model.localPreviews.set(reqId, "blob:preview-1");
  const revoked: string[] = [];
  const origRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url);
  };
  try {
    const sendPromise = h.send.sendOptimistic("chat-1", message);
    assertEquals(h.model.sending.has(reqId), true);
    assertEquals(h.store.pendingFor("chat-1", "me").length, 1);

    // Speculative early own-message echo from another device arrives before terminal reply.
    h.state.onFrame({
      boot: "boot-1",
      event: {
        seq: 1,
        kind: "message",
        chat: "chat-1",
        message: {
          id: "srv-other",
          from: "me",
          time: 1001,
          text: "photo.jpg",
          contentType: "IMAGE",
          requestId: reqId,
        },
      },
    });

    // Must NOT retire sending, durable pending, retained File, or local preview yet.
    assertEquals(h.model.sending.has(reqId), true);
    assertEquals(h.store.pendingFor("chat-1", "me").length, 1);
    assertEquals(h.model.files.has(reqId), true);
    assertEquals(h.model.localPreviews.get(reqId), "blob:preview-1");
    assertEquals(revoked, []);
    assertEquals(h.model.sent.size, 0);

    // LINE refuses the send; daemon unclaims srv-other and replies with refusal.
    const refusal = Object.assign(new Error("E2EE refused"), {
      refused: true,
      code: "E2EE_RECEIVER_DISABLED",
    });
    h.rejectCommand(refusal);
    await sendPromise;
    await flushMicrotasks();

    assertEquals(h.model.sending.size, 0);
    assertEquals(h.model.sent.size, 0);
    assertEquals(h.errors, [refusal]);
    const pending = h.store.pendingFor("chat-1", "me") as PendingRow[];
    assertEquals(pending.length, 1);
    assertEquals(pending[0].requestId, reqId);
    assertEquals(pending[0].status, "failed");
    assertEquals(h.model.files.has(reqId), true);
    assertEquals(h.model.localPreviews.get(reqId), "blob:preview-1");

    const rows = h.model.messages as PendingRow[];
    const failedRow = rows.find((m) => m.pending && m.requestId === reqId);
    assertEquals(failedRow?.status, "failed");
    const serverRow = rows.find((m) => m.id === "srv-other");
    assertEquals(serverRow?.id, "srv-other");
    assertEquals(serverRow?.requestId, undefined);

    // Subsequent unclaimed history preserves the failed row.
    h.state.reconcilePending("chat-1", [{
      id: "srv-other",
      from: "me",
      time: 1001,
      text: "photo.jpg",
    }]);
    assertEquals(h.store.pendingFor("chat-1", "me").length, 1);
  } finally {
    URL.revokeObjectURL = origRevoke;
  }
});

Deno.test("early history event and loadHistory before LINE refusal preserve pending and surface refusal", async () => {
  for (const viaLoadHistory of [false, true]) {
    const h = makeHarness();
    const message = h.send.optimistic("chat-1", "send", { text: "hello" }, {
      text: "hello",
      time: 2000,
    });
    const reqId = message.requestId as string;
    const sendPromise = h.send.sendOptimistic("chat-1", message);

    const earlyRow = {
      id: "srv-hist",
      from: "me",
      time: 2001,
      text: "hello",
      requestId: reqId,
    };
    if (viaLoadHistory) {
      h.state.reconcilePending("chat-1", [earlyRow]);
      h.model.messages = mergeHistory(h.model.messages, [earlyRow], "me");
    } else {
      h.state.onFrame({
        boot: "boot-1",
        event: {
          seq: 1,
          kind: "history",
          chat: "chat-1",
          messages: [earlyRow],
        },
      });
    }

    assertEquals(h.model.sending.has(reqId), true);
    assertEquals(h.store.pendingFor("chat-1", "me").length, 1);

    const refusal = Object.assign(new Error("refused"), { refused: true });
    h.rejectCommand(refusal);
    await sendPromise;
    await flushMicrotasks();

    assertEquals(h.errors, [refusal]);
    const pending = h.store.pendingFor("chat-1", "me") as PendingRow[];
    assertEquals(pending.length, 1);
    assertEquals(pending[0].status, "failed");
    const rows = h.model.messages as PendingRow[];
    assertEquals(
      rows.find((m) => m.pending && m.requestId === reqId)?.status,
      "failed",
    );
    assertEquals(
      rows.find((m) => m.id === "srv-hist")?.requestId,
      undefined,
    );
  }
});

Deno.test("early own-message echo before success retires cleanly with no duplicates and hands off local preview", async () => {
  const h = makeHarness();
  const message = h.send.optimistic("chat-1", "sendFile", { path: "/img" }, {
    text: "pic.png",
    contentType: "IMAGE",
    time: 3000,
  });
  const reqId = message.requestId as string;
  h.model.files.set(reqId, new File(["img"], "pic.png"));
  h.model.localPreviews.set(reqId, "blob:pic-1");
  const sendPromise = h.send.sendOptimistic("chat-1", message);

  h.state.onFrame({
    boot: "boot-1",
    event: {
      seq: 1,
      kind: "message",
      chat: "chat-1",
      message: {
        id: "srv-img",
        from: "me",
        time: 3001,
        contentType: "IMAGE",
        requestId: reqId,
      },
    },
  });

  // Preview is NOT handed off before ack.
  assertEquals(h.model.localPreviews.get(reqId), "blob:pic-1");
  assertEquals(h.model.localPreviews.has("srv-img"), false);
  assertEquals(h.model.sending.has(reqId), true);

  h.resolveCommand();
  await sendPromise;
  await flushMicrotasks();

  assertEquals(h.model.sending.size, 0);
  assertEquals(h.model.sent.size, 0);
  assertEquals(h.store.pendingFor("chat-1", "me"), []);
  assertEquals(h.model.files.has(reqId), false);
  assertEquals(h.model.localPreviews.has(reqId), false);
  assertEquals(h.model.localPreviews.get("srv-img"), "blob:pic-1");
  assertEquals(h.model.messages, [{
    id: "srv-img",
    from: "me",
    time: 3001,
    contentType: "IMAGE",
    requestId: reqId,
  }]);
});

Deno.test("early echo before ambiguous drop becomes uncertain without resend and reconciles on post-reconnect history", async () => {
  for (const deliveredAfterReconnect of [true, false]) {
    const h = makeHarness();
    const message = h.send.optimistic("chat-1", "send", { text: "maybe" }, {
      text: "maybe",
      time: 4000,
    });
    const reqId = message.requestId as string;
    const sendPromise = h.send.sendOptimistic("chat-1", message);

    h.state.onFrame({
      boot: "boot-1",
      event: {
        seq: 1,
        kind: "message",
        chat: "chat-1",
        message: {
          id: "srv-1",
          from: "me",
          time: 4001,
          text: "maybe",
          requestId: reqId,
        },
      },
    });

    // Socket drops mid-flight (ambiguous outcome).
    h.rejectCommand(Object.assign(new Error("offline"), { ambiguous: true }));
    await sendPromise;
    await flushMicrotasks();

    assertEquals(h.model.sending.size, 0);
    assertEquals(h.errors, []);
    const pending = h.store.pendingFor("chat-1", "me") as PendingRow[];
    assertEquals(pending.length, 1);
    assertEquals(pending[0].status, "uncertain");
    const rows = h.model.messages as PendingRow[];
    assertEquals(
      rows.find((m) => m.pending && m.requestId === reqId)?.status,
      "uncertain",
    );
    assertEquals(rows.find((m) => m.id === "srv-1")?.requestId, undefined);

    // Reconnect history decides whether LINE kept the binding or unclaimed it.
    const reconnectRow = deliveredAfterReconnect
      ? { id: "srv-1", from: "me", time: 4001, text: "maybe", requestId: reqId }
      : { id: "srv-1", from: "me", time: 4001, text: "maybe" };
    h.state.reconcilePending("chat-1", [reconnectRow]);
    h.model.messages = mergeHistory(h.model.messages, [reconnectRow], "me");

    if (deliveredAfterReconnect) {
      assertEquals(h.store.pendingFor("chat-1", "me"), []);
      assertEquals(
        (h.model.messages as PendingRow[]).some((m) => m.pending),
        false,
      );
    } else {
      assertEquals(h.store.pendingFor("chat-1", "me").length, 1);
      assertEquals(
        (h.model.messages as PendingRow[]).find((m) =>
          m.pending && m.requestId === reqId
        )?.status,
        "uncertain",
      );
    }
  }
});

Deno.test("reconcilePending separates in-flight sends from settled uncertain sends and enforces sender/chat boundaries", async () => {
  const h = makeHarness();
  const inFlight = h.send.optimistic("chat-1", "send", { text: "in-flight" }, {
    text: "in-flight",
    time: 5000,
  });
  const reqFlight = inFlight.requestId as string;
  const sendPromise = h.send.sendOptimistic("chat-1", inFlight);

  // Add an already-settled uncertain row in the same chat.
  const uncertainRow = {
    id: "pending-u1",
    chat: "chat-1",
    from: "me",
    text: "older",
    time: 4500,
    pending: true,
    status: "uncertain",
    requestId: "u1",
  };
  h.store.writePending("chat-1", [
    ...h.store.pendingFor("chat-1", "me"),
    uncertainRow,
  ], "me");

  // Peer or other-chat echoes must not mark or retire the in-flight send.
  h.state.reconcilePending("chat-other", [{
    id: "srv-x",
    from: "me",
    requestId: reqFlight,
  }]);
  h.state.reconcilePending("chat-1", [{
    id: "srv-peer",
    from: "peer",
    requestId: reqFlight,
  }]);

  // Mixed history batch: retires settled uncertain u1, keeps in-flight reqFlight.
  h.state.reconcilePending("chat-1", [
    { id: "srv-u1", from: "me", requestId: "u1" },
    { id: "srv-f1", from: "me", requestId: reqFlight },
  ]);

  const remaining = h.store.pendingFor("chat-1", "me") as PendingRow[];
  assertEquals(remaining.map((r) => r.requestId), [reqFlight]);
  assertEquals(h.model.sending.has(reqFlight), true);

  // Succeeding reqFlight now retires without leaking into model.sent.
  h.resolveCommand();
  await sendPromise;
  await flushMicrotasks();
  assertEquals(h.store.pendingFor("chat-1", "me"), []);
  assertEquals(h.model.sending.size, 0);
  assertEquals(h.model.sent.size, 0);
});

Deno.test("replaying a tentative echo cannot confirm delivery after a lost reply", async () => {
  for (const kind of ["message", "history"]) {
    const h = makeHarness();
    const pending = h.send.optimistic("chat-1", "send", { text: "test" }, {
      text: "test",
    });
    const operation = h.send.sendOptimistic("chat-1", pending);
    const row = {
      id: "101",
      chat: "chat-1",
      from: "me",
      text: "test",
      requestId: pending.requestId,
    };
    h.rejectCommand({ ambiguous: true });
    await operation;
    h.state.onFrame({
      web: "events",
      events: {
        bootId: "boot-1",
        seq: 1,
        events: [{
          seq: 1,
          kind,
          chat: "chat-1",
          message: row,
          messages: [row],
        }],
      },
    });
    assertEquals(h.store.pendingFor("chat-1", "me")[0]?.status, "uncertain");
    h.state.reconcilePending("chat-1", [{ ...row, requestId: undefined }]);
    assertEquals(h.store.pendingFor("chat-1", "me").length, 1);
    h.state.reconcilePending("chat-1", [row]);
    assertEquals(h.store.pendingFor("chat-1", "me").length, 0);
  }
});

Deno.test("account switch and logout during in-flight early claim isolate state and suppress cross-account leakage", async () => {
  // 1. Account switch A -> B while A's send has an early echo, then A's send succeeds.
  {
    const h = makeHarness({ account: "u-A", active: "chat-1" });
    const message = h.send.optimistic("chat-1", "send", { text: "a-ok" }, {
      text: "a-ok",
      time: 6000,
    });
    const reqId = message.requestId as string;
    h.model.localPreviews.set(reqId, "blob:a-1");
    const revoked: string[] = [];
    const origRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
    };
    try {
      const sendPromise = h.send.sendOptimistic("chat-1", message);
      h.state.onFrame({
        boot: "boot-1",
        event: {
          seq: 1,
          kind: "message",
          chat: "chat-1",
          message: {
            id: "srv-a",
            from: "u-A",
            contentType: "IMAGE",
            requestId: reqId,
          },
        },
      });
      // Switch to u-B before reply.
      h.state.onFrame({
        web: "state",
        state: {
          bootId: "boot-1",
          login: { status: "ok" },
          me: { mid: "u-B", displayName: "B" },
          chats: [],
        },
      });
      assertEquals(h.model.sending.size, 0);
      assertEquals(h.model.account, "u-B");

      h.resolveCommand();
      await sendPromise;
      await flushMicrotasks();

      assertEquals(h.model.sent.size, 0);
      assertEquals(h.store.pendingFor("chat-1", "u-A"), []);
      assertEquals(h.model.localPreviews.has("srv-a"), false);
      assertEquals(revoked, ["blob:a-1"]);
    } finally {
      URL.revokeObjectURL = origRevoke;
    }
  }

  // 2. Account switch A -> B while A's send has an early echo, then A's send is refused.
  {
    const h = makeHarness({ account: "u-A", active: "chat-1" });
    const message = h.send.optimistic("chat-1", "send", { text: "a-fail" }, {
      text: "a-fail",
      time: 6100,
    });
    const reqId = message.requestId as string;
    const sendPromise = h.send.sendOptimistic("chat-1", message);
    h.state.onFrame({
      boot: "boot-1",
      event: {
        seq: 1,
        kind: "message",
        chat: "chat-1",
        message: { id: "srv-a", from: "u-A", requestId: reqId },
      },
    });
    h.state.onFrame({
      web: "state",
      state: {
        bootId: "boot-1",
        login: { status: "ok" },
        me: { mid: "u-B", displayName: "B" },
        chats: [],
      },
    });

    h.rejectCommand(Object.assign(new Error("refused"), { refused: true }));
    await sendPromise;
    await flushMicrotasks();

    // Isolated under u-A; must not pollute u-B messages or show u-B an error.
    assertEquals(h.errors, []);
    assertEquals(h.model.messages, []);
    const pendingA = h.store.pendingFor("chat-1", "u-A") as PendingRow[];
    assertEquals(pendingA.length, 1);
    assertEquals(pendingA[0].status, "failed");
  }

  // 3. Logout wipes u-A pending; late refusal does not resurrect pending or display error.
  {
    const h = makeHarness({ account: "u-A", active: "chat-1" });
    const message = h.send.optimistic("chat-1", "send", { text: "bye" }, {
      text: "bye",
      time: 6200,
    });
    const reqId = message.requestId as string;
    const sendPromise = h.send.sendOptimistic("chat-1", message);
    h.state.onFrame({
      boot: "boot-1",
      event: {
        seq: 1,
        kind: "message",
        chat: "chat-1",
        message: { id: "srv-a", from: "u-A", requestId: reqId },
      },
    });
    h.state.onFrame({
      web: "state",
      state: {
        bootId: "boot-1",
        login: { status: "idle" },
        me: null,
        chats: [],
      },
    });
    assertEquals(h.model.sending.size, 0);
    assertEquals(h.store.pendingFor("chat-1", "u-A"), []);

    h.rejectCommand(Object.assign(new Error("refused"), { refused: true }));
    await sendPromise;
    await flushMicrotasks();

    assertEquals(h.errors, []);
    assertEquals(h.store.pendingFor("chat-1", "u-A"), []);
  }
});

Deno.test("offline queued text promoted to sending survives early echo before refusal and cleans up on success", async () => {
  // Refusal path.
  {
    const h = makeHarness({ connected: false });
    h.send.submitText("queued-refused");
    const reqId = (h.model.messages[0] as PendingRow).requestId!;
    h.model.connected = true;
    h.releaseWaitConnected(true);
    await flushMicrotasks();
    assertEquals(h.model.sending.has(reqId), true);
    assertEquals(h.model.queued.has(reqId), true);

    h.state.onFrame({
      boot: "boot-1",
      event: {
        seq: 1,
        kind: "message",
        chat: "chat-1",
        message: {
          id: "srv-q1",
          from: "me",
          text: "queued-refused",
          requestId: reqId,
        },
      },
    });
    assertEquals(h.model.sending.has(reqId), true);
    assertEquals(h.store.pendingFor("chat-1", "me").length, 1);

    const refusal = Object.assign(new Error("refused"), { refused: true });
    h.rejectCommand(refusal);
    await flushMicrotasks();

    assertEquals(h.model.sending.size, 0);
    assertEquals(h.model.queued.size, 0);
    assertEquals(h.errors, [refusal]);
    const pending = h.store.pendingFor("chat-1", "me") as PendingRow[];
    assertEquals(pending.length, 1);
    assertEquals(pending[0].status, "failed");
    assertEquals(
      (h.model.messages as PendingRow[]).find((m) =>
        m.pending && m.requestId === reqId
      )?.status,
      "failed",
    );
  }

  // Success path (including chat switch while in flight).
  {
    const h = makeHarness({ connected: false });
    h.send.submitText("queued-ok");
    const reqId = (h.model.messages[0] as PendingRow).requestId!;
    h.model.connected = true;
    h.releaseWaitConnected(true);
    await flushMicrotasks();

    h.state.onFrame({
      boot: "boot-1",
      event: {
        seq: 1,
        kind: "message",
        chat: "chat-1",
        message: {
          id: "srv-q2",
          from: "me",
          text: "queued-ok",
          requestId: reqId,
        },
      },
    });
    assertEquals(h.model.sending.has(reqId), true);
    assertEquals(h.model.sent.has(reqId), false);

    h.resolveCommand();
    await flushMicrotasks();

    assertEquals(h.model.sending.size, 0);
    assertEquals(h.model.queued.size, 0);
    assertEquals(h.model.sent.size, 0);
    assertEquals(h.store.pendingFor("chat-1", "me"), []);
    h.chat.openChat("chat-2");
    h.chat.openChat("chat-1");
    assertEquals(
      (h.model.messages as PendingRow[]).some((m) => m.pending),
      false,
    );
  }
});

Deno.test("background chat early echo before LINE refusal keeps pending failed and notifies account without touching active chat", async () => {
  const h = makeHarness({ active: "chat-1" });
  const message = h.send.optimistic("chat-1", "send", { text: "bg" }, {
    text: "bg",
    time: 7000,
  });
  const reqId = message.requestId as string;
  const sendPromise = h.send.sendOptimistic("chat-1", message);

  // Switch away to chat-2 before early echo arrives for chat-1.
  Object.assign(h.model, {
    active: "chat-2",
    messages: [{ id: "c2-msg", from: "peer", text: "other chat" }],
  });

  h.state.onFrame({
    boot: "boot-1",
    event: {
      seq: 1,
      kind: "message",
      chat: "chat-1",
      message: { id: "srv-bg", from: "me", text: "bg", requestId: reqId },
    },
  });
  assertEquals(h.model.sending.has(reqId), true);
  assertEquals(h.store.pendingFor("chat-1", "me").length, 1);

  const refusal = Object.assign(new Error("refused"), { refused: true });
  h.rejectCommand(refusal);
  await sendPromise;
  await flushMicrotasks();

  assertEquals(h.errors, [refusal]);
  assertEquals(h.model.sending.size, 0);
  const pending = h.store.pendingFor("chat-1", "me") as PendingRow[];
  assertEquals(pending.length, 1);
  assertEquals(pending[0].status, "failed");
  assertEquals(h.model.messages, [{
    id: "c2-msg",
    from: "peer",
    text: "other chat",
  }]);
});

Deno.test("live event-stream claims do not retire persisted uncertain or reloaded sending rows", () => {
  for (const kind of ["message", "history"] as const) {
    for (const status of ["uncertain", "sending"] as const) {
      const h = makeHarness();
      const reqId = `req-${kind}-${status}`;
      h.store.writePending("chat-1", [{
        id: `pending-${reqId}`,
        chat: "chat-1",
        from: "me",
        text: "maybe",
        time: 4000,
        contentType: "NONE",
        pending: true,
        status,
        refused: false,
        requestId: reqId,
      }], "me");
      const row = {
        id: "srv-1",
        chat: "chat-1",
        from: "me",
        time: 4001,
        text: "maybe",
        requestId: reqId,
      };
      // Live frame.event (replay = false) must still treat event-stream claims as provisional.
      h.state.onFrame({
        boot: "boot-1",
        event: {
          seq: 1,
          kind,
          chat: "chat-1",
          ...(kind === "message" ? { message: row } : { messages: [row] }),
        },
      });
      assertEquals(h.store.pendingFor("chat-1", "me").length, 1);
      assertEquals(h.store.pendingFor("chat-1", "me")[0]?.status, status);

      // Fresh history RPC (replay = false) with unclaimed row preserves pending.
      h.state.reconcilePending("chat-1", [{ ...row, requestId: undefined }]);
      assertEquals(h.store.pendingFor("chat-1", "me").length, 1);

      // Fresh history RPC with confirmed requestId retires pending.
      h.state.reconcilePending("chat-1", [row]);
      assertEquals(h.store.pendingFor("chat-1", "me"), []);
    }
  }
});
