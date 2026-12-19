/**
 * The daemon's persisted state and the session-shape bindings the state file
 * publishes: the atomic state.json writer with its epoch invalidation and
 * write throttle (statepersist/statewrite), the event ring (eventring), the
 * notification hand-off (wanted), the hidden-conversations preference
 * (hidden), the talk-side refresh health tracker, and `login`/`me`/`link`/
 * `chats`/`chatsRevision`/`chatListHealth` -- the fields writeState() copies
 * into every snapshot.
 *
 * Dependency direction: imports env (paths, trackers, boot id) and text
 * (errorLine); nothing above it reads daemon state. Every other module reads
 * these bindings and calls these functions. The reassignment accessors
 * (setMe, setLink, setChats, bumpChatsRevision, setChatListHealth, clearEvents,
 * clearWanted, setRinging, setLoginState) exist because an imported ESM binding cannot be
 * assigned from outside its module; each wraps exactly the assignment it
 * replaced, in the caller's order, so values and timing are unchanged.
 */
import { RefreshHealthState } from "../refreshcontrol.ts";
import type { RefreshFailureReason } from "../refreshcontrol.ts";
import { createChatSummaryStore } from "../chatsummary.ts";
import { writeAtomic } from "../atomicfile.ts";
import { categoryStamped, createCategoryStore } from "./categories.ts";
import { CHAT_LIMIT } from "./env.ts";
import {
  BOOT_ID,
  CATEGORIES_PATH,
  EVENTS_PATH,
  HEARTBEAT_MS,
  HIDDEN_PATH,
  MUTED_PATH,
  PINNED_PATH,
  STATE_PATH,
  stateWriteBytes,
  timings,
} from "./env.ts";
import { errorLine } from "./text.ts";
import { client, sessionGeneration } from "./session.ts";
import type { EventLog } from "./eventlog.ts";
import type { Json, PluginChat, PluginEvent } from "./types.ts";

// ------------------------------------------------------------------ events

// The block between the enil:eventring markers is sliced out verbatim by
// daemon/events_test.ts on top of a stub scheduleStateWrite; the ring and the
// counter are declared inside it for the same reason.
// enil:eventring-begin
/**
 * How much of the recent past a panel that was closed can catch up on without
 * re-fetching history, and how far a resubscribing socket can replay. Every
 * entry carries a whole PluginMessage, so this is also the cap on how large
 * the persisted `events` array can grow.
 */
const EVENTS_MAX = 200;
let events: PluginEvent[] = [];
/** Strictly increasing within one process; `bootId` is what survives a restart. */
let eventSeq = 0;
// Only set if the durable watermark was unreadable at startup.
let recoverSequence: (() => number) | null = null;
/**
 * Optional live delivery: socket.ts wires its panel broadcast here so an
 * open panel hears the event in under a millisecond instead of waiting for
 * the events.json flush, the inotify hop and a half-megabyte re-parse. The
 * file ring stays the catch-up layer for panels that were closed; pushed
 * seqs simply advance its watermark, so the two paths never double-apply.
 */
let eventSink: ((e: PluginEvent) => void) | null = null;

function setEventSink(sink: typeof eventSink): void {
  eventSink = sink;
}

/** Appends one event, drops what falls off the ring, and publishes it. */
function pushEvent(e: Omit<PluginEvent, "seq" | "at">): PluginEvent {
  if (recoverSequence) {
    try {
      eventSeq = recoverSequence();
      recoverSequence = null;
    } catch {
      /* keep delivering live events without overwriting durable rows */
    }
  }
  const full: PluginEvent = { seq: ++eventSeq, at: Date.now(), ...e };
  // A history event carries only the rows that changed, so each one stays
  // in the ring on its own seq like any other event. Folding them into one
  // entry put old rows on a new seq -- replay would undo a later unsend or
  // read -- and let a busy chat's entry grow without bound.
  events.push(full);
  // Slice rather than shift-in-a-loop: the array is replaced wholesale on
  // every write anyway, and this keeps the trim O(1) in statements.
  if (events.length > EVENTS_MAX) events = events.slice(-EVENTS_MAX);
  // Live delivery is best-effort: a stalled or disconnected panel is caught
  // by the file ring + seq gap detection, so a broadcast failure must never
  // reach the op pipeline.
  try {
    eventSink?.(full);
  } catch {
    // The compatibility ring can still serve local readers.
  }
  scheduleEventsWrite();
  return full;
}
// enil:eventring-end

let attachedEventLog: EventLog | null = null;
let liveEventSink: ((e: PluginEvent, streamId: string) => void) | null = null;

function setLiveEventSink(sink: typeof liveEventSink): void {
  liveEventSink = sink;
}

// A live-only sequence belongs to this boot. Only the matching SQLite
// receipt can grant it a durable stream identity, including after rebuild.
function commitDurableEvent(ev: PluginEvent): string {
  if (!attachedEventLog || recoverSequence) return "";
  try {
    const receipt = attachedEventLog.record(ev);
    return receipt.seq === ev.seq ? receipt.streamId : "";
  } catch (error) {
    console.error("[events] record:", errorLine(error));
    return "";
  }
}

