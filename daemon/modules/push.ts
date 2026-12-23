/**
 * The push-fed path: a pushed message becomes a ring entry and a chat-list
 * summary (prepareIncomingMessage/onIncomingMessage), and the raw operation
 * stream folds read receipts, reactions and unsends into local state
 * (enil:readop block, onTalkOp). History pages call loadReadRange to seed the
 * read ranges once per open chat.
 *
 * Dependency direction: imports from below -- messages (conversion, preview),
 * refresh (rounds, dirty set), caches, names, state, session, text, protocol,
 * chatsummary, notices. Nothing in this module is imported from above it.
 */
import { summaryMessageIsCurrent } from "../chatsummary.ts";
import {
  capCursors,
  capMap,
  capUnsentBeforePublication,
  cursors,
  finishIncomingMessage,
  isMe,
  limiter,
  memberCache,
  nameCache,
  pendingIncomingMessages,
  REACTION_CACHE_MAX,
  reactionsBeforePublication,
  reactionsByMessage,
  readIndex,
  readRanges,
  rememberBoxCursor,
  rememberGoneMedia,
  replySources,
  unsentBeforePublication,
} from "./caches.ts";
import {
  cacheMedia,
  finalizeMessageState,
  hydrateLocalMediaState,
  pushedPreviewText,
  toPluginMessage,
} from "./messages.ts";
import {
  localDeletes,
  MEDIA_AUTO_DOWNLOAD_MODE,
  MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
  messageStore,
  sentRequests,
} from "./env.ts";
import {
  createMediaArchiveQueue,
  isE2eeRaw,
  planAutoDownloads,
} from "./media-archive.ts";
import { chatEventPeople } from "./chatevent.ts";
import { invalidateName, onNameChanged, warmNames } from "./names.ts";
import { publishNotice } from "./notices.ts";
import {
  bumpChatsRevision,
  chats,
  chatSummaryStore,
  chatSummaryVersions,
  dirtyMids,
  me,
  pushEvent,
  scheduleStateWrite,
  setChats,
} from "./state.ts";
import { scheduleRefresh, setForceFullRefresh } from "./refresh.ts";
import { haltForRestriction, restriction } from "./restriction.ts";
import {
  automaticWorkSignal,
  client,
  sessionGeneration,
  sessionIsCurrent,
} from "./session.ts";
import { classifyLoginError, errorLine, UNSENT_TEXT } from "./text.ts";
import {
  applyReaction,
  asMessageId,
  callOpLine,
  chatMidOf,
  readRangeToMap,
  summariseReactions,
  talkMetadataChange,
  talkOpEvent,
  talkOpNeedsFullSync,
} from "./protocol.ts";
import type { RawOperationFields } from "./protocol.ts";
import type { Client } from "@evex/linejs";
import type {
  Json,
  PluginChat,
  PluginEvent,
  PluginMessage,
  TalkMsg,
} from "./types.ts";

/**
 * A pushed message becomes a ring entry carrying exactly what `history` would
 * have returned for it, so the panel appends one bubble instead of re-fetching
 * a page. Its own errors are swallowed: the caller is the push loop, and one
 * malformed message must not stop the next one arriving.
 */
// enil:pushsummary-begin
type ChatSummary = Pick<PluginChat, "lastText" | "lastTime" | "lastFrom">;

function chatSummaryChanged(
  previous: ChatSummary,
  next: ChatSummary,
): boolean {
  if (next.lastTime < previous.lastTime) return false;
  return previous.lastText !== next.lastText ||
    previous.lastTime !== next.lastTime ||
    previous.lastFrom !== next.lastFrom;
}

// summaryMessageIsCurrent moved verbatim to daemon/chatsummary.ts and is
// imported above; the slice test that drives it imports the module directly.

function provisionalChatName(
  chat: string,
  sender: string,
  senderName: string,
  cachedName?: string,
): string {
  if (cachedName) return cachedName;
  return chat.startsWith("u") && sender === chat && senderName
    ? senderName
    : chat;
}
// enil:pushsummary-end

export const INCOMING_PREVIEW_QUEUE_MAX = 12;

const incomingPreviewLimit = limiter(2);

