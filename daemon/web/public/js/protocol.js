// Pure projections for chat snapshots, event watermarks, messages and pending
// sends.
// No browser or application dependencies.

export function resetBoot(watermark, boot) {
  if (!boot || boot === watermark.boot) return { watermark, changed: false };
  return {
    watermark: { boot, seq: 0, eventsSeen: false },
    changed: Boolean(watermark.boot),
  };
}

export function acceptEvent(watermark, event, boot) {
  if (!event || !Number.isFinite(event.seq)) {
    return { watermark, accepted: false, changed: false };
  }
  const reset = resetBoot(watermark, String(boot || ""));
  if (event.seq <= reset.watermark.seq) {
    return { ...reset, accepted: false };
  }
  return {
    changed: reset.changed,
    accepted: true,
    watermark: { ...reset.watermark, seq: event.seq, eventsSeen: true },
  };
}

export function applyChatState(snapshot, state) {
  const boot = String(state.bootId || "");
  let { chats, chatList, chatBoot, chatRevision } = snapshot;
  if (boot !== chatBoot) {
    chatBoot = boot;
    chatRevision = -1;
  }
  const revision = Number(state.chatsRevision);
  if (!Number.isFinite(revision) || revision >= chatRevision) {
    if (Array.isArray(state.chats)) chats = state.chats.slice();
    chatList = state.chatList || null;
    if (Number.isFinite(revision)) chatRevision = revision;
  }
  return { chats, chatList, chatBoot, chatRevision };
}

export function applyChatPush(snapshot, row, revision, boot) {
  if (
    !row || !row.mid || !snapshot.chatBoot ||
    (boot && String(boot) !== snapshot.chatBoot)
  ) return snapshot;
  const rev = Number(revision);
  if (Number.isFinite(rev) && rev <= snapshot.chatRevision) return snapshot;
  const chats = snapshot.chats.slice();
  const index = chats.findIndex((chat) => String(chat.mid) === String(row.mid));
  if (index < 0) chats.push(row);
  else chats[index] = row;
  chats.sort((a, b) => (Number(b.lastTime) || 0) - (Number(a.lastTime) || 0));
  return {
    ...snapshot,
    chats,
    chatRevision: Number.isFinite(rev) ? rev : snapshot.chatRevision,
  };
}

const OUTGOING_LABEL = {
  STICKER: "[貼圖]",
  IMAGE: "[圖片]",
  VIDEO: "[影片]",
  AUDIO: "[語音]",
};

/**
 * The chat list as it will look once LINE echoes the sends still under way:
 * their chats show the outgoing message and move up at once. The daemon's rows
 * stay untouched, so a refused send only has to leave `outgoing`. Wording
 * follows the daemon's own previews, which replace these rows.
 */
export function projectOutgoing(chats, outgoing) {
  const latest = new Map();
  for (const message of outgoing) {
    const mid = String(message?.chat || ""), time = Number(message?.time || 0);
    if (mid && time >= Number(latest.get(mid)?.time || 0)) {
      latest.set(mid, message);
    }
  }
  if (!latest.size) return chats;
  let changed = false;
  const rows = chats.map((chat) => {
    const message = latest.get(String(chat.mid));
    if (!message || Number(message.time) <= Number(chat.lastTime || 0)) {
      return chat;
    }
    changed = true;
    return {
      ...chat,
      lastFrom: "我",
      lastText: OUTGOING_LABEL[message.contentType] || message.text ||
        message.fileName || "",
      lastTime: message.time,
    };
  });
  return changed
    ? rows.sort((a, b) => Number(b.lastTime || 0) - Number(a.lastTime || 0))
    : chats;
}

// The daemon's category names in display order; absent when there are none.
export function categoryNames(state) {
  return Array.isArray(state?.categories)
    ? state.categories.filter((name) => typeof name === "string" && name)
    : [];
}

