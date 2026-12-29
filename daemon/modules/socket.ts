/**
 * The panel socket: handle() dispatches every command the panel sends (with
 * the per-command guards and refusals the Panel.qml contract dictates), wrap
 * converts raw thrift messages for the download/preview paths, serve/
 * servePanel accept unix-socket connections through panelserver.ts, and the
 * media lane's retirement signal keeps a retired session's queued work from
 * touching the new one.
 *
 * Dependency direction: socket.ts sits on top -- it imports everything below
 * it (login for startLogin/logout/syncNow, refresh, messages, media-send,
 * stickers, push, names, caches, state, session, notify, notices, env, text,
 * protocol, panelserver) and nothing imports from it, so the dependency
 * graph closes one-way into main().  The in-process Web bus contract is an
 * import-free neutral leaf; this module does not depend on Web adapter code.
 */
import { handleAlbumCommand } from "./albumcommands.ts";
import { avatarKept, avatarNow } from "./avatars.ts";
import { cacheAlbumPhoto, listAlbumPhotos, listChatAlbums } from "./albums.ts";
import { handleDeleteCommand } from "./deletecommands.ts";
import {
  clearHistorySession,
  convertHistoryPage,
  handleHistoryCommand,
  publishedHistory,
  wrap,
} from "./history.ts";
import { handleMediaCommand, messageCursor } from "./mediacommands.ts";
import {
  PANEL_BACKGROUND_COMMANDS,
  PANEL_LOOKUP_COMMANDS,
  PANEL_MEDIA_BUSY_TEXT,
  PANEL_MESSAGE_COMMANDS,
  PANEL_SESSION_INDEPENDENT_COMMANDS,
  panelMustAdmitRequest,
  servePanelConnection,
} from "../panelserver.ts";
import {
  type EventsCursor,
  type LocalBridgeBus,
  replayGap,
} from "../bridge-contract.ts";
import { enrichWireError } from "../wire-errors.ts";
import { handleCategoryCommand } from "./categories.ts";
import { handleDraftCommand } from "./draftcommands.ts";
import { type EventPushFilter, handleEventCommand } from "./eventcommands.ts";
import { handleLogCommand } from "./logcommands.ts";
import { handlePhoneNotificationCommand } from "./phonenotificationcommands.ts";
import {
  handleProfileCommand,
  type ProfileCommandManager,
} from "./profilecommands.ts";
import { handleQueryCommand } from "./querycommands.ts";
import {
  handlePreLoginClipboardCommand,
  handleSendCommand,
  sentMessageId,
} from "./sendcommands.ts";
import {
  classifyLoginError,
  ENCODE_ERROR,
  errorLine,
  refusalText,
  RESTRICTED_TEXT,
} from "./text.ts";
import {
  BOOT_ID,
  consumeClipboardForSend,
  debugLog,
  discardClipboardStage,
  draftStore,
  errorSummary,
  eventLog,
  localDeletes,
  MEDIA_DIR,
  messageIndex,
  messageStore,
  panelMediaLane,
  panelMediaRetirementSignal,
  probeClipboardForSession,
  READ_RECEIPT_MODE,
  sentRequests,
  shouldSendReadReceipt,
  STATE_DIR,
  timings,
} from "./env.ts";
import {
  cursors,
  isMe,
  memberCache,
  midKind,
  nameCache,
  protectUnsentBeforePublication,
  rawsById,
  reactionsByMessage,
  readRanges,
  replySources,
  unsentBeforePublication,
} from "./caches.ts";
import { pushedPreviewText, toChatMedia, toPluginMessage } from "./messages.ts";
import {
  backfillArchivedMedia,
  configureMediaBackfill,
  isRecalledOrDeleted,
  resetMediaBackfillSession,
  setWarmMessageStore,
  warmRecentChats,
} from "./media-backfill.ts";
import {
  bumpChatsRevision,
  categoryStore,
  chats,
  chatSummaryStore,
  dirtyMids,
  isChatMid,
  isHidden,
  liveEventHead,
  login,
  me,
  mutedChats,
  pinnedChats,
  pushEvent,
  saveHidden,
  scheduleStateWrite,
  setChats,
  setChatSink,
  setHidden,
  setLiveEventSink,
  writeState,
} from "./state.ts";
import { mediaArchiveQueue } from "./push.ts";
import {
  onFullRound,
  refreshChat,
  scheduleRefresh,
  setForceFullRefresh,
} from "./refresh.ts";
import { notePanelClosed, notePanelOpened } from "./notify.ts";
import type { Client } from "@evex/linejs";
import type { Json, PluginMember } from "./types.ts";
import { resolveName, warmNames } from "./names.ts";
import { publishNotice } from "./notices.ts";
import { haltForRestriction, restriction } from "./restriction.ts";
import {
  captureSession,
  client,
  type CommandSession,
  sessionGeneration,
  sessionIsCurrent,
} from "./session.ts";
import {
  asMessageId,
  buildMentionMeta,
  panelRequestId,
  REACTION_PICKABLE,
} from "./protocol.ts";
import { forwardMedia } from "./forward-media.ts";
import { fileTargetRefusal, sendArgs, sendFilePath } from "./media-send.ts";
import {
  sendSticker,
  stickerListRefusal,
  stickerPackages,
} from "./stickers.ts";
import { sticonPack, sticonPackages } from "./sticons.ts";
import {
  loginOperation,
  logout,
  onLogoutCleanup,
  startLogin,
  stopping,
  syncNow,
} from "./login.ts";