setEventSink((ev) => {
  const streamId = commitDurableEvent(ev);
  liveEventSink?.(ev, streamId);
});

// Temporary sequence numbers can coincide with an unread startup watermark.
export function liveEventHead(): number | null {
  if (recoverSequence) {
    try {
      eventSeq = recoverSequence();
      recoverSequence = null;
    } catch {
      return null;
    }
  }
  return eventSeq;
}

/** Seeds eventSeq and the in-memory ring from the durable event log on boot. */
export function hydrateEventLog(log: EventLog): void {
  attachedEventLog = log;
  const initial = eventSeq;
  // A pending logout clear can still be locked during startup. Reserve a
  // gap for every live-only event before resuming durable publication.
  recoverSequence = () =>
    Math.max(initial, log.lastSeq()) + (eventSeq - initial);
  const last = log.lastSeq();
  recoverSequence = null;
  if (last > eventSeq) eventSeq = last;
  const tailStart = Math.max(0, last - EVENTS_MAX);
  const page = log.since(tailStart, { limit: EVENTS_MAX });
  events = page.events.slice(-EVENTS_MAX);
}

/**
 * The ring's own file. Kept apart from state.json because every entry can
 * carry a whole PluginMessage -- 200 of them dwarf the rest of the state --
 * and the panel re-parses whatever file changed. Splitting it means the hot
 * event stream never forces a re-parse of the chat list and friends.
 *
 * Same 250ms coalescing as state.json: an album burst is still one write.
 */
let eventsWriting: Promise<void> = Promise.resolve();
let lastEventsWriteAt = 0;
let eventsWriteTimer: ReturnType<typeof setTimeout> | null = null;

function writeEventsFile(): void {
  if (stateWritesBlocked) return;
  lastEventsWriteAt = Date.now();
  const epoch = stateEpoch;
  const snapshot = JSON.stringify(
    { bootId: BOOT_ID, events, updatedAt: Date.now() },
  );
  eventsWriting = eventsWriting.then(async () => {
    // A queued write must not resurrect a ring clearEvents already emptied.
    if (epoch !== stateEpoch || epoch < stateInvalidationTarget) return;
    await writeAtomic(EVENTS_PATH, snapshot);
  }).catch((e) => console.error("[state] events write failed:", e));
}

function scheduleEventsWrite(now: number = Date.now()): void {
  if (eventsWriteTimer !== null) return; // one is already owed
  const due = lastEventsWriteAt + STATE_WRITE_MIN_MS;
  if (now >= due) {
    writeEventsFile();
    return;
  }
  eventsWriteTimer = setTimeout(() => {
    eventsWriteTimer = null;
    writeEventsFile();
  }, due - now);
}

// The block between the enil:wanted markers is sliced out verbatim by
// daemon/notify_test.ts, so it keeps its own counter and reaches for nothing
// else.
// enil:wanted-begin
/**
 * Which conversation a clicked notification was about.
 *
 * The shell can only be told to *open* the panel -- its IpcHandler exposes
 * open/close/toggle and nothing more (omarchy shell/Ui/Panel.qml:48) -- so the
 * chat has to travel the other way, through the file the panel already
 * watches. The panel honours a hand-off it has not seen before and remembers
 * the `seq`; `seq` is strictly increasing inside one process, so a second
 * click on the same chat is still a new hand-off, and `bootId` next to it says
 * when the counter started over.
 */
interface PluginWanted {
  chat: string;
  at: number;
  seq: number;
}

let wanted: PluginWanted | null = null;
let wantedSeq = 0;

function setWanted(chat: string, at: number = Date.now()): PluginWanted {
  wanted = { chat, at, seq: ++wantedSeq };
  return wanted;
}
// enil:wanted-end

/**
 * The 1:1 call ringing right now, keyed by the caller's chat: the page shows
 * it until the call's record lands in that chat (notify.ts).
 */
let ringing: { chat: string; at: number } | null = null;

function setRinging(next: typeof ringing): void {
  ringing = next;
}

// The block between the enil:hidden markers is sliced out verbatim by
// daemon/hidden_test.ts, so it must stay self-contained: HIDDEN_PATH and
// errorLine() are the only two names it reaches for, and the test supplies
// both.
// enil:hidden-begin
/**
 * The conversations the user has taken off the list, on this machine only.
 *
 * LINE has no such flag: `updateChat`'s ChatAttribute enumerates the name, the
 * picture, the notification setting and the favourite mark, and nothing else,
 * so there is no field to set and nothing to sync. (`deleteSelfFromChat` is
 * not it either -- that leaves the group for real, on every device.) So this
 * is a local preference, kept next to the other daemon-owned files.
 *
 * Frank chose the quiet reading of it (2026-09-09): a hidden chat stays hidden
 * when a message arrives, does not raise a toast, and does not count towards
 * the bar's unread number. Nothing here ever removes a mid on its own -- only
 * `unhide` does.
 */
