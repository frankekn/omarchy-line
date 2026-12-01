// Keep the pointer fixtures independent of the stub's delayed read updates.
export function withoutReadUpdates(frame, connection) {
  if (frame.cmd === "history" && frame.markRead) {
    connection.server.send(JSON.stringify({ ...frame, markRead: false }));
    return false;
  }
  if (frame.cmd === "markRead") {
    connection.socket.send(JSON.stringify({
      id: frame.id,
      ok: true,
      data: { marked: false },
    }));
    return false;
  }
  return true;
}

// Executed inside the page to inspect durable state, independently of the
// live application model. Legacy fixtures seed v1 to exercise migration.
export function storedDrafts() {
  const drafts = Object.create(null);
  for (const [key, raw] of Object.entries(localStorage)) {
    const prefix = "enil.web.draft.v2:";
    if (!key.startsWith(prefix)) continue;
    const [account, chat, requestId] = key.slice(prefix.length).split(":").map(
      decodeURIComponent,
    );
    const chats = drafts[account] ??= Object.create(null);
    const draft = chats[chat] ??= { pending: [] };
    if (requestId) draft.pending.push(JSON.parse(raw));
    else Object.assign(draft, JSON.parse(raw));
  }
  return drafts;
}