// The block between the enil:markread markers is sliced out verbatim by
// markread_test.ts on top of stub state; asMessageId comes from the real
// readrange block, loaded next to it.
// enil:markread-begin
/**
 * The `markRead` command's arguments, or the refusal it gets. `chat` follows
 * history's rule (a store path segment and a mid on the wire). `upTo` must be
 * a decimal string: message ids are 64-bit and a JSON number past 2^53 would
 * already have been rounded to a neighbouring message by the time it got here.
 */
function markReadArgs(
  req: Json,
): { chat: string; upTo: string } | { error: string } {
  const chat = String(req.chat ?? "");
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(chat)) return { error: "不支援的聊天室" };
  const upTo = typeof req.upTo === "string" ? req.upTo : "";
  if (!/^\d{1,30}$/.test(upTo)) return { error: "訊息 id 不對" };
  return { chat, upTo };
}

/**
 * Tells LINE the chat is read up to `upTo`, unless it plainly already is.
 * Shared by `history markRead` and `markRead`. Answers true when the check
 * went out, false when it was skipped or LINE refused it, and null when the
 * session that asked has been retired -- the caller's 尚未登入.
 *
 * The panel asks on every message that lands in an open chat, so the common
 * case is a chat with nothing left to read, and each check that does go out
 * costs a full getMessageBoxes round (see below). Two things prove there is
 * nothing to send:
 *  - our own cursor already covers `upTo`. op 40 (our read, from any device,
 *    this one's echo included) and loadReadRange both keep it, and the send
 *    below records it, so a repeated ask for the same message stops here.
 *  - the row says 0 unread and no push has booked uncounted debt on it. A
 *    push that repaints an existing row leaves `unread` alone and books the
 *    message in dirtyMids instead, so `unread` alone would read a fresh
 *    message as already read. A chat with no row proves nothing either way.
 *
 * After a send, the row is settled here instead of by a forced full round
 * (which cost one getMessageBoxes sweep per chat opened and one or two per
 * message read in an open chat). Everything the row counts is at or before
 * its summary message: the server count a full round installed covers up to
 * that round's summary, and the debt a push booked is for messages it moved
 * the summary onto. So when the summary is at or before `upTo`, the whole
 * row is read -- unread 0, debt 0. When a push moved the summary past `upTo`
 * between the panel's page and this ask, the row's own count is still read
 * but the booked debt is kept: that push already scheduled the incremental
 * round that pays it, and the panel asks again for the newer message as soon
 * as it lands. The 5-minute full round stays the backstop for the drift
 * neither source can see. A chat with no row has nothing to settle and still
 * needs the full round to build one. A refused send moved nothing: no cursor,
 * no row change.
 */
