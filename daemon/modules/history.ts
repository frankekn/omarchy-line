/**
 * Chat history decryption cache (`wrap`), page conversion, background
 * revalidation, and the `history` command handler.
 *
 * Dependency direction: imports from caches, media-backfill, messages, names,
 * protocol, push, restriction, session, state, env, text, types, pool, and
 * `@evex/linejs`. Never imports `socket.ts`, `daemon.ts`, `proxy.ts`, or
 * `daemon/web/*`.
 */
import type { Client } from "@evex/linejs";
import { TalkMessage } from "@evex/linejs";
import { pooledMap } from "../pool.ts";
import {
  cursors,
  nameCache,
  readRanges,
  rememberPaginationCursor,
} from "./caches.ts";
import {
  DECRYPT_WIDTH,
  localDeletes,
  messageStore,
  READ_RECEIPT_MODE,
  shouldSendReadReceipt,
  timings,
} from "./env.ts";
import { warmPagePreviews } from "./media-backfill.ts";
import {
  finalizeMessageState,
  hydrateLocalMediaState,
  toPluginMessage,
} from "./messages.ts";
import { resolveName, warmNames } from "./names.ts";
import { historyCount, historyDelta } from "./protocol.ts";
import { loadReadRange, mediaArchiveQueue } from "./push.ts";
import { haltForRestriction, restriction } from "./restriction.ts";
import { client, sessionIsCurrent } from "./session.ts";
import { isChatMid, me, pushEvent } from "./state.ts";
import {
  classifyLoginError,
  errorChainText,
  errorLine,
  RESTRICTED_TEXT,
} from "./text.ts";
import { chatEventPeople } from "./chatevent.ts";
import type { Json, PluginMessage, TalkMsg } from "./types.ts";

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
  // A cold decrypt can fetch keys. Cache-only reads still work during a halt.
  if (restriction && sealed(raw as unknown as Json)) {
    return new TalkMessage({ client: owner, raw });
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
  } catch (error) {
    if (client === owner && classifyLoginError(error) === "restricted") {
      haltForRestriction(error);
    }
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

// The block between the enil:pagenames markers is sliced out verbatim by
// pagenames_test.ts.
// enil:pagenames-begin
/** People in group events LINE gave no name for: asked once per session. */
const unnamedPeople = new Set<string>();

/**
 * Names for a page's senders in as few round trips as LINE allows: one
 * getContactsV2 batch for all of them, then the few it could not answer in
 * parallel through the per-mid path resolveName would have taken anyway.
 * The people in group events join the batch but are never asked for one by
 * one: a page of invitations can hold hundreds, and those are counted instead.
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
  const senders = new Set(cold);
  const people = [
    ...new Set(
      page.filter((tm) => String(tm.raw.contentType) === "CHATEVENT")
        .flatMap((tm) =>
          chatEventPeople(
            (tm.raw.contentMetadata ?? {}) as Json,
            String(tm.raw.from ?? ""),
          )
        ),
    ),
  ].filter((mid) =>
    !nameCache.has(mid) && !senders.has(mid) && !unnamedPeople.has(mid)
  );
  const asked = [...cold, ...people];
  if (!asked.length || !live()) return;
  const answered = await warmNames(asked);
  if (!live()) return;
  // Those in a batch that failed got no answer: the next page asks again.
  for (const mid of people) {
    if (answered.has(mid) && !nameCache.has(mid)) unnamedPeople.add(mid);
  }
  const left = cold.filter((mid) => !nameCache.has(mid));
  await pooledMap(
    left,
    DECRYPT_WIDTH,
    (mid) => resolveName(mid, owner, generation),
    live,
  );
}
// enil:pagenames-end

export async function convertHistoryPage(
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
  // Convert messages concurrently (deferring order-dependent state), then
  // finalize reply/reaction/readBy fields chronologically before hydrating media.
  const out = await pooledMap(
    wrapped,
    DECRYPT_WIDTH,
    (tm) => toPluginMessage(tm, chatMid, false, owner, generation, true),
    () => sessionIsCurrent(owner, generation),
  );
  if (out === null || !sessionIsCurrent(owner, generation)) return null;
  for (let i = 0; i < out.length; i++) {
    finalizeMessageState(out[i], wrapped[i].raw, chatMid);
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
  servedRaws: Json[] = [],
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
    if (
      !served?.length || !sessionIsCurrent(owner, generation) || restriction
    ) return;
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
      if (
        sessionIsCurrent(owner, generation) &&
        classifyLoginError(e) === "restricted"
      ) {
        haltForRestriction(e);
      }
      console.error("[history] revalidate:", errorLine(e));
      return null;
    });
    if (restriction) return;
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
      records = messageStore.append(myMid, chatMid, raws, servedRaws);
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

export { publishedHistory, wrap };

/** Reset session-scoped history revalidation and delta state on logout. */
export function clearHistorySession(): void {
  historyRevalidations.clear();
  askedRecent.clear();
  recentLoads.clear();
  unnamedPeople.clear();
  publishedHistory.clear();
}

export interface HistoryCommandDeps {
  owner: Client;
  generation: number;
  markChatRead(
    owner: Client,
    generation: number,
    chatMid: string,
    upTo: string,
  ): Promise<boolean | null>;
}

/**
 * Chats without a cursor or stored rows that LINE has answered for in this
 * session. Later messages arrive as events, so asking again finds nothing new.
 */
const askedRecent = new Set<string>();
/** The request on its way for such a chat: two opens share one. */
const recentLoads = new Map<string, Promise<TalkMessage["raw"][]>>();

/**
 * The newest page of a chat that has neither a cursor nor stored rows: someone
 * outside the chat list, opened from their name or picture in a group. The
 * list only holds active chats, so LINE may still have messages with them.
 */
async function recentMessages(
  owner: Client,
  chatMid: string,
  count: number,
): Promise<TalkMessage["raw"][]> {
  try {
    const page = await owner.base.talk.getRecentMessagesV2({
      messageBoxId: chatMid,
      messagesCount: count,
    });
    return Array.isArray(page) ? page : [];
  } catch (error) {
    // Only LINE saying that there is no such conversation makes it empty. Any
    // other failure, known or not, must not read as "no messages yet".
    if (
      classifyLoginError(error) !== "unknown" ||
      !/\bNOT_FOUND\b/.test(errorChainText(error))
    ) throw error;
    console.error("[history] no recent page:", errorLine(error));
    return [];
  }
}

function sharedRecentMessages(
  owner: Client,
  chatMid: string,
  count: number,
): Promise<TalkMessage["raw"][]> {
  const running = recentLoads.get(chatMid);
  if (running) return running;
  const load = recentMessages(owner, chatMid, count).finally(() => {
    // A later session may have its own request for this chat by now.
    if (recentLoads.get(chatMid) === load) recentLoads.delete(chatMid);
  });
  recentLoads.set(chatMid, load);
  return load;
}

/** Handle the `history` socket command. */
export async function handleHistoryCommand(
  req: Json,
  deps: HistoryCommandDeps,
): Promise<Json> {
  const { owner, generation, markChatRead } = deps;
  const chatMid = String(req.chat ?? "");
  // The id is a path segment in the message store and a mid on the wire;
  // anything else is no chat this daemon could have.
  if (!isChatMid(chatMid)) {
    return { ok: false, error: "不支援的聊天室" };
  }
  const count = historyCount(req.count);
  const before = req.before ? String(req.before) : "";
  // Explicit page repair only. Never turn a routine history open into a
  // synchronous network request or send a read receipt while repairing.
  const repair = req.refresh === true;
  if (repair && !before) return { ok: false, error: "補查需要指定分頁游標" };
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
    !restriction && (!before || !readRanges.has(chatMid))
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
  if (before && !repair) {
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
  } else if (!before) {
    const tail = await messageStore.tail(myMid, chatMid, count);
    if (tail && tail.length) {
      pageRaws = tail;
      readRangeLoad = startReadRange();
      out = await convertHistoryPage(tail, chatMid, owner, generation);
      if (!restriction) {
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
  }

  if (out === null) {
    if (!sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    const cursor = before ? cursors.get(before) : cursors.get(`box:${chatMid}`);
    const end = cursor?.chat === chatMid ? cursor : undefined;
    if (!end && before) {
      return { ok: false, error: "沒有這個聊天室的游標" };
    }
    if (
      !end &&
      (restriction || req.recent !== true || askedRecent.has(chatMid))
    ) {
      // Nothing is known about this chat. Only opening a person asks LINE: a
      // link, a reconnect or an agent naming any id must not cause traffic.
      out = [];
    } else if (restriction) {
      return { ok: false, error: RESTRICTED_TEXT };
    } else {
      readRangeLoad = startReadRange();
      const fetched = await Promise.all([
        end
          ? owner.base.talk.getPreviousMessagesV2WithRequest({
            request: {
              messageBoxId: chatMid,
              endMessageId: {
                messageId: end.messageId,
                deliveredTime: end.deliveredTime,
              },
              messagesCount: count,
            },
          })
          : sharedRecentMessages(owner, chatMid, count),
        readRangeLoad,
      ]).catch((error: unknown) => {
        // Do not let a retired account's refusal reach either transport's
        // failure reporter, which acts on the currently logged-in account.
        if (!sessionIsCurrent(owner, generation)) return null;
        if (classifyLoginError(error) !== "restricted") throw error;
        // Halt the current owner here, before another await can change it.
        // Both transports still report the sanitized failure reply below.
        haltForRestriction(error);
        return null;
      });
      if (!sessionIsCurrent(owner, generation)) {
        return { ok: false, error: "尚未登入" };
      }
      if (!fetched) return { ok: false, error: RESTRICTED_TEXT };
      if (!end) askedRecent.add(chatMid);
      // LINE returns newest-first; the store and the panel both want
      // oldest-first. A copy: another open may share this answer.
      const raws = [...fetched[0]].reverse();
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
    !repair && !restriction && req.markRead && out.length &&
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
  if (pageRaws?.length) {
    warmPagePreviews(pageRaws, owner, generation, mediaArchiveQueue);
  }
  return { ok: true, data: out };
}
