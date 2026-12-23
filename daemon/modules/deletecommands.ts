/**
 * Local-only deletion command handlers (`deleteChat`, `deleteMessage`).
 *
 * Deletion never contacts LINE servers or invokes `unsend`; it persists
 * `deleted.json` tombstones, strips JSONL/SQLite/media artifacts, updates
 * live chat state, and emits durable `deleteChat` / `deleteMessage` events.
 * A tombstone that cannot be written is taken back and nothing is erased.
 */
import type { Client } from "@evex/linejs";
import { pooledMap } from "../pool.ts";
import type { ChatDeletion } from "./deletes.ts";
import { idCompare, SEGMENT_RE } from "./jsonl.ts";
import type { DeletedArchive } from "./store.ts";
import { UNSENT_TEXT } from "./text.ts";
import type {
  Json,
  MessageCursor,
  PluginChat,
  PluginEvent,
  PluginMessage,
  TalkMsg,
} from "./types.ts";

export interface DeleteCommandDeps {
  owner: Client;
  generation: number;
  mediaDir: string;
  myMid(): string;
  isChatMid(mid: string): boolean;
  sessionIsCurrent(owner: Client, generation: number): boolean;
  chats(): PluginChat[];
  setChats(next: PluginChat[]): void;
  bumpChatsRevision(changed?: PluginChat): void;
  writeState(): Promise<void>;
  pushEvent(ev: Omit<PluginEvent, "seq" | "at">): PluginEvent;
  localDeletes: {
    deleteChat(
      myMid: string,
      chat: string,
      cutoff: { deletedAt: number; lastId?: string },
    ): ChatDeletion;
    deleteMessage(myMid: string, chat: string, messageId: string): boolean;
    undoDeleteMessage(myMid: string, chat: string, messageId: string): void;
    isMessageHidden(
      myMid: string,
      chat: string,
      messageId: string,
      time: number,
    ): boolean;
    save(): Promise<boolean>;
  };
  messageStore: {
    tail(myMid: string, chat: string, count: number): Promise<Json[] | null>;
    deleteChat(
      myMid: string,
      chat: string,
      beforeRemove?: (ids: ReadonlySet<string>) => Promise<boolean>,
    ): Promise<DeletedArchive>;
    deleteMessage(myMid: string, chat: string, id: string): void;
  };
  draftStore: {
    list(chat: string): { suggestions: Array<{ id: string }> };
    clearDraft(chat: string): boolean;
    dismiss(chat: string, id: string): unknown;
    save(): Promise<void>;
  };
  setHidden(mid: string, on: boolean): boolean;
  saveHidden(): Promise<void>;
  pinnedChats: {
    set(mid: string, on: boolean): boolean;
    save(): Promise<void>;
  };
  mutedChats: { set(mid: string, on: boolean): boolean; save(): Promise<void> };
  categoryStore: { forget(chat: string): boolean; save(): Promise<void> };
  cursors: Map<string, MessageCursor>;
  unsentBeforePublication: ReadonlyMap<string, boolean>;
  protectUnsentBeforePublication(
    id: string,
    owner: Client,
    generation: number,
  ): () => void;
  readRanges: Map<string, unknown>;
  chatSummaryStore: {
    summaryCache: Map<string, unknown>;
    chatSummaryMessageIds: Map<string, string>;
  };
  dirtyMids: { delete(chat: string): void };
  publishedHistory: Map<string, unknown>;
  rawsById: Map<string, unknown>;
  replySources: Map<string, unknown>;
  reactionsByMessage: Map<string, unknown>;
  isMe(mid: string): boolean;
  wrap(raw: TalkMsg["raw"], owner: Client): Promise<TalkMsg>;
  toPluginMessage(
    tm: TalkMsg,
    chat: string,
    hasUnread: boolean,
    owner: Client,
    generation: number,
    localOnly?: boolean,
  ): Promise<PluginMessage>;
  pushedPreviewText(
    pm: PluginMessage,
    raw: TalkMsg["raw"],
    mine: boolean,
  ): string;
}

const MARKER_NOT_SAVED = "刪除紀錄寫不進磁碟，沒有刪除";
const FILES_LEFT = "已從清單刪除，但有些本機檔案刪不掉";
const MEDIA_LEFT = "訊息已刪除，但有些本機媒體檔刪不掉";

const DELETE_COMMANDS = new Set(["deleteChat", "deleteMessage"]);

async function removeIfPresent(
  path: string,
  options?: Deno.RemoveOptions,
): Promise<boolean> {
  try {
    await Deno.remove(path, options);
  } catch (e) {
    return e instanceof Deno.errors.NotFound;
  }
  return true;
}