const HIDDEN_MAX = 1000;
const hiddenMids = new Set<string>();
let hiddenWriting = Promise.resolve();

/**
 * A chat id this daemon could have: a mid on the wire and a path segment in
 * the message store. `history`, `hide` and `unhide` all check it, so a client
 * cannot fill hidden.json with ids no chat will ever have.
 */
function isChatMid(mid: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(mid);
}

/** Insertion order is age order in a Set too, so the first is the oldest. */
function capHidden(): void {
  while (hiddenMids.size > HIDDEN_MAX) {
    const oldest = hiddenMids.values().next().value;
    if (oldest === undefined) return;
    hiddenMids.delete(oldest);
  }
}

function isHidden(mid: string): boolean {
  return hiddenMids.has(mid);
}

/** Returns whether anything moved, so a repeated hide costs no disk write. */
function setHidden(mid: string, on: boolean): boolean {
  if (on === hiddenMids.has(mid)) return false;
  if (on) {
    hiddenMids.add(mid);
    capHidden();
  } else {
    hiddenMids.delete(mid);
  }
  return true;
}

/**
 * The only place `hidden` is put on a chat row, and only on the hidden ones:
 * an older panel build must not have to know what `hidden: false` means.
 *
 * Stamped at write time rather than stored on the PluginChat objects because
 * summaryCache hands the same object back on the next refresh -- a flag
 * written during a refresh would go stale the moment hide/unhide moved it.
 */
function hiddenStamped<T extends { mid: string }>(list: T[]): T[] {
  if (hiddenMids.size === 0) return list;
  return list.map((c) => hiddenMids.has(c.mid) ? { ...c, hidden: true } : c);
}

/** Serialised like writeState(): two clicks must not share one temp file. */
function saveHidden(path: string = HIDDEN_PATH): Promise<void> {
  hiddenWriting = hiddenWriting.then(async () => {
    // Read inside the queue, not snapshotted before it. Unlike state.json --
    // which publishes the moment it was asked for, updatedAt and all -- this
    // file is only ever "the set as it is now", so a queued write has no
    // reason to carry an older one: two back-to-back clicks would otherwise
    // put the first click's set on disk first, and a kill landing between the
    // two writes would leave the file a click behind the panel.
    const blob = JSON.stringify({ mids: [...hiddenMids] });
    const tmp = `${path}.${Deno.pid}.tmp`;
    let opened = false;
    try {
      const handle = await Deno.open(tmp, {
        write: true,
        create: true,
        truncate: true,
        mode: 0o600,
      });
      opened = true;
      try {
        const bytes = new TextEncoder().encode(blob);
        let offset = 0;
        while (offset < bytes.byteLength) {
          const written = await handle.write(bytes.subarray(offset));
          if (written <= 0) throw new Error("hidden file accepted no bytes");
          offset += written;
        }
        await handle.sync();
      } finally {
        handle.close();
      }
      await Deno.rename(tmp, path); // atomic, like every other file we own
    } catch (e) {
      if (opened) await Deno.remove(tmp).catch(() => {});
      throw e;
    }
  }).catch((e) => {
    // Losing the file costs the user hiding a row again, never a message, so
    // it is a log line and not a refusal.
    console.error("[hidden] write failed:", errorLine(e));
  });
  return hiddenWriting;
}

async function loadHidden(path: string = HIDDEN_PATH): Promise<void> {
  let text: string;
  try {
    text = await Deno.readTextFile(path);
  } catch {
    // No file yet, or one we cannot read. Starting with nothing hidden is the
    // recoverable answer -- a daemon that refused to boot over a preferences
    // file would take the whole chat list down with it.
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    // Same recoverable answer, but say so: silently forgetting the hidden
    // rows looked exactly like the user unhiding everything.
    console.error("[hidden] unreadable file:", errorLine(e));
    return;
  }
  const mids = (parsed as { mids?: unknown } | null)?.mids;
  if (!Array.isArray(mids)) return;
  for (const mid of mids) {
    if (typeof mid === "string" && isChatMid(mid)) hiddenMids.add(mid);
  }
  capHidden();
}
// enil:hidden-end

// The block between the enil:chatprefs markers is sliced out verbatim by
// daemon/chatprefs_test.ts on top of the hidden block, which gives it
// isChatMid() and hiddenStamped(). The test supplies the two paths,
// writeAtomic() and errorLine().
// enil:chatprefs-begin
/**
 * Pinned and muted chats. Like hidden.json, these are daemon-side files and
 * not LINE attributes, so every device that opens the web page sees the same
 * set and nothing reaches the phone's own LINE settings.
 *
 * A pinned chat sorts above the others on the page. A muted chat stays on the
 * list with its unread count, but it does not raise a desktop toast here and
 * the page neither plays a sound for it nor counts it in the tab title.
 */
