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
 * graph closes one-way into main().
 */
import { pooledMap } from "../pool.ts";
import { cacheAlbumPhoto, listAlbumPhotos, listChatAlbums } from "./albums.ts";
import { idCompare } from "./deletes.ts";
import {
  PANEL_BACKGROUND_COMMANDS,
  PANEL_COMMAND_BUSY_TEXT,
  PANEL_MESSAGE_COMMANDS,
  PANEL_SESSION_INDEPENDENT_COMMANDS,
  panelMustAdmitRequest,
  servePanelConnection,
} from "../panelserver.ts";
import type { EventsCursor, LocalBridgeBus } from "../web/bridge.ts";
import {
  classifyLoginError,
  downloadErrorText,
  ENCODE_ERROR,
  errorLine,
  errorText,
  EXPIRED_ERROR,
  expiresAtOf,
  mediaStateFrom,
  NET_DOWN_TEXT,
  RESTRICTED_TEXT,
  TOKEN_EXPIRED_TEXT,
  UNSENT_ERROR,
  unsentOf,
} from "./text.ts";
import {
  BOOT_ID,
  claimClipboardStageBinding,
  CLIPBOARD_STAGE_TTL_MS,
  clipboardStage,
  clipboardStageSessions,
  DECRYPT_WIDTH,
  discardBoundClipboardStage,
  discardClipboardStage,
  draftStore,
  eventLog,
  expireClipboardStage,
  imageCache,
  localDeletes,
  MEDIA_AUTO_DOWNLOAD_MODE,
  MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
  MEDIA_DIR,
  messageIndex,
  messageStore,
  panelMediaLane,
  panelMediaRetirementSignal,
  READ_RECEIPT_MODE,
  sendClipboardImageRequest,
  shouldSendReadReceipt,
  STATE_DIR,
  timings,
  wlPaste,
} from "./env.ts";
import {
  cursors,
  isMe,
  mediaStateFor,
  memberCache,
  MEMBERS_TTL_MS,
  midKind,
  nameCache,
  rawsById,
  reactionsByMessage,
  readRanges,
  rememberGoneMedia,
  rememberPaginationCursor,
  rememberRaw,
  replySources,
  unsentBeforePublication,
} from "./caches.ts";
import {
  cachedMediaPath,
  cacheMedia,
  hydrateLocalMediaState,
  pushedPreviewText,
  toPluginMessage,
} from "./messages.ts";
import {
  type BackfillCandidate,
  isE2eeRaw,
  MEDIA_BACKFILL_WINDOW_MS,
  planAutoDownloads,
  rankBackfillCandidates,
} from "./media-archive.ts";
import {
  bumpChatsRevision,
  chats,
  chatSummaryStore,
  dirtyMids,
  isChatMid,
  isHidden,
  login,
  me,
  mutedChats,
  pinnedChats,
  pushEvent,
  saveHidden,
  scheduleStateWrite,
  setChats,
  setChatSink,
  setEventSink,
  setHidden,
  writeState,
} from "./state.ts";
import { loadReadRange, mediaArchiveQueue } from "./push.ts";
import {
  onFullRound,
  refreshChat,
  scheduleRefresh,
  setForceFullRefresh,
} from "./refresh.ts";
import type { ProfileManager } from "../profiles.ts";
import { notePanelClosed, notePanelOpened } from "./notify.ts";
import type { Client } from "@evex/linejs";
import { TalkMessage } from "@evex/linejs";
import type {
  Json,
  MessageCursor,
  PluginMember,
  PluginMessage,
  TalkMsg,
} from "./types.ts";
import { resolveName, warmNames } from "./names.ts";
import { publishNotice } from "./notices.ts";
import { haltForRestriction, restriction } from "./restriction.ts";
import { client, sessionGeneration, sessionIsCurrent } from "./session.ts";
import {
  asMessageId,
  buildMentionMeta,
  historyDelta,
  panelRequestId,
  previewableMessage,
  REACTION_PICKABLE,
} from "./protocol.ts";
import { fileTargetRefusal, sendArgs, sendFilePath } from "./media-send.ts";
import {
  sendSticker,
  stickerListRefusal,
  stickerPackages,
} from "./stickers.ts";
import { loginOperation, logout, startLogin, syncNow } from "./login.ts";
import { searchArgs, searchMessages } from "./search.ts";

// enil:search-begin
/**
 * One store scan at a time: a second search waits for the first instead of
 * doubling the disk and CPU work. Each scan has its own 2 s budget, so the
 * wait is bounded too.
 */
let searchQueue: Promise<unknown> = Promise.resolve();

async function runSearch(req: Json): Promise<Json> {
  const args = searchArgs(req);
  if ("error" in args) return { ok: false, error: args.error };
  const myMid = String(me.mid ?? "");
  const run = searchQueue.then(async () => {
    // Appends coalesce for 150 ms; a message that just arrived is findable.
    await messageStore.flush();
    try {
      await messageIndex.syncAccount(myMid, `${STATE_DIR}/messages`);
      return messageIndex.search(myMid, args, isHidden);
    } catch (e) {
      console.error("[index] search fallback:", errorLine(e));
      return await searchMessages({
        root: `${STATE_DIR}/messages`,
        myMid,
        order: chats.map((c) => c.mid),
        isHidden,
      }, args);
    }
  });
  searchQueue = run.catch(() => {});
  const result = await run;
  return {
    ok: true,
    data: {
      results: result.hits.map((hit) => {
        const name = nameCache.get(hit.from);
        return name ? { ...hit, fromName: name } : hit;
      }),
      partial: result.partial,
      more: result.more,
      scanned: result.scanned,
    },
  };
}
// enil:search-end

async function runRecalled(req: Json): Promise<Json> {
  let chat: string | undefined;
  if (req.chat !== undefined && req.chat !== null && req.chat !== "") {
    const mid = String(req.chat);
    if (!isChatMid(mid)) return { ok: false, error: "不支援的聊天室" };
    chat = mid;
  }
  let messageId: string | undefined;
  if (
    req.messageId !== undefined && req.messageId !== null &&
    req.messageId !== ""
  ) {
    const id = String(req.messageId);
    if (!/^\d{1,30}$/.test(id)) return { ok: false, error: "訊息 id 不對" };
    messageId = id;
  }
  const rawLimit = req.limit ?? 30;
  const limitNum = typeof rawLimit === "number" && Number.isFinite(rawLimit)
    ? Math.trunc(rawLimit)
    : 30;
  const limit = Math.max(1, Math.min(100, limitNum));
  const myMid = String(me.mid ?? "");
  const run = searchQueue.then(async () => {
    await messageStore.flush();
    await messageIndex.syncAccount(myMid, `${STATE_DIR}/messages`);
    return messageIndex.listRecalled(myMid, { chat, messageId, limit });
  });
  searchQueue = run.catch(() => {});
  const rows = await run;
  return {
    ok: true,
    data: {
      results: rows.map((row) => {
        const name = nameCache.get(row.from);
        return name ? { ...row, fromName: name } : row;
      }),
    },
  };
}
// enil:histcount-begin
/** What `count` means when the caller did not say. */
const HISTORY_COUNT = 30;
/**
 * The most messages one `history` call will ask LINE for. The panel's own
 * setting stops at 200 too; this is the other half of that pair, because the
 * panel is not the only thing that can open the socket and `messagesCount`
 * went straight into the LINE request with no bound at all -- a hand-typed
 * `{"cmd":"history","count":100000}` was a request for a hundred thousand
 * messages, and a negative or fractional one was a malformed request LINE has
 * no reason to answer politely.
 */
const HISTORY_COUNT_MAX = 200;

/**
 * A page size the request can carry. A choice is a JSON number, or a string
 * that parses as one; anything else -- a boolean, an array, an object, a
 * blank string -- means "the caller did not choose", so the default stands
 * (that is the same rule envInt uses, which throws `""` away too). A number
 * that is merely out of range IS a choice, just one we cannot honour, so it
 * is clamped rather than thrown away. Rounded because messagesCount is a
 * count -- 60.5 is not one.
 *
 * The type test is the whole point: `Number()` answers 0 for `""`, `" "`,
 * `[]` and `false`, and 60 for `[60]`, so coercing first sent a blank count
 * to the clamp's floor and asked LINE for one message where README and
 * stub.py both say 30.
 */
function historyCount(value: unknown): number {
  if (typeof value === "string") {
    if (value.trim() === "") return HISTORY_COUNT;
  } else if (typeof value !== "number") {
    return HISTORY_COUNT;
  }
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return HISTORY_COUNT;
  return Math.max(1, Math.min(HISTORY_COUNT_MAX, n));
}
// enil:histcount-end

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
  const myMid = String(me.mid ?? "");
  const id = asMessageId(upTo);
  const mine = readRanges.get(chat)?.get(myMid);
  if (id !== null && mine !== undefined && mine >= id) return false;
  const row = chats.find((c) => c.mid === chat);
  if (row && row.unread === 0 && (dirtyMids.get(chat)?.pending ?? 0) === 0) {
    return false;
  }
  const seq = await owner.base.getReqseq();
  if (!sessionIsCurrent(owner, generation)) return null;
  const sent = await owner.base.talk.sendChatChecked({
    chatMid: chat,
    lastMessageId: upTo,
    seq,
  }).then(() => true, (e: unknown) => {
    console.error("[read]", errorLine(e));
    return false;
  });
  if (!sessionIsCurrent(owner, generation)) return null;
  if (!sent) return false;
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
  if (
    debt && debt.pending > 0 && id !== null && summary !== null &&
    summary <= id
  ) {
    dirtyMids.set(chat, { ...debt, pending: 0 });
  }
  if (chats[at].unread !== 0) {
    const rows = chats.slice();
    rows[at] = { ...rows[at], unread: 0 };
    setChats(rows);
    bumpChatsRevision(rows[at]);
    // A row patch reaches open panels through the revision sink; the file
    // has no round coming to flush it, so it is queued here.
    scheduleStateWrite();
  }
  return true;
}
// enil:markread-end