/** False when a cached file is still on disk. */
export async function removeCachedMessageMedia(
  mediaDir: string,
  messageId: string,
): Promise<boolean> {
  if (!SEGMENT_RE.test(messageId)) return true;
  const targets = [
    `${mediaDir}/${messageId}`,
    `${mediaDir}/${messageId}.thumb.jpg`,
    `${mediaDir}/${messageId}.web.jpg`,
    `${mediaDir}/${messageId}-preview`,
    `${mediaDir}/${messageId}-preview.thumb.jpg`,
    `${mediaDir}/${messageId}-preview.web.jpg`,
  ];
  const removed = await Promise.all(targets.map((p) => removeIfPresent(p)));
  return removed.every(Boolean);
}

/** Every cached picture, video and file of one chat. */
export async function removeChatMedia(
  mediaDir: string,
  chat: string,
  ids: Iterable<string>,
  current: () => boolean = () => true,
): Promise<boolean> {
  let removed = true;
  await pooledMap(
    [...ids],
    8,
    async (id) => {
      if (!await removeCachedMessageMedia(mediaDir, id)) removed = false;
    },
    current,
  );
  if (!current()) return false;
  const albums = `${mediaDir}/albums/${chat}`;
  return await removeIfPresent(albums, { recursive: true }) && removed;
}

/** Returns null for commands outside the local-delete family. */
export function handleDeleteCommand(
  req: Json,
  deps: DeleteCommandDeps,
): Promise<Json> | null {
  const cmd = String(req.cmd ?? "");
  if (!DELETE_COMMANDS.has(cmd)) return null;
  return runDeleteCommand(cmd, req, deps);
}