async function markChatRead(
  owner: Client,
  generation: number,
  chat: string,
  upTo: string,
): Promise<boolean | null> {
  if (!sessionIsCurrent(owner, generation)) return null;
  if (restriction) return false;
  const myMid = String(me.mid ?? "");
  const id = asMessageId(upTo);
  const mine = readRanges.get(chat)?.get(myMid);
  if (id !== null && mine !== undefined && mine >= id) return false;
  const row = chats.find((c) => c.mid === chat);
  if (row && row.unread === 0 && (dirtyMids.get(chat)?.pending ?? 0) === 0) {
    return false;
  }
  try {
    const seq = await owner.base.getReqseq();
    if (!sessionIsCurrent(owner, generation)) return null;
    if (restriction) return false;
    await owner.base.talk.sendChatChecked({
      chatMid: chat,
      lastMessageId: upTo,
      seq,
    });
  } catch (e) {
    if (!sessionIsCurrent(owner, generation)) return null;
    if (classifyLoginError(e) === "restricted") haltForRestriction(e);
    console.error("[read]", errorLine(e));
    return false;
  }
  if (!sessionIsCurrent(owner, generation)) return null;
  // Forward only, like applyReadOp: the op 40 echo can land before the send
  // resolves and may already have put a newer cursor here. readIndex needs no
  // reset -- readIndexOf leaves our own mid out of the index.
  if (id !== null && myMid) {
    let ranges = readRanges.get(chat);
    if (!ranges) readRanges.set(chat, ranges = new Map());
    const prev = ranges.get(myMid);
    if (prev === undefined || prev < id) {
      ranges.set(myMid, id);
      // Read here clears the phone. Whichever of this and the op 40 echo
      // moves the cursor first sends the one clear (push.ts).
      publishNotice({ kind: "clear", chat, upTo });
    }
  }
  const at = chats.findIndex((c) => c.mid === chat);
  if (at < 0) {
    setForceFullRefresh(true);
    scheduleRefresh();
    return true;
  }
  const summary = asMessageId(
    chatSummaryStore.chatSummaryMessageIds.get(chat) ?? "",
  );
  const debt = dirtyMids.get(chat);
  let settledDebt = false;
  if (
    debt && debt.pending > 0 && id !== null && summary !== null &&
    summary <= id
  ) {
    // An in-flight incremental round holds this same entry. Settle it
    // in place so publication cannot add the debt back after this read.
    debt.pending = 0;
    settledDebt = true;
  }
  if (chats[at].unread !== 0) {
    const rows = chats.slice();
    rows[at] = { ...rows[at], unread: 0 };
    setChats(rows);
    bumpChatsRevision(rows[at]);
    // A row patch reaches open panels through the revision sink; the file
    // has no round coming to flush it, so it is queued here.
    scheduleStateWrite();
  } else if (settledDebt) {
    // Clearing pushed unread debt lets a locally settled incremental round
    // return changed=0; queue state.json here so disk readers stay prompt.
    scheduleStateWrite();
  }
  return true;
}
// enil:markread-end

let profileManager: ProfileCommandManager | null = null;

/** Installed by daemon.ts on the default profile so local agents can manage child profiles over sock. */
export function setProfileManager(manager: ProfileCommandManager | null): void {
  profileManager = manager;
}

interface PushEntry {
  send: (line: string) => void;
  filter: EventPushFilter | null;
}

const approvingDrafts = new Set<string>();