// Pinned chats lead, in recency order; then one group per category, in the
// daemon's order; then chats with unread messages that are not muted; then
// the rest; then the official accounts. An official account with unread
// messages that is not muted is listed with the other unread chats, since its
// own group is at the end of the list. `raisedMid` stays there after it is
// read, unless it is muted.
// Hidden chats appear only in a search, after the uncategorized ones. A pinned
// chat stays in the pinned group, a categorized chat stays in its category,
// and a chat whose category is not listed counts as uncategorized.
export function groupChats(
  chats,
  query,
  unreadOnly = false,
  keepMid = "",
  categories = [],
  raisedMid = "",
) {
  const search = String(query || "").trim().toLowerCase();
  const keep = String(keepMid || "");
  const raised = String(raisedMid || "");
  const pinned = [], hidden = [], unread = [], rest = [], official = [];
  const sections = categories.map((name) => ({ name, chats: [] }));
  const byName = new Map(sections.map((section) => [section.name, section]));
  for (const chat of chats) {
    if (
      unreadOnly && !(Number(chat.unread || 0) > 0) &&
      (!keep || String(chat.mid) !== keep)
    ) continue;
    if (search) {
      const haystack = `${chat.name || chat.mid} ${chat.lastFrom || ""} ${
        chat.lastText || ""
      }`.toLowerCase();
      if (!haystack.includes(search)) continue;
    }
    const section = byName.get(chat.category);
    if (chat.hidden) hidden.push(chat);
    else if (chat.pinned) pinned.push(chat);
    else if (section) section.chats.push(chat);
    else if (!chat.muted && Number(chat.unread || 0) > 0) unread.push(chat);
    else if (
      chat.official === true &&
      (chat.muted || !raised || String(chat.mid) !== raised)
    ) official.push(chat);
    else rest.push(chat);
  }
  return {
    pinned,
    sections,
    rest: search ? unread.concat(rest, hidden) : unread.concat(rest),
    official,
  };
}

// The groups in display order, as one list.
export function flattenGroups(groups) {
  return groups.pinned.concat(
    ...groups.sections.map((section) => section.chats),
    groups.rest,
    groups.official,
  );
}

export function visibleChats(
  chats,
  query,
  unreadOnly = false,
  keepMid = "",
  categories = [],
) {
  return flattenGroups(
    groupChats(chats, query, unreadOnly, keepMid, categories),
  );
}

export function compareMessages(a, b) {
  const time = Number(a.time || 0) - Number(b.time || 0);
  if (time) return time;
  const x = String(a.id || ""), y = String(b.id || "");
  return x.length - y.length || x.localeCompare(y);
}

// The count is captured when the chat opens, before history marks it read.
export function firstUnreadIndex(messages, unread, myMid) {
  const rows = Array.isArray(messages) ? messages : [];
  let left = Number(unread) || 0;
  if (left <= 0) return -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    const message = rows[i];
    if (
      !message || message.pending ||
      ["CHATEVENT", "POSTNOTIFICATION"].includes(message.contentType) ||
      String(message.from || "") === myMid
    ) continue;
    if (--left === 0) return i;
  }
  return -1;
}

export function mergeMessage(rows, message, myMid) {
  if (!message?.id) return rows;
  const id = String(message.id), requestId = String(message.requestId || "");
  const next = [];
  let sorted = true;
  for (const row of rows) {
    if (
      String(row.id) === id ||
      (message.from === myMid && requestId && row.pending &&
        row.requestId === requestId)
    ) continue;
    if (sorted && next.length && compareMessages(next.at(-1), row) > 0) {
      sorted = false;
    }
    next.push(row);
  }
  if (sorted && (!next.length || compareMessages(next.at(-1), message) <= 0)) {
    next.push(message);
    return next;
  }
  next.push(message);
  return next.sort(compareMessages);
}

