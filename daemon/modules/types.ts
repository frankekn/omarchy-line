/**
 * Shared wire types: the JSON shapes this daemon publishes to the panel
 * (state.json fields and socket replies) plus the small aliases every module
 * passes around. The interface declarations are moved verbatim out of the
 * former daemon.ts header; `Mention` and `MediaState` stay inside their
 * enil:-marker blocks (protocol.ts / text.ts) because the slice tests compile
 * those blocks standalone, so this module type-imports them.
 *
 * Dependency direction: types.ts is a leaf. It imports types only, and every
 * other module may import from it.
 */
import type { TalkMessage } from "@evex/linejs";
import type { Mention, Sticon } from "./protocol.ts";
import type { MediaState } from "./text.ts";

type Json = Record<string, unknown>;

interface PluginChat {
  mid: string;
  groupKeyWarning?: "legacy" | "mixed" | "missing";
  name: string;
  unread: number;
  lastText: string;
  lastTime: number;
  lastFrom: string;
  avatarPath?: string;
  /** Stamped by hiddenStamped() alone, and only when it is true. */
  hidden?: true;
  /** Stamped by chatsStamped() alone, and only when it is true. */
  pinned?: true;
  /** Stamped by chatsStamped() alone, and only when it is true. */
  muted?: true;
  /** Stamped by rowsStamped() alone, and only on chats in a category. */
  category?: string;
  /** Stamped by rowsStamped() alone, and only on official accounts. */
  official?: true;
}

/** What a post notification is about: an album update or a note post. */
type PluginPostEvent =
  | {
    kind: "album";
    album: string;
    count: number;
    albumId?: string;
    url?: string;
  }
  | { kind: "note"; text: string; url?: string };

/** One album entry returned by LINE Moa (`albumsList`). */
interface PluginAlbum {
  albumId: string;
  chatId: string;
  title: string;
  photoCount: number;
  createTime: number;
  updateTime: number;
}

/** One photo/video item inside a LINE chat album (`albumPhotos`). */
interface PluginAlbumPhoto {
  id: string;
  oid: string;
  sid: "a" | "v";
  isVideo: boolean;
  width?: number;
  height?: number;
  shotTime: number;
  ownerMid?: string;
  ownerName?: string;
  localPath?: string;
}

interface PluginMessage {
  id: string;
  chat: string;
  from: string;
  fromName: string;
  text: string;
  time: number;
  contentType: string;
  decryptFailed: boolean;
  hasMedia: boolean;
  unsent: boolean;
  mediaState: MediaState;
  expiresAt?: number;
  mediaPath?: string;
  /** True when the original attachment bytes exist in the local media cache. */
  mediaCached?: boolean;
  /** Safe to fetch lazily without downloading an entire E2EE video. */
  previewable?: boolean;
  altText?: string;
  flexImages?: string[];
  /** The words on a FLEX card, one block per line. */
  flexText?: string;
  /** The pages a FLEX card's buttons open, https:// only. */
  flexLinks?: { label: string; url: string }[];
  /** RICH: a picture whose areas open pages. `altText` holds its words. */
  richImage?: PluginRichImage;
  stickerUrl?: string;
  /** STICKER with a sound: its m4a on LINE's sticker CDN. */
  stickerSoundUrl?: string;
  /** STICKER: the decimal id of its package in the sticker shop. */
  stickerPackageId?: string;
  /** IMAGE/VIDEO sent in one go with others: which set, and its place in it. */
  photoGroup?: PluginPhotoGroup;
  fileName?: string;
  fileSize?: number;
  mentions?: PluginMention[];
  /** LINE emoji in a text message; `text` keeps each one's stand-in. */
  sticons?: Sticon[];
  /** A decoded POSTNOTIFICATION; `text` holds the Chinese fallback. */
  postEvent?: PluginPostEvent;
  /** A decoded CHATEVENT; `text` holds the Chinese fallback. */
  chatEvent?: PluginChatEvent;
  replyTo?: PluginReplyTo;
  reactions?: PluginReaction[];
  readBy?: PluginReadBy;
  fromAvatar?: string;
  /** Stable panel request token echoed through LINE content metadata. */
  requestId?: string;
  /** The sender rewrote this message after sending (LINE's edit feature). */
  edited?: boolean;
  /** AUDIO: the clip length in milliseconds, from AUDLEN or DURATION. */
  audioMs?: number;
  /** LOCATION: the shared place. Absent when the payload had no position. */
  location?: PluginLocation;
}

/** What the photos and videos page draws of one message (`chatMedia`). */
type PluginChatMedia =
  & Pick<PluginMessage, "contentType" | "mediaState">
  & Partial<
    Pick<
      PluginMessage,
      "previewable" | "mediaPath" | "mediaCached" | "fileName" | "fileSize"
    >
  >;