const CHAT_PREF_MAX = 1000;

interface ChatPref {
  readonly mids: Set<string>;
  has(mid: string): boolean;
  /** Returns whether anything moved, so a repeat costs no disk write. */
  set(mid: string, on: boolean): boolean;
  save(path?: string): Promise<void>;
  load(path?: string): Promise<void>;
}

function createChatPref(label: string, defaultPath: string): ChatPref {
  const mids = new Set<string>();
  let writing = Promise.resolve();
  // Insertion order is age order, so the first is the oldest.
  const cap = () => {
    while (mids.size > CHAT_PREF_MAX) {
      const oldest = mids.values().next().value;
      if (oldest === undefined) return;
      mids.delete(oldest);
    }
  };
  return {
    mids,
    has: (mid) => mids.has(mid),
    set(mid, on) {
      if (on === mids.has(mid)) return false;
      if (on) {
        mids.add(mid);
        cap();
      } else {
        mids.delete(mid);
      }
      return true;
    },
    save(path = defaultPath) {
      // Serialised, and the set is read inside the queue: a queued write
      // always carries the set as it is now, as saveHidden() does.
      writing = writing.then(() =>
        writeAtomic(path, JSON.stringify({ mids: [...mids] }))
      ).catch((e) => {
        // Losing the file costs the user one click again, never a message.
        console.error(`[${label}] write failed:`, errorLine(e));
      });
      return writing;
    },
    async load(path = defaultPath) {
      let text: string;
      try {
        text = await Deno.readTextFile(path);
      } catch {
        return; // no file yet: nothing is set
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        console.error(`[${label}] unreadable file:`, errorLine(e));
        return;
      }
      const list = (parsed as { mids?: unknown } | null)?.mids;
      if (!Array.isArray(list)) return;
      for (const mid of list) {
        if (typeof mid === "string" && isChatMid(mid)) mids.add(mid);
      }
      cap();
    },
  };
}

const pinnedChats = createChatPref("pinned", PINNED_PATH);
const mutedChats = createChatPref("muted", MUTED_PATH);

function isMuted(mid: string): boolean {
  return mutedChats.has(mid);
}

/**
 * Every flag a chat row carries from a local preference, stamped on copies
 * and only when true -- the same rules as hiddenStamped(). A flag on the row,
 * not a list of ids in the state: a state-delta frame carries every top-level
 * field on each update, but only the rows that changed.
 */
function chatsStamped<T extends { mid: string }>(list: T[]): T[] {
  const rows = hiddenStamped(list);
  if (pinnedChats.mids.size === 0 && mutedChats.mids.size === 0) return rows;
  return rows.map((c) => {
    const pinned = pinnedChats.mids.has(c.mid);
    const muted = mutedChats.mids.has(c.mid);
    if (!pinned && !muted) return c;
    return {
      ...c,
      ...(pinned ? { pinned: true } : {}),
      ...(muted ? { muted: true } : {}),
    };
  });
}
// enil:chatprefs-end

/** Chat categories (categories.ts); every row leaving the process is stamped. */
const categoryStore = createCategoryStore(CATEGORIES_PATH, isChatMid);

/**
 * The official accounts (LINE bots) among the people this session looked up.
 * LINE says so in the contact lookups names.ts already makes -- getContactV3's
 * userType, getContactsV2's capableBuddy -- so no request goes out for it.
 * Kept in names.json next to the name, and cleared with the names at logout.
 */
const officialMids = new Set<string>();

/** A lookup's answer; a change republishes the list like a rename does. */
function setOfficial(mid: string, official: boolean): void {
  if (official === officialMids.has(mid)) return;
  if (official) officialMids.add(mid);
  else officialMids.delete(mid);
  bumpChatsRevision();
  scheduleStateWrite();
}

function clearOfficial(): void {
  officialMids.clear();
}

/**
 * Every flag a chat row carries from local state, stamped on copies and only
 * when set: chatsStamped()'s hidden, pinned and muted, then `official` and
 * `category`.
 */
function rowsStamped<T extends { mid: string }>(list: T[]): T[] {
  const activeWarnings = groupWarningsClient === client &&
    groupWarningsGeneration === sessionGeneration &&
    groupWarnings.size > 0;
  const rows = categoryStamped(chatsStamped(list), categoryStore);
  if (!officialMids.size && !activeWarnings) return rows;
  return rows.map((c) => {
    const groupKeyWarning = activeWarnings
      ? groupWarnings.get(c.mid)
      : undefined;
    if (groupKeyWarning) return { ...c, groupKeyWarning };
    return officialMids.has(c.mid) ? { ...c, official: true as const } : c;
  });
}

const groupWarnings = new Map<
  string,
  NonNullable<PluginChat["groupKeyWarning"]>
>();
let groupWarningsClient: typeof client = null;
let groupWarningsGeneration = -1;

