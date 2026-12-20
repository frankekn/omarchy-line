/**
 * The chat-list rounds: coalescing refreshChats(), the full sweep (runRefresh)
 * and the incremental dirty-chat round. Imports only from below.
 */
import { pooledMap } from "../pool.ts";
import { RefreshDebouncer, systemTimers } from "../refreshcontrol.ts";
import { summaryMessageIsCurrent } from "../chatsummary.ts";
import {
  CHAT_LIMIT,
  debugLog,
  DECRYPT_WIDTH,
  errorSummary,
  INCREMENTAL_REFRESH,
  localDeletes,
  REFRESH_RETRY_MS,
  timings,
} from "./env.ts";
import { capCursors, cursors, isMe, rememberBoxCursor } from "./caches.ts";
import { avatarNow, avatarTokens } from "./avatars.ts";
import { resolveName } from "./names.ts";
import { e2eeFilePayload, previewText } from "./messages.ts";
import {
  bumpChatsRevision,
  chatListHealth,
  chats,
  chatSummaryStore,
  chatSummaryVersions,
  dirtyMids,
  link,
  me,
  noteRefreshFailed,
  noteRefreshOk,
  refreshHealthValue,
  setChatListHealth,
  setChats,
  stateWriteOwed,
  writeState,
} from "./state.ts";
import {
  automaticWorkSignal,
  client,
  sessionGeneration,
  sessionIsCurrent,
  withAutomaticTrafficGuard,
} from "./session.ts";
import { classifyLoginError, errorLine } from "./text.ts";
import { haltForRestriction, restriction } from "./restriction.ts";
import type { Client } from "@evex/linejs";
import type { PluginChat } from "./types.ts";

// Set by every situation the incremental round must not answer: the first
// round of a session, a rename, a push reconnect, a manual sync, the round
// after a read receipt, a burst wider than the cap, any incremental failure.
// The next full round that publishes clears it. True from boot.
let forceFullRefresh = true;
export let refreshing = false;
export let refreshAgain = false;
export let refreshGeneration = 0;

/**
 * The talk side's health, published in state.json as `refresh` (README 契約).
 * It remains independent of push-link health because those connections can
 * recover separately. The tracker writes promptly only on a failure edge.
 */
/**
 * The round currently on the wire, so a caller that needs a *fresh* answer can
 * wait it out instead of taking the coalescing `true`. Only syncNow() does:
 * every other caller wants the coalescing, which is what keeps a burst of push
 * events from firing one getMessageBoxes each.
 */
export let refreshInFlight: Promise<boolean> | null = null;
/** The single pending post-failure retry, so retries can never stack. */
let refreshRetryTimer: ReturnType<typeof setTimeout> | null = null;

function clearRefreshRetry(): void {
  if (refreshRetryTimer === null) return;
  clearTimeout(refreshRetryTimer);
  refreshRetryTimer = null;
}

const refreshDebouncer = new RefreshDebouncer({
  run: () => void refreshChats(),
  ...systemTimers,
});

function scheduleRefresh(now: number = performance.now()): void {
  if (!client || restriction) return;
  const signal = automaticWorkSignal(client, sessionGeneration);
  if (signal.aborted) return;
  bindRefreshLifetime(signal);
  refreshDebouncer.schedule(now);
}

// The summary cache and its epoch bookkeeping moved verbatim into
// daemon/chatsummary.ts: one store for the process, with the chat-list cap
// (CHAT_LIMIT) ours to lend. The rounds below read and write the state
// through the store's accessors -- the rebindable maps included, because a
// finished round swaps the whole cache for the one it built.

// capChatSummaryVersions moved verbatim into daemon/chatsummary.ts, beside the
// state it caps; the push paths call it through the store above.

/**
 * The coalescing entry point. True when the list is fresh (or a round that will
 * make it fresh is already on the wire). Only syncNow() reads the value; every
 * other caller is fire-and-forget, which is why the failure path stays silent.
 */
async function refreshChats(waitForCurrent = false): Promise<boolean> {
  const c = client;
  if (!c || restriction) return false;
  const generation = sessionGeneration;
  const signal = automaticWorkSignal(c, generation);
  if (signal.aborted) return false;
  if (
    refreshing && refreshGeneration === generation && refreshSignal === signal
  ) {
    refreshAgain = true;
    // Not a failure: a refresh is already on the wire and refreshAgain queues
    // one more behind it, so the list does get fresh within the same seconds.
    // Answering `false` here would make a caller that landed on top of an
    // incoming message treat work that is about to succeed as a failure.
    // Callers that need the *result* of a round wait on refreshInFlight first.
    if (waitForCurrent && refreshInFlight) return await refreshInFlight;
    return true;
  }
  const round = startRound(c, generation, signal);
  if (refreshSignal === signal) refreshInFlight = round;
  try {
    return await round;
  } finally {
    // A queued re-run inside startRound()'s own finally has already published
    // itself here by now, and it is the one still on the wire -- so only clear
    // the handle if it is still pointing at this round.
    if (refreshInFlight === round) refreshInFlight = null;
  }
}

