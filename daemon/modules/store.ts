/**
 * The persistent message store -- the "already seen it, never ask LINE for it
 * again" layer underneath history, paging and media lookups.
 *
 *   STATE_DIR/messages/<myMid>/<chatMid>.jsonl
 *
 * Namespaced by account mid on purpose: box and message ids are LINE-global,
 * so a re-login under another account must land in a different directory
 * rather than read the previous account's mail.
 *
 * Line shapes deliberately share the CLI backup archiveLine layout
 * ({chatMid, ...wire fields}), plus private overlay keys no wire struct
 * carries:
 *
 *   {chatMid, id, ...wire fields}                 a message (also how edits
 *                                                 store -- the op hands us
 *                                                 the whole new raw)
 *   {chatMid, id, _unsent: true}                  unsend tombstone
 *   {chatMid, id, _reactions: [wire Reaction]}    reaction overlay
 *   {chatMid, id, _plain: {text?, contentMetadata?, location?}}
 *                                                 what decrypting a sealed
 *                                                 message produced, kept
 *                                                 beside the wire copy so an
 *                                                 open never decrypts it again
 *                                                 (a new full line -- an
 *                                                 edit -- drops it)
 *
 * Reads merge per id, last line wins, then order numerically by id (LINE ids
 * are monotonic, so that is chronological order). The store is a cache in the
 * strong sense: LINE stays authoritative, and every failure mode -- missing
 * file, torn line, evicted entry -- just makes the caller take the network
 * path it would have taken anyway.
 *
 * Nothing here imports env/session/state so tests drive a real instance at a
 * temp dir; the process singleton is constructed in env.ts.
 */
import { Buffer } from "node:buffer";
import { writeAtomicIf } from "../atomicfile.ts";
import { type FileStamp, type PageQuery, stamp } from "./historypages.ts";
import {
  comparableLine,
  idCompare,
  isRecordUnsent,
  mergeJsonlRecord,
  messageIdOf,
  parseJsonlLine,
  sealedVersion,
  SEGMENT_RE,
} from "./jsonl.ts";
import { rawReactionType } from "./protocol.ts";
import type { Json } from "./types.ts";

export { sealedVersion };

/** In-memory index cap per chat; disk keeps everything regardless. */
const STORE_INDEX_MAX = 8_000;
/** Chats kept indexed at once; a cold one just reparses its file on demand. */
const STORE_FILES_MAX = 64;
/** Serialized UTF-8 plus a small allowance for each id and its index entries. */
const STORE_INDEX_BYTES = 24 * 1024 * 1024;
const RECORD_OVERHEAD = 96;
const READ_BYTES = 64 * 1024;
/** Writes coalesce for this long -- a burst of pushes is one append. */
const FLUSH_MS = 150;
/** Below this many lines a chat file is never worth rewriting. */
const COMPACT_MIN_LINES = 1_000;
/** Rewrite once disk lines exceed live records by this factor. */
const COMPACT_RATIO = 2;

/**
 * JSON.stringify drops bigint; the wire uses i64 for ids and times. Same
 * convention as the CLI backup: stringify once bare, retry with the replacer
 * only when a bigint actually made it throw -- the replacer forces V8's slow
 * path for every value.
 */
function safeLine(fields: Json): string {
  try {
    return JSON.stringify(fields);
  } catch {
    return JSON.stringify(
      fields,
      (_k, v: unknown) => typeof v === "bigint" ? v.toString() : v,
    );
  }
}

interface MessageIndex {
  /** ids in ascending message order. */
  order: string[];
  /** O(1) membership for `order`; the two never disagree. */
  seen: Set<string>;
  /** id -> merged raw with overlays applied. */
  recs: Map<string, Json>;
}

interface IndexedState extends MessageIndex {
  /** Estimated live lines outside the capped index, for compaction only. */
  droppedLines: number;
  droppedMin?: string;
  droppedMax?: string;
  /** Live sizes only. Replacing or dropping an id refunds its old charge. */
  sizes: Map<string, number>;
  bytes: number;
}

interface ChatFile extends IndexedState {
  path: string;
  /** `${myMid}/${chat}` -- the live-entry check for a deferred rewrite. */
  key: string;
  loaded: boolean;
  loading: Promise<void> | null;
  /** Non-empty lines currently on disk; the compaction trigger's dividend. */
  diskLines: number;
  nextCompactCheck?: number;
  /** Unknown until the first read or append, including after LRU eviction. */
  needsSeparator?: boolean;
  /** serialized lines awaiting the next flush. */
  pending: string[];
  /** A cold delete also needs the ids of writes not yet visible on disk. */
  flushing?: readonly string[];
  /** Pending removals share the markers until the last queued unlink settles. */
  removalMarkers?: Map<string, string>;
  /** Failed privacy markers must also suppress a cold, synchronous re-fetch. */
  hiddenUntilReload?: Set<string>;
  /** A rewrite is in flight -- eviction must skip this file (see compact). */
  compacting: boolean;
  /** Queued or running disk work; eviction must keep its file owner. */
  busy: number;
  /** A chat deletion supersedes queued reads and writes to the old archive. */
  deleteGen: number;
  /** True when a synchronous observer failed since the last flush. */
  observerDirty: boolean;
  writing: Promise<void>;
  timer: ReturnType<typeof setTimeout> | null;
}

