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
import { writeAtomicIf } from "../atomicfile.ts";
import {
  comparableLine,
  idCompare,
  mergeJsonlRecord,
  messageIdOf,
  parseJsonlLine,
  sealedVersion,
  SEGMENT_RE,
} from "./jsonl.ts";
import type { Json } from "./types.ts";

export { sealedVersion };

/** In-memory index cap per chat; disk keeps everything regardless. */
const STORE_INDEX_MAX = 8_000;
/** Chats kept indexed at once; a cold one just reparses its file on demand. */
const STORE_FILES_MAX = 64;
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

interface ChatFile {
  path: string;
  /** `${myMid}/${chat}` -- the live-entry check for a deferred rewrite. */
  key: string;
  loaded: boolean;
  loading: Promise<void> | null;
  /** Non-empty lines currently on disk; the compaction trigger's dividend. */
  diskLines: number;
  /** ids in ascending message order. */
  order: string[];
  /** O(1) membership for `order`; the two never disagree. */
  seen: Set<string>;
  /** id -> merged raw with overlays applied. */
  recs: Map<string, Json>;
  /** serialized lines awaiting the next flush. */
  pending: string[];
  /** A rewrite is in flight -- eviction must skip this file (see compact). */
  compacting: boolean;
  /** Queued or running disk work; eviction must keep its file owner. */
  busy: number;
  /** True when a synchronous observer failed since the last flush. */
  observerDirty: boolean;
  writing: Promise<void>;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * The persisted reviver: wire binary fields arrive as Buffer and JSON keeps
 * them in the tagged {type:"Buffer",data:[...]} form Buffer.toJSON emits.
 * They have to come back as Uint8Array or the E2EE decryptor's
 * chunk[1].subarray fails -- and the whole message renders as a decrypt
 * error. The second shape covers a re-serialized Uint8Array, which JSON sees
 * as a plain {0:..,1:..} object (integer keys enumerate in numeric order).
 */
function applyLine(
  recs: Map<string, Json>,
  order: string[],
  seen: Set<string>,
  line: Json,
  indexMax: number = STORE_INDEX_MAX,
): void {
  const { id, full, deleted } = mergeJsonlRecord(recs, line);
  if (!id) return;
  if (deleted) {
    if (seen.delete(id)) {
      const at = order.indexOf(id);
      if (at >= 0) order.splice(at, 1);
    }
    return;
  }
  if (!full || seen.has(id)) return;
  seen.add(id);
  // Almost always the tail; insert sorted so an out-of-order page fetch
  // cannot wedge an old message behind newer ones.
  let i = order.length;
  while (i > 0 && idCompare(order[i - 1], id) > 0) i--;
  order.splice(i, 0, id);
  if (order.length > indexMax) {
    const drop = order.splice(0, order.length - indexMax);
    for (const d of drop) {
      recs.delete(d);
      seen.delete(d);
    }
  }
}

/** A record as it should persist: merge artifacts (`_unsent`) never store. */
function stripped(rec: Json): Json {
  const out: Json = {};
  for (const k of Object.keys(rec)) if (!k.startsWith("_")) out[k] = rec[k];
  return out;
}

async function loadFile(f: ChatFile): Promise<void> {
  let text = "";
  try {
    text = await Deno.readTextFile(f.path);
  } catch {
    // Missing or unreadable == empty disk cache; pending writes still apply.
  }
  // The file is the count: lines flushed before this first load were already
  // added by flushFile, and counting them again here doubled diskLines --
  // enough to compact the whole file on the next single overlay.
  f.diskLines = 0;
  const replay = (line: string) => {
    const t = line.trim();
    if (!t) return;
    const parsed = parseJsonlLine(t);
    if (parsed) applyLine(f.recs, f.order, f.seen, parsed);
  };
  for (const line of text.split("\n")) {
    if (line.trim()) f.diskLines++;
    replay(line);
  }
  // The writing chain prevents a flush from moving these lines to disk while
  // the snapshot is read. No append can interleave with this synchronous loop.
  for (const line of f.pending) replay(line);
  f.loaded = true;
}

export interface MessageStore {
  /**
   * Append freshly seen wire messages (also how edits are recorded). Returns
   * the store's record for each one, in order: the record already held when
   * the copy is identical, so conversions keyed by record identity (the
   * decrypt cache) still hit; the new record otherwise.
   */
  append(myMid: string, chat: string, raws: unknown[]): Json[];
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
  /** Remove an entire chat's JSONL file and in-memory index, returning known ids. */
  deleteChat(myMid: string, chat: string): Promise<string[]>;
  /** Force every pending append to disk (tests and shutdown). */
  flush(): Promise<void>;
}

export interface MessageStoreObserver {
  onAppend?(myMid: string, chat: string, records: Json[]): void;
  onPlain?(myMid: string, chat: string, id: string, fields: Json): void;
  onTombstone?(myMid: string, chat: string, id: string): void;
  onDeleteMessage?(myMid: string, chat: string, id: string): void;
  onDeleteChat?(myMid: string, chat: string): void;
  onFileSynced?(
    myMid: string,
    chat: string,
    prevSize: number,
    stat: { size: number; mtimeMs: number; ino: number },
  ): void;
}

export interface MessageStoreOptions {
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