function isLocallyDeletedChat(
  chatMid: string,
  lastMessageId: string,
  lastTime: number,
): boolean {
  const myMid = String(me.mid ?? "");
  if (!myMid) return false;
  const { hidden, revived } = localDeletes.isChatHiddenFromList(
    myMid,
    chatMid,
    {
      lastId: lastMessageId || undefined,
      lastTime,
    },
  );
  if (revived) void localDeletes.save();
  return hidden;
}

function isLocallyDeletedMessage(
  chatMid: string,
  messageId: string,
  createdTime: number,
): boolean {
  const myMid = String(me.mid ?? "");
  if (!myMid || !messageId) return false;
  return localDeletes.isMessageHidden(myMid, chatMid, messageId, createdTime);
}

/**
 * One actual round: one getMessageBoxes, and one state.json write when the
 * round changed something the panel shows.
 */
async function runRefresh(
  c: Client,
  generation: number,
  live: () => boolean,
): Promise<boolean> {
  const started = performance.now();
  const summaryEpoch = chatSummaryStore.chatSummaryEpoch;
  const summaryWindow = { epoch: summaryEpoch, generation };
  chatSummaryStore.activeSummaryWindow = summaryWindow;
  const metadataEpoch = chatSummaryStore.chatMetadataEpoch;
  try {
    const boxes = await c.base.talk.getMessageBoxes({
      messageBoxListRequest: {
        withUnreadCount: true,
        lastMessagesPerMessageBoxCount: 1,
        messageBoxCountLimit: CHAT_LIMIT,
        activeOnly: true,
      },
    });
    if (!live()) return false;
    const nextBoxCursors = new Set<string>();
    {
      // One line per refresh so "are 1:1 chats missing?" is answerable from
      // the journal without a second client holding the session.
      const kinds: Record<string, number> = Object.create(null);
      for (const b of boxes.messageBoxes ?? []) {
        const k = String(b.midType ?? String(b.id)[0]);
        kinds[k] = (kinds[k] ?? 0) + 1;
      }
      console.log(
        `[chats] boxes=${
          (boxes.messageBoxes ?? []).length
        } hasNext=${boxes.hasNext} kinds=${JSON.stringify(kinds)}`,
      );
    }
    const nextCache = new Map<
      string,
      { lastMessageId: string; chat: PluginChat }
    >();
    const nextSummaryMessageIds = new Map<string, string>();
    // Pass 1 (cheap, sequential): cursor and summary bookkeeping, cache
    // hits in place, and a work list of cache misses. The misses each do an
    // E2EE decrypt plus name lookups, which used to run one box at a time
    // -- on the first refresh after login every box is a miss, so that
    // serial chain was the whole wait for the list.
    const rows: Array<PluginChat | undefined> = [];
    let hits = 0;
    const misses: Array<{
      at: number;
      boxId: string;
      lastMessageId: string;
      last:
        | NonNullable<
          NonNullable<typeof boxes.messageBoxes>[number]["lastMessages"]
        >[number]
        | null;
      unread: number;
      cacheable: boolean;
    }> = [];
    for (const box of boxes.messageBoxes ?? []) {
      const last = box.lastMessages?.[0];
      const boxId = String(box.id);
      const lastMessageId = String(last?.id ?? "");
      const lastTimeRaw = Number(last?.createdTime ?? 0);
      if (isLocallyDeletedChat(boxId, lastMessageId, lastTimeRaw)) continue;
      if (lastMessageId) nextSummaryMessageIds.set(boxId, lastMessageId);
      const unread = Number(box.unreadCount ?? 0);
      if (box.lastDeliveredMessageId) {
        const boxCursor = `box:${box.id}`;
        nextBoxCursors.add(boxCursor);
        rememberBoxCursor(boxId, {
          chat: boxId,
          messageId: BigInt(box.lastDeliveredMessageId.messageId),
          deliveredTime: BigInt(box.lastDeliveredMessageId.deliveredTime),
        });
      }
      // A message without an id cannot be compared, so it never enters the
      // cache -- otherwise its preview would freeze forever.
      const cacheable = !last || lastMessageId !== "";
      const hit = cacheable
        ? chatSummaryStore.summaryCache.get(boxId)
        : undefined;
      if (
        hit && hit.lastMessageId === lastMessageId &&
        !(last && isLocallyDeletedMessage(boxId, lastMessageId, lastTimeRaw))
      ) {
        // Never mutate the currently published row. Apart from making a
        // heartbeat look like a data change to QML, it made change detection
        // compare the new list against objects it had already modified.
        const chat = { ...hit.chat, unread };
        // Only ever set, never cleared: a picture that has just changed is
        // still being fetched, and blanking the row until it lands would show
        // the user a gap where their own chat list used to be.
        const avatar = avatarNow(boxId, c, generation);
        if (avatar) chat.avatarPath = avatar;
        else if (!avatarTokens.has(boxId)) delete chat.avatarPath;
        rows.push(chat);
        nextCache.set(boxId, { lastMessageId, chat });
        hits++;
        continue;
      }
      misses.push({
        at: rows.length,
        boxId,
        lastMessageId,
        last: last ?? null,
        unread,
        cacheable,
      });
      rows.push(undefined);
    }
    const poolStarted = performance.now();
    const built = await pooledMap(
      misses,
      DECRYPT_WIDTH,
      async (miss) => {
        const { boxId, last, unread } = miss;
        let lastText = "";
        let lastFrom = "";
        let lastTime = 0;
        let decryptFailed = false;
        if (last) {
          lastTime = Number(last.createdTime ?? 0);
          if (
            isLocallyDeletedMessage(
              boxId,
              String(last.id ?? ""),
              lastTime,
            )
          ) {
            lastText = "";
            lastFrom = "";
          } else {
            // The preview line says who spoke last, and for ourselves the panel
            // expects the literal 我 -- resolveName deliberately keeps returning
            // our display name, which the conversation view needs.
            lastFrom = isMe(String(last.from ?? ""))
              ? "我"
              : await resolveName(String(last.from ?? ""), c, generation);
            try {
              if (!live()) return null;
              const tm = await c.base.e2ee.decryptE2EEMessage(last)
                .catch((error) => {
                  if (classifyLoginError(error) === "restricted") throw error;
                  decryptFailed = true;
                  return last;
                });
              if (!live()) return null;
              lastText = previewText(
                tm.text ?? "",
                last,
                await e2eeFilePayload(last, c, generation),
                isMe(String(last.from ?? "")),
              );
            } catch (error) {
              if (classifyLoginError(error) === "restricted") {
                if (live()) noteRefreshFailed("restricted");
                haltIfCurrent(c, generation, error);
                throw error;
              }
              decryptFailed = true;
              lastText = "[E2EE 解密失敗]";
            }
          }
        }
        if (!live()) return null;
        const chat: PluginChat = {
          mid: boxId,
          name: await resolveName(boxId, c, generation),
          unread,
          lastText,
          lastTime,
          lastFrom,
        };
        // resolveName() above is what fills the token, so this reads it
        // after.
        if (!live()) return null;
        const avatar = avatarNow(boxId, c, generation);
        if (avatar) chat.avatarPath = avatar;
        return { chat, decryptFailed };
      },
      live,
    );
    if (built === null || !live()) {
      // The session retired mid-pool. The callers' generation checks make
      // this round a quiet no-answer, not a failure the health state would
      // count and the panel would banner.
      return false;
    }
    // One line per round so the pool's contribution is answerable from the
    // journal, and the same numbers land in state.json's rolling stats.
    timings.record("chats.decrypt", performance.now() - poolStarted);
    // A miss that repeats every round is one of these two, never cached on
    // purpose: a failed decrypt (retried) or a last message without an id.
    const failed = built.filter((row) => row?.decryptFailed).length;
    const noId = misses.filter((miss) => !miss.cacheable).length;
    console.log(
      `[chats] decrypt hits=${hits} miss=${misses.length} failed=${failed} ` +
        `noid=${noId} width=${DECRYPT_WIDTH}`,
    );
    debugLog.capture("debug", "refresh", "chats decrypt summary", {
      hits,
      miss: misses.length,
      failed,
      noId,
      width: DECRYPT_WIDTH,
    });
    for (let i = 0; i < built.length; i++) {
      const row = built[i];
      if (!row) return false;
      const { chat, decryptFailed } = row;
      const miss = misses[i];
      rows[miss.at] = chat;
      // A decrypt that failed used to be retried on every refresh; caching
      // it would freeze the fallback text until the box gets a newer
      // message.
      if (miss.cacheable && !decryptFailed) {
        nextCache.set(miss.boxId, { lastMessageId: miss.lastMessageId, chat });
      }
    }
    const next = rows.filter((row): row is PluginChat => row !== undefined);
    // A push can overtake this boxes snapshot while names and previews are
    // resolving. Merge only its summary fields into the fetched row: the
    // snapshot remains authoritative for unread counts and membership, while
    // a continuous push stream cannot starve this refresh forever.
    if (summaryEpoch !== chatSummaryStore.chatSummaryEpoch) {
      const pushedByMid = new Map(chats.map((row) => [row.mid, row]));
      const included = new Set<string>();
      for (let i = 0; i < next.length; i++) {
        const mid = next[i].mid;
        included.add(mid);
        if ((chatSummaryVersions.get(mid) ?? 0) <= summaryEpoch) continue;
        const pushed = pushedByMid.get(mid);
        if (!pushed) continue;
        const pushedMessageId = chatSummaryStore.chatSummaryMessageIds.get(mid);
        if (
          summaryMessageIsCurrent(
            Number(next[i].lastTime || 0),
            Number(pushed.lastTime || 0),
            nextSummaryMessageIds.get(mid),
            pushedMessageId ?? "",
          )
        ) {
          next[i] = {
            ...next[i],
            lastText: pushed.lastText,
            lastTime: pushed.lastTime,
            lastFrom: pushed.lastFrom,
          };
          if (pushedMessageId) {
            nextSummaryMessageIds.set(mid, pushedMessageId);
          } else {
            nextSummaryMessageIds.delete(mid);
          }
          nextCache.delete(mid);
        }
      }
      for (const pushed of chats) {
        if (
          included.has(pushed.mid) ||
          (chatSummaryVersions.get(pushed.mid) ?? 0) <= summaryEpoch
        ) continue;
        next.push({ ...pushed });
        const pushedMessageId = chatSummaryStore.chatSummaryMessageIds.get(
          pushed.mid,
        );
        if (pushedMessageId) {
          nextSummaryMessageIds.set(pushed.mid, pushedMessageId);
        }
        nextCache.delete(pushed.mid);
      }
    }
    // A rename/profile operation can invalidate a row after this round has
    // already resolved its name. Do not reinstall those stale cache entries;
    // the coalesced refresh will resolve metadata again.
    if (metadataEpoch !== chatSummaryStore.chatMetadataEpoch) nextCache.clear();
    // Only a complete response proves that an omitted box disappeared. A
    // partial first page must retain cursors for chats the panel can still
    // have open or cached.
    if (boxes.hasNext !== true) {
      for (const key of cursors.keys()) {
        if (!key.startsWith("box:") || nextBoxCursors.has(key)) continue;
        const mid = key.slice("box:".length);
        const retainedPush =
          (chatSummaryVersions.get(mid) ?? 0) > summaryEpoch &&
          next.some((row) => row.mid === mid);
        if (!retainedPush) cursors.delete(key);
      }
    }
    capCursors();
    // A picture that settled while this round ran was written into the list
    // this round is about to replace (settleAvatar patches the published
    // rows), so take it along -- otherwise it vanished until the next full
    // round, up to thirty minutes later. Nothing awaits between here and
    // setChats, so a later settle patches the published list itself.
    for (const row of next) {
      if (row.avatarPath) continue;
      const avatar = avatarNow(row.mid, c, generation);
      if (avatar) row.avatarPath = avatar;
    }
    // Replace rather than merge: boxes that dropped out of the list must not
    // keep an entry forever. Drop cache and summary IDs for whole-chat deletes
    // that landed while names or previews were resolving.
    const visible: PluginChat[] = [];
    let standingByMid: Map<string, PluginChat> | undefined;
    for (const row of next) {
      if (
        isLocallyDeletedChat(
          row.mid,
          nextSummaryMessageIds.get(row.mid) ?? "",
          row.lastTime,
        )
      ) {
        nextCache.delete(row.mid);
        nextSummaryMessageIds.delete(row.mid);
        continue;
      }
      const id = nextSummaryMessageIds.get(row.mid);
      if (id && isLocallyDeletedMessage(row.mid, id, row.lastTime)) {
        standingByMid ??= new Map(chats.map((r) => [r.mid, r]));
        restoreVisibleSummary(
          row,
          id,
          standingByMid.get(row.mid),
          nextSummaryMessageIds,
        );
        nextCache.delete(row.mid);
      }
      visible.push(row);
    }
    const sorted = visible.sort((a, b) => b.lastTime - a.lastTime);
    const nextListHealth = {
      complete: boxes.hasNext !== true,
      loaded: sorted.length,
    };
    if (
      JSON.stringify(chats) !== JSON.stringify(sorted) ||
      JSON.stringify(chatListHealth) !== JSON.stringify(nextListHealth)
    ) {
      bumpChatsRevision();
    }
    chatSummaryStore.summaryCache = nextCache;
    chatSummaryStore.chatSummaryMessageIds = nextSummaryMessageIds;
    setChats(sorted);
    setChatListHealth(nextListHealth);
    // Before the write, so the fresh `at` and the fresh chats land together.
    noteRefreshOk();
    fullRoundListener?.(c, generation);
    // Most full rounds answer exactly what the list already shows -- a read
    // receipt or an own-device read forces one just to settle unread -- and
    // rewriting ~64 KB with an fsync made every open panel re-parse the whole
    // file for nothing. stateWriteOwed() says whether the file is behind on
    // anything the panel displays; when it is not, the heartbeat carries the
    // fresh `refresh.at` and timings within 30s, and `online` never noticed
    // the difference.
    if (stateWriteOwed()) await writeState();
    // Logout/new login can land while the atomic state write is pending. The
    // new session owns its retry timer; an old round must not clear it.
    if (!live()) return false;
    chatSummaryStore.lastRefreshSummaryEpoch = summaryEpoch;
    // A metadata change or failed push during this round still needs a
    // full fetch, even if a dirty chat arrives before the scheduled retry.
    forceFullRefresh = metadataEpoch !== chatSummaryStore.chatMetadataEpoch;
    dirtyMids.clear();
    clearRefreshRetry();
    return true;
  } catch (e) {
    if (!live()) {
      haltIfCurrent(c, generation, e);
      return false;
    }
    const err = errorLine(e);
    console.error("[chats] refresh failed:", err);
    const kind = classifyLoginError(e);
    debugLog.capture("error", "refresh", "chats refresh failed", {
      reason: kind,
      ...errorSummary(e),
    });
    noteRefreshFailed(kind);
    if (kind === "restricted" && !restriction) haltForRestriction(e);
    // guardedFetch now makes a dead post-suspend connection fail within 30s
    // instead of hanging, but the next scheduled refresh would still be the
    // 5-minute poll -- so take one shot sooner. Not "one only" in practice:
    // any external trigger (a push event, the panel) that lands inside
    // another round's 30s window queues a refreshAgain, whose failure arms
    // this timer again -- so while the network stays down, rounds chain every
    // 30-45s, and the moment the kernel reaps the dead socket the next one
    // heals the list (09-11 that cadence is exactly what picked it back up).
    // Wanted: this timer guarantees the *first* retry, it does not cap the
    // chain; the cap is REQUEST_TIMEOUT_MS per round plus this delay.
    if (kind === "network") scheduleRefreshRetry(live);
    return false;
  } finally {
    if (chatSummaryStore.activeSummaryWindow === summaryWindow) {
      chatSummaryStore.activeSummaryWindow = null;
      chatSummaryStore.capChatSummaryVersions();
    }
    timings.record("chats.refresh", performance.now() - started);
  }
}