function syncGroupWarningsSession(): boolean {
  if (
    groupWarningsClient === client &&
    groupWarningsGeneration === sessionGeneration
  ) {
    return false;
  }
  const hadWarnings = groupWarnings.size > 0;
  groupWarnings.clear();
  groupWarningsClient = client;
  groupWarningsGeneration = sessionGeneration;
  return hadWarnings;
}

function syncGroupWarningsBeforeSnapshot(): void {
  if (syncGroupWarningsSession() && chats.length) bumpChatsRevision();
}

export function setGroupKeyWarning(
  mid: string,
  warning: PluginChat["groupKeyWarning"],
): void {
  const clearedStale = syncGroupWarningsSession();
  if (!/^[cr]/.test(mid) || groupWarnings.get(mid) === warning) {
    if (clearedStale && chats.length) {
      bumpChatsRevision();
      scheduleStateWrite();
    }
    return;
  }
  if (warning) groupWarnings.set(mid, warning);
  else groupWarnings.delete(mid);
  if (clearedStale && chats.length) {
    bumpChatsRevision();
    scheduleStateWrite();
    return;
  }
  const chat = chats.find((row) => row.mid === mid);
  if (chat) {
    bumpChatsRevision(chat);
    scheduleStateWrite();
  }
}

// enil:statepersist-begin
let writing = Promise.resolve();
let stateSink: ((snapshot?: string, state?: unknown) => void) | null = null;

/** The embedded web feed is notified only after an atomic state commit. */
function setStateSink(sink: typeof stateSink): void {
  stateSink = sink;
}

// Invalidates snapshots queued by an ended session before they reach disk.
// Logout advances it synchronously, before its first await.
let stateEpoch = 0;
let stateInvalidationTarget = 0;
let stateWritesBlocked = false;
// Byte length, not code units: chat text is mostly CJK, so `.length` would
// understate what the panel re-parses on every file-watch hit. One encoder,
// reused across writes.
const textEncoder = new TextEncoder();

function blockStateWrites(): void {
  stateWritesBlocked = true;
}

function releaseStateWrites(): void {
  stateWritesBlocked = false;
}

async function invalidateStateWrites(): Promise<void> {
  const target = Math.max(stateEpoch, stateInvalidationTarget) + 1;
  // Queued snapshots see this synchronously and stop before writing. A rename
  // already in progress is covered by `writing`; invalidation does not finish
  // until that atomic commit has finished, so it cannot land afterward.
  stateInvalidationTarget = target;
  await writing;
  stateEpoch = Math.max(stateEpoch, target);
}

/**
 * Check for unpublished changes three times per heartbeat. In particular the
 * second failed refresh must reach the stale-list notice within 30 seconds.
 * Keep the periodic tick independent of intervening diagnostic-only writes,
 * which a Web bridge may suppress.
 */
const HEARTBEAT_CHECKS = 3;
let heartbeatTick = 0;
let lastHeartbeatAt = Date.now();
let stateWriteFailed = false;
// Persist the pulse number across subsequent writes. A file watcher may only
// observe the last rename of a burst and still needs to forward that pulse.
let heartbeatSeq = 0;
function writeStateHeartbeat(): Promise<void> {
  if (!stateWritesBlocked) syncGroupWarningsBeforeSnapshot();
  const age = Date.now() - lastHeartbeatAt;
  if (++heartbeatTick >= HEARTBEAT_CHECKS || age >= HEARTBEAT_MS || age < 0) {
    return writeState(true);
  }
  return stateWriteFailed || stateWriteOwed() ? writeState() : writing;
}

