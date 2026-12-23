/**
 * What happened in a group, from a CHATEVENT message: someone joined, left,
 * was invited or removed, renamed the group or set an announcement.
 *
 * LINE sends no text for these. `contentMetadata.LOC_KEY` names the event and
 * `LOC_ARGS` holds its arguments: fields split by U+001E, and people within a
 * field split by U+001F. Only layouts seen in the wild are read. Anything
 * else stays undecoded, so a client says "unsupported" instead of guessing.
 *
 * Dependency direction: leaf module, types only.
 */
import type { Json, PluginChatEvent } from "./types.ts";

const MEMBER = /^u[0-9a-f]{32}$/;
/** The first few are named; the rest are only counted. */
const MAX_NAMED_MEMBERS = 5;
const MAX_NAME_CHARS = 200;

interface RawChatEvent {
  kind: PluginChatEvent["kind"];
  actor: string;
  members?: string[];
  name?: string;
}

/** A person, or nothing at all: a mid must never reach the screen. */
function shownName(name: string): string {
  return name.length <= MAX_NAME_CHARS && name.trim() &&
      !/[ucr][0-9a-f]{32}/i.test(name) && !/\p{Cc}/u.test(name)
    ? name.trim()
    : "";
}

function parseChatEvent(meta: Json, from: string): RawChatEvent | null {
  const key = meta.LOC_KEY, args = meta.LOC_ARGS;
  if (typeof key !== "string") return null;
  const sender = MEMBER.test(from) ? from : "";
  switch (key) {
    // The one event about an argument rather than the sender.
    case "C_MA":
      return typeof args === "string" && MEMBER.test(args)
        ? { kind: "announcement", actor: args }
        : null;
    case "C_MJ":
    case "A_MJ":
    case "A_MC":
      return sender ? { kind: "join", actor: sender } : null;
    case "C_ML":
    case "A_ML":
      return sender ? { kind: "leave", actor: sender } : null;
  }
  if (!sender || typeof args !== "string" || args.length > 8192) return null;
  const fields = args.split("\x1e");
  const people = fields.flatMap((field) => field.split("\x1f"));
  switch (key) {
    case "C_MI":
    case "C_GI":
    case "A_MI":
    case "C_IC": {
      // The inviter, then everyone they invited.
      const members = people.slice(1);
      return fields.length === 2 && members.length > 0 &&
          people.every((mid) => MEMBER.test(mid))
        ? {
          kind: key === "C_IC" ? "cancelInvite" : "invite",
          actor: sender,
          members,
        }
        : null;
    }
    case "C_MR":
    case "A_MR": {
      // The removed person; the one who removed them may be repeated.
      const removed = people.filter((mid) => mid !== sender);
      return removed.length === 1 && MEMBER.test(removed[0])
        ? { kind: "remove", actor: sender, members: removed }
        : null;
    }
    case "C_PN": {
      const name = shownName(fields.slice(1).join("\x1e"));
      return fields.length === 2 && name
        ? { kind: "rename", actor: sender, name }
        : null;
    }
  }
  return null;
}

/** The people an event names besides its sender, to look up in one batch. */
export function chatEventPeople(meta: Json, from: string): string[] {
  const event = parseChatEvent(meta, from);
  if (!event) return [];
  return [event.actor, ...event.members?.slice(0, MAX_NAMED_MEMBERS) ?? []]
    .filter((mid) => mid !== from);
}

/**
 * Reads the event and the names in it. Null when it is not a known one.
 * `knownName` must not ask LINE: a page can hold hundreds of members, and one
 * lookup each would be a burst. Unknown ones are counted.
 */
export async function readChatEvent(
  meta: Json,
  from: string,
  nameOf: (mid: string) => Promise<string>,
  knownName: (mid: string) => Promise<string> | string,
): Promise<PluginChatEvent | null> {
  const event = parseChatEvent(meta, from);
  if (!event) return null;
  const named = event.members?.slice(0, MAX_NAMED_MEMBERS) ?? [];
  const [actor, ...members] = await Promise.all(
    [nameOf(event.actor), ...named.map(knownName)].map(async (name) =>
      shownName(await name)
    ),
  );
  if (event.kind === "rename") {
    return { kind: event.kind, actor, name: event.name ?? "" };
  }
  if (
    event.kind === "invite" || event.kind === "cancelInvite" ||
    event.kind === "remove"
  ) {
    return {
      kind: event.kind,
      actor,
      members,
      count: event.members?.length ?? 0,
    };
  }
  return { kind: event.kind, actor };
}

/** The Chinese line for a client that does not translate the event itself. */
export function chatEventText(event: PluginChatEvent): string {
  const actor = event.actor || "成員";
  switch (event.kind) {
    case "announcement":
      return `${actor}設定了公告`;
    case "join":
      return `${actor}加入了群組`;
    case "leave":
      return `${actor}退出了群組`;
    case "rename":
      return `${actor}將群組名稱改為「${event.name}」`;
  }
  const known = event.members.filter(Boolean);
  const people = known.length === event.count
    ? known.join("、")
    : known.length
    ? `${known.join("、")}等 ${event.count} 人`
    : event.count === 1
    ? "一位成員"
    : `${event.count} 位成員`;
  if (event.kind === "invite") return `${actor}邀請${people}加入群組`;
  if (event.kind === "cancelInvite") return `${actor}取消了對${people}的邀請`;
  return `${actor}將${people}移出了群組`;
}