export function mergeHistory(rows, fresh, myMid) {
  // Match successive mergeMessage calls, including last-copy wins and echoes
  // that retire a pending send. Sort the merged page only once.
  const ids = new Set(), requests = new Set(), additions = [];
  for (let i = fresh.length - 1; i >= 0; i--) {
    const message = fresh[i];
    if (!message?.id) continue;
    const id = String(message.id);
    if (!ids.has(id) && !(message.pending && requests.has(message.requestId))) {
      additions.push(message);
    }
    ids.add(id);
    const requestId = String(message.requestId || "");
    if (message.from === myMid && requestId) requests.add(requestId);
  }
  if (!ids.size) return rows.slice();
  const kept = rows.filter((row) =>
    !ids.has(String(row.id)) && !(row.pending && requests.has(row.requestId))
  );
  return kept.concat(additions.reverse()).sort(compareMessages);
}

// Keep a contiguous suffix of server messages. Pending rows cannot be fetched
// with a history cursor and therefore remain outside the limit.
/**
 * @template {{ id?: string | number, pending?: boolean }} T
 * @param {T[]} rows
 * @param {number} limit
 * @param {Set<string>} protectedIds
 * @param {number} [maxRemove]
 * @returns {T[]}
 */
export function trimHistory(rows, limit, protectedIds, maxRemove = Infinity) {
  // The daemon pages by numeric LINE id, while the view sorts by time first.
  // Only cut when those orders agree, so `before` cannot skip a removed row.
  let previous = "", count = 0;
  for (const row of rows) {
    if (row.pending) continue;
    const id = String(row.id || "");
    if (!/^(0|[1-9]\d*)$/.test(id)) return rows;
    if (
      previous && (id.length < previous.length ||
        (id.length === previous.length && id <= previous))
    ) return rows;
    previous = id;
    if (!protectedIds.has(id)) count++;
  }
  let excess = Math.min(count - limit, maxRemove), cut = 0;
  if (excess <= 0) return rows;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.pending) continue;
    const id = String(row.id || "");
    // Crossing a protected row would leave a gap that `before` cannot fill.
    if (!id || protectedIds.has(id)) return rows;
    if (--excess === 0) {
      cut = i + 1;
      break;
    }
  }
  return rows.filter((row, index) => index >= cut || row.pending);
}

export function reconcilePending(pending, rows, myMid, keepRequestIds) {
  const delivered = new Set(
    rows.filter((m) =>
      m?.from === myMid && m.requestId &&
      !keepRequestIds?.has(String(m.requestId))
    ).map((m) => String(m.requestId)),
  );
  return delivered.size
    ? pending.filter((m) => !delivered.has(m.requestId))
    : pending;
}

/** A person's name, or nothing: the daemon sends an id it could not resolve. */
export function personName(name) {
  const text = String(name || "").trim();
  return /^[ucr][0-9a-f]{32}$/i.test(text) ? "" : text;
}

/** The row of a reaction type. A LINE emoji, `sticon:<pack>:<id>`, has its
    picture there, as in the daemon's rows. */
function ownReaction(type) {
  const [, pack, id] =
    /^sticon:([0-9A-Za-z]{1,64}):([0-9A-Za-z]{1,32})$/.exec(type) || [];
  return {
    type,
    ...(id && {
      url:
        `https://stickershop.line-scdn.net/sticonshop/v1/sticon/${pack}/android/${id}.png`,
    }),
    count: 1,
    mine: true,
  };
}

/** A message's reactions once the reader picks `type`, or takes theirs back
    with "UNDO". Everyone has one at most, so a new one replaces the last. */
export function withOwnReaction(reactions, type) {
  const rest = (Array.isArray(reactions) ? reactions : []).flatMap((item) => {
    if (!item.mine) return [item];
    const count = Number(item.count || 0) - 1;
    return count > 0 ? [{ ...item, count, mine: false }] : [];
  });
  if (type === "UNDO") return rest;
  return rest.some((item) => item.type === type)
    ? rest.map((item) =>
      item.type === type
        ? { ...item, count: Number(item.count || 0) + 1, mine: true }
        : item
    )
    : [...rest, ownReaction(type)];
}

/** What a reply to `message` keeps of it, in the shape of the daemon's
    `replyTo`. */