// A refusal still applies to this account after a manual lift, even if
// the round that received it can no longer publish a result.
function haltIfCurrent(c: Client, generation: number, error: unknown): void {
  if (
    sessionIsCurrent(c, generation) && !restriction &&
    classifyLoginError(error) === "restricted"
  ) haltForRestriction(error);
}

// A manual lift keeps the client and generation but replaces the signal.
// Detach the cancelled promise immediately so syncNow never waits for it.
let refreshSignal: AbortSignal | null = null;
function bindRefreshLifetime(signal: AbortSignal): void {
  if (refreshSignal === signal) return;
  refreshSignal = signal;
  signal.addEventListener("abort", () => {
    if (refreshSignal !== signal) return;
    refreshSignal = null;
    refreshing = false;
    refreshInFlight = null;
    clearRefreshRetry();
    refreshDebouncer.clear();
    refreshAgain = false;
  }, { once: true });
}

function scheduleRefreshRetry(live: () => boolean): void {
  clearRefreshRetry();
  refreshRetryTimer = setTimeout(() => {
    refreshRetryTimer = null;
    if (live()) void refreshChats();
  }, REFRESH_RETRY_MS);
}

// The block between the enil:incremental markers is sliced out verbatim by
// daemon/refreshsession_test.ts on top of the runRefresh block, so it may only
// reach for what that test's stub prelude provides, exactly like the full
// round does.
// enil:incremental-begin
// Local deletion can reveal an earlier message while a refresh is in flight.
// Keep its timestamp and ID together with its preview, or clear the identity.
function restoreVisibleSummary(
  row: PluginChat,
  deletedId: string,
  existing: PluginChat | undefined,
  ids: Map<string, string>,
) {
  const id = chatSummaryStore.chatSummaryMessageIds.get(row.mid);
  if (
    existing && id && id !== deletedId &&
    !isLocallyDeletedMessage(row.mid, id, existing.lastTime)
  ) {
    row.lastText = existing.lastText;
    row.lastFrom = existing.lastFrom;
    row.lastTime = existing.lastTime;
    ids.set(row.mid, id);
  } else {
    row.lastText = row.lastFrom = "";
    ids.delete(row.mid);
  }
}