async function handle(
  req: Json,
  signal?: AbortSignal,
  setFilter?: (filter: EventPushFilter | null) => void,
): Promise<Json> {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const cmd = String(req.cmd ?? "");
  const requestId = panelRequestId(req);

  // Local event-loop health only: never contacts LINE or requires a session.
  if (cmd === "ping") return { ok: true };

  const profileReply = handleProfileCommand(req, profileManager);
  if (profileReply) return await profileReply;

  const logReply = handleLogCommand(req, debugLog);
  if (logReply) return await logReply;

  if (req.keepRestriction === true && restriction) {
    return { ok: false, error: RESTRICTED_TEXT };
  }

  if (cmd === "login") {
    // A stop refuses every login: the process exits within 2 s, and "a login
    // is under way" would have the user wait for one that never comes. First,
    // so a live session does not answer that a login went through either.
    if (stopping()) return { ok: false, error: "enil 正在關閉，請稍後再試" };
    if (client) return { ok: true };
    // startLogin() must not be awaited: on the happy path it runs for as long
    // as the QR stays on screen. But its gate is claimed in the first
    // statement, before any await, so a refusal -- and only a refusal -- is
    // already settled on the promise by the time it is handed back here.
    // Racing it against a plain value reads that without waiting for a login
    // that did start. Silence was the bug: a click landing while the resume
    // retry held the gate got {ok:true} and then nothing ever happened.
    const outcome = await Promise.race([startLogin(), "running"]);
    // Same wording as the logout branch below: to the panel it is the same
    // situation, a login already under way that it has to wait out.
    if (outcome === false) return { ok: false, error: "登入中，請稍候" };
    return { ok: true };
  }

  // Before the guard: logging out while logged out is a no-op, not an error.
  if (cmd === "logout") {
    // A QR/PIN login is a long-running loginWithQR we cannot cancel. Dropping
    // to "idle" underneath it would show the login button again, and a click
    // would start a second login against the same storage file.
    // A client already set lets it through: a resume a stop cut short keeps
    // its client at "starting", and only logout() can revoke that session.
    // logout() itself still refuses a QR login that holds the gate.
    if (
      !client &&
      loginOperation !== "resume" && loginOperation !== "logout" &&
      ["starting", "qr", "pin"].includes(String(login.status))
    ) {
      return { ok: false, error: "登入中，請稍候" };
    }
    return await logout(req.keepRestriction === true);
  }

  // Before the guard, so there is exactly one gate for sync rather than a live
  // one here and a dead copy inside syncNow(): the copy is what sync_test.ts
  // drives, and a gate no production path can reach is a gate nobody trusts.
  if (cmd === "sync") return await syncNow();

  // Before the guard: hiding is a preference in a file of ours, not a call to
  // LINE, so a session that is still coming up (or gone) is no reason to
  // refuse it. Idempotent both ways -- the panel sends whichever of the two
  // the row is not already in, and a second click must not become an error.
  if (cmd === "hide" || cmd === "unhide") {
    const mid = String(req.chat ?? "");
    if (!mid) return { ok: false, error: "沒有指定是哪一間聊天室" };
    // Same rule as history: each id is kept in memory and in hidden.json, so
    // an id no chat can have must not get there.
    if (!isChatMid(mid)) return { ok: false, error: "不支援的聊天室" };
    // Nothing moved: the file on disk already says this, and state.json is
    // already stamped from the same set.
    if (!setHidden(mid, cmd === "hide")) return { ok: true };
    bumpChatsRevision();
    await saveHidden();
    await writeState();
    return { ok: true };
  }

  // Pin and mute follow hide: daemon-side preferences in pinned.json and
  // muted.json, shared by every device, idempotent both ways, and answered
  // without a LINE session.
  if (
    cmd === "pin" || cmd === "unpin" || cmd === "mute" || cmd === "unmute"
  ) {
    const mid = String(req.chat ?? "");
    if (!mid) return { ok: false, error: "沒有指定是哪一間聊天室" };
    if (!isChatMid(mid)) return { ok: false, error: "不支援的聊天室" };
    const pref = cmd === "pin" || cmd === "unpin" ? pinnedChats : mutedChats;
    if (!pref.set(mid, cmd === "pin" || cmd === "mute")) return { ok: true };
    bumpChatsRevision();
    await pref.save();
    await writeState();
    return { ok: true };
  }

  // Categories follow pin: a daemon-side preference in categories.json,
  // shared by every client and answered without a LINE session.
  const categoryReply = handleCategoryCommand(
    req,
    categoryStore,
    isChatMid,
    async () => {
      bumpChatsRevision();
      await categoryStore.save();
      await writeState();
    },
  );
  if (categoryReply) return await categoryReply;

  // A probe result can arrive after the panel moved to another chat. Let that
  // panel release the staged clipboard file without requiring a live LINE
  // session; clipboardStagePath confines deletion to daemon-created stages.
  const preLoginClipboardReply = handlePreLoginClipboardCommand(
    req,
    MEDIA_DIR,
    discardClipboardStage,
  );
  if (preLoginClipboardReply) return await preLoginClipboardReply;

  if (!client) return { ok: false, error: "尚未登入" };
  const session = captureSession(client);
  const { owner, generation } = session;
  const account = String(me.mid ?? "");
  const currentMid = () => session.isCurrent() ? String(me.mid ?? "") : account;

  const eventReply = handleEventCommand(req, {
    eventLog,
    liveSeq: liveEventHead(),
    bootId: BOOT_ID,
    isChatMid,
    setFilter,
  });
  if (eventReply) return await eventReply;

  const draftReply = handleDraftCommand(
    req,
    draftStore,
    isChatMid,
    (event) => session.commit(() => pushEvent(event)),
  );
  if (draftReply) {
    const reply = await draftReply;
    return session.isCurrent() ? reply : { ok: false, error: "尚未登入" };
  }

  const mediaReply = handleMediaCommand(req, {
    owner,
    generation,
    signal,
    wrap,
  });
  if (mediaReply) {
    const res = await mediaReply;
    if (res) return res;
  }

  // Local only: it reads the message store and never asks LINE.
  const queryReply = handleQueryCommand(req, {
    messageStore,
    messageIndex,
    messagesRoot: `${STATE_DIR}/messages`,
    isCurrent: session.isCurrent,
    myMid: () => account,
    chatOrder: () => chats.map((c) => c.mid),
    isChatMid,
    isHidden,
    isMessageHidden: localDeletes.isMessageHidden,
    nameOf: (mid) =>
      nameCache.get(mid) ||
      (isMe(mid) ? String(me.displayName ?? "") : undefined),
    isRecalled: isRecalledOrDeleted,
    toChatMedia,
  });
  if (queryReply) return await queryReply;

  if (cmd === "history") {
    return await handleHistoryCommand(req, {
      owner,
      generation,
      markChatRead,
    });
  }

  // The open chat's "the reader saw this" signal. It used to ride on
  // `history count:1`, which paid a read-range fetch and a background page
  // revalidation for every message that arrived while the chat was on screen;
  // the panel already holds that page, and only the check itself was wanted.
  if (cmd === "markRead") {
    const args = markReadArgs(req);
    if ("error" in args) return { ok: false, error: args.error };
    if (restriction) {
      return req.force === true
        ? { ok: false, error: RESTRICTED_TEXT }
        : { ok: true, data: { marked: false, suppressed: true } };
    }
    if (
      !shouldSendReadReceipt(READ_RECEIPT_MODE, "markRead", req.force === true)
    ) {
      return { ok: true, data: { marked: false, suppressed: true } };
    }
    if (req.force === true) {
      const cursor = await messageCursor(
        args.chat,
        args.upTo,
        owner,
        generation,
      );
      if (!session.isCurrent()) return { ok: false, error: "尚未登入" };
      if (cursor?.chat !== args.chat) {
        return {
          ok: false,
          error: cursor ? "訊息不在這個聊天室" : "訊息不在快取裡",
        };
      }
    }
    const marked = await markChatRead(owner, generation, args.chat, args.upTo);
    if (marked === null) return { ok: false, error: "尚未登入" };
    return { ok: true, data: { marked } };
  }

  if (cmd === "draftApprove") {
    const chat = String(req.chat ?? "");
    if (!isChatMid(chat)) return { ok: false, error: "不支援的聊天室" };
    const draftId = String(req.draftId ?? "");
    const approvalKey = `${generation}\0${chat}\0${draftId}`;
    if (approvingDrafts.has(approvalKey)) {
      return { ok: false, error: "建議草稿正在送出中" };
    }
    const suggestion = draftStore.getSuggestion(chat, draftId);
    if (!suggestion) return { ok: false, error: "找不到這個建議草稿" };
    const finalText = typeof req.text === "string" && req.text.length > 0
      ? req.text
      : suggestion.text;
    if (finalText.length > 10_000) return { ok: false, error: "訊息過長" };
    const finalReplyTo = typeof req.replyTo === "string"
      ? req.replyTo
      : (suggestion.replyTo ?? "");
    if (finalReplyTo && !/^\d{1,30}$/.test(finalReplyTo)) {
      return { ok: false, error: "訊息 id 不對" };
    }
    const meta = buildMentionMeta(req.mentions, finalText);
    approvingDrafts.add(approvalKey);
    try {
      try {
        await sentRequests.track(
          chat,
          requestId,
          { contentType: "NONE", text: finalText },
          () =>
            owner.base.talk.sendMessage(
              sendArgs(chat, finalText, meta, finalReplyTo),
            ),
          sentMessageId,
        );
      } catch (error) {
        // A late transport failure cannot prove that LINE rejected the send.
        if (!session.isCurrent()) return { ok: false, error: "傳送失敗" };
        throw error;
      }
      // LINE has accepted the send. A retired command keeps that outcome,
      // but must not remove or publish a successor's draft.
      if (session.commit(() => draftStore.dismiss(chat, draftId))) {
        await draftStore.save().catch(() =>
          console.error("[drafts] approval save failed")
        );
      }
    } finally {
      approvingDrafts.delete(approvalKey);
    }
    session.commit(() => {
      pushEvent({ kind: "draft", chat, draftAction: "approve", draftId });
      if (localDeletes.reviveChat(currentMid(), chat)) {
        void localDeletes.save();
      }
      refreshChat(chat);
    });
    return {
      ok: true,
      data: {
        draftId,
        sent: {
          chat,
          text: finalText,
          ...(finalReplyTo ? { replyTo: finalReplyTo } : {}),
        },
      },
    };
  }

  const sendReply = handleSendCommand(req, {
    owner,
    generation,
    requestId,
    commit: session.commit,
    myMid: currentMid,
    sessionIsCurrent,
    midKind,
    isMe,
    members: (chatMid) =>
      memberCache.get(chatMid, {
        owner,
        generation,
        isCurrent: session.isCurrent,
        sessionSignal: panelMediaRetirementSignal(),
        signal,
        load: (loadSignal) => fetchMembers(chatMid, session, loadSignal),
      }),
    buildMentionMeta,
    sendArgs,
    sentRequests,
    localDeletes,
    refreshChat,
    stickerPackages,
    stickerListRefusal,
    sendSticker,
    sticonPackages,
    sticonPack,
    reactionPickable: REACTION_PICKABLE,
    reactionsByMessage,
    warmNames,
    resolveName: (mid) => resolveName(mid, owner, generation),
    avatar: (mid) =>
      restriction ? avatarKept(mid) : avatarNow(mid, owner, generation),
    asMessageId,
    messageCursor: (chat, id) => messageCursor(chat, id, owner, generation),
    fileTargetRefusal,
    sendFilePath,
    forwardMedia: (args) => forwardMedia(args, { owner, generation, wrap }),
    clipboard: {
      probeForSession: probeClipboardForSession,
      consumeForSend: consumeClipboardForSend,
    },
  });
  if (sendReply) return await sendReply;

  const albumReply = handleAlbumCommand(req, {
    owner,
    generation,
    isChatMid,
    sessionIsCurrent,
    listChatAlbums,
    listAlbumPhotos,
    cacheAlbumPhoto,
    refusalText,
  });
  if (albumReply) return await albumReply;

  const phoneNotificationReply = handlePhoneNotificationCommand(req, {
    owner,
    isCurrent: session.isCurrent,
    restricted: () => restriction !== null,
  });
  if (phoneNotificationReply) return await phoneNotificationReply;

  const deleteReply = handleDeleteCommand(req, {
    owner,
    generation,
    mediaDir: MEDIA_DIR,
    myMid: () => String(me.mid ?? ""),
    isChatMid,
    sessionIsCurrent,
    chats: () => chats,
    setChats,
    bumpChatsRevision,
    writeState,
    pushEvent,
    localDeletes,
    messageStore,
    draftStore,
    setHidden,
    saveHidden,
    pinnedChats,
    mutedChats,
    categoryStore,
    cursors,
    unsentBeforePublication,
    protectUnsentBeforePublication,
    readRanges,
    chatSummaryStore,
    dirtyMids,
    publishedHistory,
    rawsById,
    replySources,
    reactionsByMessage,
    isMe,
    wrap,
    toPluginMessage,
    pushedPreviewText,
  });
  if (deleteReply) return await deleteReply;

  return { ok: false, error: `unknown cmd: ${cmd}` };
}

