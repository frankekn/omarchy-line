#!/usr/bin/env -S deno run --allow-read --allow-write --allow-net --allow-env
/**
 * Thin zero-dependency stdio MCP server over enil's local daemon profiles.
 *
 * Environment guardrails:
 *   ENIL_PROFILE=<name>       default profile when `profile` argument is omitted
 *   ENIL_LOCK_PROFILE=<name>  hard-lock this MCP server to one profile
 *   ENIL_READONLY=1           hide and refuse every tool that writes
 *   ENIL_AGENT_DRAFT_ONLY=1   hide and refuse every tool that writes, except suggest_draft
 *   ENIL_ALLOW_CHATS=<mids>   comma-separated chat mid allowlist for writes & drafts
 *   ENIL_AGENT_RATE_LIMIT=<N> max messages, reactions and unsends per minute (0 = unlimited)
 */
import { TextLineStream } from "@std/streams/text-line-stream";
import {
  assertCanDraft,
  assertCanSend,
  baseStateDir,
  type ControlPolicy,
  createSendRateLimiter,
  defaultSockPath,
  filterCategoriesReply,
  filterProfilesReply,
  listChatsLocal,
  MEDIA_COMMAND_TIMEOUT_MS,
  policyFromEnv,
  profilePaths,
  rateLimitStatePath,
  resolveProfile,
  sendSocketCommand,
  shouldRefundSendQuota,
  writeAll,
} from "./ctl-core.ts";

export const MCP_PROTOCOL_VERSIONS: readonly string[] = [
  "2025-11-25",
  "2025-06-18",
  "2024-11-05",
];

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const MID_RE = /^u[0-9a-f]{32}$/;

export const CHAT_ACTIONS = [
  "pin",
  "unpin",
  "mute",
  "unmute",
  "hide",
  "unhide",
];

interface PackItem {
  id: string;
  url: string;
  alt?: string;
}

type Pack<K extends string> =
  & { id: string; name: string }
  & Record<K, PackItem[]>;

function narrowPacks<K extends "stickers" | "sticons">(
  res: Record<string, unknown>,
  packageId: string,
  key: K,
): Record<string, unknown> {
  if (res.ok !== true) return res;
  const { packages, error } = res.data as {
    packages: Pack<K>[];
    error?: string;
  };
  if (!packageId) {
    return {
      ok: true,
      data: {
        packages: packages.map((pack) => ({
          id: pack.id,
          name: pack.name,
          count: pack[key].length,
        })),
        error,
      },
    };
  }
  const pack = packages.find(({ id }) => id === packageId);
  if (!pack) {
    if (error) throw new Error(error);
    const kind = key === "stickers" ? "sticker" : "emoji";
    throw new Error(`This account has no ${kind} pack "${packageId}"`);
  }
  return {
    ok: true,
    data: {
      id: pack.id,
      name: pack.name,
      [key]: pack[key].map(({ id, url, alt }) => ({ id, url, alt })),
    },
  };
}

function mentionRanges(raw: unknown, text: string): Record<string, unknown>[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("`mentions` must be a list");
  let from = 0;
  return raw.map((item: Record<string, unknown> | null) => {
    const label = String(item?.label ?? "");
    const mid = String(item?.mid ?? "");
    const all = item?.all === true;
    if (!label || all === (mid !== "")) {
      throw new Error(
        "Each mention needs a `label`, and either `mid` or `all`",
      );
    }
    if (mid && !MID_RE.test(mid)) {
      throw new Error(`"${mid}" is not a member mid; see list_members`);
    }
    const start = text.indexOf(label, from);
    if (start < 0) {
      throw new Error(
        `"${label}" is not in the text, or not in the order of \`mentions\``,
      );
    }
    from = start + label.length;
    return { start, end: from, ...(all ? { all } : { mid }) };
  });
}

type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | {
    type: "resource";
    resource:
      & { uri: string; mimeType: string }
      & ({ text: string } | { blob: string });
  };

export interface McpFiles {
  read(
    profile: string,
    path: string,
  ): Promise<{ mimeType: string; bytes: Uint8Array }>;
  send<T>(
    profile: string,
    name: string,
    bytes: Uint8Array<ArrayBuffer>,
    send: (path: string) => Promise<T>,
  ): Promise<T>;
}

function plainText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function mediaContent(
  uri: string,
  { mimeType, bytes }: { mimeType: string; bytes: Uint8Array },
): McpContent {
  if (mimeType.startsWith("image/")) {
    return { type: "image", data: bytes.toBase64(), mimeType };
  }
  const text = /^(text\/|application\/octet-stream)/.test(mimeType)
    ? plainText(bytes)
    : null;
  return {
    type: "resource",
    resource: text === null
      ? { uri, mimeType, blob: bytes.toBase64() }
      : { uri, mimeType: "text/plain", text },
  };
}

function fileBytes(
  args: Record<string, unknown>,
): Uint8Array<ArrayBuffer> {
  const { text, data } = args;
  if ((typeof text === "string") === (typeof data === "string")) {
    throw new Error("send_file needs either `text` or `data`");
  }
  if (typeof text === "string") return new TextEncoder().encode(text);
  try {
    return Uint8Array.fromBase64(String(data));
  } catch {
    throw new Error("`data` is not base64");
  }
}

export interface McpDeps {
  baseDir: string;
  policy: ControlPolicy;
  defaultEnvProfile?: string;
  sendCommand?: typeof sendSocketCommand;
  now?: () => number;
  /**
   * False for a client on another machine: a path in `send_file` would let it
   * send any file the daemon can read, and it cannot open a path the download
   * tools answer with. Files then travel inside the messages, through the
   * `McpFiles` of each request. Paths under `baseDir` are left out of every
   * reply.
   */
  hostFiles?: boolean;
}

