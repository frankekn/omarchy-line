/**
 * Local search and recalled-message command handlers.
 *
 * Both commands share the serialized index flush/sync queue, but never call
 * LINE. The socket supplies current account and chat-order state while this
 * module owns request dispatch and result shaping.
 */
import type { RecalledRecord } from "./index.ts";
import type { MessageStore } from "./store.ts";
import {
  type SearchArgs,
  searchArgs,
  searchMessages,
  type SearchResult,
} from "./search.ts";
import { errorLine } from "./text.ts";
import type { Json } from "./types.ts";

interface QueryIndex {
  syncAccount(myMid: string, messagesRoot: string): Promise<void>;
  search(
    myMid: string,
    args: SearchArgs,
    isHidden: (chat: string) => boolean,
  ): SearchResult;
  listRecalled(
    myMid: string,
    opts?: { chat?: string; messageId?: string; limit?: number },
  ): RecalledRecord[];
}

export interface QueryCommandDeps {
  messageStore: Pick<MessageStore, "flush">;
  messageIndex: QueryIndex;
  messagesRoot: string;
  isCurrent: () => boolean;
  myMid: () => string;
  chatOrder: () => string[];
  isChatMid: (mid: string) => boolean;
  isHidden: (chat: string) => boolean;
  isMessageHidden: (
    me: string,
    chat: string,
    id: string,
    time: number,
  ) => boolean;
  nameOf: (mid: string) => string | undefined;
}

let queryQueue: Promise<unknown> = Promise.resolve();

function searchReply(
  result: SearchResult,
  nameOf: QueryCommandDeps["nameOf"],
): Json {
  return {
    ok: true,
    data: {
      results: result.hits.map((hit) => {
        const name = nameOf(hit.from);
        return name ? { ...hit, fromName: name } : hit;
      }),
      partial: result.partial,
      more: result.more,
      scanned: result.scanned,
    },
  };
}

async function runSearch(
  req: Json,
  deps: QueryCommandDeps,
): Promise<Json> {
  const args = searchArgs(req);
  if ("error" in args) return { ok: false, error: args.error };
  const myMid = deps.myMid();
  const run = queryQueue.then(async () => {
    if (!deps.isCurrent()) return null;
    await deps.messageStore.flush();
    if (!deps.isCurrent()) return null;
    try {
      await deps.messageIndex.syncAccount(myMid, deps.messagesRoot);
      if (!deps.isCurrent()) return null;
      return deps.messageIndex.search(myMid, args, deps.isHidden);
    } catch (error) {
      if (!deps.isCurrent()) return null;
      console.error("[index] search fallback:", errorLine(error));
      return await searchMessages({
        root: deps.messagesRoot,
        myMid,
        order: deps.chatOrder(),
        isHidden: deps.isHidden,
        isMessageHidden: deps.isMessageHidden,
      }, args);
    }
  });
  queryQueue = run.catch(() => {});
  const result = await run;
  if (!result || !deps.isCurrent()) return { ok: false, error: "尚未登入" };
  // A marker can be committed while the fallback scans a sibling chat.
  result.hits = result.hits.filter((row) =>
    !deps.isMessageHidden(myMid, row.chat, row.id, row.time)
  );
  // A deletion after a bounded scan can remove even the last cursor.
  if (!result.hits.length && result.more) {
    result.more = false;
    result.partial = true;
  }
  return searchReply(result, deps.nameOf);
}

async function runRecalled(
  req: Json,
  deps: QueryCommandDeps,
): Promise<Json> {
  let chat: string | undefined;
  if (req.chat !== undefined && req.chat !== null && req.chat !== "") {
    const mid = String(req.chat);
    if (!deps.isChatMid(mid)) {
      return { ok: false, error: "不支援的聊天室" };
    }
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
  const myMid = deps.myMid();
  const run = queryQueue.then(async () => {
    if (!deps.isCurrent()) return null;
    await deps.messageStore.flush();
    if (!deps.isCurrent()) return null;
    await deps.messageIndex.syncAccount(myMid, deps.messagesRoot);
    if (!deps.isCurrent()) return null;
    return deps.messageIndex.listRecalled(myMid, { chat, messageId, limit });
  });
  queryQueue = run.catch(() => {});
  const rows = await run;
  if (!rows || !deps.isCurrent()) return { ok: false, error: "尚未登入" };
  return {
    ok: true,
    data: {
      results: rows.filter((row) =>
        !deps.isMessageHidden(myMid, row.chat, row.id, row.time)
      ).map((row) => {
        const name = deps.nameOf(row.from);
        return name ? { ...row, fromName: name } : row;
      }),
    },
  };
}

/** Returns null for commands outside local query ownership. */
export function handleQueryCommand(
  req: Json,
  deps: QueryCommandDeps,
): Promise<Json> | null {
  const cmd = String(req.cmd ?? "");
  if (cmd === "search") return runSearch(req, deps);
  if (cmd === "recalled") return runRecalled(req, deps);
  return null;
}