/** Compaction uses an uncapped scratch index. Only cached files track bytes. */
function applyLine(
  index: MessageIndex | IndexedState,
  line: Json,
  raw: string,
): void {
  const { recs, order, seen } = index;
  const { id, full, deleted } = mergeJsonlRecord(recs, line);
  if (!id) return;
  const cached = "sizes" in index ? index : null;
  if (cached) {
    const rec = recs.get(id);
    if (!rec) return; // e.g. a reaction without a base
    // Ordinary records already have a serialization. Only a merge needs one.
    const bytes = RECORD_OVERHEAD +
      Buffer.byteLength(rec === line ? raw : safeLine(rec));
    cached.bytes += bytes - (cached.sizes.get(id) ?? 0);
    cached.sizes.set(id, bytes);
  }
  if (deleted) {
    if (seen.delete(id)) {
      const at = order.indexOf(id);
      if (at >= 0) order.splice(at, 1);
    }
    return;
  }
  if (!full || seen.has(id)) return;
  if (cached && order.length === STORE_INDEX_MAX) {
    const drop = idCompare(id, order[0]) < 0 ? id : order.shift()!;
    // Track only the bounds of the evicted range. A re-fetched older page
    // must not inflate the live count indefinitely. Holes in the range can
    // trigger an earlier compaction, which replays the entire archive.
    if (!cached.droppedMin || idCompare(drop, cached.droppedMin) < 0) {
      cached.droppedMin = drop;
      cached.droppedMax ??= drop;
      cached.droppedLines += recs.get(drop)?._plain ? 2 : 1;
    } else if (idCompare(drop, cached.droppedMax!) > 0) {
      cached.droppedMax = drop;
      cached.droppedLines += recs.get(drop)?._plain ? 2 : 1;
    }
    recs.delete(drop);
    seen.delete(drop);
    cached.bytes -= cached.sizes.get(drop)!;
    cached.sizes.delete(drop);
    if (drop === id) return;
  }
  seen.add(id);
  // Almost always the tail. Keep older page inserts ordered too.
  let i = order.length;
  while (i > 0 && idCompare(order[i - 1], id) > 0) i--;
  order.splice(i, 0, id);
}

/** A record as it should persist: merge artifacts (`_unsent`) never store. */
function stripped(rec: Json): Json {
  const out: Json = {};
  for (const k of Object.keys(rec)) if (!k.startsWith("_")) out[k] = rec[k];
  return out;
}

/**
 * Count non-empty lines (including torn ones) and fold complete records.
 * Temporary input storage is one chunk plus the longest unfinished line.
 * Propagate read errors so compaction can never commit a partial replay.
 */
export async function scanJsonl(
  path: string,
  visit: (line: Json, raw: string) => void,
): Promise<{ lines: number; needsSeparator: boolean }> {
  let lines = 0;
  const consume = (text: string) => {
    const raw = text.trim();
    if (!raw) return;
    lines++;
    const line = parseJsonlLine(raw);
    if (line) visit(line, raw);
  };
  let carry = "";
  const scan = (text: string) => {
    let start = 0;
    for (;;) {
      const end = text.indexOf("\n", start);
      if (end < 0) break;
      consume(carry + text.slice(start, end));
      carry = "";
      start = end + 1;
    }
    carry += text.slice(start);
  };
  if ((await Deno.stat(path)).size <= READ_BYTES) {
    scan(await Deno.readTextFile(path));
  } else {
    const buffer = new Uint8Array(READ_BYTES);
    const decoder = new TextDecoder();
    using file = await Deno.open(path, { read: true });
    for (;;) {
      const n = await file.read(buffer);
      if (n === null) break;
      scan(decoder.decode(buffer.subarray(0, n), { stream: true }));
    }
    carry += decoder.decode();
  }
  consume(carry); // a valid final record need not end with a newline
  return { lines, needsSeparator: carry.length > 0 };
}

/** A cold append must not fuse with a torn line or an unterminated record. */
async function needsSeparator(path: string): Promise<boolean> {
  try {
    using file = await Deno.open(path, { read: true });
    await file.seek(-1, Deno.SeekMode.End);
    const last = new Uint8Array(1);
    return await file.read(last) === 1 && last[0] !== 0x0a;
  } catch (error) {
    // A blank line is harmless. A missing separator can swallow a recall.
    return !(error instanceof Deno.errors.NotFound);
  }
}

function createIndexedState(): IndexedState {
  return {
    order: [],
    seen: new Set(),
    recs: new Map(),
    sizes: new Map(),
    bytes: 0,
    droppedLines: 0,
    droppedMin: undefined,
    droppedMax: undefined,
  };
}