function profileProp(locked: boolean): Record<string, unknown> {
  if (locked) return {};
  return {
    profile: {
      type: "string",
      description:
        "Profile name (e.g. 'default', 'stella'). Defaults to ENIL_PROFILE or 'default'.",
    },
  };
}

export function mcpTools(
  policy: ControlPolicy,
  hostFiles = true,
): McpTool[] {
  const locked = policy.lockedProfile !== null;
  const tools: McpTool[] = [];
  if (!locked) {
    tools.push({
      name: "list_profiles",
      description:
        "List all configured LINE profiles with login status, account display name, mid, and unread count.",
      inputSchema: { type: "object", properties: {} },
    });
  }
  tools.push(
    {
      name: "list_chats",
      description:
        "Read cached chat list locally (zero network cost). Filter with unread, query, and limit to save context.",
      inputSchema: {
        type: "object",
        properties: {
          ...profileProp(locked),
          unread: { type: "boolean", description: "Only return unread chats." },
          hidden: {
            type: "boolean",
            description: "Return the hidden chats instead of the others.",
          },
          query: {
            type: "string",
            description:
              "Filter by chat name, last message text, sender, or mid.",
          },
          limit: {
            type: "integer",
            description: "Max chats to return (default 50, 0 for all).",
          },
        },
      },
    },
    {
      name: "read_history",
      description:
        "Read recent messages for a chat without marking them as read.",
      inputSchema: {
        type: "object",
        required: ["chat"],
        properties: {
          ...profileProp(locked),
          chat: {
            type: "string",
            description: "Chat mid (e.g. u... or c...).",
          },
          limit: {
            type: "integer",
            description: "Number of messages to fetch.",
          },
          before: {
            type: "string",
            description: "Pagination cursor message id.",
          },
        },
      },
    },
    {
      name: "search_messages",
      description:
        "Search archived messages locally via SQLite/FTS5 (zero network cost, never marks read). Supports full-text query and optional chat, sender, contentType, time range, and media filters.",
      inputSchema: {
        type: "object",
        properties: {
          ...profileProp(locked),
          query: {
            type: "string",
            description:
              "Full-text query (optional when at least one filter is provided).",
          },
          chat: { type: "string", description: "Limit to a single chat mid." },
          from: { type: "string", description: "Limit to a sender mid." },
          contentType: {
            type: "string",
            enum: [
              "NONE",
              "IMAGE",
              "VIDEO",
              "AUDIO",
              "FILE",
              "STICKER",
              "LOCATION",
              "FLEX",
              "ALL",
            ],
            description: "Filter by LINE content type.",
          },
          since: {
            type: "integer",
            description: "Only messages at or after this Unix ms timestamp.",
          },
          before: {
            type: "integer",
            description:
              "Only messages strictly before this Unix ms timestamp.",
          },
          hasMedia: {
            type: "boolean",
            description: "Only return media/file messages.",
          },
          limit: {
            type: "integer",
            description: "Max hits to return (default 30, max 100).",
          },
        },
      },
    },
    {
      name: "get_events",
      description:
        "Catch up on durable daemon events after `sinceSeq` (returns `events`, `lastSeq`, `oldestSeq`, `truncated`, `streamId`). Read-only, never marks read.",
      inputSchema: {
        type: "object",
        properties: {
          ...profileProp(locked),
          sinceSeq: {
            type: "integer",
            description:
              "Return events strictly after this seq (default 0 from tail).",
          },
          chat: { type: "string", description: "Optional chat mid filter." },
          kinds: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional event kind filter (e.g. ['message','reaction','draft']).",
          },
          limit: {
            type: "integer",
            description: "Max events to return (default 200, max 1000).",
          },
        },
      },
    },
    {
      name: "list_drafts",
      description:
        "Read daemon-stored human drafts and agent suggested-draft queue (optionally filtered to one chat).",
      inputSchema: {
        type: "object",
        properties: {
          ...profileProp(locked),
          chat: { type: "string", description: "Optional chat mid filter." },
        },
      },
    },
    {
      name: "get_recalled",
      description:
        "Inspect locally archived contents of messages that were later recalled (opt-in archive query, never modifies UI or read receipts).",
      inputSchema: {
        type: "object",
        properties: {
          ...profileProp(locked),
          chat: { type: "string", description: "Optional chat mid filter." },
          messageId: {
            type: "string",
            description: "Optional specific message id.",
          },
          limit: {
            type: "integer",
            description: "Max rows to return (default 30, max 100).",
          },
        },
      },
    },
    {
      name: "download_media",
      description: hostFiles
        ? "Download and decrypt a media attachment (image/video/file/audio) to local cache and return its file path."
        : "Get a picture or file from a message and return its content. A large picture comes as a smaller JPEG; any other file can be up to 5 MB.",
      inputSchema: {
        type: "object",
        required: ["chat", "messageId"],
        properties: {
          ...profileProp(locked),
          chat: { type: "string", description: "Chat mid." },
          messageId: { type: "string", description: "Message id." },
          ...(hostFiles ? {} : {
            thumbnail: {
              type: "boolean",
              description:
                "Return the small preview instead, for example when the original has expired.",
            },
          }),
        },
      },
    },
    {
      name: "list_albums",
      description:
        "List LINE chat albums via MoaService (zero read receipt impact; returns albums and pagination cursor if truncated).",
      inputSchema: {
        type: "object",
        required: ["chat"],
        properties: {
          ...profileProp(locked),
          chat: { type: "string", description: "Chat mid." },
          refresh: {
            type: "boolean",
            description: "Bypass the 30s album list cache.",
          },
          cursor: {
            type: "string",
            description:
              "Optional pagination cursor from previous list_albums call.",
          },
        },
      },
    },
    {
      name: "list_album_photos",
      description: "List photos and videos inside a LINE chat album.",
      inputSchema: {
        type: "object",
        required: ["chat", "albumId"],
        properties: {
          ...profileProp(locked),
          chat: { type: "string", description: "Chat mid." },
          albumId: { type: "string", description: "Album identifier." },
          cursor: {
            type: "string",
            description: "Optional pagination cursor from previous call.",
          },
          limit: {
            type: "integer",
            description: "Max items per page (up to 100).",
          },
        },
      },
    },
    {
      name: "download_album_photo",
      description: hostFiles
        ? "Download an album photo or video to local cache and return its file path."
        : "Get an album photo or video and return its content. A large picture comes as a smaller JPEG; a video can be up to 5 MB.",
      inputSchema: {
        type: "object",
        required: ["chat", "albumId", "oid"],
        properties: {
          ...profileProp(locked),
          chat: { type: "string", description: "Chat mid." },
          albumId: { type: "string", description: "Album identifier." },
          oid: { type: "string", description: "Album object id (oid)." },
          sid: {
            type: "string",
            enum: ["a", "v"],
            description: "Media type ('a' image, 'v' video; defaults to 'a').",
          },
        },
      },
    },
    {
      name: "list_categories",
      description:
        "List local chat categories in display order with the chat mids in each (read-only; zero network cost).",
      inputSchema: {
        type: "object",
        properties: { ...profileProp(locked) },
      },
    },
  );
  tools.push({
    name: "list_stickers",
    description:
      "List the sticker packs this account owns, or the stickers of one pack with their picture URLs, for send_sticker.",
    inputSchema: {
      type: "object",
      properties: {
        ...profileProp(locked),
        packageId: {
          type: "string",
          description: "Pack id. Omit to list the packs.",
        },
        refresh: {
          type: "boolean",
          description:
            "True to ask LINE again, such as after the user got a new pack. A list less than 30 seconds old is returned as it is.",
        },
      },
    },
  }, {
    name: "list_emoji",
    description:
      "List the LINE emoji packs you can react with, or the emoji of one pack. In `react`, an emoji's type is sticon:<pack id>:<emoji id>.",
    inputSchema: {
      type: "object",
      properties: {
        ...profileProp(locked),
        packageId: {
          type: "string",
          description: "Pack id. Omit to list the packs.",
        },
        refresh: {
          type: "boolean",
          description:
            "True to ask LINE again, such as after the user got a new pack. A list less than 30 seconds old is returned as it is.",
        },
      },
    },
  }, {
    name: "list_media",
    description:
      "List a chat's pictures and videos, newest first. Get one with download_media.",
    inputSchema: {
      type: "object",
      required: ["chat"],
      properties: {
        ...profileProp(locked),
        chat: { type: "string", description: "Chat mid." },
        before: {
          type: "string",
          description: "The previous page's nextCursor.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Items per page (default 60).",
        },
      },
    },
  }, {
    name: "list_members",
    description:
      "List the other members of a group, with their mids and names. Rooms may have no list.",
    inputSchema: {
      type: "object",
      required: ["chat"],
      properties: {
        ...profileProp(locked),
        chat: { type: "string", description: "Group mid." },
      },
    },
  }, {
    name: "list_reactions",
    description:
      "List who reacted to a message, and with what. Load the message with read_history first, or the list can be empty.",
    inputSchema: {
      type: "object",
      required: ["chat", "messageId"],
      properties: {
        ...profileProp(locked),
        chat: { type: "string", description: "Chat mid the message is in." },
        messageId: { type: "string", description: "Message id." },
      },
    },
  });
  if (!policy.readOnly) {
    tools.push({
      name: "suggest_draft",
      description:
        "Queue a suggested reply draft in the daemon for human review/approval without sending anything to LINE.",
      inputSchema: {
        type: "object",
        required: ["chat", "text"],
        properties: {
          ...profileProp(locked),
          chat: { type: "string", description: "Target chat mid." },
          text: { type: "string", description: "Suggested reply text." },
          replyTo: {
            type: "string",
            description: "Optional message id to quote/reply to.",
          },
          note: {
            type: "string",
            description: "Optional short rationale for the human reviewer.",
          },
          by: {
            type: "string",
            description: "Optional agent identifier (default 'agent').",
          },
        },
      },
    });
    if (!policy.draftOnly) {
      tools.push(
        {
          name: "send_message",
          description: "Send a text message or reply to a LINE chat.",
          inputSchema: {
            type: "object",
            required: ["chat", "text"],
            properties: {
              ...profileProp(locked),
              chat: { type: "string", description: "Target chat mid." },
              text: { type: "string", description: "Message text." },
              replyTo: {
                type: "string",
                description: "Optional message id to quote/reply to.",
              },
              mentions: {
                type: "array",
                description:
                  "People to mention, in the order they appear in the text.",
                items: {
                  type: "object",
                  required: ["label"],
                  properties: {
                    label: {
                      type: "string",
                      description:
                        "The part of `text` that is the mention, such as @Amy. The first match after the previous mention is used.",
                    },
                    mid: {
                      type: "string",
                      description: "Member mid from list_members.",
                    },
                    all: {
                      type: "boolean",
                      description:
                        "True to mention everyone. Then leave out `mid`.",
                    },
                  },
                },
              },
            },
          },
        },
        {
          name: "send_file",
          description: hostFiles
            ? "Send a local file/image/video to a LINE chat."
            : "Send a file, picture or video to a LINE chat. Give its content in `text` or in `data`, not both. The whole request can be up to 8 MB.",
          inputSchema: {
            type: "object",
            required: hostFiles ? ["chat", "path"] : ["chat", "name"],
            properties: {
              ...profileProp(locked),
              chat: { type: "string", description: "Target chat mid." },
              ...(hostFiles
                ? {
                  path: {
                    type: "string",
                    description: "Absolute local path of the file to send.",
                  },
                }
                : {
                  name: {
                    type: "string",
                    description: "File name with its extension.",
                  },
                  text: {
                    type: "string",
                    description:
                      "Content of a text file, such as .txt or .csv.",
                  },
                  data: {
                    type: "string",
                    description: "Content of any other file, in base64.",
                  },
                }),
              original: {
                type: "boolean",
                description:
                  "True to keep the full resolution of a HEIC photo when it is converted to JPEG, unless that JPEG is too large to send. Other files are always sent unchanged.",
              },
            },
          },
        },
        {
          name: "send_sticker",
          description: "Send a sticker to a LINE chat.",
          inputSchema: {
            type: "object",
            required: ["chat", "packageId", "stickerId"],
            properties: {
              ...profileProp(locked),
              chat: { type: "string", description: "Target chat mid." },
              packageId: {
                type: "string",
                description: "Pack id from list_stickers.",
              },
              stickerId: {
                type: "string",
                description: "Sticker id from list_stickers.",
              },
              replyTo: {
                type: "string",
                description: "Optional message id to quote/reply to.",
              },
            },
          },
        },
        {
          name: "forward_media",
          description:
            "Forward a picture, video or file message to another LINE chat. For text, use send_message. If the call times out, the forward may still arrive: check read_history before you repeat it.",
          inputSchema: {
            type: "object",
            required: ["chat", "messageId", "to"],
            properties: {
              ...profileProp(locked),
              chat: {
                type: "string",
                description: "Chat mid the message is in.",
              },
              messageId: { type: "string", description: "Message id." },
              to: { type: "string", description: "Target chat mid." },
            },
          },
        },
        {
          name: "react",
          description:
            "React to a message in LINE. Replaces your earlier reaction to it.",
          inputSchema: {
            type: "object",
            required: ["chat", "messageId", "type"],
            properties: {
              ...profileProp(locked),
              chat: {
                type: "string",
                description: "Chat mid the message is in.",
              },
              messageId: { type: "string", description: "Message id." },
              type: {
                type: "string",
                description:
                  "NICE, LOVE, FUN, AMAZING, SAD or OMG; a LINE emoji as sticon:<productId>:<emojiId>, as read_history shows it; or UNDO to take yours back.",
              },
            },
          },
        },
        {
          name: "unsend_message",
          description:
            "Unsend one of your own messages in LINE. It disappears for everyone in the chat and cannot be restored. To remove it only from the daemon, use delete_message.",
          inputSchema: {
            type: "object",
            required: ["chat", "messageId"],
            properties: {
              ...profileProp(locked),
              chat: {
                type: "string",
                description: "Chat mid the message is in.",
              },
              messageId: { type: "string", description: "Message id." },
            },
          },
        },
        {
          name: "mark_read",
          description:
            "Mark a chat as read up to a message. The other people in the chat can see this. read_history never does it. `suppressed` in the answer means the daemon is set to send no read receipts, and LINE was not told.",
          inputSchema: {
            type: "object",
            required: ["chat", "messageId"],
            properties: {
              ...profileProp(locked),
              chat: { type: "string", description: "Target chat mid." },
              messageId: {
                type: "string",
                description:
                  "Id of the newest message you have read in this chat.",
              },
            },
          },
        },
        {
          name: "delete_message",
          description:
            "Delete one message locally from daemon storage/index/cache (does NOT unsend on LINE). DELETE_MEDIA_LEFT means the message is deleted but a cached file remains; do not retry.",
          inputSchema: {
            type: "object",
            required: ["chat", "messageId"],
            properties: {
              ...profileProp(locked),
              chat: { type: "string", description: "Target chat mid." },
              messageId: { type: "string", description: "Message id." },
            },
          },
        },
        {
          name: "delete_chat",
          description:
            "Delete a chat locally from daemon storage/index/drafts/media cache and remove it from list until newer messages arrive (does NOT delete on LINE). DELETE_FILES_LEFT means the chat is deleted but some files remain; do not retry.",
          inputSchema: {
            type: "object",
            required: ["chat"],
            properties: {
              ...profileProp(locked),
              chat: { type: "string", description: "Target chat mid." },
            },
          },
        },
        {
          name: "set_chat_category",
          description:
            "Put a chat into a local category (created if missing), or clear its category when `category` is omitted. Local daemon preference only; not synced with LINE.",
          inputSchema: {
            type: "object",
            required: ["chat"],
            properties: {
              ...profileProp(locked),
              chat: { type: "string", description: "Target chat mid." },
              category: {
                type: "string",
                description:
                  "Category name (1-20 characters). Omit or leave blank to clear.",
              },
            },
          },
        },
        {
          name: "rename_category",
          description:
            "Rename a local chat category. Local daemon preference only.",
          inputSchema: {
            type: "object",
            required: ["name", "to"],
            properties: {
              ...profileProp(locked),
              name: { type: "string", description: "Current name." },
              to: {
                type: "string",
                description: "New name (1-20 characters).",
              },
            },
          },
        },
        {
          name: "delete_category",
          description:
            "Delete a local chat category. Its chats stay, without a category.",
          inputSchema: {
            type: "object",
            required: ["name"],
            properties: {
              ...profileProp(locked),
              name: { type: "string", description: "Category name." },
            },
          },
        },
        {
          name: "move_category",
          description:
            "Move a local chat category to another place in the list.",
          inputSchema: {
            type: "object",
            required: ["name", "index"],
            properties: {
              ...profileProp(locked),
              name: { type: "string", description: "Category name." },
              index: {
                type: "integer",
                description: "New position, from 0.",
              },
            },
          },
        },
        {
          name: "update_chat",
          description:
            "Pin, mute or hide a chat, or undo it. Local daemon preference only; not synced with LINE. list_chats with `hidden` shows the hidden chats.",
          inputSchema: {
            type: "object",
            required: ["chat", "action"],
            properties: {
              ...profileProp(locked),
              chat: { type: "string", description: "Target chat mid." },
              action: { type: "string", enum: CHAT_ACTIONS },
            },
          },
        },
        {
          name: "set_draft",
          description:
            "Replace the shared draft in a chat's reply box, without sending it. This can overwrite what the user typed on another device: check list_drafts first. A page where the user is typing keeps the user's text. To propose a reply, use suggest_draft.",
          inputSchema: {
            type: "object",
            required: ["chat", "text"],
            properties: {
              ...profileProp(locked),
              chat: { type: "string", description: "Target chat mid." },
              text: {
                type: "string",
                description: "Draft text. Empty clears the draft.",
              },
              replyTo: {
                type: "string",
                description: "Optional message id to quote/reply to.",
              },
            },
          },
        },
        {
          name: "approve_draft",
          description: "Send a suggested draft from list_drafts to its chat.",
          inputSchema: {
            type: "object",
            required: ["chat", "draftId"],
            properties: {
              ...profileProp(locked),
              chat: { type: "string", description: "Chat mid of the draft." },
              draftId: { type: "string", description: "Suggested draft id." },
            },
          },
        },
        {
          name: "dismiss_draft",
          description: "Remove a suggested draft without sending it.",
          inputSchema: {
            type: "object",
            required: ["chat", "draftId"],
            properties: {
              ...profileProp(locked),
              chat: { type: "string", description: "Chat mid of the draft." },
              draftId: { type: "string", description: "Suggested draft id." },
            },
          },
        },
        {
          name: "sync",
          description:
            "Fetch the chat list from LINE again. New messages arrive without it. Refused while LINE restricts the account: only the user can end that pause.",
          inputSchema: {
            type: "object",
            properties: { ...profileProp(locked) },
          },
        },
        {
          name: "log_in",
          description:
            `Start a LINE login. The user then scans the QR code on the web page or panel with their phone.${
              locked ? "" : " list_profiles shows the login status."
            } Refused while LINE restricts the account.`,
          inputSchema: {
            type: "object",
            properties: { ...profileProp(locked) },
          },
        },
        {
          name: "log_out",
          description:
            "Log this daemon out of LINE. Use it only when the user asks: nobody can use LINE here until the user scans a new QR code. Refused while LINE restricts the account.",
          inputSchema: {
            type: "object",
            properties: { ...profileProp(locked) },
          },
        },
      );
      if (!locked) {
        tools.push({
          name: "add_profile",
          description:
            "Add a profile for one more LINE account. Then use log_in with it; if it does not answer yet, try again after a second. A name that was removed before comes back with its old data, unless that was purged.",
          inputSchema: {
            type: "object",
            required: ["name"],
            properties: {
              name: { type: "string", description: "New profile name." },
            },
          },
        }, {
          name: "remove_profile",
          description:
            "Remove a profile. Use it only when the user asks. Its data stays on disk; the default profile cannot be removed.",
          inputSchema: {
            type: "object",
            required: ["name"],
            properties: {
              name: { type: "string", description: "Profile name." },
            },
          },
        });
      }
    }
  }
  return tools;
}