export const mediaArchiveQueue = createMediaArchiveQueue<Client, TalkMsg>({
  limit: incomingPreviewLimit,
  isRestricted: () => restriction !== null,
  isSessionCurrent: sessionIsCurrent,
  workSignal: automaticWorkSignal,
  isRecalled: (id) =>
    Boolean(
      cursors.get(id)?.unsent ||
        cursors.get(id)?.deleted ||
        unsentBeforePublication.has(id),
    ),
  fetchMedia: (tm, id, preview, signal) =>
    cacheMedia(tm, id, preview, false, signal),
  classifyError: classifyLoginError,
  onRestricted: haltForRestriction,
  onGone: rememberGoneMedia,
});

function enqueueAutoDownloads(
  tm: TalkMsg,
  message: PluginMessage,
  raw: unknown,
  owner: Client,
  generation: number,
): void {
  const plan = planAutoDownloads(
    {
      id: message.id,
      contentType: message.contentType,
      mediaState: message.mediaState,
      previewable: !!message.previewable,
      fileSize: message.fileSize,
      isE2ee: isE2eeRaw(raw),
      hasCachedPreview: !!message.mediaPath,
    },
    {
      mode: MEDIA_AUTO_DOWNLOAD_MODE,
      videoMaxBytes: MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
    },
  );
  if (plan.preview) {
    mediaArchiveQueue.enqueue(tm, message.id, true, owner, generation);
  }
  if (plan.original) {
    mediaArchiveQueue.enqueue(tm, message.id, false, owner, generation);
  }
}

async function prepareIncomingMessage(
  tm: TalkMsg,
  owner: Client | null = client,
  generation: number = sessionGeneration,
): Promise<{
  prepared: {
    raw: TalkMsg["raw"];
    chat: string;
    message: PluginMessage;
    tm: TalkMsg;
  } | null;
  error?: unknown;
  chat?: string;
}> {
  let chat = "";
  try {
    if (!owner || !sessionIsCurrent(owner, generation)) {
      return { prepared: null };
    }
    const raw = tm.raw;
    chat = chatMidOf(raw, String(me.mid ?? "")) ?? "";
    if (!chat) return { prepared: null };
    if (String(raw.contentType) === "CHATEVENT") {
      await warmNames(chatEventPeople(
        (raw.contentMetadata ?? {}) as Json,
        String(raw.from ?? ""),
      ));
      if (!sessionIsCurrent(owner, generation)) return { prepared: null };
    }
    const message = await toPluginMessage(
      tm,
      chat,
      false,
      owner,
      generation,
      true,
    );
    if (!sessionIsCurrent(owner, generation)) return { prepared: null };
    await hydrateLocalMediaState(message);
    if (!sessionIsCurrent(owner, generation)) return { prepared: null };
    return { prepared: { raw, chat, message, tm } };
  } catch (error) {
    // Settle immediately so conversion work started behind an older message
    // can never become an unhandled rejection while publication waits.
    // Do not wait behind an earlier conversion to halt a restricted session.
    if (
      owner && sessionIsCurrent(owner, generation) && !restriction &&
      classifyLoginError(error) === "restricted"
    ) haltForRestriction(error);
    return { prepared: null, error, chat };
  }
}

function recoverPush(
  error: unknown,
  owner: Client | null,
  generation: number,
  chat?: string,
): void {
  if (!owner || !sessionIsCurrent(owner, generation) || restriction) return;
  if (classifyLoginError(error) === "restricted") {
    haltForRestriction(error);
    return;
  }
  // An edit can change the preview without changing its cache key. An
  // in-flight round may already have copied the old entry into its next cache.
  chatSummaryStore.chatMetadataEpoch++;
  if (chat) chatSummaryStore.summaryCache.delete(chat);
  else chatSummaryStore.summaryCache.clear();
  setForceFullRefresh(true);
  scheduleRefresh();
}

