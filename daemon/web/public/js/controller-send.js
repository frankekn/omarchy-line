// Optimistic sends, retries and replies. Uses protocol projections and injected
// views.
import { uuid } from "./ids.js";
import { mergeMessage } from "./protocol.js";
export function createSendController(ctx) {
  const model = ctx.model, t = ctx.t;
  const writePending = (...args) => ctx.writePending(...args);
  const pendingFor = (...args) => ctx.pendingFor(...args);
  const forgetPending = (...args) => ctx.forgetPending(...args);
  const renderMessages = (...args) => ctx.renderMessages(...args);
  const command = (...args) => ctx.command(...args);
  const displayError = (error) => ctx.displayError(error);
  const toast = (message) => ctx.toast(message);
  const sendFiles = (...args) => ctx.sendFiles(...args);
  const queues = new Map();
  const readyWaiters = new Set();
  let lastTextTime = 0;
  function waitingForSession() {
    return Boolean(
      model.hydrated ||
        (model.state && model.state.login?.status !== "ok"),
    );
  }
  function waitReady() {
    if (!waitingForSession()) return Promise.resolve();
    return new Promise((resolve) => readyWaiters.add(resolve));
  }
  function flushSendQueue() {
    for (const resolve of [...readyWaiters]) {
      readyWaiters.delete(resolve);
      resolve();
    }
  }
  function optimistic(chat, cmd, payload, details) {
    const requestId = details.uploadId || uuid();
    return {
      id: `pending-${requestId}`,
      chat,
      from: model.account,
      fromName: model.state?.me?.displayName || "",
      text: details.text || "",
      time: details.time || Date.now(),
      contentType: details.contentType || "NONE",
      pending: true,
      status: details.status || "sending",
      requestId,
      replyTo: details.replyTo || undefined,
      stickerUrl: details.stickerUrl || undefined,
      fileName: details.fileName || undefined,
      fileSize: details.fileSize,
      cmd,
      payload,
    };
  }
  function persistOptimistic(chat, message) {
    const account = message.from;
    writePending(chat, [
      ...pendingFor(chat, account).filter((m) =>
        m.requestId !== message.requestId
      ),
      message,
    ], account);
    if (model.account === account && model.active === chat) {
      model.messages = mergeMessage(model.messages, message, model.account);
      renderMessages("bottom");
    }
  }
  const retryingFiles = new Set();
  function transportReady() {
    return ctx.isTransportReady ? ctx.isTransportReady() : model.connected;
  }
  function dispatchOptimistic(chat, message) {
    const account = message.from;
    model.sending.set(message.requestId, {
      chat,
      account,
      message: { ...message, status: "sending" },
    });
    return command(message.cmd, {
      chat,
      ...message.payload,
      requestId: message.requestId,
    }).then(() => {
      model.sending.delete(message.requestId);
      model.queued.delete(message.requestId);
      // Like the panel, a success spends the durable draft immediately, but
      // its bubble remains visible until LINE's echo or refreshed history.
      // An echo may already have removed the pending row before this reply.
      const wasPending = pendingFor(chat, account).some((m) =>
        m.requestId === message.requestId
      );
      if (wasPending) {
        model.sent.set(message.requestId, { ...message, status: "sent" });
        if (model.sent.size > 500) {
          model.sent.delete(model.sent.keys().next().value);
        }
      }
      forgetPending(chat, message.requestId, account);
      if (model.account === account && model.active === chat) {
        let found = false;
        const nextMessages = model.messages.map((m) => {
          if (m.pending && m.requestId === message.requestId) {
            found = true;
            return { ...m, status: "sent" };
          }
          return m;
        });
        if (
          !found && wasPending &&
          !nextMessages.some((m) =>
            m.requestId && m.requestId === message.requestId
          )
        ) {
          nextMessages.push({ ...message, status: "sent" });
        }
        model.messages = nextMessages;
        renderMessages("preserve");
      }
    }).catch((error) => {
      model.sending.delete(message.requestId);
      model.queued.delete(message.requestId);
      const status = error.ambiguous ? "uncertain" : "failed";
      const rows = pendingFor(chat, account);
      // An echo can prove delivery before a failed socket reply arrives.
      if (!rows.some((m) => m.requestId === message.requestId)) return;
      writePending(
        chat,
        rows.map((m) =>
          m.requestId === message.requestId ? { ...m, status } : m
        ),
        account,
      );
      if (model.account === account && model.active === chat) {
        model.messages = model.messages.map((m) =>
          m.pending && m.requestId === message.requestId ? { ...m, status } : m
        );
        renderMessages("preserve");
      }
      if (model.account === account && (error.refused || error.unsent)) {
        displayError(error);
      }
    });
  }
  function sendOptimistic(chat, message) {
    persistOptimistic(chat, message);
    return dispatchOptimistic(chat, message);
  }
  function queueKey(account, chat) {
    return `${account}\0${chat}`;
  }
  function hasQueued(account, chat) {
    const state = queues.get(queueKey(account, chat));
    return Boolean(state && (state.draining || state.items.length > 0));
  }
  function failQueuedItems(items) {
    let activeChanged = false;
    let notifyAccount = false;
    for (const { chat, account, message } of items) {
      model.queued.delete(message.requestId);
      const rows = pendingFor(chat, account);
      if (!rows.some((m) => m.requestId === message.requestId)) continue;
      writePending(
        chat,
        rows.map((m) =>
          m.requestId === message.requestId ? { ...m, status: "failed" } : m
        ),
        account,
      );
      if (model.account === account) notifyAccount = true;
      if (model.account === account && model.active === chat) {
        model.messages = model.messages.map((m) =>
          m.pending && m.requestId === message.requestId
            ? { ...m, status: "failed" }
            : m
        );
        activeChanged = true;
      }
    }
    if (activeChanged) renderMessages("preserve");
    if (notifyAccount) toast(t("offlineAction"));
  }
  function promoteToSending(chat, account, message) {
    const sending = message.status === "sending"
      ? message
      : { ...message, status: "sending" };
    if (model.queued.has(sending.requestId)) {
      model.queued.set(sending.requestId, sending);
    }
    const rows = pendingFor(chat, account);
    if (rows.some((m) => m.requestId === sending.requestId)) {
      writePending(
        chat,
        rows.map((m) =>
          m.requestId === sending.requestId && m.status !== "sending"
            ? sending
            : m
        ),
        account,
      );
    }
    if (model.account === account && model.active === chat) {
      model.messages = model.messages.map((m) =>
        m.pending && m.requestId === sending.requestId && m.status !== "sending"
          ? sending
          : m
      );
      renderMessages("preserve");
    }
    return sending;
  }
  function enqueueText(chat, message) {
    const account = message.from;
    const key = queueKey(account, chat);
    let state = queues.get(key);
    if (!state) {
      state = { items: [], draining: false };
      queues.set(key, state);
    }
    model.queued.set(message.requestId, message);
    state.items.push({ chat, account, message });
    if (state.draining) return;
    state.draining = true;
    void (async () => {
      try {
        while (state.items.length) {
          const head = state.items[0];
          const rows = pendingFor(head.chat, head.account);
          if (!rows.some((m) => m.requestId === head.message.requestId)) {
            model.queued.delete(head.message.requestId);
            state.items.shift();
            continue;
          }
          if (model.account !== head.account) {
            failQueuedItems(state.items.splice(0));
            break;
          }
          if (!transportReady()) {
            const ok = await ctx.waitConnected(0);
            if (!ok || !transportReady() || model.account !== head.account) {
              failQueuedItems(state.items.splice(0));
              break;
            }
            continue;
          }
          if (waitingForSession()) {
            await waitReady();
            if (model.account !== head.account) {
              failQueuedItems(state.items.splice(0));
              break;
            }
            continue;
          }
          state.items.shift();
          const sending = promoteToSending(
            head.chat,
            head.account,
            head.message,
          );
          await dispatchOptimistic(head.chat, sending);
        }
      } finally {
        state.draining = false;
        if (!state.items.length && queues.get(key) === state) {
          queues.delete(key);
        }
      }
    })();
  }
  function retrySend(chat, message) {
    if (model.sending?.has(message.requestId)) return;
    if (message.status === "uncertain" && !confirm(t("confirmRetry"))) return;
    if (!transportReady() || waitingForSession()) {
      toast(t("offlineAction"));
      return;
    }
    if (message.cmd === "sendFile") {
      const retry = {
        chat,
        account: model.account,
        requestId: message.requestId,
      };
      const file = model.files.get(message.requestId);
      if (file) {
        if (retryingFiles.has(message.requestId)) return;
        retryingFiles.add(message.requestId);
        Promise.resolve(sendFiles([file], retry)).finally(() => {
          retryingFiles.delete(message.requestId);
        });
      } else {
        model.retryFile = retry;
        toast(t("reselectFile"));
        ctx.openFilePicker();
      }
      return;
    }
    forgetPending(chat, message.requestId);
    if (model.active === chat) {
      model.messages = model.messages.filter((m) =>
        !(m.pending && m.requestId === message.requestId)
      );
    }
    const fresh = optimistic(chat, message.cmd, message.payload, {
      ...message,
      status: "sending",
    });
    sendOptimistic(chat, fresh);
  }
  function startReply(message) {
    model.reply = {
      id: String(message.id),
      fromName: String(message.fromName || ""),
      text: String(message.text || message.altText || ""),
    };
    ctx.updateReply();
    ctx.saveComposer({ replyOnly: true });
    ctx.focusComposer();
  }
  function cancelReply() {
    model.reply = null;
    ctx.updateReply();
    ctx.saveComposer({ replyOnly: true });
  }
  function submitText(text) {
    const chat = model.active;
    if (!chat || !text.trim()) return;
    const account = model.account;
    if (!account) {
      toast(t("offlineAction"));
      return;
    }
    const reply = model.reply,
      cmd = reply ? "reply" : "send",
      payload = { text };
    if (reply) payload.replyTo = reply.id;
    const mentions = model.mentions.filter((item) =>
      text.slice(item.start, item.end) === item.label
    ).map((item) =>
      item.all
        ? { start: item.start, end: item.end, all: true }
        : { start: item.start, end: item.end, mid: item.mid }
    );
    if (mentions.length) payload.mentions = mentions;
    const time = Math.max(Date.now(), lastTextTime + 1);
    lastTextTime = time;
    const immediate = transportReady() && !waitingForSession() &&
      !hasQueued(account, chat);
    const message = optimistic(chat, cmd, payload, {
      text,
      replyTo: reply,
      time,
      status: immediate ? "sending" : "queued",
    });
    if (immediate) {
      sendOptimistic(chat, message);
    } else {
      persistOptimistic(chat, message);
      enqueueText(chat, message);
    }
    model.mentionText = "";
    model.mentions = [];
    model.reply = null;
    ctx.setMentionOpen(false);
    ctx.clearComposer();
    ctx.saveComposer();
    ctx.focusComposer();
  }
  return {
    optimistic,
    sendOptimistic,
    retrySend,
    startReply,
    cancelReply,
    submitText,
    flushSendQueue,
  };
}