function clearIndex(f: ChatFile): void {
  Object.assign(f, createIndexedState());
}

function invalidateCache(f: ChatFile): void {
  clearIndex(f);
  f.loaded = false;
  f.diskLines = 0;
  f.nextCompactCheck = undefined;
  f.needsSeparator = undefined;
}

async function loadFile(f: ChatFile, gen: number): Promise<void> {
  if (f.deleteGen !== gen) return;
  const stage = createIndexedState();
  let diskLines = 0;
  let sep: boolean | undefined;
  let sawDiskLine = false;
  try {
    // Replace the count: lines flushed before this load are already on disk.
    const snapshot = await scanJsonl(f.path, (line, raw) => {
      sawDiskLine = true;
      applyLine(stage, line, raw);
    });
    diskLines = snapshot.lines;
    sep = snapshot.needsSeparator;
  } catch (error) {
    // A partial snapshot could be missing later recalls or deletions. Only a
    // missing file is known empty; keep read errors cold so later reads retry.
    if (!(error instanceof Deno.errors.NotFound) || sawDiskLine) {
      if (f.deleteGen === gen) invalidateCache(f);
      return;
    }
  }
  if (f.deleteGen !== gen) return;
  // The writing chain prevents a flush from moving these lines to disk while
  // the snapshot is read. No append can interleave with this synchronous loop.
  for (const raw of f.pending) {
    const parsed = parseJsonlLine(raw);
    if (parsed) applyLine(stage, parsed, raw.trimEnd());
  }
  Object.assign(f, stage);
  f.diskLines = diskLines;
  f.needsSeparator = sep;
  f.nextCompactCheck = undefined;
  // A successful flush alone does not repopulate the cold in-memory index.
  f.hiddenUntilReload = undefined;
  f.loaded = true;
}

export interface MessageStore {
  /**
   * Append freshly seen wire messages (also how edits are recorded). Returns
   * the store's record for each one, in order: the record already held when
   * the copy is identical, so conversions keyed by record identity (the
   * decrypt cache) still hit; the new record otherwise.
   */
  append(
    myMid: string,
    chat: string,
    raws: unknown[],
    servedPage?: Json[],
  ): Json[];
  /**
   * Record what decrypting `record` (a sealed message the store holds)
   * produced. It sticks only while the store holds that same version.
   */
  plain(myMid: string, chat: string, record: Json, fields: Json): void;
  /** Record an unsend; keeps position/from/time, strips the content. */
  tombstone(myMid: string, chat: string, id: string): void;
  /** Record the newest reaction bar for a message. */
  reactions(
    myMid: string,
    chat: string,
    id: string,
    byUser: Map<string, string>,
  ): void;
  /** One message by id; null when the store has never seen it. */
  get(myMid: string, chat: string, id: string): Promise<Json | null>;
  /** Newest `count` stored messages, oldest first; null when nothing stored. */
  tail(myMid: string, chat: string, count: number): Promise<Json[] | null>;
  /**
   * Up to `count` stored messages older than `anchorId`, oldest first. null
   * when the anchor is not in the store -- the caller then falls back to the
   * network exactly as it would have without the store.
   */
  pageBefore(
    myMid: string,
    chat: string,
    anchorId: string,
    count: number,
  ): Promise<Json[] | null>;
  /** Record a local-only deletion tombstone; never resurfaces. */
  deleteMessage(myMid: string, chat: string, id: string): void;
  /**
   * Remove an entire chat's JSONL file and in-memory index. `beforeRemove`
   * gets every known id while the file, the only durable list of them, still
   * exists; when it answers false the file stays.
   */
  deleteChat(
    myMid: string,
    chat: string,
    beforeRemove?: (ids: ReadonlySet<string>) => Promise<boolean>,
  ): Promise<DeletedArchive>;
  /** Force every pending append to disk (tests and shutdown). */
  flush(): Promise<void>;
}

export interface DeletedArchive {
  ids: string[];
  /** False when the file is still on disk. */
  removed: boolean;
}

export interface MessageStoreObserver {
  /** Protect synchronous search updates from an older archive replay. */
  setPending?(key: string, pending: boolean): void;
  pageCount?(myMid: string, chat: string): number;
  readPage?(
    myMid: string,
    chat: string,
    file: FileStamp,
    query: PageQuery,
  ): Json[] | undefined;
  onAppend?(myMid: string, chat: string, records: Json[]): void;
  onPlain?(
    myMid: string,
    chat: string,
    id: string,
    fields: Json,
    of: string,
  ): void;
  onTombstone?(myMid: string, chat: string, id: string): void;
  onDeleteMessage?(myMid: string, chat: string, id: string): void;
  onDeleteChat?(myMid: string, chat: string): void;
  onFileSynced?(
    myMid: string,
    chat: string,
    prevSize: number,
    stat: FileStamp,
    batch?: {
      before: FileStamp | null;
      lines: readonly string[];
      hasPending?: boolean;
    },
  ): void;
  onFileCompacted?(
    myMid: string,
    chat: string,
    before: FileStamp,
    after: FileStamp,
  ): void;
  onFileDirty?(
    myMid: string,
    chat: string,
    failedIds?: ReadonlySet<string>,
  ): void;
}