async function onIncomingMessage(
  incomingId: string,
  preparedWork: ReturnType<typeof prepareIncomingMessage>,
  owner: Client | null = client,
  generation: number = sessionGeneration,
): Promise<void> {
  let affectedChat: string | undefined;
  try {
    const result = await preparedWork;
    affectedChat = result.prepared?.chat ?? result.chat;
    if ("error" in result) throw result.error;
    if (!result.prepared || !owner || !sessionIsCurrent(owner, generation)) {
      return;
    }
    const { raw, chat, message, tm } = result.prepared;
    // Raw operations are delivered before the asynchronously converted
    // message event. A recall can therefore overtake this queued conversion;
    // retain that tombstone even when no cursor existed when the op arrived.
    if (unsentBeforePublication.has(message.id)) {
      const cursor = cursors.get(message.id);
      if (cursor) cursors.set(message.id, { ...cursor, unsent: true });
      reactionsByMessage.delete(message.id);
      replySources.delete(message.id);
      return;
    }
    const myMid = String(me.mid ?? "");
    if (localDeletes.isMessageHidden(myMid, chat, message.id, message.time)) {
      return;
    }
    if (localDeletes.reviveChat(myMid, chat)) {
      void localDeletes.save();
    }
    finalizeMessageState(message, raw, chat);
    if (isMe(message.from) && !message.requestId) {
      // Only here, on the live push: an own message that overtook its send's
      // reply, or whose reply never came, is matched to the send by content.
      const meta = (raw.contentMetadata ?? {}) as Json;
      const requestId = sentRequests.claim(chat, {
        id: message.id,
        time: message.time,
        contentType: message.contentType,
        text: message.text,
        sticker: typeof meta.STKID === "string" ? meta.STKID : undefined,
      });
      if (requestId) message.requestId = requestId;
    }
    // The persistent store sees everything the wire hands us: this message
    // now answers locally instead of paying a round trip on the next open.
    messageStore.append(myMid, chat, [raw]);
    const pushedCursor = cursors.get(message.id);
    if (pushedCursor) rememberBoxCursor(chat, pushedCursor);
    // Push already tells us enough to update the visible summary immediately.
    // Leave unread untouched; the following full refresh remains the server
    // authority for counts and reconciles anything the operation omitted.
    const at = chats.findIndex((row) => row.mid === chat);
    const cached = chatSummaryStore.summaryCache.get(chat);
    const lastText = pushedPreviewText(message, raw, isMe(message.from));
    const lastTime = message.time;
    const lastFrom = isMe(message.from) ? "我" : message.fromName;
    let publishedSummary = false;
    let repaintedRow = false;
    let repaintedChat: PluginChat | null = null;
    if (at >= 0) {
      const previous = chats[at];
      const identityIsCurrent = summaryMessageIsCurrent(
        previous.lastTime,
        lastTime,
        chatSummaryStore.chatSummaryMessageIds.get(chat),
        message.id,
      );
      if (
        identityIsCurrent &&
        chatSummaryChanged(previous, { lastText, lastTime, lastFrom })
      ) {
        const rows = chats.slice();
        const updated = { ...previous, lastText, lastTime, lastFrom };
        rows[at] = updated;
        setChats(rows.sort((a, b) => b.lastTime - a.lastTime));
        bumpChatsRevision(updated);
        publishedSummary = true;
        repaintedRow = true;
        repaintedChat = updated;
      } else if (identityIsCurrent) {
        // An exact duplicate can still carry the id needed to match a later
        // recall of the summary currently shown in the chat list.
        publishedSummary = true;
        repaintedChat = previous;
      }
    } else {
      // A push can introduce a chat that was absent from the boxes snapshot
      // currently being built. Publish a complete provisional row so that
      // reconciliation can retain it even if the compensating fetch fails.
      const row = {
        mid: chat,
        name: provisionalChatName(
          chat,
          message.from,
          message.fromName,
          nameCache.get(chat),
        ),
        unread: isMe(message.from) ? 0 : 1,
        lastText,
        lastTime,
        lastFrom,
      };
      setChats([row, ...chats].sort((a, b) => b.lastTime - a.lastTime));
      bumpChatsRevision(row);
      publishedSummary = true;
    }
    if (publishedSummary) {
      if (message.id) {
        chatSummaryStore.chatSummaryMessageIds.set(chat, message.id);
      } else if (repaintedRow || repaintedChat === null) {
        chatSummaryStore.chatSummaryMessageIds.delete(chat);
      }
    }
    // A replay of the original send can follow a confirmed edit. Equal id
    // and time do not tell us which version of the text is authoritative.
    const conflictsWithCache = cached?.lastMessageId === message.id &&
      cached.chat.lastTime === lastTime && cached.chat.lastText !== lastText;
    const canSettleLocally = Boolean(message.id) && repaintedChat !== null &&
      cached !== undefined && !conflictsWithCache && publishedSummary &&
      !message.decryptFailed;
    const priorEntry = dirtyMids.get(chat);
    // Keep priorDebt -> owesOne -> dirtyMids.set ordering (pinned by tests).
    const priorDebt = dirtyMids.get(chat)?.pending ?? 0;
    const owesOne = repaintedRow && !isMe(message.from);
    const nextPending = priorDebt + (owesOne ? 1 : 0);
    if (!priorEntry && repaintedChat && canSettleLocally && nextPending === 0) {
      chatSummaryStore.summaryCache.set(chat, {
        lastMessageId: message.id,
        chat: repaintedChat,
      });
      if (repaintedRow) scheduleStateWrite();
    } else {
      chatSummaryStore.summaryCache.delete(chat);
      // A delayed push (even a complete repaint) cannot discharge a
      // refreshChat request for the server's latest message.
      const local = canSettleLocally && (!priorEntry || priorEntry.local);
      dirtyMids.set(chat, {
        reason: "message",
        pending: nextPending,
        ...(local ? { local: true } : {}),
      });
      if (repaintedRow && local && nextPending === 0) scheduleStateWrite();
      scheduleRefresh();
    }
    chatSummaryStore.chatSummaryEpoch++;
    // Map#set does not refresh insertion order. Move an existing chat to the
    // end so the cap removes the least recently changed summary.
    chatSummaryVersions.delete(chat);
    chatSummaryVersions.set(chat, chatSummaryStore.chatSummaryEpoch);
    chatSummaryStore.capChatSummaryVersions();
    pushEvent({
      kind: "message",
      chat,
      message,
    });
    enqueueAutoDownloads(tm, message, raw, owner, generation);
  } catch (e) {
    recoverPush(e, owner, generation, affectedChat);
    console.error("[event] message:", errorLine(e));
  } finally {
    finishIncomingMessage(incomingId, owner, generation);
    capUnsentBeforePublication();
  }
}