function writeState(heartbeat = false): Promise<void> {
  // Logout keeps this barrier raised across remote token revocation and every
  // local cache reset. Background heartbeats may still run during those
  // awaits, but they must not publish a half-retired session.
  if (stateWritesBlocked) return writing;
  syncGroupWarningsBeforeSnapshot();
  const epoch = stateEpoch;
  // Capture session-owned state at the call site. Timing samples are added at
  // the actual write point below, after older queued writes have completed.
  const stateSnapshot = {
    bootId: BOOT_ID,
    me,
    login,
    chats: chats.map((chat) => ({ ...chat })),
    chatsRevision,
    ...(chatListHealth ? { chatList: chatListHealth } : {}),
    ...(link ? { link } : {}),
    ...(refreshHealthValue() ? { refresh: refreshHealthValue() } : {}),
    ...(wanted ? { wanted } : {}),
    ...(ringing ? { call: ringing } : {}),
  };
  // Every path to disk goes through here, so this is where the rate limiter
  // below learns that a write just happened -- including the ones it did not
  // schedule (heartbeat, login edges, refreshChats).
  noteStateWritten();
  // Serialised so two rapid updates cannot interleave their temp files.
  writing = writing.then(async () => {
    if (epoch !== stateEpoch || epoch < stateInvalidationTarget) return;
    const timingSnapshot = timings.snapshot();
    // stateBytes lags one write, exactly like timings: this write's own size
    // is not knowable until the text below exists, so the block carries the
    // window as of the previous write and the new sample rides the next one.
    const sizeSnapshot = stateWriteBytes.snapshot();
    const categories = categoryStore.names();
    const stateObj = {
      ...stateSnapshot,
      // Hidden, pinned and muted chats, categories and official accounts are
      // local state and may change while this snapshot waits behind an older
      // disk write. Stamp the current sets at the serialization point so a
      // queued write cannot restore an old flag for one state-file cycle.
      chats: rowsStamped(stateSnapshot.chats),
      ...(categories.length ? { categories } : {}),
      updatedAt: Date.now(),
      heartbeatSeq: heartbeatSeq + (heartbeat ? 1 : 0),
      ...(Object.keys(timingSnapshot).length
        ? { timings: timingSnapshot }
        : {}),
      ...(sizeSnapshot
        ? {
          // `chats` is this file's own row count at the serialization
          // point, not a windowed stat -- it describes the array above.
          stateBytes: {
            ...sizeSnapshot,
            chats: stateSnapshot.chats.length,
          },
        }
        : {}),
    };
    const snapshot = JSON.stringify(stateObj);
    const started = performance.now();
    // Pid-suffixed tmp: belt and braces behind the single-instance gate
    // (modules/instance.ts) -- two writers must never rename a half-written
    // file onto each other's state.
    const tmp = `${STATE_PATH}.${Deno.pid}.tmp`;
    const bytes = textEncoder.encode(snapshot);
    let committed = false;
    let opened = false;
    try {
      const handle = await Deno.open(tmp, {
        write: true,
        create: true,
        truncate: true,
        mode: 0o600,
      });
      opened = true;
      try {
        let offset = 0;
        while (offset < bytes.byteLength) {
          const written = await handle.write(bytes.subarray(offset));
          if (written <= 0) throw new Error("state file accepted no bytes");
          offset += written;
        }
        // Durable before the name exists. Rename is atomic for the watcher,
        // but without this a power loss can leave a fresh state.json whose
        // bytes never made it to the platter.
        await handle.sync();
      } finally {
        handle.close();
      }
      if (epoch !== stateEpoch || epoch < stateInvalidationTarget) {
        await Deno.remove(tmp).catch(() => {});
        return;
      }
      await Deno.rename(tmp, STATE_PATH); // atomic: the plugin watches this
      committed = true;
      // A blocked or failed pulse remains due at the next check.
      stateWriteFailed = false;
      if (heartbeat) {
        lastHeartbeatAt = stateObj.updatedAt;
        heartbeatSeq++;
        heartbeatTick = 0;
      }
      // Recorded at the commit, not the capture: a snapshot that an
      // invalidation or a failed write kept off disk never reached the panel.
      noteStatePublished(stateSnapshot.chatsRevision, stateSnapshot.refresh);
      try {
        stateSink?.(snapshot, stateObj);
      } catch (error) {
        console.error("[state] notification failed:", error);
      }
    } catch (e) {
      if (opened) await Deno.remove(tmp).catch(() => {});
      throw e;
    } finally {
      if (committed) {
        timings.record("state.write", performance.now() - started);
        // Sampled where the text exists, committed writes only: the window
        // describes files that actually reached disk.
        stateWriteBytes.record(bytes.byteLength);
      }
    }
  }).catch((e) => {
    stateWriteFailed = true;
    console.error("[state] write failed:", e);
  });
  return writing;
}
// enil:statepersist-end

// The block between the enil:statepublished markers is sliced out verbatim
// by statepublished_test.ts on top of stub state.
// enil:statepublished-begin
/**
 * What the last committed state.json carried of the things a full refresh
 * round can change for the panel: the chat list (rows and list health both
 * move chatsRevision) and the failure count of the `refresh` block. null
 * until the first commit, so the first round always writes.
 *
 * `refresh.at` moves on every successful round and is deliberately not here:
 * the panel only reads it while failures >= 2 (PanelKit.js linkNoticeText),
 * and during a failing streak `at` stands still -- the success that ends the
 * streak resets failures, which is a change this does see. Everything else
 * writeState publishes either has its own write on its own edge (login, me,
 * link, wanted, hidden) or is diagnostics (timings, stateBytes, updatedAt)
 * that the 90s heartbeat keeps fresh inside the panel's 180s online
 * window.
 */
let publishedChatsRevision: number | null = null;
let publishedRefreshFailures: number | null = null;

function noteStatePublished(
  revision: number,
  refresh: { failures: number } | null | undefined,
): void {
  publishedChatsRevision = revision;
  publishedRefreshFailures = refresh ? refresh.failures : null;
}

/**
 * Whether state.json is behind on something the panel shows. Compared with
 * what the file carries rather than with what one round saw, so a push that
 * patched a row (and its revision) without a write of its own still gets
 * flushed by the next round that has nothing new to add.
 */