// Above this many dirty chats, one full sweep is cheaper than one request per
// chat -- and the same number as the decrypt pool's width, whose shape the
// per-chat work copies.
const INCREMENTAL_MAX_CHATS = 8;

/**
 * Whether the next round may answer only the dirty chats. The kill switch and
 * the cap live here; every other exit condition lands in forceFullRefresh
 * instead, so it survives coalescing and is consumed by the round that
 * actually starts.
 */
function incrementalRefreshDue(): boolean {
  if (!INCREMENTAL_REFRESH) return false;
  if (dirtyMids.size === 0) return false;
  return dirtyMids.size <= INCREMENTAL_MAX_CHATS;
}

/**
 * Picks the round kind for one refresh. Kept next to runRefresh so the tests
 * that drive the full round drive this decision with it.
 */
async function startRound(
  c: Client,
  generation: number,
  signal = automaticWorkSignal(c, generation),
): Promise<boolean> {
  // Every automatic caller (the poll, the debouncer, the retry timer, the
  // refreshAgain chain) funnels through here; a halted account answers them
  // all with "not fresh" and no request. syncNow lifts the halt before it
  // asks, so the one round a user wanted still runs.
  if (restriction) return false;
  const live = () =>
    !signal.aborted && !restriction && sessionIsCurrent(c, generation);
  if (!live()) return false;
  bindRefreshLifetime(signal);
  refreshing = true;
  refreshGeneration = generation;
  const run = forceFullRefresh || !incrementalRefreshDue()
    ? runRefresh
    : runIncrementalRefresh;
  try {
    return await withAutomaticTrafficGuard(
      () => run(c, generation, live),
      signal,
    );
  } finally {
    // A late result must never consume a newer lifetime's queued refresh.
    if (refreshSignal === signal && refreshGeneration === generation) {
      refreshing = false;
      const rerun = refreshAgain && live();
      refreshAgain = false;
      if (rerun) void refreshChats();
    }
  }
}