/**
 * A pushed message the sender rewrote. Conversion is the same work an
 * incoming message gets -- the panel needs the full replacement, mentions
 * and all. What is different is everything around it: an edit carries no
 * unread change, never creates a chat row, and must not move the row's
 * lastTime (the list is sorted by it and the message kept its own
 * createdTime), so the summary is repainted only when the row is showing
 * this very message.
 */
async function onEditedMessage(
  preparedWork: ReturnType<typeof prepareIncomingMessage>,
  owner: Client | null = client,
  generation: number = sessionGeneration,
): Promise<void> {
  let affectedChat: string | undefined;
  try {
    const result = await preparedWork;
    affectedChat = result.prepared?.chat ?? result.chat;
    if ("error" in result) throw result.error;
    if (!result.prepared || !owner || !sessionIsCurrent(owner, generation)) {
      return;
    }
    const { raw, chat, message } = result.prepared;
    const myMid = String(me.mid ?? "");
    if (localDeletes.isMessageHidden(myMid, chat, message.id, message.time)) {
      return;
    }
    // The ordered fields finalizeMessageState derives were deferred during
    // conversion, so an edit has to run it too. The reaction bar it rebuilds
    // rides on raw.reactions, though, and nothing says an edit op echoes the
    // bar -- snapshot the one already cached so a bare payload cannot wipe
    // reactions that did not change.
    const knownBar = reactionsByMessage.get(message.id);
    finalizeMessageState(message, raw, chat);
    if (!raw.reactions && knownBar?.size) {
      reactionsByMessage.set(message.id, knownBar);
      const bar = summariseReactions(knownBar, myMid);
      if (bar.length) message.reactions = bar;
    }
    // The op is itself the edit; belt for a payload whose marker was dropped.
    message.edited = true;
    // The edit op carries the whole rewritten message -- last line wins, so
    // an append is all the store needs.
    messageStore.append(myMid, chat, [raw]);
    const at = chats.findIndex((row) => row.mid === chat);
    const summaryId = chatSummaryStore.chatSummaryMessageIds.get(chat);
    if (
      at >= 0 &&
      (summaryId
        ? summaryId === message.id
        : chats[at].lastTime === message.time)
    ) {
      const lastText = pushedPreviewText(message, raw, isMe(message.from));
      if (chats[at].lastText !== lastText) {
        const rows = chats.slice();
        rows[at] = { ...rows[at], lastText };
        setChats(rows);
        bumpChatsRevision(rows[at]);
      }
      if (message.id && !summaryId) {
        chatSummaryStore.chatSummaryMessageIds.set(chat, message.id);
      }
      chatSummaryStore.summaryCache.delete(chat);
      chatSummaryStore.chatSummaryEpoch++;
      chatSummaryVersions.delete(chat);
      chatSummaryVersions.set(chat, chatSummaryStore.chatSummaryEpoch);
      chatSummaryStore.capChatSummaryVersions();
    }
    pushEvent({ kind: "edit", chat, message });
  } catch (e) {
    recoverPush(e, owner, generation, affectedChat);
    console.error("[event] edit:", errorLine(e));
  }
}