function stateWriteOwed(): boolean {
  return chatsRevision !== publishedChatsRevision ||
    (refreshHealthValue()?.failures ?? null) !== publishedRefreshFailures;
}
// enil:statepublished-end

function setLogin(status: string, extra: Json = {}) {
  login = { status, ...extra };
  console.log(`[login] ${status}`, extra.error ?? "");
  return writeState();
}

// The block between the enil:statewrite markers is sliced out verbatim by
// daemon/events_test.ts on top of a stub writeState, so it must keep its own
// timer state and reach for nothing else.
// enil:statewrite-begin
/**
 * Four writes a second. A photo album lands as a burst of push events and each
 * one wants the file on disk, but the panel re-reads and re-parses the whole
 * state.json on every change -- one write per event would make it do that
 * twenty times for one album.
 */
const STATE_WRITE_MIN_MS = 250;
let lastStateWriteAt = 0;
let stateWriteTimer: ReturnType<typeof setTimeout> | null = null;

/** Called by writeState() itself; a queued write is redundant after one. */
function noteStateWritten(now: number = Date.now()): void {
  lastStateWriteAt = now;
  cancelStateWrite();
}

/** Cancels the trailing write when its session has just been retired. */
function cancelStateWrite(): void {
  if (stateWriteTimer !== null) {
    clearTimeout(stateWriteTimer);
    stateWriteTimer = null;
  }
}

/** Writes now if the quota allows, otherwise leaves one write queued. */
function scheduleStateWrite(now: number = Date.now()): void {
  if (stateWriteTimer !== null) return; // one is already owed
  const due = lastStateWriteAt + STATE_WRITE_MIN_MS;
  if (now >= due) {
    writeState();
    return;
  }
  stateWriteTimer = setTimeout(() => {
    stateWriteTimer = null;
    writeState();
  }, due - now);
}
// enil:statewrite-end

let login: Json = { status: "idle", settled: false };

/**
 * Push-link health, mirrored into state.json so the panel can tell "daemon up
 * but LINE unreachable" from "all fine". null while there is no session, which
 * is why it is optional in the contract. Written on edges only -- a ping every
 * 30s must not rewrite the file.
 */
let link: Json | null = null;

let me: Json = {};
let chats: PluginChat[] = [];
let chatsRevision = 0;
let chatListHealth: { complete: boolean; loaded: number } | null = null;

// Set by daemon.ts: state.ts sits below the watchdog, so it cannot call it.
type RefreshRecoveredHook = (
  reason: RefreshFailureReason | undefined,
  lastFailureAt: number,
) => void;
let onRefreshRecovered: RefreshRecoveredHook = () => {};
function setOnRefreshRecovered(hook: RefreshRecoveredHook): void {
  onRefreshRecovered = hook;
}

const refreshHealthState = new RefreshHealthState({
  writeState: () => void writeState(),
  log: (message) => console.log(message),
  error: (message) => console.error(message),
  onRecovered: (reason, lastFailureAt) =>
    onRefreshRecovered(reason, lastFailureAt),
});

function refreshHealthValue() {
  return refreshHealthState.value;
}

function noteRefreshOk(now: number = Date.now()): void {
  refreshHealthState.succeed(now);
}

function noteRefreshFailed(
  reason: RefreshFailureReason,
  now: number = Date.now(),
): void {
  refreshHealthState.fail(reason, now);
}

function clearRefreshHealth(): void {
  refreshHealthState.clear();
}

// The chat summary cache (moved verbatim beside the state it caps) and the
// incremental-round bookkeeping: the dirty set and the full-round switch.
const chatSummaryStore = createChatSummaryStore({ chatLimit: CHAT_LIMIT });
// The versions map is the one piece of the state that never rebinds, so a
// local name for it is stable for the process lifetime.
const { chatSummaryVersions } = chatSummaryStore;

/**
 * One dirty-set entry: the local path that already rendered the change, plus
 * the unread debt the push path booked for this chat (see onIncomingMessage).
 * An unsend never books debt -- a recall does not change unread -- but it
 * leaves debt a push booked earlier standing.
 */
interface DirtyMid {
  reason: "message" | "unsend";
  /** Messages shown by a push but not yet counted; the round pays them. */
  pending: number;
  /** True when push already painted a complete, decrypted summary on a cached row. */
  local?: boolean;
}

// Chats a push or a recall touched since the last round finished, with the
// local path that already rendered the change: "message" published a summary
// in onIncomingMessage, "unsend" drew the tombstone in onTalkOp. The
// incremental round re-reads only these. Last write wins on the reason, so a
// chat that saw both goes the API way -- its fresh fetch renders whichever
// content is current, tombstone included.
const dirtyMids = new Map<string, DirtyMid>();

/** setLogin's raw sibling: assigns the login snapshot without logging or
 * writing, for main()'s pre-resume transient mark. */
export function setLoginState(next: Json): void {
  login = next;
}