/**
 * What happened in a group. Names are empty when they could not be resolved.
 * `members` names the first few of the `count` people it happened to.
 */
type PluginChatEvent =
  | { kind: "announcement" | "join" | "leave"; actor: string }
  | {
    kind: "invite" | "cancelInvite" | "remove";
    actor: string;
    members: string[];
    count: number;
  }
  | { kind: "rename"; actor: string; name: string };

/** One tappable area, in the picture's own units. */
interface PluginRichArea {
  label: string;
  /** https:// only. */
  url: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface PluginRichImage {
  /** https:// only; clients load it directly. */
  image: string;
  /** The size the areas are measured in, and the picture's shape. */
  width: number;
  height: number;
  areas: PluginRichArea[];
}

interface PluginPhotoGroup {
  id: string;
  /** From 1. */
  index: number;
  total: number;
}

/** A shared place. The page links to a map; it never embeds one. */
interface PluginLocation {
  title: string;
  address: string;
  latitude: number;
  longitude: number;
}

/** A Mention with the display name resolved, which is what the panel gets. */
interface PluginMention extends Mention {
  name: string;
}

/**
 * The quoted message a reply points at. Everything but `id` is absent when the
 * target never passed through this process -- see replySources.
 */
interface PluginReplyTo {
  id: string;
  fromName?: string;
  text?: string;
  /** What was quoted: a photo or a sticker has no text. Absent once recalled. */
  contentType?: string;
  stickerUrl?: string;
}

/**
 * One row of the reaction bar: the type, how many chose it, and did we. The
 * type is one of LINE's six names or `sticon:<productId>:<emojiId>`.
 */
interface PluginReaction {
  type: string;
  /** The picture of a LINE emoji. */
  url?: string;
  count: number;
  mine: boolean;
}

/** How many other people have read one of our own messages. */
interface PluginReadBy {
  count: number;
  all: boolean;
}

interface ChatDraft {
  chat: string;
  text: string;
  replyTo?: string;
  updatedAt: number;
  source: "human" | "agent";
}

interface DraftSuggestion {
  id: string;
  chat: string;
  text: string;
  replyTo?: string;
  note?: string;
  by?: string;
  createdAt: number;
}

/**
 * One entry of the `events` ring in state.json. `chat` is on every kind so the
 * panel can drop the ones for a conversation it is not showing without looking
 * at the payload.
 */
interface PluginEvent {
  seq: number;
  at: number;
  kind:
    | "message"
    | "read"
    | "reaction"
    | "unsend"
    | "deleteChat"
    | "deleteMessage"
    | "edit"
    | "history"
    | "draft";
  chat: string;
  /** kind=message|edit: exactly what `history` would have returned for it. */
  message?: PluginMessage;
  /**
   * kind=history: the revalidated head page, oldest first. Emitted when a
   * locally served history page disagreed with LINE -- the panel splices it
   * over whatever it is showing, keeping entries the page does not cover.
   */
  messages?: PluginMessage[];
  /** kind=read: who read, and the newest message id they have read. */
  by?: string;
  upTo?: string;
  /** kind=reaction|unsend|deleteMessage. */
  messageId?: string;
  /** kind=reaction: the full new list, not the delta. */
  reactions?: PluginReaction[];
  /** kind=draft. */
  draftAction?: "set" | "clear" | "suggest" | "dismiss" | "approve";
  draftId?: string;
  draft?: ChatDraft;
  suggestion?: DraftSuggestion;
}

/** One row of the `members` reply. */
interface PluginMember {
  mid: string;
  name: string;
}

/** One row of the `reactions` reply. */
interface PluginReactor {
  mid: string;
  /** Empty when nobody could say who this is. */
  name: string;
  type: string;
  /** The picture of a LINE emoji. */
  url?: string;
  mine: boolean;
  avatarPath?: string;
}

type TalkMsg = TalkMessage;
/** Pagination needs (messageId, deliveredTime); the plugin only sends an id. */
interface MessageCursor {
  chat: string;
  messageId: bigint;
  deliveredTime: bigint;
  unsent?: boolean;
  deleted?: boolean;
  expiresAt?: number;
  /** `download`/`preview` check local image originals vs thumbnails by type. */
  contentType?: string;
  /** `unsend` has to refuse other people's messages without a round trip. */
  from?: string;
}

export type {
  ChatDraft,
  DraftSuggestion,
  Json,
  MediaState,
  MessageCursor,
  PluginAlbum,
  PluginAlbumPhoto,
  PluginChat,
  PluginChatEvent,
  PluginChatMedia,
  PluginEvent,
  PluginLocation,
  PluginMember,
  PluginMention,
  PluginMessage,
  PluginPhotoGroup,
  PluginPostEvent,
  PluginReaction,
  PluginReactor,
  PluginReadBy,
  PluginReplyTo,
  PluginRichArea,
  PluginRichImage,
  TalkMsg,
};