async function runDeleteCommand(
  cmd: string,
  req: Json,
  deps: DeleteCommandDeps,
): Promise<Json> {
  const chat = String(req.chat ?? "");
  if (!chat) return { ok: false, error: "沒有指定是哪一間聊天室" };
  if (!deps.isChatMid(chat)) return { ok: false, error: "不支援的聊天室" };
  const myMid = deps.myMid();
  const current = () =>
    deps.sessionIsCurrent(deps.owner, deps.generation) &&
    deps.myMid() === myMid;
  const retired = { ok: false, error: "尚未登入" };
  if (!myMid || !current()) return retired;

  if (cmd === "deleteChat") {
    const existingRow = deps.chats().find((r) => r.mid === chat);
    const tailRows = await deps.messageStore.tail(myMid, chat, 1);
    if (!current()) return retired;
    const candidates = [
      deps.chatSummaryStore.chatSummaryMessageIds.get(chat),
      deps.cursors.get(`box:${chat}`)?.messageId.toString(),
      tailRows?.length ? String(tailRows[0].id ?? "") : undefined,
    ].filter((v): v is string => Boolean(v && SEGMENT_RE.test(v)));
    let lastId: string | undefined;
    for (const cand of candidates) {
      if (!lastId || idCompare(cand, lastId) > 0) lastId = cand;
    }
    const deletedAt = Math.max(Date.now(), Number(existingRow?.lastTime ?? 0));
    const deletion = deps.localDeletes.deleteChat(myMid, chat, {
      deletedAt,
      lastId,
    });
    if (!await deps.localDeletes.save()) {
      deletion.undo();
      // A save queued meanwhile may have written the marker.
      void deps.localDeletes.save();
      return current() ? { ok: false, error: MARKER_NOT_SAVED } : retired;
    }
    if (!current()) return retired;
    // Drafts are outside the startup cleanup, so they go before the slow part.
    const chatDrafts = deps.draftStore.list(chat);
    let draftDirty = deps.draftStore.clearDraft(chat);
    for (const s of chatDrafts.suggestions) {
      if (deps.draftStore.dismiss(chat, s.id)) draftDirty = true;
    }
    if (draftDirty) await deps.draftStore.save();
    if (!current()) return retired;
    let mediaRemoved = true;
    const archive = await deps.messageStore.deleteChat(
      myMid,
      chat,
      async (ids) => {
        mediaRemoved = await removeChatMedia(deps.mediaDir, chat, ids, current);
        // A session change stops here. The archive still lists what is left.
        return current();
      },
    );
    if (archive.removed) {
      deletion.cleaned();
      void deps.localDeletes.save();
    }
    if (!current()) return retired;
    if (deps.setHidden(chat, false)) await deps.saveHidden();
    if (!current()) return retired;
    if (deps.pinnedChats.set(chat, false)) await deps.pinnedChats.save();
    if (!current()) return retired;
    if (deps.mutedChats.set(chat, false)) await deps.mutedChats.save();
    if (!current()) return retired;
    if (deps.categoryStore.forget(chat)) await deps.categoryStore.save();
    if (!current()) return retired;
    for (const [k, v] of deps.cursors) {
      if (k === `box:${chat}` || v.chat === chat) deps.cursors.delete(k);
    }
    deps.readRanges.delete(chat);
    deps.chatSummaryStore.summaryCache.delete(chat);
    deps.chatSummaryStore.chatSummaryMessageIds.delete(chat);
    deps.dirtyMids.delete(chat);
    deps.publishedHistory.delete(chat);
    for (const id of archive.ids) {
      deps.rawsById.delete(id);
      deps.replySources.delete(id);
      deps.reactionsByMessage.delete(id);
    }
    deps.setChats(deps.chats().filter((r) => r.mid !== chat));
    deps.bumpChatsRevision();
    await deps.writeState();
    if (!current()) return retired;
    deps.pushEvent({ kind: "deleteChat", chat });
    if (!archive.removed || !mediaRemoved) {
      return { ok: false, error: FILES_LEFT };
    }
    return { ok: true };
  }

  const messageId = String(req.messageId ?? "").trim();
  if (!SEGMENT_RE.test(messageId)) {
    return { ok: false, error: "訊息 id 不對" };
  }
  const currentSummaryId = deps.chatSummaryStore.chatSummaryMessageIds.get(
    chat,
  );
  const added = deps.localDeletes.deleteMessage(myMid, chat, messageId);
  if (!await deps.localDeletes.save()) {
    if (added) {
      deps.localDeletes.undoDeleteMessage(myMid, chat, messageId);
      void deps.localDeletes.save();
    }
    return current() ? { ok: false, error: MARKER_NOT_SAVED } : retired;
  }
  if (!current()) return retired;
  deps.messageStore.deleteMessage(myMid, chat, messageId);
  const mediaRemoved = await removeCachedMessageMedia(deps.mediaDir, messageId);
  if (!current()) return retired;
  const prevCursor = deps.cursors.get(messageId);
  if (prevCursor && prevCursor.chat === chat) {
    deps.cursors.set(messageId, { ...prevCursor, deleted: true });
  }
  deps.rawsById.delete(messageId);
  deps.replySources.delete(messageId);
  deps.reactionsByMessage.delete(messageId);
  deps.publishedHistory.delete(chat);
  deps.chatSummaryStore.summaryCache.delete(chat);
  if (
    deps.chats().some((r) => r.mid === chat) &&
    (!currentSummaryId || currentSummaryId === messageId)
  ) {
    const prevRows = await deps.messageStore.tail(myMid, chat, 1);
    if (!current()) return retired;
    const prev = prevRows && prevRows.length ? prevRows[0] : null;
    const prevId = prev ? String(prev.id ?? "") : "";
    let lastText = "";
    let lastFrom = "";
    let lastTime: number | null = null;
    if (prev) {
      const release = deps.protectUnsentBeforePublication(
        prevId,
        deps.owner,
        deps.generation,
      );
      try {
        const tm = await deps.wrap(
          prev as unknown as TalkMsg["raw"],
          deps.owner,
        );
        if (!current()) return retired;
        const pm = await deps.toPluginMessage(
          tm,
          chat,
          false,
          deps.owner,
          deps.generation,
          true,
        );
        if (!current()) return retired;
        lastText = deps.pushedPreviewText(
          pm,
          prev as unknown as TalkMsg["raw"],
          deps.isMe(pm.from),
        );
        lastTime = pm.time;
        lastFrom = deps.isMe(pm.from) ? "我" : pm.fromName;
      } catch {
        lastText = "";
        lastFrom = "";
      } finally {
        // Consume the marker while it is still protected. Releasing can
        // immediately evict it if other conversions also hold markers.
        if (
          deps.unsentBeforePublication.has(prevId) ||
          deps.cursors.get(prevId)?.unsent
        ) {
          lastText = UNSENT_TEXT;
        }
        release();
      }
    }
    if (!current()) return retired;
    // A refresh may inspect this pair during conversion. Publish ID, time
    // and preview together, and leave a newer push untouched.
    const liveAt = deps.chats().findIndex((r) => r.mid === chat);
    const ids = deps.chatSummaryStore.chatSummaryMessageIds;
    const liveId = ids.get(chat);
    if (liveAt >= 0 && (!liveId || liveId === messageId)) {
      if (
        prevId &&
        !deps.localDeletes.isMessageHidden(
          myMid,
          chat,
          prevId,
          lastTime ?? Number(prev?.createdTime ?? 0),
        )
      ) {
        lastTime ??= Number(prev?.createdTime ?? 0);
        ids.set(chat, prevId);
      } else {
        ids.delete(chat);
        lastFrom = lastText = "";
        // With no visible predecessor, preserve the chat's list position.
        lastTime = null;
      }
      const rows = deps.chats().slice();
      rows[liveAt] = {
        ...rows[liveAt],
        lastText,
        lastTime: lastTime ?? rows[liveAt].lastTime,
        lastFrom,
      };
      const updated = rows[liveAt];
      deps.setChats(rows.sort((a, b) => b.lastTime - a.lastTime));
      deps.bumpChatsRevision(updated);
      await deps.writeState();
    }
  }
  if (!current()) return retired;
  deps.pushEvent({ kind: "deleteMessage", chat, messageId });
  return mediaRemoved ? { ok: true } : { ok: false, error: MEDIA_LEFT };
}
