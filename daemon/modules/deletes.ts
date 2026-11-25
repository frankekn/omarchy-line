/**
 * Local-only deletion state (`${STATE_DIR}/deleted.json`, mode `0600`).
 *
 * Deleting a chat or message here is strictly local to `enil` and its clients:
 * LINE's servers and other devices never hear about it, and `unsend` stays
 * untouched for recalling your own messages on LINE.
 *
 * Scoped by account `myMid`:
 * - `chats[chatMid]` keeps `{ deletedAt, lastId?, hiddenFromList }` so a deleted
 *   chat disappears from the list until a strictly newer message arrives or is
 *   sent, while retaining the pre-deletion cutoff so older history never
 *   resurrects.
 * - `messages[chatMid]` tracks individually deleted message ids (capped per
 *   account) so deleted messages never resurface from history re-fetches or
 *   reconciliations.
 *
 * Dependency direction: leaf module importing only `../atomicfile.ts` and
 * `./text.ts`.
 */
import { writeAtomic } from "../atomicfile.ts";
import { errorLine } from "./text.ts";

const SEGMENT_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_DELETED_MESSAGES_PER_ACCOUNT = 5_000;

export interface DeletedChatEntry {
  deletedAt: number;
  lastId?: string;
  hiddenFromList: boolean;
}

interface AccountBucket {
  chats: Map<string, DeletedChatEntry>;
  messages: Map<string, Set<string>>;
  messageOrder: Array<{ chat: string; id: string }>;
}

