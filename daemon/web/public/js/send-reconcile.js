// Centralized send reconciliation lifecycle shared by controller-send and
// controller-state. While a send RPC is in flight, matching own-message echoes
// or history rows are speculative (the daemon may unclaim them if LINE refuses)
// and therefore never retire pending/sending state before the terminal reply.
import { dropRowQuote, mergeMessage, reconcilePending } from "./protocol.js";

const MAX_SENT_CACHE = 500;

export function handOffLocalPreview(
  model,
  requestId,
  message,
  { adopt = true } = {},
) {
  const reqId = String(requestId || "");
  const url = model.localPreviews?.get(reqId);
  if (!url) return;
  model.localPreviews.delete(reqId);
  if (
    adopt && message?.contentType === "IMAGE" && !message.mediaPath &&
    message.id
  ) {
    const msgId = String(message.id);
    const old = model.localPreviews.get(msgId);
    if (old && old !== url) {
      try {
        URL.revokeObjectURL(old);
      } catch { /* ignore */ }
    }
    model.localPreviews.delete(msgId);
    model.localPreviews.set(msgId, url);
    return;
  }
  try {
    URL.revokeObjectURL(url);
  } catch { /* ignore */ }
}

function inFlightSend(model, account, chat, requestId) {
  if (!account || !requestId) return null;
  const entry = model.sending?.get(requestId);
  return entry && entry.account === account && entry.chat === chat
    ? entry
    : null;
}

/** This account's sends that LINE has not echoed back yet. */
export function outgoingMessages(model) {
  return [
    ...(model.queued?.values() ?? []),
    ...[...(model.sending?.values() ?? [])].map((flight) => flight.message),
    ...(model.sent?.values() ?? []),
  ].filter((message) => message?.from === model.account);
}

export function beginSend(model, chat, account, message) {
  const flight = {
    chat,
    account,
    message: { ...message, status: "sending" },
    earlyMessage: null,
  };
  model.sending?.set(message.requestId, flight);
  return flight;
}

export function settleSendSuccess(
  model,
  flight,
  { pendingFor, forgetPending, renderMessages },
) {
  const { chat, account, message } = flight;
  const id = String(message.requestId || "");
  if (model.sending?.get(id) === flight) model.sending.delete(id);
  if (model.queued?.get(id)?.from === account) model.queued.delete(id);
  // Like the panel, a success spends the durable draft immediately, while its
  // bubble stays visible until LINE's echo or refreshed history unless an
  // early echo/history already arrived while in flight.
  const wasPending = pendingFor(chat, account).some((m) => m.requestId === id);
  const matched = flight.earlyMessage;
  forgetPending(chat, id, account);
  if (matched) {
    handOffLocalPreview(model, id, matched, {
      adopt: model.account === account,
    });
  }
  if (model.account !== account) return;
  if (!matched && wasPending) {
    model.sent.set(id, { ...message, status: "sent" });
    if (model.sent.size > MAX_SENT_CACHE) {
      model.sent.delete(model.sent.keys().next().value);
    }
  }
  if (model.active === chat) {
    if (matched) {
      model.messages = model.messages.filter((m) =>
        !(m.pending && m.requestId === id)
      );
      renderMessages("preserve");
      return;
    }
    let found = false;
    const nextMessages = model.messages.map((m) => {
      if (m.pending && m.requestId === id) {
        found = true;
        return { ...m, status: "sent" };
      }
      return m;
    });
    if (
      !found && wasPending &&
      !nextMessages.some((m) => m.from === account && m.requestId === id)
    ) {
      nextMessages.push({ ...message, status: "sent" });
    }
    model.messages = nextMessages;
    renderMessages("preserve");
  }
}

/** True when a failed send may still have reached LINE. */
export function sendUncertain(error) {
  return Boolean(
    error?.ambiguous || error?.code === "LINE_UNREACHABLE" ||
      error?.code === "SEND_FAILED" || !(error?.refused || error?.unsent),
  );
}

