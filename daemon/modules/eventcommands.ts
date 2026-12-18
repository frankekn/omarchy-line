/**
 * Durable event query and subscription command handlers.
 *
 * The socket keeps the logged-in admission gate and the live broadcast queue.
 * This module owns request validation, event-log paging, and subscription
 * filter installation.
 */
import type { EventLog } from "./eventlog.ts";
import { errorLine } from "./text.ts";
import type { Json } from "./types.ts";

export interface EventPushFilter {
  chat?: string;
  kinds?: ReadonlySet<string>;
  includeChats: boolean;
}

export interface EventCommandDeps {
  eventLog: Pick<EventLog, "since">;
  liveSeq?: number | null;
  bootId: string;
  isChatMid: (mid: string) => boolean;
  setFilter?: (filter: EventPushFilter | null) => void;
}

interface EventQuery {
  sinceSeq: number;
  limit: number;
  chat?: string;
  kinds?: string[];
  includeChats: boolean;
}

const EVENT_COMMANDS = new Set(["events", "subscribe"]);

export function parseEventQuery(
  req: Json,
  isChatMid: (mid: string) => boolean,
): EventQuery | { error: string } {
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

/**
 * Returns null for commands outside this family so socket.ts can retain its
 * existing dispatch order and session gate.
 */
export function handleEventCommand(
  req: Json,
  deps: EventCommandDeps,
): Promise<Json> | null {
  const cmd = String(req.cmd ?? "");
  if (!EVENT_COMMANDS.has(cmd)) return null;

  const query = parseEventQuery(req, deps.isChatMid);
  if ("error" in query) {
    return Promise.resolve({ ok: false, error: query.error });
  }

  let page: ReturnType<EventLog["since"]>;
  try {
    page = deps.eventLog.since(query.sinceSeq, {
      limit: query.limit,
      chat: query.chat,
      kinds: query.kinds,
    });
  } catch (error) {
    return Promise.resolve({ ok: false, error: errorLine(error) });
  }

  if (cmd === "subscribe" && deps.setFilter) {
    deps.setFilter({
      chat: query.chat,
      kinds: query.kinds ? new Set(query.kinds) : undefined,
      includeChats: query.includeChats,
    });
  }
  return Promise.resolve({
    ok: true,
    // A failed record can leave SQLite behind the in-memory event stream.
    // Do not certify an empty replay as current in that case.
    data: {
      ...page,
      bootId: deps.bootId,
      truncated: page.truncated ||
        (deps.liveSeq !== undefined && page.lastSeq !== deps.liveSeq),
    },
  });
}