let profileManager: ProfileManager | null = null;

/** Installed by daemon.ts on the default profile so local agents can manage child profiles over sock. */
export function setProfileManager(manager: ProfileManager | null): void {
  profileManager = manager;
}

interface PushFilter {
  chat?: string;
  kinds?: ReadonlySet<string>;
  includeChats: boolean;
}

interface PushEntry {
  send: (line: string) => void;
  filter: PushFilter | null;
}

interface EventQuery {
  sinceSeq: number;
  limit: number;
  chat?: string;
  kinds?: string[];
  includeChats: boolean;
}

function parseEventQuery(req: Json): EventQuery | { error: string } {
  const rawSince = req.sinceSeq ?? 0;
  const sinceSeq = typeof rawSince === "number"
    ? rawSince
    : typeof rawSince === "string" && /^\d{1,15}$/.test(rawSince)
    ? Number(rawSince)
    : NaN;
  if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) {
    return { error: "sinceSeq 不對" };
  }
  const rawLimit = req.limit ?? 200;
  const limitNum = typeof rawLimit === "number" && Number.isFinite(rawLimit)
    ? Math.trunc(rawLimit)
    : 200;
  const limit = Math.max(1, Math.min(1_000, limitNum));
  let chat: string | undefined;
  if (req.chat !== undefined && req.chat !== null && req.chat !== "") {
    const mid = String(req.chat);
    if (!isChatMid(mid)) return { error: "不支援的聊天室" };
    chat = mid;
  }
  let kinds: string[] | undefined;
  if (req.kinds !== undefined && req.kinds !== null) {
    if (!Array.isArray(req.kinds)) return { error: "kinds 不對" };
    const list: string[] = [];
    for (const item of req.kinds) {
      if (typeof item !== "string" || !/^[a-z]{1,32}$/.test(item)) {
        return { error: "kinds 不對" };
      }
      list.push(item);
    }
    if (list.length) kinds = list;
  }
  return {
    sinceSeq,
    limit,
    chat,
    kinds,
    includeChats: req.includeChats === true,
  };
}

const approvingDrafts = new Set<string>();

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

async function removeCachedMessageMedia(messageId: string): Promise<void> {
  if (!SAFE_ID_RE.test(messageId)) return;
  const targets = [
    `${MEDIA_DIR}/${messageId}`,
    `${MEDIA_DIR}/${messageId}.thumb.jpg`,
    `${MEDIA_DIR}/${messageId}.web.jpg`,
    `${MEDIA_DIR}/${messageId}-preview`,
    `${MEDIA_DIR}/${messageId}-preview.thumb.jpg`,
    `${MEDIA_DIR}/${messageId}-preview.web.jpg`,
  ];
  await Promise.all(targets.map((p) => Deno.remove(p).catch(() => {})));
}