// enil:members-fetch-begin
async function fetchMembers(
  chatMid: string,
  session: CommandSession,
  signal: AbortSignal,
): Promise<PluginMember[]> {
  const check = () => {
    signal.throwIfAborted();
    if (!session.isCurrent()) throw new Error("尚未登入");
    if (restriction) throw new Error(RESTRICTED_TEXT);
  };
  try {
    check();
    // getChat asks withMembers; rooms may omit groupExtra entirely.
    const chat = await session.owner.getChat(chatMid);
    check();
    const group = chat?.raw?.extra?.groupExtra;
    const mids = group?.memberMids ? Object.keys(group.memberMids) : [];
    if (!mids.length) {
      throw new Error(
        chatMid.startsWith("r")
          ? "多人聊天室（room）拿不到成員名單"
          : "這個聊天室沒有成員名單",
      );
    }
    await warmNames(mids);
    check();
    const list: PluginMember[] = [];
    for (const mid of mids) {
      if (isMe(mid)) continue;
      list.push({
        mid,
        name: await resolveName(mid, session.owner, session.generation),
      });
      check();
    }
    list.sort((a, b) => a.name.localeCompare(b.name, "zh-Hant"));
    return list;
  } catch (error) {
    if (!session.isCurrent()) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (classifyLoginError(error) === "restricted") {
      session.commit(() => haltForRestriction(error));
    }
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    throw error;
  }
}
// enil:members-fetch-end