/** Numeric LINE message id comparison with lexical fallback. */
export function idCompare(a: string, b: string): number {
  let an = 0n, bn = 0n;
  try {
    an = BigInt(a);
    bn = BigInt(b);
  } catch {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return an < bn ? -1 : an > bn ? 1 : 0;
}

export interface LocalDeletesStore {
  load(path?: string): Promise<void>;
  save(path?: string): Promise<void>;
  deleteChat(
    myMid: string,
    chat: string,
    cutoff: { deletedAt: number; lastId?: string },
  ): void;
  deleteMessage(myMid: string, chat: string, messageId: string): boolean;
  isMessageHidden(
    myMid: string,
    chat: string,
    messageId: string,
    createdTime?: number,
  ): boolean;
  isBeforeChatCutoff(
    myMid: string,
    chat: string,
    messageId: string,
    createdTime?: number,
  ): boolean;
  isChatHiddenFromList(
    myMid: string,
    chat: string,
    latest?: { lastId?: string; lastTime?: number },
  ): { hidden: boolean; revived: boolean };
  reviveChat(myMid: string, chat: string): boolean;
  getChatCutoff(myMid: string, chat: string): DeletedChatEntry | null;
}

export function createLocalDeletes(defaultPath: string): LocalDeletesStore {
  const accounts = new Map<string, AccountBucket>();
  let writing: Promise<void> = Promise.resolve();

  function bucketFor(myMid: string, create = false): AccountBucket | null {
    if (!SEGMENT_RE.test(myMid)) return null;
    let bucket = accounts.get(myMid);
    if (!bucket && create) {
      bucket = { chats: new Map(), messages: new Map(), messageOrder: [] };
      accounts.set(myMid, bucket);
    }
    return bucket ?? null;
  }

  function addMessageToBucket(
    bucket: AccountBucket,
    chat: string,
    messageId: string,
  ): boolean {
    if (!SEGMENT_RE.test(chat) || !SEGMENT_RE.test(messageId)) return false;
    let set = bucket.messages.get(chat);
    if (!set) {
      set = new Set();
      bucket.messages.set(chat, set);
    }
    if (set.has(messageId)) return false;
    set.add(messageId);
    bucket.messageOrder.push({ chat, id: messageId });
    while (bucket.messageOrder.length > MAX_DELETED_MESSAGES_PER_ACCOUNT) {
      const oldest = bucket.messageOrder.shift();
      if (!oldest) break;
      const oldSet = bucket.messages.get(oldest.chat);
      oldSet?.delete(oldest.id);
      if (oldSet && oldSet.size === 0) bucket.messages.delete(oldest.chat);
    }
    return true;
  }

  function clearChatMessages(bucket: AccountBucket, chat: string): void {
    if (!bucket.messages.delete(chat)) return;
    bucket.messageOrder = bucket.messageOrder.filter((entry) =>
      entry.chat !== chat
    );
  }

  function maxId(a?: string, b?: string): string | undefined {
    const validA = a && SEGMENT_RE.test(a) ? a : undefined;
    const validB = b && SEGMENT_RE.test(b) ? b : undefined;
    if (!validA) return validB;
    if (!validB) return validA;
    return idCompare(validA, validB) >= 0 ? validA : validB;
  }

  function isAtOrBeforeChatCutoff(
    entry: DeletedChatEntry | undefined,
    messageId: string,
    createdTime?: number,
  ): boolean {
    if (!entry) return false;
    if (entry.lastId && messageId) {
      return idCompare(messageId, entry.lastId) <= 0;
    }
    return typeof createdTime === "number" && createdTime > 0 &&
      createdTime <= entry.deletedAt;
  }

  return {
    async load(path = defaultPath): Promise<void> {
      let raw: string;
      try {
        raw = await Deno.readTextFile(path);
      } catch (e) {
        if (e instanceof Deno.errors.NotFound) return;
        console.error("[deletes] read failed:", errorLine(e));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (e) {
        console.error("[deletes] unreadable file:", errorLine(e));
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      const obj = parsed as { accounts?: unknown };
      if (
        !obj.accounts || typeof obj.accounts !== "object" ||
        Array.isArray(obj.accounts)
      ) {
        return;
      }
      accounts.clear();
      for (
        const [myMid, rawBucket] of Object.entries(
          obj.accounts as Record<string, unknown>,
        )
      ) {
        if (
          !SEGMENT_RE.test(myMid) || !rawBucket ||
          typeof rawBucket !== "object" || Array.isArray(rawBucket)
        ) continue;
        const bucket = bucketFor(myMid, true)!;
        const rawObj = rawBucket as { chats?: unknown; messages?: unknown };
        if (
          rawObj.chats && typeof rawObj.chats === "object" &&
          !Array.isArray(rawObj.chats)
        ) {
          for (
            const [chat, entry] of Object.entries(
              rawObj.chats as Record<string, unknown>,
            )
          ) {
            if (
              !SEGMENT_RE.test(chat) || !entry || typeof entry !== "object" ||
              Array.isArray(entry)
            ) continue;
            const rec = entry as Record<string, unknown>;
            const deletedAt = Number(rec.deletedAt);
            const lastId = typeof rec.lastId === "string" &&
                SEGMENT_RE.test(rec.lastId)
              ? rec.lastId
              : undefined;
            bucket.chats.set(chat, {
              deletedAt: Number.isFinite(deletedAt) && deletedAt > 0
                ? Math.trunc(deletedAt)
                : 0,
              ...(lastId ? { lastId } : {}),
              hiddenFromList: rec.hiddenFromList === true,
            });
          }
        }
        if (
          rawObj.messages && typeof rawObj.messages === "object" &&
          !Array.isArray(rawObj.messages)
        ) {
          for (
            const [chat, ids] of Object.entries(
              rawObj.messages as Record<string, unknown>,
            )
          ) {
            if (!SEGMENT_RE.test(chat) || !Array.isArray(ids)) continue;
            for (const id of ids) {
              if (typeof id === "string") addMessageToBucket(bucket, chat, id);
            }
          }
        }
      }
    },

    save(path = defaultPath): Promise<void> {
      const serializedAccounts: Record<string, {
        chats: Record<string, DeletedChatEntry>;
        messages: Record<string, string[]>;
      }> = {};
      for (const [myMid, bucket] of accounts) {
        const chatsObj: Record<string, DeletedChatEntry> = {};
        for (const [chat, entry] of bucket.chats) {
          chatsObj[chat] = {
            deletedAt: entry.deletedAt,
            ...(entry.lastId ? { lastId: entry.lastId } : {}),
            hiddenFromList: entry.hiddenFromList,
          };
        }
        const messagesObj: Record<string, string[]> = {};
        for (const [chat, set] of bucket.messages) {
          if (set.size > 0) messagesObj[chat] = [...set];
        }
        if (
          Object.keys(chatsObj).length > 0 ||
          Object.keys(messagesObj).length > 0
        ) {
          serializedAccounts[myMid] = {
            chats: chatsObj,
            messages: messagesObj,
          };
        }
      }
      const text = JSON.stringify({
        version: 1,
        accounts: serializedAccounts,
      }) + "\n";
      const run = writing.then(() => writeAtomic(path, text, 0o600))
        .catch((e) => {
          console.error("[deletes] write failed:", errorLine(e));
        });
      writing = run;
      return run;
    },

    deleteChat(myMid, chat, cutoff) {
      if (!SEGMENT_RE.test(myMid) || !SEGMENT_RE.test(chat)) return;
      const bucket = bucketFor(myMid, true)!;
      const prev = bucket.chats.get(chat);
      const deletedAt = Number.isFinite(cutoff.deletedAt) &&
          cutoff.deletedAt > 0
        ? Math.trunc(cutoff.deletedAt)
        : Date.now();
      const nextDeletedAt = prev
        ? Math.max(prev.deletedAt, deletedAt)
        : deletedAt;
      const nextLastId = maxId(prev?.lastId, cutoff.lastId);
      bucket.chats.set(chat, {
        deletedAt: nextDeletedAt,
        ...(nextLastId ? { lastId: nextLastId } : {}),
        hiddenFromList: true,
      });
      clearChatMessages(bucket, chat);
    },

    deleteMessage(myMid, chat, messageId) {
      const bucket = bucketFor(myMid, true);
      if (!bucket) return false;
      return addMessageToBucket(bucket, chat, messageId);
    },

    isMessageHidden(myMid, chat, messageId, createdTime) {
      const bucket = bucketFor(myMid, false);
      if (!bucket) return false;
      if (messageId && bucket.messages.get(chat)?.has(messageId)) return true;
      return isAtOrBeforeChatCutoff(
        bucket.chats.get(chat),
        messageId,
        createdTime,
      );
    },

    isBeforeChatCutoff(myMid, chat, messageId, createdTime) {
      const bucket = bucketFor(myMid, false);
      if (!bucket) return false;
      return isAtOrBeforeChatCutoff(
        bucket.chats.get(chat),
        messageId,
        createdTime,
      );
    },

    isChatHiddenFromList(myMid, chat, latest) {
      const bucket = bucketFor(myMid, false);
      const entry = bucket?.chats.get(chat);
      if (!entry || !entry.hiddenFromList) {
        return { hidden: false, revived: false };
      }
      let isNewer = false;
      if (entry.lastId && latest?.lastId && SEGMENT_RE.test(latest.lastId)) {
        isNewer = idCompare(latest.lastId, entry.lastId) > 0;
      } else if (
        typeof latest?.lastTime === "number" &&
        latest.lastTime > entry.deletedAt
      ) {
        isNewer = true;
      }
      if (isNewer) {
        entry.hiddenFromList = false;
        return { hidden: false, revived: true };
      }
      return { hidden: true, revived: false };
    },

    reviveChat(myMid, chat) {
      const bucket = bucketFor(myMid, false);
      const entry = bucket?.chats.get(chat);
      if (!entry || !entry.hiddenFromList) return false;
      entry.hiddenFromList = false;
      return true;
    },

    getChatCutoff(myMid, chat) {
      const entry = bucketFor(myMid, false)?.chats.get(chat);
      return entry ? { ...entry } : null;
    },
  };
}