/**
 * The push-fed alternative to a full getMessageBoxes sweep. A push already
 * said which chats changed and published their summaries; re-reading all
 * ~122 boxes to touch up a handful of rows is the expensive part of every
 * burst. This round re-reads at most INCREMENTAL_MAX_CHATS dirty chats -- one
 * getRecentMessagesV2 each, decrypted through the same pool the full round
 * uses -- and replaces exactly those rows.
 *
 * What it deliberately does not own: chatListHealth.complete and the box:
 * cursor GC are claims about the whole list, and only a full round may make
 * or retract them. Unread counts have no per-box source, so the round touches
 * them only when it is provable: a fetched message strictly newer than the
 * row's summary, plus the debt the push path booked for messages it displayed
 * without counting. Everything else is left alone -- the next full round
 * remains the authority that corrects anything this round got wrong. Any
 * surprise -- a chat the box API refuses, a decrypt that fails, a whole-round
 * error -- sets forceFullRefresh so the next round answers the whole list,
 * and a refused chat also arms the retry timer a whole-round failure arms.
 */
async function runIncrementalRefresh(
  c: Client,
  generation: number,
  live: () => boolean,
): Promise<boolean> {
  const started = performance.now();
  // Keep the entries visible to markChatRead while requests are in flight.
  // Reads settle pending in place. Pushes replace the entry and carry its
  // balance forward, so this round can only consume its original entries.
  const pending = [...dirtyMids];
  const summaryEpoch = chatSummaryStore.chatSummaryEpoch;
  const summaryWindow = { epoch: summaryEpoch, generation };
  chatSummaryStore.activeSummaryWindow = summaryWindow;
  const metadataEpoch = chatSummaryStore.chatMetadataEpoch;
  let fetched = 0;
  let perMidFailed = false;
  try {
    const built = await pooledMap(
      pending,
      DECRYPT_WIDTH,
      async ([mid, entry]): Promise<
        {
          mid: string;
          chat: PluginChat | null;
          messageId: string;
          fromPeer?: boolean;
          /** Count-only touch-up; the row's content is already local. */
          unreadOnly?: boolean;
          /** Whole chat is hidden locally and must be purged on publish. */
          hiddenChat?: boolean;
        } | null
      > => {
        // The tombstone is already on the row, drawn locally when the
        // operation arrived. Re-reading the box now could still answer with
        // the pre-recall content and paint the message back, so an unsend
        // costs exactly nothing here; the row stands until the next full
        // round confirms it against the server. Debt a push booked before
        // the recall is still owed, though, and this branch is the round's
        // only look at the chat: pay it onto the standing row without an
        // API call. No standing row, nothing to pay onto.
        if (entry.reason === "unsend") {
          return { mid, unreadOnly: true, messageId: "", chat: null };
        }
        if (entry.local && entry.pending === 0) {
          const standing = chats.find((row) => row.mid === mid);
          const standingId = chatSummaryStore.chatSummaryMessageIds.get(mid) ??
            "";
          if (
            standing && standingId && dirtyMids.get(mid) === entry &&
            metadataEpoch === chatSummaryStore.chatMetadataEpoch
          ) {
            if (isLocallyDeletedChat(mid, standingId, standing.lastTime)) {
              return { mid, chat: null, messageId: "", hiddenChat: true };
            }
            if (!isLocallyDeletedMessage(mid, standingId, standing.lastTime)) {
              if ((chatSummaryVersions.get(mid) ?? 0) <= summaryEpoch) {
                chatSummaryStore.summaryCache.set(mid, {
                  lastMessageId: standingId,
                  chat: standing,
                });
              }
              return { mid, chat: null, messageId: "" };
            }
          }
        }
        let messages;
        try {
          messages = await c.base.talk.getRecentMessagesV2({
            messageBoxId: mid,
            messagesCount: 1,
          });
        } catch (e) {
          haltIfCurrent(c, generation, e);
          if (!live()) return null;
          // Keep the dirty entry for the repairing full round.
          console.error(
            "[chats] incremental fetch failed:",
            errorLine(e),
          );
          forceFullRefresh = true;
          perMidFailed = true;
          return null;
        }
        if (!live()) return null;
        fetched++;
        const last = (Array.isArray(messages) ? messages : [])[0] ?? null;
        const lastId = String(last?.id ?? "");
        const lastCreated = Number(last?.createdTime ?? 0);
        if (isLocallyDeletedChat(mid, lastId, lastCreated)) {
          return { mid, chat: null, messageId: "", hiddenChat: true };
        }
        // The full round's miss path, on one message.
        let lastText = "";
        let lastFrom = "";
        let lastTime = 0;
        if (last) {
          lastTime = lastCreated;
          if (isLocallyDeletedMessage(mid, lastId, lastTime)) {
            lastText = "";
            lastFrom = "";
          } else {
            // Same rule as the miss path: for ourselves the panel expects the
            // literal 我.
            lastFrom = isMe(String(last.from ?? ""))
              ? "我"
              : await resolveName(String(last.from ?? ""), c, generation);
            try {
              if (!live()) return null;
              const tm = await c.base.e2ee.decryptE2EEMessage(last);
              if (!live()) return null;
              lastText = previewText(
                tm.text ?? "",
                last,
                await e2eeFilePayload(last, c, generation),
                isMe(String(last.from ?? "")),
              );
            } catch (e) {
              haltIfCurrent(c, generation, e);
              if (!live()) return null;
              // Keep the row and its dirty entry for a full round instead
              // of caching a failed decrypt until a newer message arrives.
              forceFullRefresh = true;
              perMidFailed = true;
              return null;
            }
          }
        }
        if (!live()) return null;
        const existing = chats.find((row) => row.mid === mid);
        const chat: PluginChat = {
          mid,
          name: await resolveName(mid, c, generation),
          unread: 0, // Settled against the live row at publication.
          lastText,
          lastTime,
          lastFrom,
        };
        // resolveName() above is what fills the token, so this reads it
        // after -- same order as the miss path.
        if (!live()) return null;
        const avatar = avatarNow(mid, c, generation);
        if (avatar) chat.avatarPath = avatar;
        else if (existing?.avatarPath) chat.avatarPath = existing.avatarPath;
        return {
          mid,
          chat,
          messageId: String(last?.id ?? ""),
          fromPeer: !!last && !isMe(String(last.from ?? "")),
        };
      },
      live,
    );
    if (
      built === null || !live() ||
      metadataEpoch !== chatSummaryStore.chatMetadataEpoch
    ) {
      return false;
    }
    const rows = chats.slice();
    let changed = 0;
    for (const [index, item] of built.entries()) {
      const [mid, entry] = pending[index];
      if (!item || dirtyMids.get(mid) !== entry) continue;
      const at = rows.findIndex((row) => row.mid === mid);
      const existing = at >= 0 ? rows[at] : undefined;
      if (item.unreadOnly && existing && entry.pending) {
        item.chat = { ...existing };
      }
      const hiddenChat = item.hiddenChat ||
        Boolean(
          item.chat &&
            isLocallyDeletedChat(mid, item.messageId, item.chat.lastTime),
        );
      if (hiddenChat) {
        chatSummaryStore.summaryCache.delete(mid);
        chatSummaryStore.chatSummaryMessageIds.delete(mid);
        if (at >= 0) {
          rows.splice(at, 1);
          changed++;
        }
        dirtyMids.delete(mid);
        continue;
      }
      if (!item.chat) {
        dirtyMids.delete(mid);
        continue;
      }
      // A lagging box cannot settle unread debt against an older message.
      if (
        existing && !item.unreadOnly &&
        !summaryMessageIsCurrent(
          existing.lastTime,
          item.chat.lastTime,
          chatSummaryStore.chatSummaryMessageIds.get(item.mid),
          item.messageId,
        )
      ) {
        if (!entry.pending) dirtyMids.delete(mid);
        continue;
      }
      // A local delete wins even when it lands during name resolution or
      // decryption, after the first visibility check. Preserve a standing
      // previous visible summary and its timestamp rather than pairing the
      // previous ID with the deleted message's newer time.
      const hidden = Boolean(
        item.messageId &&
          isLocallyDeletedMessage(mid, item.messageId, item.chat.lastTime),
      );
      if (hidden) {
        restoreVisibleSummary(
          item.chat,
          item.messageId,
          existing,
          chatSummaryStore.chatSummaryMessageIds,
        );
        item.fromPeer = false;
        item.messageId = "";
        chatSummaryStore.summaryCache.delete(mid);
      }
      // A live edit (or other summary update) can overtake this in-flight
      // fetch without replacing the dirty entry. Keep its newer summary and
      // leave the cache unpopulated so a stale same-message reply cannot
      // overwrite or freeze the preview, while still settling unread debt.
      if (
        existing && !hidden && !item.unreadOnly &&
        (chatSummaryVersions.get(mid) ?? 0) > summaryEpoch &&
        summaryMessageIsCurrent(
          item.chat.lastTime,
          existing.lastTime,
          item.messageId,
          chatSummaryStore.chatSummaryMessageIds.get(mid) ?? "",
        )
      ) {
        item.chat = {
          ...existing,
          name: item.chat.name,
          ...(item.chat.avatarPath ? { avatarPath: item.chat.avatarPath } : {}),
        };
        item.messageId = "";
        chatSummaryStore.summaryCache.delete(mid);
      }
      dirtyMids.delete(mid);
      // A read may have settled both the row and its debt during any await.
      // Only a strictly newer fetched peer message adds another unread.
      item.chat.unread = Number(existing?.unread ?? 0) + entry.pending;
      if (
        item.fromPeer && item.chat.lastTime > Number(existing?.lastTime ?? 0)
      ) {
        item.chat.unread++;
      }
      if (existing && JSON.stringify(existing) === JSON.stringify(item.chat)) {
        if (item.messageId) {
          // Same pixels -- but the next full round only hits its summary
          // cache when the basis moves to the message just fetched.
          chatSummaryStore.summaryCache.set(item.mid, {
            lastMessageId: item.messageId,
            chat: item.chat,
          });
          chatSummaryStore.chatSummaryMessageIds.set(item.mid, item.messageId);
        }
        continue;
      }
      if (at >= 0) rows[at] = item.chat;
      else rows.push(item.chat);
      changed++;
      if (item.messageId) {
        chatSummaryStore.summaryCache.set(item.mid, {
          lastMessageId: item.messageId,
          chat: item.chat,
        });
        chatSummaryStore.chatSummaryMessageIds.set(item.mid, item.messageId);
      }
    }
    // One line per round, same as the full round's, so the journal can tell
    // the two kinds apart without another client holding the session.
    console.log(
      `[chats] incremental dirty=${pending.length} fetched=${fetched} changed=${changed}`,
    );
    if (changed > 0) {
      // The sort is the same lastTime order the full round publishes, and a
      // row that dropped out of the list is the full round's call to make --
      // an incremental round only replaces or appends.
      setChats(rows.sort((a, b) => b.lastTime - a.lastTime));
      bumpChatsRevision();
    }
    // Before the write, so the fresh `at` and the fresh chats land together.
    // A round with a refused chat is not a clean round: it must not report
    // recovery to the health tracker on behalf of the chat that did not
    // make it.
    if (fetched > 0 && !perMidFailed) noteRefreshOk();
    if (changed > 0) await writeState();
    if (!live()) return false;
    if (perMidFailed) {
      // Every chat that failed kept its row and its dirty entry,
      // and forceFullRefresh already names the next round full -- but
      // nothing would act on them: the outer retry chain only reacts to a
      // `false` round, and this one answers true so the panel is not
      // alarmed over a row it cannot see. Arm the same timer a whole-round
      // network failure arms, so the repairing sweep runs in
      // REFRESH_RETRY_MS instead of waiting for the five-minute backstop
      // or the next push.
      scheduleRefreshRetry(live);
    }
    return true;
  } catch (e) {
    if (!live()) {
      haltIfCurrent(c, generation, e);
      return false;
    }
    const kind = classifyLoginError(e);
    console.error("[chats] incremental refresh failed:", errorLine(e));
    noteRefreshFailed(kind);
    if (kind === "restricted") haltForRestriction(e);
    // The retry that follows must answer the whole list, not re-read the
    // same handful of chats that just failed.
    forceFullRefresh = true;
    if (kind === "network") scheduleRefreshRetry(live);
    return false;
  } finally {
    if (chatSummaryStore.activeSummaryWindow === summaryWindow) {
      chatSummaryStore.activeSummaryWindow = null;
      chatSummaryStore.capChatSummaryVersions();
    }
    timings.record("chats.refresh", performance.now() - started);
  }
}
// enil:incremental-end