/**
 * TalkMessage gives us text/getFlex/getData; the raw Thrift struct does not.
 * fromRawTalk decrypts E2EE payloads itself, so callers hand it the raw
 * message -- but it *throws* when decryption fails, which would drop a whole
 * page of history, so fall back to the plain constructor the library also
 * exposes (`new TalkMessage({ client, raw })`) and let toPluginMessage flag it.
 */
configureMediaBackfill({ convertHistoryPage, wrap });
setWarmMessageStore(messageStore);

let workersWired = false;

/**
 * Register background warming/backfill and logout cache cleanup hooks once
 * from the composition root (`daemon.ts`).
 */
export function wireSocketWorkers(): void {
  if (workersWired) return;
  workersWired = true;
  onFullRound((owner, generation) => {
    void warmRecentChats(owner, generation).catch((e) =>
      console.error("[history] warm:", errorLine(e))
    );
    const myMid = String(me.mid ?? "");
    if (myMid) {
      void messageIndex.syncAccountIfNeeded(myMid, `${STATE_DIR}/messages`)
        .catch((e) => console.error("[index] sync:", errorLine(e)));
    }
    void backfillArchivedMedia(owner, generation, mediaArchiveQueue).catch((
      e,
    ) => console.error("[media] backfill:", errorLine(e)));
  });
  onLogoutCleanup(() => {
    clearHistorySession();
    resetMediaBackfillSession();
    messageIndex.markAccountDirty();
  });
}

async function serve(conn: Deno.Conn): Promise<void> {
  notePanelOpened();
  let live = true;
  const closePanel = () => {
    if (!live) return;
    live = false;
    notePanelClosed();
  };
  try {
    await servePanel(conn, closePanel);
  } finally {
    closePanel();
  }
}

/**
 * Live event fan-out: every open panel connection registers a sender here.
 * pushEvent publishes through it (see setEventSink below) so a watching
 * panel sees the event in under a millisecond; the events.json ring it
 * stops watching stays authoritative for catch-up while it was away.
 */
const panelPushers = new Set<PushEntry>();

setLiveEventSink((ev, streamId) => {
  let line: string | null = null;
  for (const entry of panelPushers) {
    if (entry.filter) {
      if (entry.filter.chat && ev.chat !== entry.filter.chat) continue;
      if (entry.filter.kinds && !entry.filter.kinds.has(ev.kind)) continue;
    }
    line ??= JSON.stringify({
      event: ev,
      boot: BOOT_ID,
      ...(streamId ? { streamId } : {}),
    });
    try {
      entry.send(line);
    } catch { /* isolate failing subscriber */ }
  }
});