export function settleSendFailure(
  model,
  flight,
  error,
  { pendingFor, writePending, renderMessages, displayError },
) {
  const { chat, account, message } = flight;
  const id = String(message.requestId || "");
  if (model.sending?.get(id) === flight) model.sending.delete(id);
  if (model.queued?.get(id)?.from === account) model.queued.delete(id);
  const uncertain = sendUncertain(error);
  const status = uncertain ? "uncertain" : "failed";
  const rows = pendingFor(chat, account);
  const pendingRow = rows.find((m) => m.requestId === id);
  if (!pendingRow) return;
  // A previously published echo can return via replay even after LINE
  // rejected the send. Only an uncertain outcome can still be confirmed.
  const updated = {
    ...pendingRow,
    status,
    refused: !uncertain,
  };
  writePending(
    chat,
    rows.map((m) => (m.requestId === id ? updated : m)),
    account,
  );
  if (model.account === account && model.active === chat) {
    let found = false;
    let nextMessages = model.messages.map((m) => {
      if (m.pending && m.requestId === id) {
        found = true;
        return { ...m, status };
      }
      if (
        !m.pending && m.from === account && String(m.requestId || "") === id
      ) {
        const { requestId: _tentative, ...unclaimed } = m;
        return unclaimed;
      }
      return m;
    });
    if (!found) {
      const restored = updated.id ? updated : { ...message, ...updated };
      nextMessages = mergeMessage(nextMessages, restored, account);
    }
    model.messages = nextMessages;
    renderMessages("preserve");
  }
  if (model.account === account && (error?.refused || error?.unsent)) {
    displayError(error);
  }
}

// Replay preserves the historical claim even if LINE later refused it.
// Fresh history reads the daemon's current request binding instead.
function protectedPending(row, replay) {
  return row.refused ||
    (replay && (row.status === "uncertain" || row.status === "sending"));
}

// Event-stream claims (both live and replayed) may be provisional while the
// daemon's send is still in flight; only a fresh history RPC may retire
// settled uncertain or reloaded sending rows.
export function reconcileOwnMessage(
  model,
  chat,
  message,
  { forgetPending, pendingFor },
) {
  const account = model.account;
  if (!account || !message?.requestId || message.from !== account) return;
  const id = String(message.requestId);
  const flight = inFlightSend(model, account, chat, id);
  if (flight) {
    flight.earlyMessage = message;
    return;
  }
  if (
    pendingFor?.(chat)?.some((row) =>
      row.requestId === id && protectedPending(row, true)
    )
  ) {
    return;
  }
  const sent = model.sent.get(id);
  if (sent?.from === account && sent.chat === chat) {
    model.sent.delete(id);
  }
  const queued = model.queued.get(id);
  if (queued?.from === account && queued.chat === chat) {
    model.queued.delete(id);
  }
  handOffLocalPreview(model, id, message);
  forgetPending(chat, id);
}

export function reconcileOwnHistory(
  model,
  chat,
  rows,
  { pendingFor, writePending, replay = false },
) {
  const account = model.account;
  const pending = pendingFor(chat);
  const protectedIds = new Set(
    pending.filter((row) => protectedPending(row, replay)).map((row) =>
      row.requestId
    ),
  );
  if (account) {
    for (const row of rows) {
      if (row?.from !== account || !row.requestId) continue;
      const id = String(row.requestId);
      const flight = inFlightSend(model, account, chat, id);
      if (flight) {
        flight.earlyMessage = row;
        protectedIds.add(id);
        continue;
      }
      if (protectedIds.has(id)) continue;
      const sent = model.sent.get(id);
      if (sent?.from === account && sent.chat === chat) {
        model.sent.delete(id);
      }
      const queued = model.queued.get(id);
      if (queued?.from === account && queued.chat === chat) {
        model.queued.delete(id);
      }
      handOffLocalPreview(model, id, row);
    }
  }
  const remaining = reconcilePending(pending, rows, account, protectedIds);
  if (remaining !== pending) writePending(chat, remaining);
}

/** Drops recalled or deleted text quoted by this chat's outgoing replies. */
export function dropOutgoingQuotes(model, chat, ids) {
  for (const rows of [model.sent, model.queued]) {
    for (const [id, message] of rows ?? []) {
      if (message.chat === chat) rows.set(id, dropRowQuote(message, ids));
    }
  }
  for (const flight of model.sending?.values() ?? []) {
    if (flight.chat === chat) {
      flight.message = dropRowQuote(flight.message, ids);
    }
  }
}

export function clearAccountSends(model, account) {
  for (const [id, message] of model.sent ?? []) {
    if (message.from === account) model.sent.delete(id);
  }
  for (const [id, entry] of model.sending ?? []) {
    if (entry?.account === account) model.sending.delete(id);
  }
  for (const [id, message] of model.queued ?? []) {
    if (message.from === account) model.queued.delete(id);
  }
}