const HEALTHY_BACKSTOP_POLL_MS = 30 * 60_000;
let lastFullRefreshAt = 0;

/**
 * Told after every published full round. socket.ts uses the first one of a
 * session to warm the most recent chats; the hook keeps refresh.ts from
 * importing socket.ts, which already imports it.
 */
let fullRoundListener: ((c: Client, generation: number) => void) | null =
  () => {
    lastFullRefreshAt = Date.now();
  };
export function onFullRound(
  listener: (c: Client, generation: number) => void,
): void {
  fullRoundListener = (c, generation) => {
    lastFullRefreshAt = Date.now();
    listener(c, generation);
  };
}

/** Login resets the round bookkeeping it retires; see logoutClaimed. */
export function resetRefreshRound(generation: number): void {
  refreshSignal = null;
  refreshing = false;
  refreshAgain = false;
  refreshGeneration = generation;
  refreshInFlight = null;
  lastFullRefreshAt = 0;
}

/** Skip periodic getMessageBoxes polls for 30m when push + refresh are healthy. */
export function isHealthyBackstopSkipped(opts: {
  hasClient: boolean;
  forceFull: boolean;
  dirtyCount: number;
  pushState: unknown;
  refreshFailures: number | null;
  lastFullRefreshAt: number;
  now?: number;
  intervalMs?: number;
}): boolean {
  if (!opts.hasClient || opts.forceFull || opts.dirtyCount > 0) {
    return false;
  }
  if (opts.pushState !== "up") return false;
  if (opts.refreshFailures === null || opts.refreshFailures > 0) {
    return false;
  }
  if (opts.lastFullRefreshAt <= 0) return false;
  const elapsed = (opts.now ?? Date.now()) - opts.lastFullRefreshAt;
  return elapsed >= 0 &&
    elapsed < (opts.intervalMs ?? HEALTHY_BACKSTOP_POLL_MS);
}