// The block between the enil:readop markers is sliced out verbatim by
// daemon/reaction_test.ts on top of stub state; asMessageId comes from the
// readrange block, which the test loads next to it for the same reason talkop
// is loaded on top of reactions.
// enil:readop-begin
/**
 * One read operation folded into readRanges; the return value is the event the
 * panel should hear, null when there is nothing to say. The maps are the
 * daemon's own readRanges/readIndex -- the test supplies stand-ins -- and
 * asMessageId is the readrange block's. Typed structurally so the slice needs
 * no TalkOp: only the fields a read op carries.
 */
function applyReadOp(
  ev: { chat: string; messageId: string; by?: string },
): Omit<PluginEvent, "seq" | "at"> | null {
  const upTo = asMessageId(ev.messageId);
  const by = ev.by ?? "";
  if (upTo === null || !by) return null;
  let lastRead = readRanges.get(ev.chat);
  if (!lastRead) readRanges.set(ev.chat, lastRead = new Map());
  // A reconnect replays the backlog, so an op can be older than what we
  // already know; 已讀 only ever moves forward.
  const prev = lastRead.get(by);
  if (prev !== undefined && prev >= upTo) return null;
  lastRead.set(by, upTo);
  readIndex.delete(ev.chat);
  // op 40 (SEND_CHAT_CHECKED) is decoded with by=ourselves: its cursor says
  // "we read theirs, elsewhere" and is real state -- history rendering uses it
  // -- but it is never "someone read ours", so the panel must not hear it as
  // an event. Announced, a 1:1 would paint our own bubbles 已讀: on the
  // phone's read, on our own markRead's echo, or replayed old from the event
  // ring. readIndexFor already drops us when it builds the index, so keeping
  // the range costs nothing and a peer's op 55 is announced as before.
  if (by === String(me.mid ?? "")) return null;
  return { kind: "read", chat: ev.chat, by, upTo: ev.messageId };
}
// enil:readop-end