async function handle(
  req: Json,
  signal?: AbortSignal,
  setFilter?: (filter: PushFilter | null) => void,
): Promise<Json> {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const cmd = String(req.cmd ?? "");
  const requestId = panelRequestId(req);

  // Local event-loop health only: never contacts LINE or requires a session.
  if (cmd === "ping") return { ok: true };

  if (cmd === "profilesList") {
    if (!profileManager) {
      return { ok: false, error: "只有 default daemon 支援 profile 管理" };
    }
    return { ok: true, data: { profiles: await profileManager.list() } };
  }
  if (cmd === "profilesAdd") {
    if (!profileManager) {
      return { ok: false, error: "只有 default daemon 支援 profile 管理" };
    }
    const name = String(req.name ?? "").trim().toLowerCase();
    try {
      const profile = await profileManager.add(name);
      return { ok: true, data: { profile } };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  if (cmd === "profilesRemove") {
    if (!profileManager) {
      return { ok: false, error: "只有 default daemon 支援 profile 管理" };
    }
    const name = String(req.name ?? "").trim().toLowerCase();
    try {
      await profileManager.remove(name, req.purge === true);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  if (cmd === "profilesStart") {
    if (!profileManager) {
      return { ok: false, error: "只有 default daemon 支援 profile 管理" };
    }
    const name = String(req.name ?? "").trim().toLowerCase();
    try {
      await profileManager.start(name);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  if (cmd === "profilesStop") {
    if (!profileManager) {
      return { ok: false, error: "只有 default daemon 支援 profile 管理" };
    }
    const name = String(req.name ?? "").trim().toLowerCase();
    try {
      await profileManager.stop(name);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  if (cmd === "login") {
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
    if (
      loginOperation !== "resume" && loginOperation !== "logout" &&
      ["starting", "qr", "pin"].includes(String(login.status))
    ) {
      return { ok: false, error: "登入中，請稍候" };
    }
    return await logout();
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

  // A probe result can arrive after the panel moved to another chat. Let that
  // panel release the staged clipboard file without requiring a live LINE
  // session; clipboardStagePath confines deletion to daemon-created stages.
  if (cmd === "discardClipboardImage") {
    await discardClipboardStage(MEDIA_DIR, String(req.stage ?? ""));
    return { ok: true };
  }

  if (!client) return { ok: false, error: "尚未登入" };
  const owner = client;
  const generation = sessionGeneration;

  if (cmd === "events" || cmd === "subscribe") {
    const q = parseEventQuery(req);
    if ("error" in q) return { ok: false, error: q.error };
    let page: ReturnType<typeof eventLog.since>;
    try {
      page = eventLog.since(q.sinceSeq, {
        limit: q.limit,
        chat: q.chat,
        kinds: q.kinds,
      });
    } catch (e) {
      return { ok: false, error: errorLine(e) };
    }
    if (cmd === "subscribe" && setFilter) {
      setFilter({
        chat: q.chat,
        kinds: q.kinds ? new Set(q.kinds) : undefined,
        includeChats: q.includeChats,
      });
    }
    return { ok: true, data: { ...page, bootId: BOOT_ID } };
  }

  if (cmd === "draftsList") {
    let chat: string | undefined;
    if (req.chat !== undefined && req.chat !== null && req.chat !== "") {
      const mid = String(req.chat);
      if (!isChatMid(mid)) return { ok: false, error: "不支援的聊天室" };
      chat = mid;
    }
    return { ok: true, data: draftStore.list(chat) };
  }

  if (cmd === "draftSet") {
    const chat = String(req.chat ?? "");
    const replyTo = typeof req.replyTo === "string" ? req.replyTo : undefined;
    const source = req.source === "agent" ? "agent" : "human";
    const saved = draftStore.setDraft(chat, String(req.text ?? ""), {
      replyTo,
      source,
    });
    if (saved && "error" in saved) return { ok: false, error: saved.error };
    await draftStore.save();
    pushEvent({
      kind: "draft",
      chat,
      draftAction: saved ? "set" : "clear",
      ...(saved ? { draft: saved } : {}),
    });
    return { ok: true, data: { draft: saved } };
  }

  if (cmd === "draftClear") {
    const chat = String(req.chat ?? "");
    if (!isChatMid(chat)) return { ok: false, error: "不支援的聊天室" };
    const cleared = draftStore.clearDraft(chat);
    if (cleared) {
      await draftStore.save();
      pushEvent({ kind: "draft", chat, draftAction: "clear" });
    }
    return { ok: true, data: { cleared } };
  }

  if (cmd === "draftSuggest") {
    const suggestion = draftStore.suggest({
      chat: String(req.chat ?? ""),
      text: String(req.text ?? ""),
      replyTo: typeof req.replyTo === "string" ? req.replyTo : undefined,
      note: typeof req.note === "string" ? req.note : undefined,
      by: typeof req.by === "string" ? req.by : undefined,
    });
    if ("error" in suggestion) return { ok: false, error: suggestion.error };
    await draftStore.save();
    pushEvent({
      kind: "draft",
      chat: suggestion.chat,
      draftAction: "suggest",
      draftId: suggestion.id,
      suggestion,
    });
    return { ok: true, data: { suggestion } };
  }

  if (cmd === "draftDismiss") {
    const chat = String(req.chat ?? "");
    if (!isChatMid(chat)) return { ok: false, error: "不支援的聊天室" };
    const draftId = String(req.draftId ?? "");
    const dismissed = draftStore.dismiss(chat, draftId);
    if (!dismissed) return { ok: false, error: "找不到這個建議草稿" };
    await draftStore.save();
    pushEvent({ kind: "draft", chat, draftAction: "dismiss", draftId });
    return { ok: true, data: { dismissed } };
  }

  if (cmd === "image") {
    try {
      const url = String(req.url ?? "");
      const path = await imageCache.get(url, req.invalidate === true, signal);
      if (!sessionIsCurrent(owner, generation)) {
        return { ok: false, error: "尚未登入" };
      }
      return {
        ok: true,
        data: { path },
      };
    } catch {
      return { ok: false, error: "圖片下載失敗" };
    }
  }

  // Local only: it reads the message store and never asks LINE.
  if (cmd === "search") return await runSearch(req);
  if (cmd === "recalled") return await runRecalled(req);

  if (cmd === "history") {
    const chatMid = String(req.chat ?? "");
    // The id is a path segment in the message store and a mid on the wire;
    // anything else is no chat this daemon could have.
    if (!isChatMid(chatMid)) {
      return { ok: false, error: "不支援的聊天室" };
    }
    const count = historyCount(req.count);
    const before = req.before ? String(req.before) : "";
    const myMid = String(me.mid ?? "");

    // Once per open, not once per page: this is the only moment 已讀 can be
    // put on a bubble, and after it the read ops keep it current -- paging
    // back through a year of history must not pay a round trip per page.
    // Started, not awaited: a head page the store can answer goes out at once
    // and the background revalidation waits for the range instead, pushing a
    // `history` event when 已讀 moved. Every other path awaits it before it
    // converts, overlapped with its own fetch.
    let readRangeLoad: Promise<void> | null = null;
    const startReadRange = (): Promise<void> | null =>
      !before || !readRanges.has(chatMid)
        ? loadReadRange(chatMid, owner, generation)
        : null;

    const beforeCursor = before ? cursors.get(before) : undefined;
    const beforeTime = beforeCursor && beforeCursor.chat === chatMid
      ? Number(beforeCursor.deliveredTime)
      : undefined;
    if (
      before &&
      localDeletes.isBeforeChatCutoff(myMid, chatMid, before, beforeTime)
    ) {
      return { ok: true, data: [] };
    }

    let out: PluginMessage[] | null = null;
    let pageRaws: unknown[] | null = null;
    // The local store answers first: an open or a page-back it covers never
    // pays a round trip. A head-page serve revalidates in the background and
    // quietly rebases the open view if LINE disagrees; a page-back miss simply
    // falls through to the network path below.
    if (before) {
      const stored = await messageStore.pageBefore(
        myMid,
        chatMid,
        before,
        count,
      );
      if (stored && stored.length) {
        pageRaws = stored;
        readRangeLoad = startReadRange();
        await readRangeLoad;
        out = await convertHistoryPage(stored, chatMid, owner, generation);
      }
    } else {
      const tail = await messageStore.tail(myMid, chatMid, count);
      if (tail && tail.length) {
        pageRaws = tail;
        readRangeLoad = startReadRange();
        out = await convertHistoryPage(tail, chatMid, owner, generation);
        void revalidateHistory(
          chatMid,
          count,
          owner,
          generation,
          out,
          tail,
          readRangeLoad,
        );
      }
    }

    if (out === null) {
      const end = before ? cursors.get(before) : cursors.get(`box:${chatMid}`);
      if (!end || end.chat !== chatMid) {
        // A chat opened before any cursor or stored rows exist (e.g. from a
        // @mention) has no head history yet; page-back still requires a cursor.
        if (!before) {
          out = [];
        } else {
          return { ok: false, error: "沒有這個聊天室的游標" };
        }
      } else {
        readRangeLoad = startReadRange();
        const [raws] = await Promise.all([
          owner.base.talk.getPreviousMessagesV2WithRequest({
            request: {
              messageBoxId: chatMid,
              endMessageId: {
                messageId: end.messageId,
                deliveredTime: end.deliveredTime,
              },
              messagesCount: count,
            },
          }),
          readRangeLoad,
        ]);
        if (!sessionIsCurrent(owner, generation)) {
          return { ok: false, error: "尚未登入" };
        }
        // LINE returns newest-first; the store and the panel both want
        // oldest-first.
        raws.reverse();
        // The store's own records, so what is decrypted here is what the next
        // open from the store finds already done.
        let records: unknown[] = raws;
        if (raws.length) {
          records = messageStore.append(myMid, chatMid, raws);
          if (records.length) {
            const first = records[0] as Json;
            rememberPaginationCursor(chatMid, String(first.id ?? ""));
          }
        }
        pageRaws = records;
        out = await convertHistoryPage(records, chatMid, owner, generation);
        if (out === null) return { ok: false, error: "尚未登入" };
      }
    }

    // Behind the answer, like the thumbnails: the page is what the reader is
    // waiting for, and the unread count reaches the panel through state.json
    // either way. After the range, so a stale range cannot land on top of the
    // cursor markChatRead just moved forward.
    if (
      req.markRead && out.length &&
      shouldSendReadReceipt(READ_RECEIPT_MODE, "history", req.force === true)
    ) {
      const newest = out[out.length - 1];
      void (async () => {
        await readRangeLoad;
        await markChatRead(owner, generation, chatMid, newest.id);
      })().catch((e) => console.error("[read]", errorLine(e)));
    }
    if (!sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }

    // Thumbnails land behind the answer, not in front of it.
    if (pageRaws?.length) warmPagePreviews(pageRaws, owner, generation);
    return { ok: true, data: out };
  }

  // The open chat's "the reader saw this" signal. It used to ride on
  // `history count:1`, which paid a read-range fetch and a background page
  // revalidation for every message that arrived while the chat was on screen;
  // the panel already holds that page, and only the check itself was wanted.
  if (cmd === "markRead") {
    const args = markReadArgs(req);
    if ("error" in args) return { ok: false, error: args.error };
    if (
      !shouldSendReadReceipt(READ_RECEIPT_MODE, "markRead", req.force === true)
    ) {
      return { ok: true, data: { marked: false, suppressed: true } };
    }
    const marked = await markChatRead(owner, generation, args.chat, args.upTo);
    if (marked === null) return { ok: false, error: "尚未登入" };
    return { ok: true, data: { marked } };
  }

  if (cmd === "members") {
    const chatMid = String(req.chat ?? "");
    // A 1:1 box has no member list, and the panel never opens the picker in
    // one; answering with an empty array instead would look like a group
    // whose members could not be read.
    if (!chatMid || midKind(chatMid) === "user") {
      return { ok: false, error: "這不是群組，沒有成員名單" };
    }
    const hit = memberCache.get(chatMid);
    if (hit && Date.now() - hit.at < MEMBERS_TTL_MS) {
      return { ok: true, data: hit.list };
    }
    // getChat asks withMembers (client/client.ts:374-381), and the mids are
    // the keys of extra.groupExtra.memberMids (mid -> join time). Chat itself
    // exposes no accessor for them, so this reaches into raw. A room (r...)
    // comes back through the same call as a ROOM-typed Chat, but nothing
    // promises the server fills groupExtra for one -- hence a refusal rather
    // than an empty picker that reads as "this group has nobody in it".
    const chat = await owner.getChat(chatMid);
    if (!sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    const group = chat?.raw?.extra?.groupExtra;
    const mids: string[] = group?.memberMids
      ? Object.keys(group.memberMids)
      : [];
    if (!mids.length) {
      return {
        ok: false,
        error: chatMid.startsWith("r")
          ? "多人聊天室（room）拿不到成員名單"
          : "這個聊天室沒有成員名單",
      };
    }
    await warmNames(mids);
    const list: PluginMember[] = [];
    for (const mid of mids) {
      // Yourself is never in the picker: LINE does not notify you of your own
      // mention, so the row would be a way to type a name and nothing else.
      if (isMe(mid)) continue;
      list.push({ mid, name: await resolveName(mid, owner, generation) });
      if (!sessionIsCurrent(owner, generation)) {
        return { ok: false, error: "尚未登入" };
      }
    }
    // Sorted by name so the picker's order is the same on every open, and so
    // the panel never has to sort a list it is filtering as the user types.
    list.sort((a, b) => a.name.localeCompare(b.name, "zh-Hant"));
    if (!sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    memberCache.set(chatMid, { at: Date.now(), list });
    return { ok: true, data: list };
  }

  // One branch, because a reply is a send with a quote: same mentions, same
  // encryption, same refusals. Splitting them left two copies of the mention
  // handling to keep in step.
  if (cmd === "send" || cmd === "reply") {
    const to = String(req.chat ?? "");
    const text = String(req.text ?? "");
    const replyTo = cmd === "reply" ? String(req.replyTo ?? "") : "";
    // Without it the message would still send, as a plain one -- silently
    // losing the quote the user chose is worse than refusing.
    if (cmd === "reply" && !replyTo) {
      return { ok: false, error: "沒有指定要回覆哪一則訊息" };
    }
    // The offsets have to be measured against the same string that is
    // encrypted, so build the metadata from `text` and not from req.text.
    const meta = buildMentionMeta(req.mentions, text);
    await owner.base.talk.sendMessage(sendArgs(
      to,
      text,
      meta,
      replyTo,
      requestId,
    ));
    if (localDeletes.reviveChat(String(me.mid ?? ""), to)) {
      void localDeletes.save();
    }
    if (sessionIsCurrent(owner, generation)) refreshChat(to);
    return { ok: true };
  }

  if (cmd === "draftApprove") {
    const chat = String(req.chat ?? "");
    if (!isChatMid(chat)) return { ok: false, error: "不支援的聊天室" };
    const draftId = String(req.draftId ?? "");
    const approvalKey = `${chat}\0${draftId}`;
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
      await owner.base.talk.sendMessage(sendArgs(
        chat,
        finalText,
        meta,
        finalReplyTo,
        requestId,
      ));
      draftStore.dismiss(chat, draftId);
      await draftStore.save();
    } finally {
      approvingDrafts.delete(approvalKey);
    }
    pushEvent({ kind: "draft", chat, draftAction: "approve", draftId });
    if (localDeletes.reviveChat(String(me.mid ?? ""), chat)) {
      void localDeletes.save();
    }
    if (sessionIsCurrent(owner, generation)) refreshChat(chat);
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

  if (cmd === "stickers") {
    try {
      // `refresh` is the panel's button, not a cache-buster it may pass on
      // every open: a cold load is one shop call per page plus one CDN fetch
      // per owned package.
      const packages = await stickerPackages(req.refresh === true);
      return { ok: true, data: { packages } };
    } catch (e) {
      // Same shape as sync's refusal: the panel prints it, so it has to say
      // what happened in words rather than hand over a Thrift class name.
      return stickerListRefusal(e);
    }
  }

  if (cmd === "sendSticker") {
    const res = await sendSticker(req, stickerPackages, (args) => {
      // Read at send time rather than captured above: the owned list may have
      // to be loaded first, and a logout inside that window must not go out
      // on the session it just dropped. Same words as the gate above,
      // because to the panel it is the same situation.
      if (!sessionIsCurrent(owner, generation)) throw new Error("尚未登入");
      return owner.base.talk.sendMessage(args);
    }, requestId);
    // No local event, same as `send`: LINE pushes our own sticker back down.
    if (res.ok) {
      const to = String(req.chat ?? "");
      if (to && localDeletes.reviveChat(String(me.mid ?? ""), to)) {
        void localDeletes.save();
      }
      if (sessionIsCurrent(owner, generation)) refreshChat(to);
    }
    return res;
  }

  if (cmd === "react") {
    const messageId = String(req.messageId ?? "");
    const type = String(req.type ?? "").toUpperCase();
    // ALL is a query filter in LINE's enum, not something a person can pick.
    if (!REACTION_PICKABLE.includes(type)) {
      return { ok: false, error: "不支援的表情" };
    }
    const id = asMessageId(messageId);
    if (id === null) return { ok: false, error: "訊息 id 不對" };
    // base.talk.react builds the ReactRequest itself and the enum writer maps
    // the name to its number (base/thrift/readwrite/struct.ts:1200). It also
    // hardcodes reqSeq 0, which is what every linejs caller sends today.
    type Reaction = Parameters<typeof owner.base.talk.react>[0]["reaction"];
    await owner.base.talk.react({ id, reaction: type as Reaction });
    if (sessionIsCurrent(owner, generation)) {
      refreshChat(String(req.chat ?? ""));
    }
    return { ok: true };
  }

  if (cmd === "unsend") {
    const messageId = String(req.messageId ?? "");
    const cursor = cursors.get(messageId);
    if (!cursor || cursor.deleted) {
      return { ok: false, error: "訊息不在快取裡" };
    }
    // TalkMessage.unsend refuses this as well (client/features/message/talk.ts
    // :154), but only once it holds a TalkMessage -- which costs the fetch
    // that builds one. The sender is already on the cursor.
    if (!isMe(String(cursor.from ?? ""))) {
      return { ok: false, error: "只能收回自己傳的訊息" };
    }
    const seq = await owner.base.getReqseq();
    if (!sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    await owner.base.talk.unsendMessage({
      seq,
      messageId,
    });
    // No local event: LINE echoes the recall back as DESTROY_MESSAGE, and
    // pushing one here would draw the bubble away twice.
    if (sessionIsCurrent(owner, generation)) {
      refreshChat(String(cursor.chat ?? ""), "unsend");
    }
    return { ok: true };
  }

  if (cmd === "sendFile") {
    const to = String(req.chat ?? "");
    const res = await sendFilePath(
      to,
      String(req.path ?? ""),
      owner,
      generation,
      requestId,
    );
    if (res.ok && localDeletes.reviveChat(String(me.mid ?? ""), to)) {
      void localDeletes.save();
    }
    return res;
  }

  if (cmd === "probeClipboardImage") {
    const to = String(req.chat ?? "");
    // Checked before wl-paste runs: a chat we cannot send to is no reason to
    // go and read the user's clipboard.
    const bad = fileTargetRefusal(to);
    if (bad) return bad;
    const result = await clipboardStage(
      MEDIA_DIR,
      crypto.randomUUID(),
      wlPaste,
    );
    const stage = String((result.data as Json | undefined)?.stage ?? "");
    if (result.ok === true && stage) {
      if (!sessionIsCurrent(owner, generation)) {
        await discardClipboardStage(MEDIA_DIR, stage);
        return { ok: false, error: "尚未登入" };
      }
      clipboardStageSessions.set(stage, { owner, generation, chat: to });
      expireClipboardStage(
        MEDIA_DIR,
        stage,
        CLIPBOARD_STAGE_TTL_MS,
        setTimeout,
        async (_dir, expiredStage) =>
          await discardBoundClipboardStage(expiredStage),
      );
    }
    return result;
  }

  if (cmd === "sendClipboardImage") {
    const to = String(req.chat ?? "");
    const stage = String(req.stage ?? "");
    if (!stage) {
      const bad = fileTargetRefusal(to);
      if (bad) return bad;
    } else {
      const claim = claimClipboardStageBinding(
        clipboardStageSessions,
        stage,
        owner,
        generation,
        to,
      );
      if (claim !== "claimed") {
        if (claim === "mismatch") {
          await discardClipboardStage(MEDIA_DIR, stage);
        }
        return { ok: false, error: "剪貼簿暫存已失效" };
      }
    }
    try {
      const res = await sendClipboardImageRequest(
        MEDIA_DIR,
        stage,
        crypto.randomUUID(),
        wlPaste,
        (path, filename) =>
          sendFilePath(
            to,
            path,
            owner,
            generation,
            requestId,
            filename,
          ),
      );
      if (res.ok && localDeletes.reviveChat(String(me.mid ?? ""), to)) {
        void localDeletes.save();
      }
      return res;
    } finally {
      if (stage) clipboardStageSessions.delete(stage);
    }
  }

  if (cmd === "download") {
    const c = client;
    const generation = sessionGeneration;
    if (!c) return { ok: false, error: "尚未登入" };
    const id = String(req.messageId ?? "");
    const cursor = cursors.get(id);
    if (!cursor || cursor.deleted) {
      return { ok: false, error: "訊息不在快取裡" };
    }
    if (cursor.chat !== String(req.chat ?? "")) {
      return { ok: false, error: "訊息不在這個聊天室" };
    }
    if (!!cursor.unsent || unsentBeforePublication.has(id)) {
      return { ok: false, error: UNSENT_ERROR };
    }
    const localPath = (await cachedMediaPath(id, false)) ??
      (cursor.contentType === "IMAGE" ? await cachedMediaPath(id, true) : null);
    let cached: { path: string } | { error: Error };
    if (localPath) {
      cached = { path: localPath };
    } else {
      // Both refusals are answered from what the message already said. Asking
      // LINE first buys a round trip, a request timeout and an error text from
      // three layers down that says nothing the user can act on.
      const state = mediaStateFrom(false, cursor.expiresAt, Date.now());
      if (state === "expired") return { ok: false, error: EXPIRED_ERROR };
      const source = await mediaSource(id, cursor, c, generation);
      if ("error" in source) return { ok: false, error: source.error };
      cached = await cacheMedia(source.tm, id, false, false, signal);
    }
    if (!sessionIsCurrent(c, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    if (
      "error" in cached && classifyLoginError(cached.error) === "restricted"
    ) {
      haltForRestriction(cached.error);
    }
    const current = cursors.get(id) ?? cursor;
    if (current.deleted) return { ok: false, error: "訊息不在快取裡" };
    if (!!current.unsent || unsentBeforePublication.has(id)) {
      return { ok: false, error: UNSENT_ERROR };
    }
    return "path" in cached
      ? { ok: true, data: { path: cached.path } }
      : { ok: false, error: downloadErrorText(cached.error) };
  }

  if (cmd === "preview") {
    const c = client;
    const generation = sessionGeneration;
    if (!c) return { ok: false, error: "尚未登入" };
    const id = String(req.messageId ?? "");
    const cursor = cursors.get(id);
    if (!cursor || cursor.deleted) {
      return { ok: false, error: "訊息不在快取裡" };
    }
    if (cursor.chat !== String(req.chat ?? "")) {
      return { ok: false, error: "訊息不在這個聊天室" };
    }
    if (!!cursor.unsent || unsentBeforePublication.has(id)) {
      return { ok: false, error: "縮圖不可用" };
    }
    const localPath = req.invalidate !== true
      ? (await cachedMediaPath(id, true)) ??
        (cursor.contentType === "IMAGE"
          ? await cachedMediaPath(id, false)
          : null)
      : null;
    let cached: { path: string } | { error: Error };
    if (localPath) {
      cached = { path: localPath };
    } else {
      const state = mediaStateFor(
        id,
        false,
        cursor.expiresAt,
        Date.now(),
      );
      if (state !== "ok") return { ok: false, error: "縮圖不可用" };
      const source = await mediaSource(id, cursor, c, generation);
      if ("error" in source) return { ok: false, error: source.error };
      const wrapped = source.tm;
      const raw = wrapped.raw;
      // An E2EE video has no cheap preview: asking for one downloads the whole
      // clip. The panel keeps its attachment placeholder for those.
      if (!previewableMessage(raw)) {
        return { ok: false, error: "縮圖不可用" };
      }
      cached = await cacheMedia(
        wrapped,
        id,
        true,
        req.invalidate === true,
        signal,
      );
      if (!sessionIsCurrent(c, generation)) {
        return { ok: false, error: "尚未登入" };
      }
      if (
        "error" in cached && classifyLoginError(cached.error) === "restricted"
      ) {
        haltForRestriction(cached.error);
      }
      // The same 404 came back on every open of a chat whose thumbnail LINE
      // had deleted; remembered, the next ask stops at the check above.
      if ("error" in cached) rememberGoneMedia(id, cached.error);
    }
    if (!sessionIsCurrent(c, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    const current = cursors.get(id) ?? cursor;
    if (
      !!current.unsent || !!current.deleted || unsentBeforePublication.has(id)
    ) {
      return { ok: false, error: "縮圖不可用" };
    }
    return "path" in cached
      ? { ok: true, data: { path: cached.path } }
      : { ok: false, error: "縮圖下載失敗" };
  }

  if (cmd === "albumsList") {
    const chat = String(req.chat ?? "");
    if (!chat) return { ok: false, error: "沒有指定是哪一間聊天室" };
    if (!isChatMid(chat)) return { ok: false, error: "不支援的聊天室" };
    const cursor = typeof req.cursor === "string" && req.cursor.trim()
      ? req.cursor.trim()
      : undefined;
    if (cursor && cursor.length > 512) {
      return { ok: false, error: "無效的分頁游標" };
    }
    try {
      const page = await listChatAlbums(owner, generation, chat, {
        refresh: req.refresh === true,
        cursor,
      });
      if (!sessionIsCurrent(owner, generation)) {
        return { ok: false, error: "尚未登入" };
      }
      return {
        ok: true,
        data: {
          albums: page.albums,
          ...(page.hasMore && page.nextCursor
            ? { hasMore: true, nextCursor: page.nextCursor }
            : {}),
        },
      };
    } catch (e) {
      return { ok: false, error: refusalText(e) };
    }
  }

  if (cmd === "albumPhotos") {
    const chat = String(req.chat ?? "");
    const albumId = String(req.albumId ?? "");
    if (!chat) return { ok: false, error: "沒有指定是哪一間聊天室" };
    if (!isChatMid(chat)) return { ok: false, error: "不支援的聊天室" };
    const cursor = typeof req.cursor === "string" ? req.cursor : undefined;
    const limit = typeof req.limit === "number" ? req.limit : undefined;
    try {
      const data = await listAlbumPhotos(owner, generation, chat, albumId, {
        cursor,
        limit,
      });
      if (!sessionIsCurrent(owner, generation)) {
        return { ok: false, error: "尚未登入" };
      }
      return { ok: true, data };
    } catch (e) {
      return { ok: false, error: refusalText(e) };
    }
  }

  if (cmd === "albumPhoto") {
    const chat = String(req.chat ?? "");
    const albumId = String(req.albumId ?? "");
    const oid = String(req.oid ?? "");
    const sid = req.sid === "v" ? "v" : "a";
    if (!chat) return { ok: false, error: "沒有指定是哪一間聊天室" };
    if (!isChatMid(chat)) return { ok: false, error: "不支援的聊天室" };
    try {
      const cached = await cacheAlbumPhoto(
        owner,
        generation,
        chat,
        albumId,
        oid,
        sid,
      );
      if (!sessionIsCurrent(owner, generation)) {
        return { ok: false, error: "尚未登入" };
      }
      return { ok: true, data: cached };
    } catch (e) {
      return { ok: false, error: refusalText(e) };
    }
  }

  if (cmd === "deleteChat") {
    const chat = String(req.chat ?? "");
    if (!chat) return { ok: false, error: "沒有指定是哪一間聊天室" };
    if (!isChatMid(chat)) return { ok: false, error: "不支援的聊天室" };
    const myMid = String(me.mid ?? "");
    if (!myMid) return { ok: false, error: "尚未登入" };
    const existingRow = chats.find((r) => r.mid === chat);
    const tailRows = await messageStore.tail(myMid, chat, 1);
    if (!sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    const candidates = [
      chatSummaryStore.chatSummaryMessageIds.get(chat),
      cursors.get(`box:${chat}`)?.messageId.toString(),
      tailRows?.length ? String(tailRows[0].id ?? "") : undefined,
    ].filter((v): v is string => Boolean(v && SAFE_ID_RE.test(v)));
    let lastId: string | undefined;
    for (const cand of candidates) {
      if (!lastId || idCompare(cand, lastId) > 0) lastId = cand;
    }
    const deletedAt = Math.max(Date.now(), Number(existingRow?.lastTime ?? 0));
    localDeletes.deleteChat(myMid, chat, { deletedAt, lastId });
    await localDeletes.save();
    const deletedIds = await messageStore.deleteChat(myMid, chat);
    if (!sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    await pooledMap(deletedIds, 8, (id) => removeCachedMessageMedia(id));
    await Deno.remove(`${MEDIA_DIR}/albums/${chat}`, { recursive: true })
      .catch(() => {});
    const chatDrafts = draftStore.list(chat);
    let draftDirty = draftStore.clearDraft(chat);
    for (const s of chatDrafts.suggestions) {
      if (draftStore.dismiss(chat, s.id)) draftDirty = true;
    }
    if (draftDirty) await draftStore.save();
    if (setHidden(chat, false)) await saveHidden();
    if (pinnedChats.set(chat, false)) await pinnedChats.save();
    if (mutedChats.set(chat, false)) await mutedChats.save();
    for (const [k, v] of cursors) {
      if (k === `box:${chat}` || v.chat === chat) cursors.delete(k);
    }
    readRanges.delete(chat);
    chatSummaryStore.summaryCache.delete(chat);
    chatSummaryStore.chatSummaryMessageIds.delete(chat);
    dirtyMids.delete(chat);
    publishedHistory.delete(chat);
    for (const id of deletedIds) {
      rawsById.delete(id);
      replySources.delete(id);
      reactionsByMessage.delete(id);
    }
    setChats(chats.filter((r) => r.mid !== chat));
    bumpChatsRevision();
    await writeState();
    pushEvent({ kind: "deleteChat", chat });
    return { ok: true };
  }

  if (cmd === "deleteMessage") {
    const chat = String(req.chat ?? "");
    const messageId = String(req.messageId ?? "").trim();
    if (!chat) return { ok: false, error: "沒有指定是哪一間聊天室" };
    if (!isChatMid(chat)) return { ok: false, error: "不支援的聊天室" };
    if (!SAFE_ID_RE.test(messageId)) {
      return { ok: false, error: "訊息 id 不對" };
    }
    const myMid = String(me.mid ?? "");
    if (!myMid) return { ok: false, error: "尚未登入" };
    const currentSummaryId = chatSummaryStore.chatSummaryMessageIds.get(chat);
    localDeletes.deleteMessage(myMid, chat, messageId);
    await localDeletes.save();
    messageStore.deleteMessage(myMid, chat, messageId);
    await removeCachedMessageMedia(messageId);
    const prevCursor = cursors.get(messageId);
    if (prevCursor && prevCursor.chat === chat) {
      cursors.set(messageId, { ...prevCursor, deleted: true });
    }
    rawsById.delete(messageId);
    replySources.delete(messageId);
    reactionsByMessage.delete(messageId);
    publishedHistory.delete(chat);
    chatSummaryStore.summaryCache.delete(chat);
    if (
      chats.some((r) => r.mid === chat) &&
      (!currentSummaryId || currentSummaryId === messageId)
    ) {
      const prevRows = await messageStore.tail(myMid, chat, 1);
      if (!sessionIsCurrent(owner, generation)) {
        return { ok: false, error: "尚未登入" };
      }
      const prev = prevRows && prevRows.length ? prevRows[0] : null;
      const prevId = prev ? String(prev.id ?? "") : "";
      if (prevId) {
        chatSummaryStore.chatSummaryMessageIds.set(chat, prevId);
      } else {
        chatSummaryStore.chatSummaryMessageIds.delete(chat);
      }
      let lastText = "";
      let lastFrom = "";
      let lastTime: number | null = null;
      if (prev) {
        try {
          const tm = await wrap(prev as unknown as TalkMsg["raw"], owner);
          if (!sessionIsCurrent(owner, generation)) {
            return { ok: false, error: "尚未登入" };
          }
          const pm = await toPluginMessage(
            tm,
            chat,
            false,
            owner,
            generation,
            true,
          );
          if (!sessionIsCurrent(owner, generation)) {
            return { ok: false, error: "尚未登入" };
          }
          lastText = pushedPreviewText(
            pm,
            prev as unknown as TalkMsg["raw"],
            isMe(pm.from),
          );
          lastTime = pm.time;
          lastFrom = isMe(pm.from) ? "我" : pm.fromName;
        } catch {
          lastText = "";
          lastFrom = "";
        }
      }
      const liveAt = chats.findIndex((r) => r.mid === chat);
      if (liveAt >= 0) {
        const rows = chats.slice();
        rows[liveAt] = {
          ...rows[liveAt],
          lastText,
          lastTime: lastTime ?? rows[liveAt].lastTime,
          lastFrom,
        };
        const updated = rows[liveAt];
        setChats(rows.sort((a, b) => b.lastTime - a.lastTime));
        bumpChatsRevision(updated);
        await writeState();
      }
    }
    pushEvent({ kind: "deleteMessage", chat, messageId });
    return { ok: true };
  }

  return { ok: false, error: `unknown cmd: ${cmd}` };
}

/**
 * TalkMessage gives us text/getFlex/getData; the raw Thrift struct does not.
 * fromRawTalk decrypts E2EE payloads itself, so callers hand it the raw
 * message -- but it *throws* when decryption fails, which would drop a whole
 * page of history, so fall back to the plain constructor the library also
 * exposes (`new TalkMessage({ client, raw })`) and let toPluginMessage flag it.
 */
// The block between the enil:wrap markers is sliced out verbatim by
// wrapcache_test.ts.
// enil:wrap-begin
/**
 * Decrypted messages, per session and per raw object. Opening a chat used to
 * run every E2EE message of the page through decryptE2EEMessage again --
 * 100-500 ms for a page of a sealed chat, on every open. LINE's own app keeps
 * what it decrypted; this keeps it for as long as the raw it came from lives.
 * The store hands back the same raw object while the chat stays indexed, and
 * an edit replaces it, so a stale plaintext cannot outlive its message. Keyed
 * by the client too: a new login never reads the previous session's results.
 * Only successes are kept -- a key that was missing a moment ago may be there
 * on the next open.
 */
const decrypted = new WeakMap<Client, WeakMap<object, TalkMsg>>();

async function wrap(
  raw: TalkMessage["raw"],
  owner: Client,
): Promise<TalkMsg> {
  // Taken before any await: the decrypt pool runs several wraps at once, and
  // each creating its own map after its await kept only the last one's.
  const known = decrypted.get(owner) ?? new WeakMap<object, TalkMsg>();
  decrypted.set(owner, known);
  const hit = known.get(raw);
  if (hit) return hit;
  // The store kept what an earlier decrypt of this exact record produced
  // (rememberPlaintext); a restart reads it back instead of decrypting.
  const kept = (raw as { _plain?: unknown })._plain;
  if (kept && typeof kept === "object") {
    const { _plain: _p, _of: _o, ...wire } = raw as unknown as Json;
    const plain = kept as Json;
    const restored: Json = { ...wire };
    if ("text" in plain) restored.text = plain.text;
    if ("location" in plain) restored.location = plain.location;
    // The keys decrypting added or changed, over the metadata the record
    // carries *now* -- as a fresh decrypt merges them. A recall that marked
    // the record UNSENT after the plaintext was kept stays marked: only the
    // decrypt's own keys were kept, never a snapshot of the whole map.
    restored.contentMetadata = {
      ...((wire.contentMetadata ?? {}) as Json),
      ...((plain.contentMetadata ?? {}) as Json),
    };
    const tm = new TalkMessage({
      client: owner,
      raw: restored as unknown as TalkMessage["raw"],
    });
    known.set(raw, tm);
    return tm;
  }
  try {
    // A copy: decryptE2EEMessage writes the plaintext into the object it is
    // given. Handed the store's own record, it put plaintext into what the
    // store compacts back to disk, and made the record differ from LINE's
    // next copy of it -- so every revalidation swapped it and missed above.
    const tm = await TalkMessage.fromRawTalk({
      ...raw,
      contentMetadata: { ...(raw.contentMetadata ?? {}) },
    }, owner);
    known.set(raw, tm);
    return tm;
  } catch {
    return new TalkMessage({ client: owner, raw });
  }
}

/** A message LINE delivered sealed: decrypting it is the expensive part. */
function sealed(raw: Json): boolean {
  const meta = (raw.contentMetadata ?? {}) as Json;
  return !!meta.e2eeVersion && Array.isArray(raw.chunks) &&
    raw.chunks.length > 0;
}

/**
 * What a decrypt changed, as the store keeps it: decryptE2EEMessage fills in
 * text and merges contentMetadata for a text message, location for a location
 * message. Only the metadata keys it added or changed are kept, so wrap()
 * lays them under whatever the record carries later (an UNSENT mark). null
 * when it changed nothing worth keeping.
 */
function plainOf(raw: Json, decrypted: Json): Json | null {
  const out: Json = {};
  if (decrypted.text !== raw.text) out.text = decrypted.text;
  const before = (raw.contentMetadata ?? {}) as Json;
  const after = (decrypted.contentMetadata ?? {}) as Json;
  const added: Json = {};
  for (const [k, v] of Object.entries(after)) {
    if (before[k] !== v) added[k] = v;
  }
  if (Object.keys(added).length) out.contentMetadata = added;
  if (
    JSON.stringify(decrypted.location ?? null) !==
      JSON.stringify(raw.location ?? null)
  ) out.location = decrypted.location;
  return Object.keys(out).length ? out : null;
}

/**
 * Keep each freshly decrypted sealed message's plaintext beside its record,
 * like the messages that arrive while the daemon runs (SAFETY.md). Only a
 * decrypt that succeeded counts -- a failed one is tried again next open --
 * and only records that do not carry it already.
 */
function rememberPlaintext(
  records: unknown[],
  wrapped: TalkMsg[],
  chatMid: string,
  owner: Client,
): void {
  const myMid = String(me.mid ?? "");
  const known = decrypted.get(owner);
  if (!known) return;
  for (let i = 0; i < records.length; i++) {
    const raw = records[i] as Json;
    if (!raw || raw._plain || !sealed(raw)) continue;
    const tm = wrapped[i];
    if (!tm || known.get(raw) !== tm) continue;
    const kept = plainOf(raw, tm.raw as unknown as Json);
    if (kept) messageStore.plain(myMid, chatMid, raw, kept);
  }
}
// enil:wrap-end

/**
 * preview/download need the TalkMessage an id came from. The lookup ladder is
 * memory (rawsById) -> disk (messageStore) -> LINE; only an entry neither
 * layer has seen pays the getPreviousMessages round trip to get it back.
 */
async function mediaSource(
  id: string,
  cursor: MessageCursor,
  owner: Client,
  generation: number,
): Promise<{ tm: TalkMsg } | { error: string }> {
  const cached = rawsById.get(id);
  if (cached) return { tm: await wrap(cached, owner) };
  // The store outlives the memory cache: a hit skips the wire and re-warms
  // rawsById for the next media action in the same chat.
  const myMid = String(me.mid ?? "");
  const stored = await messageStore.get(myMid, cursor.chat, id);
  if (stored) {
    const raw = stored as unknown as TalkMessage["raw"];
    rememberRaw(id, raw);
    return { tm: await wrap(raw, owner) };
  }
  const raws = await owner.base.talk.getPreviousMessagesV2WithRequest({
    request: {
      messageBoxId: cursor.chat,
      endMessageId: {
        messageId: cursor.messageId,
        deliveredTime: cursor.deliveredTime,
      },
      messagesCount: 1,
    },
  });
  if (!sessionIsCurrent(owner, generation)) return { error: "尚未登入" };
  if (!raws.length) return { error: "找不到訊息" };
  // A fetched raw goes into the store too, so the next preview/download for
  // this chat answers locally even after the memory cache evicts it.
  messageStore.append(myMid, cursor.chat, raws);
  return { tm: await wrap(raws[0], owner) };
}

/**
 * Once a history page is answered, pull the newest few thumbnails in before
 * their delegates ask -- the open already paid one round trip, and each
 * visible image paying another is what makes a photo chat feel slow. Capped
 * and pooled so warming never competes with a request the user actually
 * issued; cacheMedia itself skips files already on disk.
 */
const PREVIEW_WARM_MAX = 12;

function warmPagePreviews(
  raws: unknown[],
  owner: Client,
  generation: number,
): void {
  if (restriction || !sessionIsCurrent(owner, generation)) return;
  const eligible: {
    raw: TalkMessage["raw"];
    id: string;
    preview: boolean;
    original: boolean;
  }[] = [];
  const now = Date.now();
  for (
    let i = raws.length - 1;
    i >= 0 && eligible.length < PREVIEW_WARM_MAX;
    i--
  ) {
    const raw = raws[i] as TalkMessage["raw"];
    const id = String(raw?.id ?? "");
    if (!id) continue;
    const meta = (raw.contentMetadata ?? {}) as Json;
    const mediaState = mediaStateFor(
      id,
      unsentOf(meta),
      expiresAtOf(meta),
      now,
    );
    if (mediaState !== "ok") continue;
    const contentType = String(raw.contentType ?? "NONE");
    const previewable = previewableMessage(raw);
    const rawFileSize = meta.FILE_SIZE ? Number(meta.FILE_SIZE) : undefined;
    const plan = planAutoDownloads(
      {
        id,
        contentType,
        mediaState,
        previewable,
        fileSize: Number.isFinite(rawFileSize) ? rawFileSize : undefined,
        isE2ee: isE2eeRaw(raw),
      },
      {
        mode: MEDIA_AUTO_DOWNLOAD_MODE,
        videoMaxBytes: MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
      },
    );
    if (!plan.preview && !plan.original) continue;
    eligible.push({
      raw,
      id,
      preview: plan.preview,
      original: plan.original,
    });
  }
  if (!eligible.length) return;
  void (async () => {
    for (const item of eligible) {
      if (!sessionIsCurrent(owner, generation) || restriction) return;
      try {
        const [hasCachedPreview, hasCachedOriginal] = await Promise.all([
          item.preview || isE2eeRaw(item.raw)
            ? cachedMediaPath(item.id, true)
            : Promise.resolve(null),
          item.original
            ? cachedMediaPath(item.id, false)
            : Promise.resolve(null),
        ]);
        if (!sessionIsCurrent(owner, generation) || restriction) return;
        const needPreview = item.preview && !hasCachedPreview;
        const needOriginal = item.original &&
          !hasCachedOriginal &&
          !(String(item.raw.contentType ?? "") === "IMAGE" &&
            isE2eeRaw(item.raw) && hasCachedPreview);
        if (!needPreview && !needOriginal) continue;
        if (
          cursors.get(item.id)?.unsent ||
          cursors.get(item.id)?.deleted ||
          unsentBeforePublication.has(item.id)
        ) {
          continue;
        }
        const tm = await wrap(item.raw, owner);
        if (!sessionIsCurrent(owner, generation) || restriction) return;
        if (
          cursors.get(item.id)?.unsent ||
          cursors.get(item.id)?.deleted ||
          unsentBeforePublication.has(item.id)
        ) {
          continue;
        }
        if (needPreview) {
          mediaArchiveQueue.enqueue(tm, item.id, true, owner, generation);
        }
        if (needOriginal) {
          mediaArchiveQueue.enqueue(tm, item.id, false, owner, generation);
        }
      } catch { /* warming is best-effort */ }
    }
  })();
}

/**
 * The convert step shared by wire-fetched and store-served pages. Callers
 * hand raws oldest-first -- LINE serves newest-first and the store keeps
 * ascending id order, so both arrive already shaped. The decrypt-heavy wraps
 * run through a bounded pool while toPluginMessage stays sequential: it reads
 * replySources that earlier same-page messages write, so a reply's quoted
 * line only exists once its target has been converted. null means the
 * session died mid-conversion; callers answer 尚未登入.
 */
// The block between the enil:warmrecent markers is sliced out verbatim by
// warmrecent_test.ts.
// enil:warmrecent-begin
/** How many of the most recent chats a new session prepares ahead of a click. */
const WARM_RECENT_CHATS = 12;
/** Messages per chat: the panel's usual page, not the protocol's ceiling. */
const WARM_PAGE = 100;
let warmedGeneration = -1;

/**
 * What LINE's own app has ready before you tap a chat: its newest messages
 * decrypted and its senders named. Once per session, after the first full
 * round has sorted the list, the store's tail of each of the most recent chats
 * goes through the same conversion an open would run -- so the first open of
 * the day is a cache hit instead of a decrypt and a name lookup per sender.
 * Store-only: no message is fetched from LINE, and only the name and key
 * lookups an open would have made anyway can reach it. One chat at a time,
 * behind anything the panel asks for.
 */
async function warmRecentChats(owner: Client, generation: number) {
  if (warmedGeneration === generation) return;
  warmedGeneration = generation;
  const myMid = String(me.mid ?? "");
  const recent = [...chats]
    .sort((a, b) => Number(b.lastTime || 0) - Number(a.lastTime || 0))
    .slice(0, WARM_RECENT_CHATS);
  for (const row of recent) {
    if (!sessionIsCurrent(owner, generation) || restriction) return;
    const tail = await messageStore.tail(myMid, row.mid, WARM_PAGE);
    if (!tail?.length) continue;
    await convertHistoryPage(tail, row.mid, owner, generation);
  }
}
// enil:warmrecent-end

const MEDIA_BACKFILL_DELAY_MS = 15_000;
const MEDIA_BACKFILL_STEP_MS = 750;
const MEDIA_BACKFILL_MAX_ITEMS = 250;
const MEDIA_BACKFILL_TAIL_PER_CHAT = 200;
const MEDIA_BACKFILL_FILE_RE = /^([A-Za-z0-9_-]{1,128})\.jsonl$/;
let backfilledGeneration = -1;

async function backfillArchivedMedia(
  owner: Client,
  generation: number,
): Promise<void> {
  if (
    MEDIA_AUTO_DOWNLOAD_MODE === "off" ||
    backfilledGeneration === generation ||
    !sessionIsCurrent(owner, generation) ||
    restriction
  ) {
    return;
  }
  const myMid = String(me.mid ?? "");
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(myMid)) return;
  backfilledGeneration = generation;

  await new Promise((r) => setTimeout(r, MEDIA_BACKFILL_DELAY_MS));
  if (!sessionIsCurrent(owner, generation) || restriction) return;

  const dir = `${STATE_DIR}/messages/${myMid}`;
  const chatMids: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (!entry.isFile || entry.isSymlink) continue;
      const m = MEDIA_BACKFILL_FILE_RE.exec(entry.name);
      if (m) chatMids.push(m[1]);
    }
  } catch {
    return;
  }
  if (!chatMids.length) return;

  const now = Date.now();
  const cutoff = now - MEDIA_BACKFILL_WINDOW_MS;
  const policy = {
    mode: MEDIA_AUTO_DOWNLOAD_MODE,
    videoMaxBytes: MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_BYTES,
  };
  const candidates: BackfillCandidate<TalkMessage["raw"]>[] = [];

  for (const chatMid of chatMids) {
    if (!sessionIsCurrent(owner, generation) || restriction) return;
    const tail = await messageStore.tail(
      myMid,
      chatMid,
      MEDIA_BACKFILL_TAIL_PER_CHAT,
    ).catch(() => null);
    if (!tail?.length) continue;

    for (const item of tail) {
      const raw = item as unknown as TalkMessage["raw"];
      const id = String(raw?.id ?? "");
      if (!id) continue;
      const createdTime = Number(raw?.createdTime ?? 0);
      if (!Number.isFinite(createdTime) || createdTime < cutoff) continue;
      const meta = (raw.contentMetadata ?? {}) as Json;
      const mediaState = mediaStateFor(
        id,
        unsentOf(meta),
        expiresAtOf(meta),
        now,
      );
      if (mediaState !== "ok") continue;
      if (
        cursors.get(id)?.unsent ||
        cursors.get(id)?.deleted ||
        unsentBeforePublication.has(id)
      ) continue;

      const contentType = String(raw.contentType ?? "NONE");
      const previewable = previewableMessage(raw);
      const rawFileSize = meta.FILE_SIZE ? Number(meta.FILE_SIZE) : undefined;
      const isE2ee = isE2eeRaw(raw);
      const plan = planAutoDownloads(
        {
          id,
          contentType,
          mediaState,
          previewable,
          fileSize: Number.isFinite(rawFileSize) ? rawFileSize : undefined,
          isE2ee,
        },
        policy,
      );
      if (!plan.preview && !plan.original) continue;

      const [hasCachedPreview, hasCachedOriginal] = await Promise.all([
        plan.preview || isE2ee
          ? cachedMediaPath(id, true)
          : Promise.resolve(null),
        plan.original ? cachedMediaPath(id, false) : Promise.resolve(null),
      ]);
      const needPreview = plan.preview && !hasCachedPreview;
      const needOriginal = plan.original &&
        !hasCachedOriginal &&
        !(contentType === "IMAGE" && isE2ee && hasCachedPreview);
      if (!needPreview && !needOriginal) continue;

      candidates.push({
        id,
        contentType,
        createdTime,
        needPreview,
        needOriginal,
        raw,
      });
    }
  }

  const ranked = rankBackfillCandidates(candidates, MEDIA_BACKFILL_MAX_ITEMS);
  if (!ranked.length) return;
  console.log(`[media] backfill: queued=${ranked.length}`);

  for (const item of ranked) {
    while (mediaArchiveQueue.pendingCount() >= 2) {
      await new Promise((r) => setTimeout(r, 250));
      if (!sessionIsCurrent(owner, generation) || restriction) return;
    }
    if (!sessionIsCurrent(owner, generation) || restriction) return;
    if (
      cursors.get(item.id)?.unsent ||
      cursors.get(item.id)?.deleted ||
      unsentBeforePublication.has(item.id)
    ) {
      continue;
    }
    const meta = (item.raw.contentMetadata ?? {}) as Json;
    if (
      mediaStateFor(item.id, unsentOf(meta), expiresAtOf(meta), Date.now()) !==
        "ok"
    ) {
      continue;
    }
    try {
      const [hasCachedPreview, hasCachedOriginal] = await Promise.all([
        item.needPreview || isE2eeRaw(item.raw)
          ? cachedMediaPath(item.id, true)
          : Promise.resolve(null),
        item.needOriginal
          ? cachedMediaPath(item.id, false)
          : Promise.resolve(null),
      ]);
      const needPreview = item.needPreview && !hasCachedPreview;
      const needOriginal = item.needOriginal &&
        !hasCachedOriginal &&
        !(String(item.raw.contentType ?? "") === "IMAGE" &&
          isE2eeRaw(item.raw) && hasCachedPreview);
      if (!needPreview && !needOriginal) continue;

      const tm = await wrap(item.raw, owner);
      if (!sessionIsCurrent(owner, generation) || restriction) return;
      if (
        cursors.get(item.id)?.unsent ||
        cursors.get(item.id)?.deleted ||
        unsentBeforePublication.has(item.id)
      ) {
        continue;
      }
      if (needPreview) {
        mediaArchiveQueue.enqueue(tm, item.id, true, owner, generation);
      }
      if (needOriginal) {
        mediaArchiveQueue.enqueue(tm, item.id, false, owner, generation);
      }
    } catch { /* best-effort backfill */ }
    await new Promise((r) => setTimeout(r, MEDIA_BACKFILL_STEP_MS));
  }
}

onFullRound((owner, generation) => {
  void warmRecentChats(owner, generation).catch((e) =>
    console.error("[history] warm:", errorLine(e))
  );
  const myMid = String(me.mid ?? "");
  if (myMid) {
    void messageIndex.syncAccount(myMid, `${STATE_DIR}/messages`).catch((e) =>
      console.error("[index] sync:", errorLine(e))
    );
  }
  void backfillArchivedMedia(owner, generation).catch((e) =>
    console.error("[media] backfill:", errorLine(e))
  );
});

// The block between the enil:pagenames markers is sliced out verbatim by
// pagenames_test.ts.
// enil:pagenames-begin
/**
 * Names for a page's senders in as few round trips as LINE allows: one
 * getContactsV2 batch for all of them, then the few it could not answer in
 * parallel through the per-mid path resolveName would have taken anyway.
 */
async function warmPageNames(
  page: TalkMsg[],
  owner: Client,
  generation: number,
): Promise<void> {
  const cold = [
    ...new Set(page.map((tm) => String(tm.raw.from ?? ""))),
  ].filter((mid) => mid && !nameCache.has(mid));
  // A restricted account sends nothing automatic; the page falls back to
  // whatever the per-message lookups below still get to answer.
  const live = () => sessionIsCurrent(owner, generation) && !restriction;
  if (!cold.length || !live()) return;
  await warmNames(cold);
  if (!live()) return;
  const left = cold.filter((mid) => !nameCache.has(mid));
  await pooledMap(
    left,
    DECRYPT_WIDTH,
    (mid) => resolveName(mid, owner, generation),
    live,
  );
}
// enil:pagenames-end

async function convertHistoryPage(
  raws: unknown[],
  chatMid: string,
  owner: Client,
  generation: number,
): Promise<PluginMessage[] | null> {
  // Split so state.json's timings say which half a slow open spent its time
  // in: decryption, or names/media lookups in the conversion.
  const started = performance.now();
  const wrapped = await pooledMap(
    raws,
    DECRYPT_WIDTH,
    (raw) => wrap(raw as TalkMessage["raw"], owner),
    () => sessionIsCurrent(owner, generation),
  );
  if (wrapped === null) return null;
  const decryptedAt = performance.now();
  timings.record("history.decrypt", decryptedAt - started);
  rememberPlaintext(raws, wrapped, chatMid, owner);
  // Every sender's name before the loop below asks for them one by one: a
  // cold daemon (fresh boot, new login) otherwise paid one getUser round trip
  // per distinct sender in sequence -- six seconds for a busy group's page.
  await warmPageNames(wrapped, owner, generation);
  const out: PluginMessage[] = [];
  for (const tm of wrapped) {
    // Return text and metadata before any media transfer. Visible image
    // delegates request their thumbnail separately.
    if (!sessionIsCurrent(owner, generation)) return null;
    out.push(await toPluginMessage(tm, chatMid, false, owner, generation));
  }
  await Promise.all(out.map((m) => hydrateLocalMediaState(m)));
  if (!sessionIsCurrent(owner, generation)) return null;
  timings.record("history.convert", performance.now() - decryptedAt);
  return out;
}

// The block between the enil:revalidate markers is sliced out verbatim by
// historyopen_test.ts.
// enil:revalidate-begin
/** A head page being re-fetched; one in flight per chat at most. */
const historyRevalidations = new Set<string>();

/**
 * The background half of a store-served head page: fetch what LINE says the
 * head is now, fold it into the store, and only when it disagrees with what
 * the panel just got does a `history` event carry the rows that changed. The
 * common case -- nothing changed while the panel was away -- sends nothing.
 */
async function revalidateHistory(
  chatMid: string,
  count: number,
  owner: Client,
  generation: number,
  served: PluginMessage[] | null,
  servedRaws: unknown[] = [],
  readRangeLoad: Promise<void> | null = null,
): Promise<void> {
  const servedAt = ++historyServeSeq;
  const republish = async () => {
    await readRangeLoad;
    if (!served?.length || !servedRaws.length) return;
    if (!sessionIsCurrent(owner, generation)) return;
    // The store as it is now, not the raws this open was served: a
    // revalidation that finished meanwhile has appended LINE's newer copy,
    // and re-publishing the old one would roll an edit back on screen.
    const now = await messageStore.tail(
      String(me.mid ?? ""),
      chatMid,
      servedRaws.length,
    );
    const fresh = await convertHistoryPage(
      now?.length ? now : servedRaws,
      chatMid,
      owner,
      generation,
    );
    publishHistoryPage(chatMid, owner, generation, served, servedAt, fresh);
  };
  if (historyRevalidations.has(chatMid)) {
    // Another revalidation owns the fetch; the range this open started still
    // has to reach the bubbles if it moved 已讀.
    if (readRangeLoad) await republish();
    return;
  }
  historyRevalidations.add(chatMid);
  try {
    const myMid = String(me.mid ?? "");
    if (!served?.length) return;
    // The box cursor, not the served page's tail: it is what refresh/push keep
    // pointed at LINE's newest delivery, so the fetch below includes whatever
    // arrived while nobody was looking.
    const cursor = cursors.get(`box:${chatMid}`);
    if (!cursor || cursor.chat !== chatMid) {
      await republish();
      return;
    }
    // The page was served before the read range came back; convert only after
    // it has, so the comparison below sees 已讀 as it is now.
    const fetched = await Promise.all([
      owner.base.talk.getPreviousMessagesV2WithRequest({
        request: {
          messageBoxId: chatMid,
          endMessageId: {
            messageId: cursor.messageId,
            deliveredTime: cursor.deliveredTime,
          },
          messagesCount: count,
        },
      }),
      readRangeLoad,
    ]).catch((e: unknown) => {
      console.error("[history] revalidate:", errorLine(e));
      return null;
    });
    if (fetched === null) {
      // The page could not be re-read, but a range that did land still owes
      // the served page its 已讀; no read op will come to carry it later.
      await republish();
      return;
    }
    const [raws] = fetched;
    if (!sessionIsCurrent(owner, generation)) return;
    raws.reverse();
    // LINE's copy of a page the store already holds maps back to the held
    // records: unchanged messages convert from the decrypt cache, not again.
    let records: unknown[] = raws;
    if (raws.length) {
      rememberPaginationCursor(chatMid, String(raws[0].id ?? ""));
      records = messageStore.append(myMid, chatMid, raws);
    }
    const fresh = await convertHistoryPage(records, chatMid, owner, generation);
    publishHistoryPage(chatMid, owner, generation, served, servedAt, fresh);
  } catch (e) {
    console.error("[history] revalidate:", errorLine(e));
  } finally {
    historyRevalidations.delete(chatMid);
  }
}

/** Orders served pages against the history events published after them. */
let historyServeSeq = 0;
/** The last history page published per chat, stamped on the same counter. */
const publishedHistory = new Map<
  string,
  { page: PluginMessage[]; after: number }
>();

/**
 * One `history` event for a page that differs from what the panel was served.
 * Two background paths can land on the same answer for the same chat (an
 * open's range republish and an older revalidation); the second one is
 * dropped when a page published after this serve already says the same.
 */
function publishHistoryPage(
  chatMid: string,
  owner: Client,
  generation: number,
  served: PluginMessage[],
  servedAt: number,
  fresh: PluginMessage[] | null,
): void {
  // A conversion that straddled a logout can still hand back a page; it must
  // not reach the next account's event stream.
  if (fresh === null || !sessionIsCurrent(owner, generation)) return;
  // Clients merge a history event by id, so it carries only what differs
  // from the page they last got: a newer published page if there is one,
  // else the one this request served.
  const prior = publishedHistory.get(chatMid);
  const base = prior && prior.after > servedAt ? prior.page : served;
  const changed = historyDelta(base, fresh);
  if (!changed.length) return;
  publishedHistory.set(chatMid, { page: fresh, after: ++historyServeSeq });
  if (publishedHistory.size > 64) {
    publishedHistory.delete(publishedHistory.keys().next().value!);
  }
  pushEvent({ kind: "history", chat: chatMid, messages: changed });
}
// enil:revalidate-end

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

// The block between the enil:refusaltext markers is sliced out verbatim by
// errortext_test.ts on top of errorText() and classifyLoginError().
// enil:refusaltext-begin
/** The words a thrown command failure reaches the panel with. */
function refusalText(e: unknown): string {
  const kind = classifyLoginError(e);
  if (kind === "network") return NET_DOWN_TEXT;
  if (kind === "token_expired") return TOKEN_EXPIRED_TEXT;
  if (kind === "restricted") return RESTRICTED_TEXT;
  return errorText(e);
}
// enil:refusaltext-end

/**
 * Live event fan-out: every open panel connection registers a sender here.
 * pushEvent publishes through it (see setEventSink below) so a watching
 * panel sees the event in under a millisecond; the events.json ring it
 * stops watching stays authoritative for catch-up while it was away.
 */
const panelPushers = new Set<PushEntry>();

setEventSink((ev) => {
  let streamId = "";
  try {
    eventLog.record(ev);
    streamId = eventLog.streamId();
  } catch (e) {
    console.error("[events] record:", errorLine(e));
  }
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
    entry.send(line);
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
    entry.send(line);
  }
});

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
      backgroundPriority: (cmd) => cmd === "image",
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
      captureValidity() {
        const acceptedClient = client;
        const acceptedGeneration = sessionGeneration;
        return () =>
          acceptedClient === client && acceptedGeneration === sessionGeneration;
      },
      staleRequestError: "尚未登入",
      allowStaleCommand(cmd) {
        return cmd === "logout" && client === null;
      },
      reportFailure(cmd, error, background) {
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
      },
      reportEncodingFailure(cmd, error) {
        console.error(
          `[cmd] ${cmd} reply unserializable: ${(error as Error).name}`,
        );
      },
      recordTiming(key, elapsedMs) {
        timings.record(key, elapsedMs);
      },
    });
  } finally {
    if (entry !== undefined) panelPushers.delete(entry);
  }
}

export function createLocalBridgeBus(): LocalBridgeBus {
  return {
    async dispatch(req, signal) {
      const cmd = String(req.cmd ?? "");
      const acceptedClient = client;
      const acceptedGeneration = sessionGeneration;
      const valid = () =>
        acceptedClient === client && acceptedGeneration === sessionGeneration;
      const isBg = PANEL_BACKGROUND_COMMANDS.has(cmd);
      const run = async (runSignal?: AbortSignal): Promise<Json> => {
        if (
          !PANEL_SESSION_INDEPENDENT_COMMANDS.has(cmd) &&
          !valid() &&
          !(cmd === "logout" && client === null)
        ) {
          return { id: req.id, ok: false, error: "尚未登入" };
        }
        const started = performance.now();
        try {
          const reply = await handle(req, runSignal);
          return { id: req.id, ...reply };
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") {
            return { id: req.id, ok: false, error: "已取消" };
          }
          if (classifyLoginError(error) === "restricted") {
            haltForRestriction(error);
          }
          console.error(
            `[cmd] ${cmd}${isBg ? " background" : ""} failed: ${
              errorLine(error)
            }`,
          );
          return { id: req.id, ok: false, error: refusalText(error) };
        } finally {
          timings.record(`cmd.${cmd}`, performance.now() - started);
        }
      };

      if (isBg) {
        const bgSignal = signal
          ? AbortSignal.any([signal, panelMediaRetirementSignal()])
          : panelMediaRetirementSignal();
        const queued = panelMediaLane.tryRun(
          () => run(bgSignal),
          bgSignal,
          cmd === "image",
        );
        if (queued === null) {
          return { id: req.id, ok: false, error: PANEL_COMMAND_BUSY_TEXT };
        }
        return await queued;
      }
      return await run(undefined);
    },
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
    eventsFrame(cursor: EventsCursor | null): string | null {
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
        } else if (cursor && (sameStream || sameBoot)) {
          const page = eventLog.since(cursor.seq, { limit: 1_000 });
          eventsOut = page.events;
          truncated = page.truncated;
        } else {
          const fromSeq = Math.max(0, lastSeq - 200);
          eventsOut = eventLog.since(fromSeq, { limit: 200 }).events;
        }
        return JSON.stringify({
          web: "events",
          events: {
            bootId: BOOT_ID,
            streamId,
            events: eventsOut,
            seq: lastSeq,
            ...(truncated ? { truncated: true } : {}),
          },
        });
      } catch {
        return null;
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

export { handle, serve };