/** Backstop poll invoked on POLL_MS; relaxes to 30m while push/refresh stay healthy. */
function pollBackstopRefresh(now: number = Date.now()): Promise<boolean> {
  const health = refreshHealthValue();
  if (
    isHealthyBackstopSkipped({
      hasClient: Boolean(client),
      forceFull: forceFullRefresh,
      dirtyCount: dirtyMids.size,
      pushState: link?.push,
      refreshFailures: health ? health.failures : null,
      lastFullRefreshAt,
      now,
    })
  ) {
    return Promise.resolve(true);
  }
  return refreshChats();
}

/** Push paths, login edges, the socket, the watchdog and manual sync flip
 * this through the accessor; the round that publishes clears it verbatim. */
export function setForceFullRefresh(value: boolean): void {
  forceFullRefresh = value;
}

/**
 * Schedule an incremental refresh for one chat after an outgoing send/edit,
 * coalescing rapid bursts instead of forcing a full getMessageBoxes sweep on
 * every message. Falls back to a full refresh when the chat has no row yet.
 */
function refreshChat(
  chatMid: string,
  reason: "message" | "unsend" = "message",
): void {
  if (!chatMid || !chats.some((row) => row.mid === chatMid)) {
    void refreshChats();
    return;
  }
  const prior = dirtyMids.get(chatMid);
  dirtyMids.set(chatMid, {
    reason,
    pending: prior?.pending ?? 0,
  });
  scheduleRefresh();
}

export {
  clearRefreshRetry,
  HEALTHY_BACKSTOP_POLL_MS,
  pollBackstopRefresh,
  refreshChat,
  refreshChats,
  refreshDebouncer,
  scheduleRefresh,
};