// A row that moved gets its own frame so the list preview reorders instantly;
// rows that did not change are not worth the bytes -- the file converges them
// on its own throttle. A chat patch shares the push channel but not the event
// ring: it carries no seq, its own chatsRevision is the watermark.
setChatSink((row, revision) => {
  const line = JSON.stringify({
    chat: row,
    chatsRevision: revision,
    boot: BOOT_ID,
  });
  for (const entry of panelPushers) {
    if (entry.filter && !entry.filter.includeChats) continue;
    try {
      entry.send(line);
    } catch { /* isolate failing subscriber */ }
  }
});

function captureSessionValidity(): () => boolean {
  if (client) return captureSession(client).isCurrent;
  const generation = sessionGeneration;
  return () => client === null && generation === sessionGeneration;
}

function reportCommandFailure(
  cmd: string,
  error: unknown,
  background: boolean,
): void {
  // A send or a fetch the account was refused for stops the automatic
  // paths too; the reply itself goes out through refusalText.
  if (classifyLoginError(error) === "restricted") {
    haltForRestriction(error);
  }
  console.error(
    `[cmd] ${cmd}${background ? " background" : ""} failed: ${
      errorLine(error)
    }`,
  );
  debugLog.capture("error", "cmd", `${cmd} failed`, {
    cmd,
    background,
    ...errorSummary(error),
  });
}

/**
 * Strip internal `logText` before any `{ ok: false }` reply reaches an external
 * client (socket or WebSocket) while routing the redacted detail to the journal
 * and restriction halt gate.
 */
export function sanitizeCommandReply(
  cmd: string,
  reply: Json,
  background: boolean,
  reporter: (
    cmd: string,
    error: unknown,
    background: boolean,
  ) => void = reportCommandFailure,
): Json {
  if (reply.ok !== false) return reply;
  const clean: Json = { ...reply };
  const logText = typeof clean.logText === "string" ? clean.logText : undefined;
  delete clean.logText;
  reporter(cmd, logText ?? clean.error ?? "", background);
  return enrichWireError(clean);
}

async function servePanel(
  conn: Deno.Conn,
  onClosed: () => void = () => {},
): Promise<void> {
  let entry: PushEntry | undefined;
  try {
    await servePanelConnection(conn, {
      handle: (req, signal) =>
        handle(req, signal, (filter) => {
          if (entry) entry.filter = filter;
        }),
      lane: panelMediaLane,
      backgroundCommands: PANEL_BACKGROUND_COMMANDS,
      backgroundPriority: isVisibleMedia,
      messageCommands: PANEL_MESSAGE_COMMANDS,
      mustAdmitRequest: panelMustAdmitRequest,
      sessionIndependentCommands: PANEL_SESSION_INDEPENDENT_COMMANDS,
      backgroundSignal: panelMediaRetirementSignal,
      attachPusher(send) {
        entry = { send, filter: null };
        panelPushers.add(entry);
      },
      onClosed,
      encodeError: ENCODE_ERROR,
      refusalText,
      captureValidity: captureSessionValidity,
      staleRequestError: "尚未登入",
      allowStaleCommand(cmd) {
        return cmd === "logout" && client === null;
      },
      reportFailure: reportCommandFailure,
      reportEncodingFailure(cmd, error) {
        console.error(
          `[cmd] ${cmd} reply unserializable: ${(error as Error).name}`,
        );
      },
      recordTiming(key, elapsedMs) {
        timings.record(key, elapsedMs);
        if (key !== "cmd.logsQuery" && key !== "cmd.logsIngest") {
          debugLog.emit("debug", "cmd", "command completed", {
            cmd: key,
            elapsedMs: Math.round(elapsedMs * 10) / 10,
          });
        }
      },
    });
  } finally {
    if (entry !== undefined) panelPushers.delete(entry);
  }
}

// enil:localbridge-begin
function isVisibleMedia(cmd: string): boolean {
  return cmd === "image" || cmd === "preview";
}