export interface MessageStoreOptions {
  /** Per-store estimated index budget. Zero disables idle retention. */
  maxIndexBytes?: number;
  /** Test hook: lower the rewrite floor. Defaults to COMPACT_MIN_LINES. */
  compactMinLines?: number;
  /** Test hook: lower the rewrite ratio. Defaults to COMPACT_RATIO. */
  compactRatio?: number;
  /** Optional incremental index observer notified on mutations. */
  onWrite?: MessageStoreObserver;
  /** Optional predicate to filter locally deleted or pre-cutoff records. */
  shouldKeep?: (myMid: string, chat: string, record: Json) => boolean;
}

export function createMessageStore(
  rootDir: string,
  opts: MessageStoreOptions = {},
): MessageStore {
  const files = new Map<string, ChatFile>();
  const uncommittedPages = new WeakSet<Json[]>();
  const maxIndexBytes = opts.maxIndexBytes ?? STORE_INDEX_BYTES;
  const compactMinLines = opts.compactMinLines ?? COMPACT_MIN_LINES;
  const compactRatio = opts.compactRatio ?? COMPACT_RATIO;

  /**
   * Both ids become path segments: `${rootDir}/${myMid}/${chat}.jsonl`. A mid
   * is [ucr] plus hex, but the chat id arrives from the socket as whatever the
   * peer sent, and "../x" would read or append a .jsonl outside the store.
   * Anything that is not one plain segment is treated as nothing stored.
   */
  function storable(myMid: string, chat: string): boolean {
    return SEGMENT_RE.test(myMid) && SEGMENT_RE.test(chat);
  }

  function idle(f: ChatFile): boolean {
    return !f.loading && !f.busy && !f.compacting && !f.pending.length &&
      f.timer === null;
  }

  function trimFiles(keep?: ChatFile): void {
    // Sum chat totals only on changes, never walk the records on a cache hit.
    let bytes = 0;
    for (const [key, file] of files) {
      // A chat larger than the entire budget cannot be retained. Don't evict
      // every smaller chat just to discover that this one still won't fit.
      if (file.bytes > maxIndexBytes) {
        if (file !== keep && idle(file)) files.delete(key);
      } else {
        bytes += file.bytes;
      }
    }
    for (const [key, file] of files) {
      if (files.size <= STORE_FILES_MAX && bytes <= maxIndexBytes) break;
      // Dirty files own their path until the queued work settles and retries.
      if (file === keep || !idle(file) || file.bytes > maxIndexBytes) continue;
      files.delete(key);
      bytes -= file.bytes;
    }
  }

  function notifyFileDirty(f: ChatFile, failedIds?: ReadonlySet<string>): void {
    const sep = f.key.indexOf("/");
    if (sep <= 0) return;
    try {
      opts.onWrite?.onFileDirty?.(
        f.key.slice(0, sep),
        f.key.slice(sep + 1),
        failedIds,
      );
    } catch {
      f.observerDirty = true;
    }
  }

  function callSetPending(f: ChatFile, pending: boolean): boolean {
    try {
      opts.onWrite?.setPending?.(f.key, pending);
      return true;
    } catch {
      f.observerDirty = true;
      if (!pending) notifyFileDirty(f);
      return false;
    }
  }

  function queueWork(f: ChatFile, work: () => Promise<void>): Promise<void> {
    f.busy++;
    f.writing = f.writing.then(work).finally(() => {
      f.busy--;
      if (!f.busy && !f.pending.length) {
        callSetPending(f, false);
      }
      if (!f.loading) trimFiles();
    });
    return f.writing;
  }

  function fileFor(myMid: string, chat: string): ChatFile {
    const key = `${myMid}/${chat}`;
    let f = files.get(key);
    if (!f) {
      f = {
        path: `${rootDir}/${myMid}/${chat}.jsonl`,
        key,
        loaded: false,
        loading: null,
        diskLines: 0,
        ...createIndexedState(),
        pending: [],
        compacting: false,
        busy: 0,
        deleteGen: 0,
        observerDirty: false,
        writing: Promise.resolve(),
        timer: null,
      };
    } else {
      files.delete(key);
    }
    files.set(key, f);
    if (files.size > STORE_FILES_MAX) trimFiles(f);
    return f;
  }

  /**
   * Rewrite the chat file as the merged view of itself: one full line per
   * live message (overlays already folded in), tombstone-only stubs last.
   * The private `_unsent`/`_reactions` keys are dropped -- their effects are
   * baked into `contentMetadata.UNSENT` / `reactions`, and readers never see
   * the underscore keys. Tombstone stubs without a base keep `_unsent` so a
   * reload still leaves them out of the message order.
   *
   * Runs on `f.writing`, so pending appends can only land before the read
   * (already part of the merged file) or after the rename (appended to the
   * new file). The `compacting` flag keeps LRU eviction from swapping the
   * file object out from under the rename.
   */
  async function compactFile(f: ChatFile, gen: number): Promise<void> {
    const current = () => files.get(f.key) === f && f.deleteGen === gen;
    if (!current()) return;
    f.compacting = true;
    const fileCompacted = f.observerDirty
      ? undefined
      : opts.onWrite?.onFileCompacted;
    const before = fileCompacted
      ? await Deno.lstat(f.path).catch(() => null)
      : null;
    try {
      if (!current()) return;
      // Replay without the cache caps: a rewrite must retain older rows too.
      const index: MessageIndex = {
        recs: new Map(),
        order: [],
        seen: new Set(),
      };
      await scanJsonl(f.path, (line, raw) => applyLine(index, line, raw));
      if (!current()) return;
      const { recs, order, seen } = index;
      const body: string[] = [];
      const writeRecord = (id: string, rec: Json, base: Json) => {
        body.push(safeLine(base) + "\n");
        // The kept plaintext is an overlay, so it is written back as one.
        if (rec._plain && typeof rec._plain === "object") {
          body.push(
            safeLine({
              chatMid: rec.chatMid,
              id,
              _plain: rec._plain,
              _of: rec._of,
            }) + "\n",
          );
        }
      };
      for (const id of order) {
        const rec = recs.get(id)!;
        writeRecord(id, rec, stripped(rec));
      }
      for (const id of recs.keys()) {
        if (seen.has(id)) continue;
        const rec = recs.get(id)!;
        body.push(
          safeLine({
            chatMid: rec.chatMid,
            id,
            ...(rec._deleted === true ? { _deleted: true } : { _unsent: true }),
          }) + "\n",
        );
        // A full message fetched after a stub is archived but unordered.
        // Replay in that order: a full UNSENT line alone would join the tail.
        if (rec._unsent === true) {
          const base = stripped(rec);
          const meta = { ...base.contentMetadata as Json };
          delete meta.UNSENT;
          delete base.contentMetadata;
          if (Object.keys(meta).length) base.contentMetadata = meta;
          if (Object.keys(base).some((k) => k !== "id" && k !== "chatMid")) {
            writeRecord(id, rec, base);
          }
        }
      }
      const wrote = await writeAtomicIf(
        f.path,
        body.join(""),
        0o600,
        current,
      );
      if (wrote && current()) {
        f.diskLines = body.length;
        f.needsSeparator = false;
        if (fileCompacted && before?.isFile) {
          const after = await Deno.lstat(f.path).catch(() => null);
          if (!current()) return;
          const sep = f.key.indexOf("/");
          if (after?.isFile && sep > 0) {
            try {
              fileCompacted(
                f.key.slice(0, sep),
                f.key.slice(sep + 1),
                stamp(before),
                stamp(after),
              );
            } catch {
              f.observerDirty = true;
              notifyFileDirty(f);
            }
          } else {
            f.observerDirty = true;
            notifyFileDirty(f);
          }
        }
      }
    } catch {
      // A failed rewrite leaves the append-only file exactly as it was.
    } finally {
      f.compacting = false;
    }
  }

  /**
   * The file is worth rewriting once dead lines dominate live records. Only
   * loaded files qualify: an unread one has recs.size of 0 (a degenerate
   * ratio) and nobody pays its reparse cost anyway.
   */
  function maybeCompact(f: ChatFile): boolean {
    if (!f.loaded || files.get(f.key) !== f || f.compacting) return false;
    let live = f.recs.size + f.droppedLines;
    if (f.diskLines <= compactMinLines || f.diskLines <= live * compactRatio) {
      return false;
    }
    // A kept plaintext is a live line of its own, not a dead one.
    for (const rec of f.recs.values()) if (rec._plain) live++;
    return f.diskLines > live * compactRatio;
  }

  function collectMarker(hidden: Map<string, string>, line: Json, id: string) {
    if (line._deleted === true) {
      hidden.set(
        id,
        safeLine({ chatMid: line.chatMid, id, _deleted: true }) + "\n",
      );
    } else if (!hidden.has(id) && isRecordUnsent(line)) {
      hidden.set(
        id,
        safeLine({ chatMid: line.chatMid, id, _unsent: true }) + "\n",
      );
    }
  }

  // Retry only privacy markers, ahead of newer writes, with no timer loop.
  function retainMarkers(f: ChatFile, hidden: Map<string, string>) {
    if (!hidden.size) return;
    f.hiddenUntilReload ??= new Set();
    for (const id of hidden.keys()) f.hiddenUntilReload.add(id);
    f.pending = [...hidden.values(), ...f.pending];
  }

  function queueFlush(f: ChatFile) {
    const gen = f.deleteGen;
    return queueWork(f, async () => {
      if (f.deleteGen !== gen || !f.pending.length) return;
      const lines = f.pending;
      f.pending = [];
      f.flushing = lines;
      try {
        await flushFile(f, gen, lines);
      } finally {
        f.flushing = undefined;
      }
    });
  }

  async function flushFile(
    f: ChatFile,
    gen: number,
    lines: string[],
  ): Promise<void> {
    const dirty = f.observerDirty;
    f.observerDirty = false;
    const dirEnd = f.path.lastIndexOf("/");
    await Deno.mkdir(f.path.slice(0, dirEnd), {
      recursive: true,
      // Same stance as storage.json beside it: the 0700 state dir already
      // blocks traversal, but the files themselves shouldn't be world-readable
      // if that boundary is ever loosened.
      mode: 0o700,
    }).catch(() => {});
    if (f.deleteGen !== gen) return;
    const fileSynced = dirty ? undefined : opts.onWrite?.onFileSynced;
    const before = fileSynced
      ? await Deno.lstat(f.path).catch(() => null)
      : null;
    if (f.deleteGen !== gen) return;
    if (f.needsSeparator ?? await needsSeparator(f.path)) {
      lines[0] = "\n" + lines[0];
    }
    if (f.deleteGen !== gen) return;
    const body = lines.join("");
    try {
      await Deno.writeTextFile(f.path, body, {
        append: true,
        mode: 0o600,
      });
      if (f.deleteGen !== gen) return;
      f.needsSeparator = false;
    } catch {
      if (f.deleteGen !== gen) return;
      // Discard speculative messages, but never reveal a row hidden by a
      // failed recall or delete. Keep only a minimal marker per id ahead of
      // later appends. Retry on the next write or flush, without a timer loop.
      const hidden = new Map<string, string>();
      const failedIds = new Set<string>();
      for (const raw of lines) {
        const line = parseJsonlLine(raw);
        if (!line) continue;
        const id = messageIdOf(line);
        if (!id) continue;
        failedIds.add(id);
        collectMarker(hidden, line, id);
      }
      retainMarkers(f, hidden);
      invalidateCache(f);
      f.observerDirty = true;
      notifyFileDirty(f, failedIds);
      return;
    }
    if (dirty) {
      notifyFileDirty(f);
    } else if (fileSynced) {
      const prevSize = before?.isFile ? before.size : 0;
      const after = await Deno.lstat(f.path).catch(() => null);
      if (f.deleteGen !== gen) return;
      const sep = f.key.indexOf("/");
      if (
        after?.isFile && after.size - prevSize === Buffer.byteLength(body) &&
        sep > 0
      ) {
        try {
          fileSynced(
            f.key.slice(0, sep),
            f.key.slice(sep + 1),
            prevSize,
            stamp(after),
            {
              before: before?.isFile ? stamp(before) : null,
              lines,
              hasPending: f.pending.length > 0,
            },
          );
        } catch {
          f.observerDirty = true;
          notifyFileDirty(f);
        }
      } else {
        f.observerDirty = true;
        notifyFileDirty(f);
      }
    }
    f.diskLines += lines.length;
    if (maybeCompact(f)) await compactFile(f, gen);
  }

  /**
   * The read path's open: load the index, then queue a rewrite when the file
   * turned out to be mostly dead lines -- the parse cost that just ran is the
   * one compaction exists to shrink.
   */
  async function openFile(f: ChatFile): Promise<void> {
    // Only loading or flushing changes diskLines. Both check compaction.
    if (f.loaded) return;
    const gen = f.deleteGen;
    if (!f.loading) {
      f.loading = queueWork(f, () => loadFile(f, gen)).finally(() => {
        f.loading = null;
      });
    }
    await f.loading;
    if (gen === f.deleteGen && maybeCompact(f)) {
      void queueWork(f, async () => {
        if (maybeCompact(f)) await compactFile(f, gen);
      });
    }
    trimFiles();
  }

  function enqueue(f: ChatFile, line: Json): void {
    const raw = safeLine(line);
    if (f.loaded) applyLine(f, line, raw);
    if (!f.pending.length) callSetPending(f, true);
    f.pending.push(raw + "\n");
    if (f.timer !== null) return;
    f.timer = setTimeout(() => {
      f.timer = null;
      void queueFlush(f);
    }, FLUSH_MS);
  }

  function appendLine(myMid: string, chat: string, line: Json): void {
    if (!storable(myMid, chat)) return;
    const f = fileFor(myMid, chat);
    enqueue(f, line);
    if (f.loaded) trimFiles();
  }

  function visibleRecord(
    myMid: string,
    chat: string,
    rec: Json | undefined,
  ): boolean {
    if (!rec || rec._deleted === true) return false;
    return !opts.shouldKeep || opts.shouldKeep(myMid, chat, rec);
  }

  // Read one indexed page only when the file has no newer in-memory state.
  // Keep the stat and SQLite read in the same turn as the ownership check.
  function indexed(f: ChatFile, me: string, chat: string, query: PageQuery) {
    const read = opts.onWrite?.readPage;
    if (!read || !idle(f) || f.observerDirty) return undefined;
    // Periodically replay a busy archive to check its compaction ratio.
    // A capped memory index cannot answer pages older than its first row.
    if (f.loaded && !f.droppedLines) return undefined;
    try {
      if (!f.loaded && f.diskLines > (f.nextCompactCheck ?? compactMinLines)) {
        const live = opts.onWrite?.pageCount?.(me, chat) ?? 0;
        if (f.diskLines > live * compactRatio) return undefined;
        f.nextCompactCheck = live * compactRatio;
      }
      const info = Deno.lstatSync(f.path);
      if (!info.isFile) return undefined;
      const rows = read(me, chat, stamp(info), query);
      // A local cutoff can hide a whole page. Let the file store fill it.
      if (rows?.every((row) => visibleRecord(me, chat, row))) return rows;
    } catch {
      // A missing, locked or damaged index leaves JSONL available.
    }
    return undefined;
  }

  return {
    append(myMid, chat, raws, servedPage) {
      const validTarget = storable(myMid, chat);
      const f = validTarget ? fileFor(myMid, chat) : null;
      // A large chat may leave the LRU before its revalidation returns.
      // Reuse only exact matches from the page this request already holds.
      const served = f && !f.loaded && servedPage?.length &&
          !uncommittedPages.has(servedPage)
        ? new Map(servedPage.map((row) => [messageIdOf(row), row]))
        : undefined;
      const out: Json[] = [];
      const written: Json[] = [];
      for (const raw of raws) {
        const line: Json = { chatMid: chat, ...(raw as Json) };
        if (opts.shouldKeep && !opts.shouldKeep(myMid, chat, line)) continue;
        const id = messageIdOf(line);
        if (id && f?.hiddenUntilReload?.has(id)) continue;
        const loadedRec = id
          ? (f?.loaded ? f.recs.get(id) : served?.get(id))
          : undefined;
        if (loadedRec?._deleted === true) continue;
        // A head-page revalidation re-sends the page it just served, almost
        // always unchanged. Writing it again would grow the file by a page
        // per open and swap every record for an equal new object -- which is
        // what the decrypted-message cache is keyed by. Overlay keys (the
        // kept plaintext above all) are the store's own, not LINE's.
        if (
          loadedRec &&
          comparableLine(stripped(loadedRec)) === comparableLine(line)
        ) {
          out.push(loadedRec);
          continue;
        }
        if (f) {
          enqueue(f, line);
          written.push(line);
        }
        out.push(line);
      }
      if (f?.loaded && written.length) trimFiles();
      if (written.length && opts.onWrite?.onAppend) {
        try {
          opts.onWrite.onAppend(myMid, chat, written);
        } catch {
          // Index failures never break durable JSONL appends, but block fast-path stat advance.
          if (f) f.observerDirty = true;
        }
      }
      return out;
    },
    plain(myMid, chat, record, fields) {
      const id = messageIdOf(record);
      const of = sealedVersion(record);
      if (!id || !of) return;
      appendLine(myMid, chat, { chatMid: chat, id, _plain: fields, _of: of });
      if (storable(myMid, chat) && opts.onWrite?.onPlain) {
        try {
          opts.onWrite.onPlain(myMid, chat, id, fields, of);
        } catch {
          const f = files.get(`${myMid}/${chat}`);
          if (f) f.observerDirty = true;
        }
      }
    },
    tombstone(myMid, chat, id) {
      appendLine(myMid, chat, { chatMid: chat, id, _unsent: true });
      if (storable(myMid, chat) && id && opts.onWrite?.onTombstone) {
        try {
          opts.onWrite.onTombstone(myMid, chat, id);
        } catch {
          const f = files.get(`${myMid}/${chat}`);
          if (f) f.observerDirty = true;
        }
      }
    },
    reactions(myMid, chat, id, byUser) {
      const list = [...byUser].map(([mid, type]) => ({
        fromUserMid: mid,
        reactionType: rawReactionType(type),
      }));
      appendLine(myMid, chat, { chatMid: chat, id, _reactions: list });
    },
    async get(myMid, chat, id) {
      if (!storable(myMid, chat) || !id) return null;
      const f = fileFor(myMid, chat);
      const page = indexed(f, myMid, chat, { id });
      if (page) return page[0] ?? null;
      await openFile(f);
      if (!f.loaded) return null;
      const rec = f.recs.get(id);
      return visibleRecord(myMid, chat, rec) ? rec! : null;
    },
    async tail(myMid, chat, count) {
      if (!storable(myMid, chat)) return null;
      const f = fileFor(myMid, chat);
      const page = indexed(f, myMid, chat, { count });
      if (page) return page.length ? page : null;
      await openFile(f);
      if (!f.loaded || !f.order.length) return null;
      const want = Math.max(1, count);
      const picked: Json[] = [];
      for (let i = f.order.length - 1; i >= 0 && picked.length < want; i--) {
        const rec = f.recs.get(f.order[i]);
        if (visibleRecord(myMid, chat, rec)) picked.push(rec!);
      }
      if (!picked.length) return null;
      const out = picked.reverse();
      if (f.pending.length || f.busy) uncommittedPages.add(out);
      return out;
    },
    async pageBefore(myMid, chat, anchorId, count) {
      if (!storable(myMid, chat)) return null;
      const f = fileFor(myMid, chat);
      const page = indexed(f, myMid, chat, { count, before: anchorId });
      if (page) return page;
      await openFile(f);
      if (!f.loaded) return null;
      let at = f.order.lastIndexOf(anchorId);
      let deletedAnchor = false;
      if (at < 0) {
        if (f.recs.get(anchorId)?._deleted !== true) return null;
        deletedAnchor = true;
        at = 0;
        while (at < f.order.length && idCompare(f.order[at], anchorId) < 0) {
          at++;
        }
      }
      const want = Math.max(1, count);
      const picked: Json[] = [];
      for (let i = at - 1; i >= 0 && picked.length < want; i--) {
        const rec = f.recs.get(f.order[i]);
        if (visibleRecord(myMid, chat, rec)) picked.push(rec!);
      }
      if (deletedAnchor && !picked.length) return null;
      return picked.reverse();
    },
    deleteMessage(myMid, chat, id) {
      if (!storable(myMid, chat) || !id) return;
      appendLine(myMid, chat, { chatMid: chat, id, _deleted: true });
      if (opts.onWrite?.onDeleteMessage) {
        try {
          opts.onWrite.onDeleteMessage(myMid, chat, id);
        } catch {
          const f = files.get(`${myMid}/${chat}`);
          if (f) f.observerDirty = true;
        }
      }
    },
    async deleteChat(myMid, chat, beforeRemove) {
      if (!storable(myMid, chat)) return { ids: [], removed: true };
      const f = fileFor(myMid, chat);
      if (f.timer !== null) {
        clearTimeout(f.timer);
        f.timer = null;
      }
      // Retire the old cache synchronously. queueWork orders the unlink after
      // any active I/O, but a new append must belong to the next archive now.
      const ids = new Set<string>(f.recs.keys());
      const hidden = f.removalMarkers ??= new Map<string, string>();
      for (const batch of [f.flushing, f.pending]) {
        for (const rawLine of batch ?? []) {
          const parsed = parseJsonlLine(rawLine.trim());
          const id = parsed ? messageIdOf(parsed) : "";
          if (parsed && id) {
            ids.add(id);
            collectMarker(hidden, parsed, id);
          }
        }
      }
      f.flushing = undefined;
      const gen = ++f.deleteGen;
      f.pending = [];
      f.hiddenUntilReload = undefined;
      clearIndex(f);
      f.diskLines = 0;
      f.loaded = true;
      // Retire search rows before marking the unlink pending so a clean delete
      // does not look like a delete racing an active write. onAppend already
      // indexes any messages that arrive while the old archive is being unlinked.
      let observerFailed = false;
      try {
        opts.onWrite?.onDeleteChat?.(myMid, chat);
      } catch {
        f.observerDirty = true;
        observerFailed = true;
      }
      if (!callSetPending(f, true)) observerFailed = true;
      if (observerFailed) notifyFileDirty(f, ids);
      let removed = true;
      await queueWork(f, async () => {
        try {
          await scanJsonl(f.path, (line) => {
            const id = messageIdOf(line);
            if (id) ids.add(id);
          });
        } catch (error) {
          // The archive is the only list of its media. One that cannot be read
          // stays, so that the next start can still remove what it lists.
          if (!(error instanceof Deno.errors.NotFound)) removed = false;
        }
        try {
          // What memory knows goes now: rows that never reached the archive
          // are listed nowhere else.
          if (await beforeRemove?.(ids) === false) removed = false;
          if (removed) await Deno.remove(f.path);
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) removed = false;
        }
        await Deno.remove(`${f.path}.tmp`).catch(() => {});
        if (gen !== f.deleteGen) return;
        f.removalMarkers = undefined;
        if (removed) {
          f.diskLines = 0;
          f.needsSeparator = undefined;
        } else {
          // The old archive still exists. The superseded flush cannot retry
          // its own markers, so preserve them until storage recovers.
          retainMarkers(f, hidden);
          invalidateCache(f);
          f.observerDirty = true;
          notifyFileDirty(f, ids);
        }
      });
      if (files.get(f.key) === f && idle(f)) files.delete(f.key);
      return { ids: [...ids], removed };
    },
    async flush() {
      // Snapshot the LRU. An append during an await moves its file to the
      // end of the map and must not make this pass visit it twice.
      for (const f of [...files.values()]) {
        if (f.timer !== null || f.pending.length) {
          if (f.timer !== null) clearTimeout(f.timer);
          f.timer = null;
          void queueFlush(f);
        }
        await f.writing;
      }
    },
  };
}