/** Login owns the me edges; see the module doc above. */
export function setMe(next: Json): void {
  let cleared = syncGroupWarningsSession();
  if (!next.mid || (me?.mid && next.mid !== me.mid)) {
    if (groupWarnings.size > 0) cleared = true;
    groupWarnings.clear();
  }
  if (cleared && chats.length) bumpChatsRevision();
  me = next;
}

/** Edge writer for the push-link health field. */
export function setLink(next: Json | null): void {
  link = next;
}

/** Publishes a rebuilt chat list. */
export function setChats(next: PluginChat[]): void {
  chats = next;
  // Full refresh owns completeness. The partial-list notice counts the
  // rows currently available, including local deletions and new pushes.
  if (
    chatListHealth?.complete === false && chatListHealth.loaded !== next.length
  ) {
    chatListHealth = { ...chatListHealth, loaded: next.length };
  }
}

/**
 * Subscribed panels get a changed chat row the moment the revision moves, so
 * the list repaint does not wait on the file throttle. Callers that rebuilt
 * the whole list (refresh rounds, logout) pass nothing -- that scale of
 * change still arrives through state.json.
 */
let chatSink: ((row: PluginChat, revision: number) => void) | null = null;

function setChatSink(
  sink: ((row: PluginChat, revision: number) => void) | null,
): void {
  chatSink = sink;
}

/** The panel invalidates its list rendering off this counter. */
export function bumpChatsRevision(changed?: PluginChat): void {
  chatsRevision++;
  // `hidden`, `pinned`, `muted`, `official` and `category` live on the
  // serialized copy, not the stored row; stamp them before the row leaves the
  // process or a hidden chat would resurface for a beat.
  if (changed) chatSink?.(rowsStamped([changed])[0], chatsRevision);
}

/** Published together with chats. */
export function setChatListHealth(
  next: { complete: boolean; loaded: number } | null,
): void {
  chatListHealth = next;
}

/** Logout empties the ring; eventSeq deliberately keeps counting. */
export function clearEvents(requireDurable = false): Promise<void> {
  events = [];
  try {
    attachedEventLog?.clear();
    if (recoverSequence) liveEventHead();
  } catch (error) {
    if (requireDurable) return Promise.reject(error);
    console.error("[events] logout clear pending, replay paused");
  }
  // Logout blocks ordinary state writes. Drain the old writer, then clear
  // the legacy ring before another account can connect on the same boot.
  if (eventsWriteTimer !== null) clearTimeout(eventsWriteTimer);
  eventsWriteTimer = null;
  const clearing = eventsWriting.then(async () => {
    try {
      await writeAtomic(
        EVENTS_PATH,
        JSON.stringify({ bootId: BOOT_ID, events: [], updatedAt: Date.now() }),
      );
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        await Deno.remove(EVENTS_PATH).catch((removeError) => {
          if (!(removeError instanceof Deno.errors.NotFound)) throw removeError;
        });
      }
    }
  });
  eventsWriting = clearing.catch((error) =>
    console.error("[state] events clear failed:", errorLine(error))
  );
  return requireDurable ? clearing : eventsWriting;
}

/** A hand-off or a ringing call from a retired session must not survive logout. */
export function clearWanted(): void {
  wanted = null;
  ringing = null;
}

/** Flush queued state.json, hidden.json, and events.json atomic writes before shutdown. */
export async function flushStateFiles(): Promise<void> {
  if (stateWriteTimer !== null) {
    cancelStateWrite();
    writeState();
  }
  if (eventsWriteTimer !== null) {
    clearTimeout(eventsWriteTimer);
    eventsWriteTimer = null;
    writeEventsFile();
  }
  await Promise.allSettled([writing, hiddenWriting, eventsWriting]);
}

export {
  blockStateWrites,
  cancelStateWrite,
  categoryStore,
  chatListHealth,
  chats,
  chatsRevision,
  chatsStamped,
  chatSummaryStore,
  chatSummaryVersions,
  clearOfficial,
  clearRefreshHealth,
  dirtyMids,
  events,
  eventSeq,
  HEARTBEAT_CHECKS,
  hiddenStamped,
  invalidateStateWrites,
  isChatMid,
  isHidden,
  isMuted,
  link,
  loadHidden,
  login,
  me,
  mutedChats,
  noteRefreshFailed,
  noteRefreshOk,
  noteStateWritten,
  officialMids,
  pinnedChats,
  pushEvent,
  refreshHealthState,
  refreshHealthValue,
  releaseStateWrites,
  ringing,
  saveHidden,
  scheduleStateWrite,
  setChatSink,
  setHidden,
  setLiveEventSink,
  setLogin,
  setOfficial,
  setOnRefreshRecovered,
  setRinging,
  setStateSink,
  setWanted,
  stateWriteOwed,
  writeState,
  writeStateHeartbeat,
};
export type { DirtyMid };

export type { PluginEvent };