export type McpHandler = (
  req: JsonRpcRequest,
  files?: McpFiles,
) => Promise<Record<string, unknown> | null>;

export function createMcpHandler(deps: McpDeps): McpHandler {
  const sendCmd = deps.sendCommand ?? sendSocketCommand;
  const hostFiles = deps.hostFiles ?? true;
  const hiddenDirs = async () => {
    if (hostFiles) return [];
    const real = await Deno.realPath(deps.baseDir).catch((error) => {
      if (error instanceof Deno.errors.NotFound) return deps.baseDir;
      throw error;
    });
    return [deps.baseDir, real].sort((a, b) => b.length - a.length);
  };
  const redact = (dirs: string[], text: string) =>
    dirs.reduce((out, dir) => out.replaceAll(dir, "<state>"), text);
  const withoutPaths = (dirs: string[]) => (_key: string, value: unknown) => {
    if (typeof value !== "string") return value;
    return dirs.some((dir) => `${value}/`.startsWith(`${dir}/`))
      ? undefined
      : redact(dirs, value);
  };
  const limiters = new Map<string, ReturnType<typeof createSendRateLimiter>>();
  function limiterFor(profile: string) {
    let limiter = limiters.get(profile);
    if (!limiter) {
      limiter = createSendRateLimiter(deps.policy.rateLimitPerMin, deps.now, {
        statePath: rateLimitStatePath(deps.baseDir, profile),
      });
      limiters.set(profile, limiter);
    }
    return limiter;
  }

  async function callTool(
    name: string,
    args: Record<string, unknown>,
    files?: McpFiles,
  ): Promise<{ content: McpContent[]; isError?: boolean }> {
    const dirs = await hiddenDirs();
    const requestedProfile = typeof args.profile === "string"
      ? args.profile
      : undefined;
    try {
      let result: unknown;
      let media: McpContent | undefined;
      const attachMedia = async (
        profile: string,
        uri: string,
        reply: Record<string, unknown>,
      ) => {
        if (hostFiles || reply.ok !== true) return;
        if (!files) throw new Error("This server cannot return files");
        const { path } = reply.data as { path: string };
        media = mediaContent(uri, await files.read(profile, path));
      };
      if (name === "list_profiles") {
        if (deps.policy.lockedProfile) {
          throw new Error(
            `Profile access locked to "${deps.policy.lockedProfile}" (refused "list_profiles")`,
          );
        }
        const res = await sendCmd(defaultSockPath(deps.baseDir), {
          cmd: "profilesList",
        });
        result = filterProfilesReply(deps.policy, res);
      } else if (name === "add_profile" || name === "remove_profile") {
        assertCanSend(deps.policy, name, "");
        if (deps.policy.lockedProfile) {
          throw new Error(
            `Profile access locked to "${deps.policy.lockedProfile}" (refused "${name}")`,
          );
        }
        const target = { name: String(args.name ?? "") };
        result = await sendCmd(
          defaultSockPath(deps.baseDir),
          name === "add_profile"
            ? { cmd: "profilesAdd", ...target }
            : { cmd: "profilesRemove", ...target },
        );
      } else {
        const profile = resolveProfile(
          requestedProfile,
          deps.policy,
          deps.defaultEnvProfile,
        );
        const { sock } = profilePaths(deps.baseDir, profile);
        const refresh = args.refresh === true ? { refresh: true } : {};
        if (name === "list_chats") {
          result = await listChatsLocal(deps.baseDir, profile, {
            unreadOnly: args.unread === true,
            hidden: args.hidden === true,
            query: typeof args.query === "string" ? args.query : "",
            limit:
              typeof args.limit === "number" && Number.isInteger(args.limit)
                ? args.limit
                : 50,
          });
        } else if (name === "read_history") {
          const chat = String(args.chat ?? "");
          const payload: Record<string, unknown> = {
            cmd: "history",
            chat,
            markRead: false,
          };
          if (typeof args.limit === "number") payload.count = args.limit;
          if (typeof args.before === "string" && args.before) {
            payload.before = args.before;
          }
          result = await sendCmd(sock, payload);
        } else if (name === "search_messages") {
          const payload: Record<string, unknown> = { cmd: "search" };
          if (typeof args.query === "string" && args.query !== "") {
            payload.q = args.query;
          }
          if (typeof args.chat === "string" && args.chat !== "") {
            payload.chat = args.chat;
          }
          if (typeof args.from === "string" && args.from !== "") {
            payload.from = args.from;
          }
          if (
            typeof args.contentType === "string" && args.contentType !== ""
          ) {
            payload.contentType = args.contentType;
          }
          if (typeof args.since === "number") payload.since = args.since;
          if (typeof args.before === "number") payload.before = args.before;
          if (args.hasMedia === true) payload.hasMedia = true;
          if (typeof args.limit === "number") payload.limit = args.limit;
          result = await sendCmd(sock, payload);
        } else if (name === "get_events") {
          const payload: Record<string, unknown> = { cmd: "events" };
          if (typeof args.sinceSeq === "number") {
            payload.sinceSeq = args.sinceSeq;
          }
          if (typeof args.chat === "string" && args.chat !== "") {
            payload.chat = args.chat;
          }
          if (Array.isArray(args.kinds) && args.kinds.length > 0) {
            payload.kinds = args.kinds;
          }
          if (typeof args.limit === "number") payload.limit = args.limit;
          result = await sendCmd(sock, payload);
        } else if (name === "list_drafts") {
          const payload: Record<string, unknown> = { cmd: "draftsList" };
          if (typeof args.chat === "string" && args.chat !== "") {
            payload.chat = args.chat;
          }
          result = await sendCmd(sock, payload);
        } else if (name === "get_recalled") {
          const payload: Record<string, unknown> = { cmd: "recalled" };
          if (typeof args.chat === "string" && args.chat !== "") {
            payload.chat = args.chat;
          }
          if (typeof args.messageId === "string" && args.messageId !== "") {
            payload.messageId = args.messageId;
          }
          if (typeof args.limit === "number") payload.limit = args.limit;
          result = await sendCmd(sock, payload);
        } else if (name === "download_media") {
          const messageId = String(args.messageId ?? "");
          const target = { chat: String(args.chat ?? ""), messageId };
          const reply = await sendCmd(
            sock,
            hostFiles
              ? { cmd: "download", ...target }
              : args.thumbnail === true
              ? { cmd: "preview", ...target }
              : { cmd: "download", ...target, original: true },
            MEDIA_COMMAND_TIMEOUT_MS,
          );
          await attachMedia(profile, `line:message/${messageId}`, reply);
          result = reply;
        } else if (name === "list_albums") {
          const payload: Record<string, unknown> = {
            cmd: "albumsList",
            chat: String(args.chat ?? ""),
          };
          if (args.refresh === true) payload.refresh = true;
          if (typeof args.cursor === "string" && args.cursor !== "") {
            payload.cursor = args.cursor;
          }
          result = await sendCmd(sock, payload);
        } else if (name === "list_album_photos") {
          const payload: Record<string, unknown> = {
            cmd: "albumPhotos",
            chat: String(args.chat ?? ""),
            albumId: String(args.albumId ?? ""),
          };
          if (typeof args.cursor === "string" && args.cursor !== "") {
            payload.cursor = args.cursor;
          }
          if (typeof args.limit === "number") payload.limit = args.limit;
          result = await sendCmd(sock, payload);
        } else if (name === "download_album_photo") {
          const oid = String(args.oid ?? "");
          const reply = await sendCmd(sock, {
            cmd: "albumPhoto",
            chat: String(args.chat ?? ""),
            albumId: String(args.albumId ?? ""),
            oid,
            sid: args.sid === "v" ? "v" : "a",
          }, MEDIA_COMMAND_TIMEOUT_MS);
          await attachMedia(profile, `line:album-photo/${oid}`, reply);
          result = reply;
        } else if (name === "suggest_draft") {
          const chat = String(args.chat ?? "");
          assertCanDraft(deps.policy, "suggest_draft", chat);
          const payload: Record<string, unknown> = {
            cmd: "draftSuggest",
            chat,
            text: String(args.text ?? ""),
            by: typeof args.by === "string" && args.by ? args.by : "agent",
          };
          if (typeof args.replyTo === "string" && args.replyTo !== "") {
            payload.replyTo = args.replyTo;
          }
          if (typeof args.note === "string" && args.note !== "") {
            payload.note = args.note;
          }
          result = await sendCmd(sock, payload);
        } else if (name === "send_message") {
          const chat = String(args.chat ?? "");
          assertCanSend(deps.policy, "send_message", chat);
          const replyTo = typeof args.replyTo === "string" ? args.replyTo : "";
          const text = String(args.text ?? "");
          const mentions = mentionRanges(args.mentions, text);
          const payload = {
            ...(replyTo
              ? { cmd: "reply", chat, replyTo, text }
              : { cmd: "send", chat, text }),
            ...(mentions.length ? { mentions } : {}),
          };
          result = await limiterFor(profile).withQuota(
            "send_message",
            () => sendCmd(sock, payload),
            shouldRefundSendQuota,
          );
        } else if (name === "send_file") {
          const chat = String(args.chat ?? "");
          assertCanSend(deps.policy, "send_file", chat);
          const sendPath = (path: string) =>
            limiterFor(profile).withQuota(
              "send_file",
              () =>
                sendCmd(
                  sock,
                  {
                    cmd: "sendFile",
                    chat,
                    path,
                    ...(args.original === true ? { original: true } : {}),
                  },
                  MEDIA_COMMAND_TIMEOUT_MS,
                ),
              shouldRefundSendQuota,
            );
          if (hostFiles) {
            result = await sendPath(String(args.path ?? ""));
          } else {
            if (!files) throw new Error("This server cannot accept files");
            result = await files.send(
              profile,
              String(args.name ?? ""),
              fileBytes(args),
              sendPath,
            );
          }
        } else if (name === "list_stickers") {
          result = narrowPacks(
            await sendCmd(
              sock,
              { cmd: "stickers", ...refresh },
              MEDIA_COMMAND_TIMEOUT_MS,
            ),
            typeof args.packageId === "string" ? args.packageId : "",
            "stickers",
          );
        } else if (name === "list_emoji") {
          result = narrowPacks(
            await sendCmd(
              sock,
              { cmd: "sticons", ...refresh },
              MEDIA_COMMAND_TIMEOUT_MS,
            ),
            typeof args.packageId === "string" ? args.packageId : "",
            "sticons",
          );
        } else if (name === "list_media") {
          result = await sendCmd(sock, {
            cmd: "chatMedia",
            chat: String(args.chat ?? ""),
            before: args.before,
            limit: args.limit,
          });
        } else if (name === "list_members") {
          result = await sendCmd(sock, {
            cmd: "members",
            chat: String(args.chat ?? ""),
          });
        } else if (name === "list_reactions") {
          result = await sendCmd(sock, {
            cmd: "reactions",
            chat: String(args.chat ?? ""),
            messageId: String(args.messageId ?? ""),
          });
        } else if (name === "send_sticker") {
          const chat = String(args.chat ?? "");
          assertCanSend(deps.policy, "send_sticker", chat);
          const payload: Record<string, unknown> = {
            cmd: "sendSticker",
            chat,
            packageId: String(args.packageId ?? ""),
            stickerId: String(args.stickerId ?? ""),
          };
          if (typeof args.replyTo === "string" && args.replyTo !== "") {
            payload.replyTo = args.replyTo;
          }
          result = await limiterFor(profile).withQuota(
            "send_sticker",
            () => sendCmd(sock, payload, MEDIA_COMMAND_TIMEOUT_MS),
            shouldRefundSendQuota,
          );
        } else if (name === "forward_media") {
          const to = String(args.to ?? "");
          assertCanSend(deps.policy, "forward_media", to);
          result = await limiterFor(profile).withQuota(
            "forward_media",
            () =>
              sendCmd(sock, {
                cmd: "forwardMedia",
                chat: String(args.chat ?? ""),
                messageId: String(args.messageId ?? ""),
                to,
              }, MEDIA_COMMAND_TIMEOUT_MS),
            shouldRefundSendQuota,
          );
        } else if (name === "react") {
          const chat = String(args.chat ?? "");
          assertCanSend(deps.policy, "react", chat);
          result = await limiterFor(profile).withQuota(
            "react",
            () =>
              sendCmd(sock, {
                cmd: "react",
                chat,
                messageId: String(args.messageId ?? ""),
                type: String(args.type ?? ""),
              }),
            shouldRefundSendQuota,
          );
        } else if (name === "unsend_message") {
          const chat = String(args.chat ?? "");
          assertCanSend(deps.policy, "unsend_message", chat);
          result = await limiterFor(profile).withQuota(
            "unsend_message",
            () =>
              sendCmd(sock, {
                cmd: "unsend",
                chat,
                messageId: String(args.messageId ?? ""),
              }),
            shouldRefundSendQuota,
          );
        } else if (name === "mark_read") {
          const chat = String(args.chat ?? "");
          assertCanSend(deps.policy, "mark_read", chat);
          result = await sendCmd(sock, {
            cmd: "markRead",
            chat,
            upTo: String(args.messageId ?? ""),
            force: true,
          });
        } else if (name === "delete_message") {
          const chat = String(args.chat ?? "");
          assertCanSend(deps.policy, "delete_message", chat);
          result = await sendCmd(sock, {
            cmd: "deleteMessage",
            chat,
            messageId: String(args.messageId ?? ""),
          });
        } else if (name === "delete_chat") {
          const chat = String(args.chat ?? "");
          assertCanSend(deps.policy, "delete_chat", chat);
          result = await sendCmd(sock, {
            cmd: "deleteChat",
            chat,
          });
        } else if (name === "list_categories") {
          result = filterCategoriesReply(
            deps.policy,
            await sendCmd(sock, { cmd: "categories" }),
          );
        } else if (name === "set_chat_category") {
          const chat = String(args.chat ?? "");
          assertCanSend(deps.policy, "set_chat_category", chat);
          const payload: Record<string, unknown> = {
            cmd: "setCategory",
            chat,
          };
          if (typeof args.category === "string" && args.category.trim()) {
            payload.category = args.category;
          }
          result = await sendCmd(sock, payload);
        } else if (name === "rename_category") {
          assertCanSend(deps.policy, "rename_category", "");
          result = await sendCmd(sock, {
            cmd: "renameCategory",
            name: String(args.name ?? ""),
            to: String(args.to ?? ""),
          });
        } else if (name === "delete_category") {
          assertCanSend(deps.policy, "delete_category", "");
          result = await sendCmd(sock, {
            cmd: "deleteCategory",
            name: String(args.name ?? ""),
          });
        } else if (name === "move_category") {
          assertCanSend(deps.policy, "move_category", "");
          result = await sendCmd(sock, {
            cmd: "moveCategory",
            name: String(args.name ?? ""),
            index: args.index,
          });
        } else if (name === "update_chat") {
          const chat = String(args.chat ?? "");
          const action = String(args.action ?? "");
          assertCanSend(deps.policy, "update_chat", chat);
          if (!CHAT_ACTIONS.includes(action)) {
            throw new Error(`\`action\` must be ${CHAT_ACTIONS.join(", ")}`);
          }
          result = await sendCmd(sock, { cmd: action, chat });
        } else if (name === "set_draft") {
          const chat = String(args.chat ?? "");
          assertCanSend(deps.policy, "set_draft", chat);
          if (typeof args.text !== "string") {
            throw new Error("set_draft needs `text`");
          }
          const payload: Record<string, unknown> = {
            cmd: "draftSet",
            chat,
            text: args.text,
            source: "agent",
          };
          if (typeof args.replyTo === "string" && args.replyTo !== "") {
            payload.replyTo = args.replyTo;
          }
          result = await sendCmd(sock, payload);
        } else if (name === "approve_draft") {
          const chat = String(args.chat ?? "");
          assertCanSend(deps.policy, "approve_draft", chat);
          result = await limiterFor(profile).withQuota(
            "approve_draft",
            () =>
              sendCmd(sock, {
                cmd: "draftApprove",
                chat,
                draftId: String(args.draftId ?? ""),
              }),
            shouldRefundSendQuota,
          );
        } else if (name === "dismiss_draft") {
          const chat = String(args.chat ?? "");
          assertCanSend(deps.policy, "dismiss_draft", chat);
          result = await sendCmd(sock, {
            cmd: "draftDismiss",
            chat,
            draftId: String(args.draftId ?? ""),
          });
        } else if (name === "sync") {
          assertCanSend(deps.policy, "sync", "");
          result = await sendCmd(
            sock,
            { cmd: "sync", keepRestriction: true },
            MEDIA_COMMAND_TIMEOUT_MS,
          );
        } else if (name === "log_in") {
          assertCanSend(deps.policy, "log_in", "");
          result = await sendCmd(sock, { cmd: "login", keepRestriction: true });
        } else if (name === "log_out") {
          assertCanSend(deps.policy, "log_out", "");
          result = await sendCmd(sock, {
            cmd: "logout",
            keepRestriction: true,
          });
        } else {
          throw new Error(`Unknown tool: ${name}`);
        }
      }
      const failed = Boolean(
        result && typeof result === "object" &&
          (result as { ok?: unknown }).ok === false,
      );
      return {
        ...(failed ? { isError: true } : {}),
        content: [{
          type: "text",
          text: JSON.stringify(
            result,
            withoutPaths(dirs),
            2,
          ),
        }, ...(media ? [media] : [])],
      };
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      return {
        isError: true,
        content: [{
          type: "text",
          text: redact(dirs, text),
        }],
      };
    }
  }

  return async function handle(
    req: JsonRpcRequest,
    files?: McpFiles,
  ): Promise<Record<string, unknown> | null> {
    const method = req.method ?? "";
    const id = req.id;
    // Notifications carry no id and expect no reply.
    if (id === undefined && method.startsWith("notifications/")) return null;
    if (method === "initialize") {
      const asked = req.params?.protocolVersion;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSIONS.find((version) =>
            typeof asked === "string" && version <= asked
          ) ?? MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "enil-mcp", version: "0.1.0" },
        },
      };
    }
    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: mcpTools(deps.policy, hostFiles) },
      };
    }
    if (method === "tools/call") {
      const params = req.params ?? {};
      const toolName = typeof params.name === "string" ? params.name : "";
      const toolArgs =
        params.arguments && typeof params.arguments === "object" &&
          !Array.isArray(params.arguments)
          ? params.arguments as Record<string, unknown>
          : {};
      return {
        jsonrpc: "2.0",
        id,
        result: await callTool(toolName, toolArgs, files),
      };
    }
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  };
}

async function main(): Promise<void> {
  const handle = createMcpHandler({
    baseDir: baseStateDir(),
    policy: policyFromEnv(),
    defaultEnvProfile: Deno.env.get("ENIL_PROFILE"),
  });
  const encoder = new TextEncoder();
  const lines = Deno.stdin.readable
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new TextLineStream());
  for await (const line of lines) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      const err = JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      }) + "\n";
      await writeAll(Deno.stdout, encoder.encode(err));
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const err = JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      }) + "\n";
      await writeAll(Deno.stdout, encoder.encode(err));
      continue;
    }
    const res = await handle(parsed as JsonRpcRequest);
    if (res !== null) {
      await writeAll(Deno.stdout, encoder.encode(JSON.stringify(res) + "\n"));
    }
  }
}

if (import.meta.main) await main();