export function createLocalBridgeBus(): LocalBridgeBus {
  return {
    async dispatch(req, signal, requestValid) {
      const cmd = String(req.cmd ?? "");
      const valid = requestValid ?? captureSessionValidity();
      const isBg = PANEL_BACKGROUND_COMMANDS.has(cmd);
      const run = async (runSignal?: AbortSignal): Promise<Json> => {
        if (
          !PANEL_SESSION_INDEPENDENT_COMMANDS.has(cmd) &&
          !valid() &&
          !(cmd === "logout" && client === null)
        ) {
          return enrichWireError({ id: req.id, ok: false, error: "尚未登入" });
        }
        const started = performance.now();
        try {
          const reply = sanitizeCommandReply(
            cmd,
            await handle(req, runSignal),
            isBg,
            (name, error, background) => {
              if (valid()) reportCommandFailure(name, error, background);
            },
          );
          if (
            PANEL_LOOKUP_COMMANDS.has(cmd) && reply.ok === true &&
            (runSignal?.aborted || !valid())
          ) {
            return enrichWireError({
              id: req.id,
              ok: false,
              error: valid() ? "已取消" : "尚未登入",
            });
          }
          return { id: req.id, ...reply };
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") {
            return enrichWireError({
              id: req.id,
              ok: false,
              error: valid() ? "已取消" : "尚未登入",
            });
          }
          if (valid()) reportCommandFailure(cmd, error, isBg);
          return enrichWireError({
            id: req.id,
            ok: false,
            error: refusalText(error),
          });
        } finally {
          const elapsedMs = performance.now() - started;
          timings.record(`cmd.${cmd}`, elapsedMs);
          if (cmd !== "logsQuery" && cmd !== "logsIngest") {
            debugLog.emit("debug", "cmd", "command completed", {
              cmd: `cmd.${cmd}`,
              elapsedMs: Math.round(elapsedMs * 10) / 10,
            });
          }
        }
      };

      if (isBg) {
        const bgSignal = signal
          ? AbortSignal.any([signal, panelMediaRetirementSignal()])
          : panelMediaRetirementSignal();
        if (PANEL_LOOKUP_COMMANDS.has(cmd)) return await run(bgSignal);
        const queued = panelMediaLane.tryRun(
          () => run(bgSignal),
          bgSignal,
          isVisibleMedia(cmd),
        );
        if (queued === null) {
          return enrichWireError({
            id: req.id,
            ok: false,
            error: PANEL_MEDIA_BUSY_TEXT,
          });
        }
        try {
          return await queued;
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") {
            return {
              id: req.id,
              ok: false,
              error: valid() ? "已取消" : "尚未登入",
            };
          }
          throw error;
        }
      }
      return await run(
        cmd === "history" && req.markRead !== true ? signal : undefined,
      );
    },
    captureValidity: captureSessionValidity,
    subscribe(send) {
      const entry: PushEntry = { send, filter: null };
      panelPushers.add(entry);
      return () => {
        panelPushers.delete(entry);
      };
    },
    streamId(): string {
      try {
        return eventLog.streamId();
      } catch {
        return "";
      }
    },
    eventsFrame(
      cursor: EventsCursor | null,
      confirmCurrent?: () => void,
    ): string | null {
      if (!client || login.status !== "ok") return null;
      try {
        const lastSeq = eventLog.lastSeq();
        const streamId = eventLog.streamId();
        const sameStream = Boolean(
          cursor && cursor !== "tail" && cursor.streamId &&
            cursor.streamId === streamId,
        );
        const sameBoot = Boolean(
          cursor && cursor !== "tail" && cursor.boot && cursor.boot === BOOT_ID,
        );
        let eventsOut: unknown[];
        let truncated = false;
        if (cursor === "tail") {
          eventsOut = [];
        } else if (
          cursor &&
          (lastSeq !== liveEventHead() || (cursor.streamId && !sameStream))
        ) {
          // A failed final insert has no later row to reveal the gap. The
          // socket events command also treats a live/durable mismatch as incomplete.
          eventsOut = [];
          truncated = true;
        } else if (cursor && (sameStream || sameBoot)) {
          const page = eventLog.since(cursor.seq, { limit: 1_000 });
          truncated = page.truncated ||
            cursor.seq + page.events.length !== lastSeq ||
            page.events.some((event, i) => event.seq !== cursor.seq + i + 1);
          eventsOut = truncated ? [] : page.events;
        } else {
          const fromSeq = Math.max(0, lastSeq - 200);
          eventsOut = eventLog.since(fromSeq, { limit: 200 }).events;
        }
        const frame = JSON.stringify({
          web: "events",
          events: {
            bootId: BOOT_ID,
            streamId,
            events: eventsOut,
            seq: lastSeq,
            ...(truncated ? replayGap(cursor, BOOT_ID, streamId, lastSeq) : {}),
          },
        });
        if (
          !truncated && sameBoot && sameStream && cursor && cursor !== "tail" &&
          cursor.seq === lastSeq
        ) confirmCurrent?.();
        return frame;
      } catch {
        if (!cursor || cursor === "tail" || !cursor.streamId) return null;
        return JSON.stringify({
          web: "events",
          events: {
            bootId: BOOT_ID,
            seq: cursor.seq,
            events: [],
            truncated: true,
            reason: "query-failed",
          },
        });
      }
    },
    onConnect() {
      notePanelOpened();
      let closed = false;
      return () => {
        if (closed) return;
        closed = true;
        notePanelClosed();
      };
    },
  };
}
// enil:localbridge-end

export { handle, serve };