/** Read receipts, reactions and unsends, off the raw operation stream. */
function onTalkOp(op: RawOperationFields): void {
  try {
    // A chat rename or contact display-name change does not change the newest
    // message id, which is the summary cache key. Invalidate metadata from the
    // raw operation so the next bounded refresh resolves the new label.
    const metadata = talkMetadataChange(op, String(me.mid ?? ""));
    if (metadata?.kind === "chat") {
      invalidateName(metadata.mid);
      chatSummaryStore.summaryCache.delete(metadata.mid);
      chatSummaryStore.chatSummaryEpoch++;
      chatSummaryStore.chatMetadataEpoch++;
      // A name is row metadata the incremental round never re-resolves on a
      // branch of its own; the next round answers the whole list instead.
      setForceFullRefresh(true);
      scheduleRefresh();
    } else if (metadata?.kind === "profile") {
      invalidateName(metadata.mid);
      memberCache.clear();
      // The changed user may be the sender shown by any group summary. These
      // operations are rare, so clearing the bounded cache is both exact and
      // cheaper than adding permanent profile watchers per row.
      chatSummaryStore.summaryCache.clear();
      chatSummaryStore.chatSummaryEpoch++;
      chatSummaryStore.chatMetadataEpoch++;
      setForceFullRefresh(true);
      scheduleRefresh();
    }
    const call = callOpLine(op);
    if (call) console.log(call);
    // The server says our view is inconsistent. Only the full round's
    // box.unreadCount can settle what it saw -- the same answer an
    // own-device read gets below.
    if (talkOpNeedsFullSync(op)) {
      setForceFullRefresh(true);
      scheduleRefresh();
      return;
    }
    const ev = talkOpEvent(op, String(me.mid ?? ""));
    if (!ev) return;

    if (ev.kind === "read") {
      const myMid = String(me.mid ?? "");
      // Taken before applyReadOp moves it: whether our own cursor advanced is
      // the whole question below.
      const prevMine = ev.by === myMid
        ? readRanges.get(ev.chat)?.get(myMid)
        : undefined;
      // The ranges take every read, ours included; whether the panel hears
      // about it is applyReadOp's call, and ours is the one it withholds.
      const push = applyReadOp(ev);
      // op 40 (SEND_CHAT_CHECKED) arrives as by=ourselves: we read the chat on
      // another device, and the server's unread count moved with no per-box
      // source able to say by how much -- the full round's box.unreadCount is
      // the only authority, exactly as for our own markRead. An incremental
      // round would otherwise pay the next push's pending onto the stale count
      // (5 shown, the phone reads, server 0, +1 arrives, shows 6 instead of 1).
      // A peer's op 55 never moves our unread and keeps the incremental path.
      //
      // Only when the cursor actually moved, though. markChatRead records the
      // cursor it sent, so the echo of our own check -- and a replayed or
      // duplicate op -- lands at or behind it: that read is already booked
      // (its round is already scheduled by the send), and forcing another
      // full round for it doubled the getMessageBoxes cost of every message
      // read in an open chat. A real read elsewhere always moves it forward.
      // An id that does not parse proves nothing, so it keeps the old answer.
      const upTo = asMessageId(ev.messageId);
      if (
        ev.by === myMid &&
        (upTo === null || prevMine === undefined || prevMine < upTo)
      ) {
        setForceFullRefresh(true);
        scheduleRefresh();
      }
      // A read on another device clears the phone. Same rule as above: the
      // echo of our own markRead has already cleared it (markChatRead), and
      // a replayed old op has nothing newer to clear.
      if (
        ev.by === myMid && upTo !== null &&
        (prevMine === undefined || prevMine < upTo)
      ) {
        publishNotice({ kind: "clear", chat: ev.chat, upTo: ev.messageId });
      }
      if (push) pushEvent(push);
      return;
    }

    if (ev.kind === "reaction") {
      // An op carries one person's new choice, never the bar; the panel wants
      // the bar. Starting from an empty map when the message was never
      // rendered here is the honest answer -- it is what this process knows --
      // and the next history load replaces it with LINE's own list.
      const byUser = reactionsByMessage.get(ev.messageId) ??
        new Map<string, string>();
      applyReaction(byUser, ev.by ?? "", ev.reaction ?? "");
      if (pendingIncomingMessages.has(ev.messageId) && ev.by) {
        const queued = reactionsBeforePublication.get(ev.messageId) ??
          new Map<string, string>();
        // Keep the raw operation, including UNDO, so conversion can apply it
        // after seeding the older reaction snapshot carried by the message.
        queued.set(ev.by, ev.reaction ?? "");
        reactionsBeforePublication.set(ev.messageId, queued);
      }
      if (byUser.size) {
        reactionsByMessage.set(ev.messageId, byUser);
        capMap(reactionsByMessage, REACTION_CACHE_MAX);
      } else {
        reactionsByMessage.delete(ev.messageId);
      }
      // Ops carry deltas, not the bar; the overlay is the only way a stored
      // page can rebuild what LINE would have answered later.
      messageStore.reactions(
        String(me.mid ?? ""),
        ev.chat,
        ev.messageId,
        byUser,
      );
      pushEvent({
        kind: "reaction",
        chat: ev.chat,
        messageId: ev.messageId,
        reactions: summariseReactions(byUser, String(me.mid ?? "")),
      });
      return;
    }

    // An unsent bubble has no reactions, no quotable text and no downloadable
    // content left, so drop what is cached about it and mark the cursor -- the
    // panel may still ask `download` for a message it has on screen.
    reactionsByMessage.delete(ev.messageId);
    reactionsBeforePublication.delete(ev.messageId);
    replySources.delete(ev.messageId);
    chatSummaryStore.summaryCache.delete(ev.chat);
    // The store keeps the row's position and sender; content goes away.
    messageStore.tombstone(String(me.mid ?? ""), ev.chat, ev.messageId);
    unsentBeforePublication.delete(ev.messageId);
    unsentBeforePublication.set(ev.messageId, true);
    capUnsentBeforePublication();
    if (
      chatSummaryStore.chatSummaryMessageIds.get(ev.chat) === ev.messageId
    ) {
      const at = chats.findIndex((row) => row.mid === ev.chat);
      if (at >= 0 && chats[at].lastText !== UNSENT_TEXT) {
        const rows = chats.slice();
        rows[at] = { ...rows[at], lastText: UNSENT_TEXT };
        setChats(rows);
        bumpChatsRevision(rows[at]);
      }
      chatSummaryStore.chatSummaryEpoch++;
      chatSummaryVersions.delete(ev.chat);
      chatSummaryVersions.set(ev.chat, chatSummaryStore.chatSummaryEpoch);
      chatSummaryStore.capChatSummaryVersions();
    }
    const cursor = cursors.get(ev.messageId);
    if (cursor) {
      cursors.set(ev.messageId, { ...cursor, unsent: true });
      capCursors();
    }
    pushEvent({ kind: "unsend", chat: ev.chat, messageId: ev.messageId });
    // The tombstone above is already on the row; marking the chat dirty is
    // what keeps the debounced round incremental (a cheap no-op for this
    // chat) instead of letting it fall back to a full sweep. A recall neither
    // books nor settles unread debt, so whatever a push booked stands.
    dirtyMids.set(ev.chat, {
      reason: "unsend",
      pending: dirtyMids.get(ev.chat)?.pending ?? 0,
    });
    scheduleRefresh();
  } catch (e) {
    console.error("[event] op:", errorLine(e));
  }
}

