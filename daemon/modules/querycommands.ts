/**
 * Local search, recalled-message and chat-media command handlers.
 *
 * The commands share the serialized index flush/sync queue, but never call
 * LINE. The socket supplies current account and chat-order state while this
 * module owns request dispatch and result shaping.
 */
import type { MediaRow, RecalledRecord } from "./index.ts";
import type { MessageStore } from "./store.ts";
import {
  type SearchArgs,
  searchArgs,
  searchMessages,
  type SearchResult,
} from "./search.ts";
import { errorLine } from "./text.ts";
import type { Json, PluginChatMedia } from "./types.ts";

const CHAT_MEDIA_LIMIT_DEFAULT = 60;
const CHAT_MEDIA_LIMIT_MAX = 100;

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
  listMedia(
    myMid: string,
    chat: string,
    before: { time: number; id: string } | null,
    limit: number,
  ): { rows: MediaRow[]; more: boolean };
}

export interface QueryCommandDeps {
  messageStore: Pick<MessageStore, "flush" | "get">;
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
  /** A recall can reach memory while a page is being read. */
  isRecalled: (id: string) => boolean;
  /** null for a record that is not a picture or video, or was recalled. */
  toChatMedia: (record: Json) => Promise<PluginChatMedia | null>;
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

/** `<time>:<message id>` of the last row, so equal times never skip one. */
function mediaCursor(
  raw: unknown,
): { time: number; id: string } | null | undefined {
  if (raw === undefined || raw === null || raw === "") return null;
  const match = typeof raw === "string"
    ? /^(\d{1,15}):([A-Za-z0-9_-]{1,128})$/.exec(raw)
    : null;
  return match ? { time: Number(match[1]), id: match[2] } : undefined;
}

async function runChatMedia(
  req: Json,
  deps: QueryCommandDeps,
): Promise<Json> {
  const chat = String(req.chat ?? "");
  if (!deps.isChatMid(chat)) return { ok: false, error: "不支援的聊天室" };
  const before = mediaCursor(req.before);
  if (before === undefined) return { ok: false, error: "before 不對" };
  const limit = typeof req.limit === "number" && Number.isFinite(req.limit)
    ? Math.max(1, Math.min(CHAT_MEDIA_LIMIT_MAX, Math.trunc(req.limit)))
    : CHAT_MEDIA_LIMIT_DEFAULT;
  const myMid = deps.myMid();
  const run = queryQueue.then(async () => {
    if (!deps.isCurrent()) return null;
    await deps.messageStore.flush();
    if (!deps.isCurrent()) return null;
    await deps.messageIndex.syncAccount(myMid, deps.messagesRoot);
    if (!deps.isCurrent()) return null;
    return deps.messageIndex.listMedia(myMid, chat, before, limit);
  });
  queryQueue = run.catch(() => {});
  const page = await run;
  if (!page) return { ok: false, error: "尚未登入" };
  // The archive has what the index leaves out: the expiry and the preview.
  const records: (Json | null)[] = [];
  for (const row of page.rows) {
    if (!deps.isCurrent()) return { ok: false, error: "尚未登入" };
    records.push(await deps.messageStore.get(myMid, chat, row.id));
  }
  const media = await Promise.all(
    records.map((record) => record ? deps.toChatMedia(record) : null),
  );
  if (!deps.isCurrent()) return { ok: false, error: "尚未登入" };
  const items: Json[] = [];
  page.rows.forEach((row, i) => {
    const item = media[i];
    if (
      !item || deps.isRecalled(row.id) ||
      deps.isMessageHidden(myMid, chat, row.id, row.time)
    ) return;
    const fromName = deps.nameOf(row.from);
    items.push({
      id: row.id,
      time: row.time,
      ...(fromName ? { fromName } : {}),
      ...item,
    });
  });
  const last = page.rows.at(-1);
  return {
    ok: true,
    data: {
      items,
      nextCursor: page.more && last ? `${last.time}:${last.id}` : null,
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
  if (cmd === "chatMedia") return runChatMedia(req, deps);
  return null;
}