export function quoteOf(message) {
  const quote = {
    id: String(message.id),
    fromName: String(message.fromName || ""),
    text: String(message.text || message.altText || ""),
  };
  if (message.unsent) return quote;
  if (message.contentType) quote.contentType = String(message.contentType);
  if (message.stickerUrl) quote.stickerUrl = String(message.stickerUrl);
  return quote;
}
const quoteLabels = {
  IMAGE: "image",
  VIDEO: "video",
  STICKER: "sticker",
  AUDIO: "voiceMessage",
  FILE: "file",
  LOCATION: "location",
};
/** The words of a quote. A photo or a sticker has none, so its kind is named. */
export function quoteExcerpt(quote, t) {
  const type = String(quote.contentType || "");
  return quote.text ||
    t(Object.hasOwn(quoteLabels, type) ? quoteLabels[type] : "message");
}
// A reply keeps an excerpt of the message it quotes. Drop that copy too when
// the original is recalled or deleted; the id still marks it as a reply.
// Each returns its argument when nothing in it quotes one of `ids`.
export function dropQuote(quote, ids) {
  return quote && ids.has(String(quote.id)) &&
      Object.keys(quote).some((key) => key !== "id" && quote[key])
    ? { id: quote.id }
    : quote;
}
export function dropRowQuote(row, ids) {
  const replyTo = dropQuote(row?.replyTo, ids);
  return replyTo === row?.replyTo ? row : { ...row, replyTo };
}
export function dropQuotedText(rows, ids) {
  const next = rows.map((row) => dropRowQuote(row, ids));
  return next.some((row, i) => row !== rows[i]) ? next : rows;
}

export function applyEvent(rows, event, myMid, readerCount = 0) {
  if (event.kind === "message" && event.message) {
    return mergeMessage(rows, event.message, myMid);
  }
  if (event.kind === "history" && Array.isArray(event.messages)) {
    return mergeHistory(rows, event.messages, myMid);
  }
  if (event.kind === "edit" && event.message) {
    const index = rows.findIndex((m) =>
      String(m.id) === String(event.message.id)
    );
    if (index < 0) return rows;
    const next = rows.slice();
    next[index] = event.message;
    return next;
  }
  if (event.kind === "deleteMessage" && event.messageId) {
    const id = String(event.messageId);
    return dropQuotedText(
      rows.filter((m) => String(m.id) !== id),
      new Set([id]),
    );
  }
  if (event.kind === "deleteChat") {
    return [];
  }
  if (event.kind === "reaction") {
    return rows.map((m) =>
      String(m.id) === String(event.messageId)
        ? {
          ...m,
          reactions: Array.isArray(event.reactions) ? event.reactions : [],
        }
        : m
    );
  }
  if (event.kind === "unsend") {
    const id = String(event.messageId);
    return dropQuotedText(rows, new Set([id])).map((m) =>
      String(m.id) === id
        ? {
          ...m,
          text: "",
          unsent: true,
          hasMedia: false,
          mediaState: "unsent",
          stickerUrl: undefined,
          stickerSoundUrl: undefined,
          stickerPackageId: undefined,
          flexImages: undefined,
          flexText: undefined,
          flexLinks: undefined,
          richImage: undefined,
          altText: undefined,
          mentions: undefined,
          sticons: undefined,
          reactions: undefined,
          readBy: undefined,
        }
        : m
    );
  }
  if (event.kind === "read" && event.by !== myMid) {
    const index = rows.findIndex((m) => String(m.id) === String(event.upTo));
    if (index < 0 || !event.by) return rows;
    // A peer can advance past many incoming messages without reading any
    // new outgoing ones. Preserve identity until a row actually changes.
    let next = rows;
    for (let i = 0; i <= index; i++) {
      const m = rows[i];
      if (m.from !== myMid || m.pending) continue;
      const seen = Array.isArray(m.readSeen) ? m.readSeen : [];
      if (seen.includes(event.by)) continue;
      if (next === rows) next = rows.slice();
      const readSeen = [...seen, event.by];
      const count = Math.max(Number(m.readBy?.count || 0), readSeen.length);
      next[i] = {
        ...m,
        readSeen,
        readBy: { count, all: readerCount > 0 && count >= readerCount },
      };
    }
    return next;
  }
  return rows;
}