/**
 * Re-reads who has read what in one chat. Called when a page of history is
 * built, because that is the only moment the panel can act on it; the read ops
 * keep it current from then on. Failures are silent by design -- 已讀 is a
 * decoration, and a chat with no ranges simply has no readBy fields.
 */
// A kept name or picture that LINE, asked in the background, says has
// changed since names.json saved it: the same invalidation a live rename or
// profile operation gets, since a confirmation can be either kind.
onNameChanged(() => {
  memberCache.clear();
  chatSummaryStore.summaryCache.clear();
  chatSummaryStore.chatSummaryEpoch++;
  chatSummaryStore.chatMetadataEpoch++;
  setForceFullRefresh(true);
  scheduleRefresh();
});

// enil:rangeload-begin
async function loadReadRange(
  chatMid: string,
  owner: Client,
  generation: number,
): Promise<void> {
  if (!sessionIsCurrent(owner, generation)) return;
  try {
    const ranges = await owner.base.talk.getMessageReadRange({
      chatIds: [chatMid],
      syncReason: "INTERNAL",
    });
    if (!sessionIsCurrent(owner, generation)) return;
    if (!Array.isArray(ranges)) return;
    for (const entry of ranges) {
      const map = readRangeToMap(entry);
      // Keyed by the mid we asked about rather than the reply's chatId: one
      // chat was requested, and the panel looks this up by the box it opened.
      if (map.size) {
        // Forward only, per member, like applyReadOp: a range answered before
        // a markRead or a read op that has since moved a cursor must not pull
        // it back -- the history open no longer waits for it to land.
        const known = readRanges.get(chatMid);
        if (known) {
          for (const [mid, id] of known) {
            const fetched = map.get(mid);
            if (fetched === undefined || fetched < id) map.set(mid, id);
          }
        }
        readRanges.set(chatMid, map);
        readIndex.delete(chatMid);
      }
    }
  } catch (e) {
    if (
      sessionIsCurrent(owner, generation) &&
      classifyLoginError(e) === "restricted"
    ) {
      haltForRestriction(e);
    }
    console.error("[read] range:", errorLine(e));
  }
}
// enil:rangeload-end

export {
  loadReadRange,
  onEditedMessage,
  onIncomingMessage,
  onTalkOp,
  prepareIncomingMessage,
};