  function trimFiles(keep?: ChatFile): void {
    while (files.size > STORE_FILES_MAX) {
      let oldest: string | undefined;
      for (const [key, file] of files) {
        if (
          file !== keep && !file.loading && !file.busy && !file.compacting &&
          !file.pending.length && file.timer === null
        ) {
          oldest = key;
          break;
        }
      }
      // A busy or dirty file owns its path until the queued work settles.
      if (oldest === undefined) return;
      files.delete(oldest);
    }
  }

  function queueWork(f: ChatFile, work: () => Promise<void>): Promise<void> {
    f.busy++;
    f.writing = f.writing.then(work).finally(() => {
      f.busy--;
      trimFiles();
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
        order: [],
        seen: new Set(),
        recs: new Map(),
        pending: [],
        compacting: false,
        busy: 0,
        observerDirty: false,
        writing: Promise.resolve(),
        timer: null,
      };
    } else {
      files.delete(key);
    }
    files.set(key, f);
    trimFiles(f);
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
  async function compactFile(f: ChatFile): Promise<void> {
    if (files.get(f.key) !== f) return;
    f.compacting = true;
    try {
      let text = "";
      try {
        text = await Deno.readTextFile(f.path);
      } catch {
        return; // gone mid-flight; nothing to rewrite
      }
      const recs = new Map<string, Json>();
      const order: string[] = [];
      const seen = new Set<string>();
      for (const line of text.split("\n")) {
        const t = line.trim();
        if (!t) continue;
        const parsed = parseJsonlLine(t);
        if (!parsed) continue;
        // Uncapped replay: compaction answers to the disk file, not the
        // in-memory index -- a capped index would silently drop old rows.
        applyLine(recs, order, seen, parsed, Number.POSITIVE_INFINITY);
      }
      const body: string[] = [];
      for (const id of order) {
        const rec = recs.get(id)!;
        body.push(safeLine(stripped(rec)) + "\n");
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
      }
      const wrote = await writeAtomicIf(
        f.path,
        body.join(""),
        0o600,
        () => files.get(f.key) === f,
      );
      if (wrote) f.diskLines = body.length;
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
    if (f.diskLines <= compactMinLines) return false;
    // A kept plaintext is a live line of its own, not a dead one.
    let live = f.recs.size;
    for (const rec of f.recs.values()) if (rec._plain) live++;
    return f.diskLines > live * compactRatio;
  }

  async function flushFile(f: ChatFile): Promise<void> {
    if (!f.pending.length) return;
    const lines = f.pending;
    f.pending = [];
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
    const fileSynced = dirty ? undefined : opts.onWrite?.onFileSynced;
    const before = fileSynced
      ? await Deno.lstat(f.path).catch(() => null)
      : null;
    await Deno.writeTextFile(f.path, lines.join(""), {
      append: true,
      mode: 0o600,
    }).catch(() => {});
    if (fileSynced) {
      const prevSize = before?.isFile ? before.size : 0;
      const after = await Deno.lstat(f.path).catch(() => null);
      if (after?.isFile && after.size > prevSize) {
        const sep = f.key.indexOf("/");
        if (sep > 0) {
          fileSynced(
            f.key.slice(0, sep),
            f.key.slice(sep + 1),
            prevSize,
            {
              size: after.size,
              mtimeMs: after.mtime ? Math.trunc(after.mtime.getTime()) : 0,
              ino: after.ino ?? 0,
            },
          );
        }
      }
    }
    f.diskLines += lines.length;
    if (maybeCompact(f)) await compactFile(f);
  }

  /**
   * The read path's open: load the index, then queue a rewrite when the file
   * turned out to be mostly dead lines -- the parse cost that just ran is the
   * one compaction exists to shrink.
   */
  async function openFile(f: ChatFile): Promise<void> {
    if (!f.loaded) {
      if (!f.loading) {
        f.loading = queueWork(f, () => loadFile(f)).finally(() => {
          f.loading = null;
          trimFiles();
        });
      }
      await f.loading;
    }
    if (maybeCompact(f)) {
      void queueWork(f, async () => {
        if (maybeCompact(f)) await compactFile(f);
      });
    }
  }

  function enqueue(f: ChatFile, line: Json): void {
    f.pending.push(safeLine(line) + "\n");
    if (f.timer !== null) return;
    f.timer = setTimeout(() => {
      f.timer = null;
      void queueWork(f, () => flushFile(f));
    }, FLUSH_MS);
  }

  function appendLine(myMid: string, chat: string, line: Json): void {
    if (!storable(myMid, chat)) return;
    const f = fileFor(myMid, chat);
    if (f.loaded) applyLine(f.recs, f.order, f.seen, line);
    enqueue(f, line);
  }

  function visibleRecord(
    myMid: string,
    chat: string,
    rec: Json | undefined,
  ): boolean {
    if (!rec || rec._deleted === true) return false;
    return !opts.shouldKeep || opts.shouldKeep(myMid, chat, rec);
  }

  return {
    append(myMid, chat, raws) {
      const validTarget = storable(myMid, chat);
      const f = validTarget ? fileFor(myMid, chat) : null;
      const out: Json[] = [];
      const written: Json[] = [];
      for (const raw of raws) {
        const line: Json = { chatMid: chat, ...(raw as Json) };
        if (opts.shouldKeep && !opts.shouldKeep(myMid, chat, line)) continue;
        const id = messageIdOf(line);
        const loadedRec = f?.loaded && id ? f.recs.get(id) : undefined;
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
        appendLine(myMid, chat, line);
        out.push(line);
        if (validTarget) written.push(line);
      }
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
          opts.onWrite.onPlain(myMid, chat, id, fields);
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
        reactionType: { predefinedReactionType: type },
      }));
      appendLine(myMid, chat, { chatMid: chat, id, _reactions: list });
    },
    async get(myMid, chat, id) {
      if (!storable(myMid, chat) || !id) return null;
      const f = fileFor(myMid, chat);
      await openFile(f);
      const rec = f.recs.get(id);
      return visibleRecord(myMid, chat, rec) ? rec! : null;
    },
    async tail(myMid, chat, count) {
      if (!storable(myMid, chat)) return null;
      const f = fileFor(myMid, chat);
      await openFile(f);
      if (!f.order.length) return null;
      const want = Math.max(1, count);
      const picked: Json[] = [];
      for (let i = f.order.length - 1; i >= 0 && picked.length < want; i--) {
        const rec = f.recs.get(f.order[i]);
        if (visibleRecord(myMid, chat, rec)) picked.push(rec!);
      }
      if (!picked.length) return null;
      return picked.reverse();
    },
    async pageBefore(myMid, chat, anchorId, count) {
      if (!storable(myMid, chat)) return null;
      const f = fileFor(myMid, chat);
      await openFile(f);
      let at = f.order.indexOf(anchorId);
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
    async deleteChat(myMid, chat) {
      if (!storable(myMid, chat)) return [];
      const f = fileFor(myMid, chat);
      if (f.timer !== null) {
        clearTimeout(f.timer);
        f.timer = null;
      }
      if (f.loading) await f.loading;
      const ids = new Set<string>(f.recs.keys());
      for (const rawLine of f.pending) {
        const parsed = parseJsonlLine(rawLine.trim());
        const id = parsed ? messageIdOf(parsed) : "";
        if (id) ids.add(id);
      }
      f.pending = [];
      f.order = [];
      f.seen.clear();
      f.recs.clear();
      f.loaded = true;
      await queueWork(f, async () => {
        try {
          const text = await Deno.readTextFile(f.path);
          for (const line of text.split("\n")) {
            const t = line.trim();
            if (!t) continue;
            const parsed = parseJsonlLine(t);
            const id = parsed ? messageIdOf(parsed) : "";
            if (id) ids.add(id);
          }
        } catch { /* file may not exist yet */ }
        await Deno.remove(f.path).catch(() => {});
        await Deno.remove(`${f.path}.tmp`).catch(() => {});
        f.diskLines = 0;
      });
      if (files.get(f.key) === f) files.delete(f.key);
      if (opts.onWrite?.onDeleteChat) {
        try {
          opts.onWrite.onDeleteChat(myMid, chat);
        } catch { /* index failures never break local deletes */ }
      }
      return [...ids];
    },
    async flush() {
      for (const f of files.values()) {
        if (f.timer !== null) {
          clearTimeout(f.timer);
          f.timer = null;
          void queueWork(f, () => flushFile(f));
        }
        await f.writing;
      }
    },
  };
}
