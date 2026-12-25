/** Validate persisted event envelopes and nested data before projecting them into client state. */
import type { MediaState, PluginEvent, PluginMessage } from "./types.ts";

const MEDIA_STATES: Record<MediaState, true> = {
  ok: true,
  unsent: true,
  expired: true,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isOptional(
  value: unknown,
  check: (value: unknown) => boolean,
): boolean {
  return value === undefined || check(value);
}

function isMediaState(value: unknown): value is MediaState {
  return isString(value) && Object.hasOwn(MEDIA_STATES, value);
}

function isReaction(value: unknown): boolean {
  return isRecord(value) &&
    isNonEmptyString(value.type) &&
    isOptional(value.url, isNonEmptyString) &&
    isPositiveInt(value.count) &&
    isBoolean(value.mine);
}

function isReactionList(value: unknown): boolean {
  return Array.isArray(value) && value.every(isReaction);
}

function isTextSpan(
  value: Record<string, unknown>,
  minStart: number,
  textLength: number,
): value is Record<string, unknown> & { start: number; end: number } {
  return isNonNegativeInt(value.start) &&
    isNonNegativeInt(value.end) &&
    value.start >= minStart &&
    value.end > value.start &&
    value.end <= textLength;
}

function isMention(
  value: unknown,
  minStart: number,
  textLength: number,
): value is Record<string, unknown> & { start: number; end: number } {
  return isRecord(value) &&
    isTextSpan(value, minStart, textLength) &&
    isString(value.name) &&
    isOptional(value.all, isBoolean) &&
    (value.all === true
      ? value.mid === undefined
      : isString(value.mid) && /^u[0-9a-f]{32}$/.test(value.mid));
}

function isMentionList(value: unknown, textLength: number): boolean {
  if (!Array.isArray(value)) return false;
  let minStart = 0;
  for (const item of value) {
    if (!isMention(item, minStart, textLength)) return false;
    minStart = item.end;
  }
  return true;
}

function isSticon(
  value: unknown,
  minStart: number,
  textLength: number,
): value is Record<string, unknown> & { start: number; end: number } {
  return isRecord(value) &&
    isTextSpan(value, minStart, textLength) &&
    isNonEmptyString(value.url);
}

function isSticonList(value: unknown, textLength: number): boolean {
  if (!Array.isArray(value)) return false;
  let minStart = 0;
  for (const item of value) {
    if (!isSticon(item, minStart, textLength)) return false;
    minStart = item.end;
  }
  return true;
}

function isPostEvent(value: unknown): boolean {
  if (!isRecord(value) || !isOptional(value.url, isNonEmptyString)) {
    return false;
  }
  if (value.kind === "album") {
    return isNonEmptyString(value.album) &&
      isNonNegativeInt(value.count) &&
      isOptional(value.albumId, isNonEmptyString);
  }
  if (value.kind === "note") {
    return isString(value.text);
  }
  return false;
}

function isChatEvent(value: unknown): boolean {
  if (!isRecord(value) || !isString(value.actor)) return false;
  switch (value.kind) {
    case "announcement":
    case "join":
    case "leave":
      return true;
    case "invite":
    case "cancelInvite":
    case "remove":
      return Array.isArray(value.members) && value.members.every(isString) &&
        isNonNegativeInt(value.count);
    case "rename":
      return isNonEmptyString(value.name);
  }
  return false;
}

function isRichImage(value: unknown): boolean {
  return isRecord(value) && isNonEmptyString(value.image) &&
    isNonNegativeFinite(value.width) && isNonNegativeFinite(value.height) &&
    Array.isArray(value.areas) &&
    value.areas.every((area) =>
      isRecord(area) && isString(area.label) && isNonEmptyString(area.url) &&
      isNonNegativeFinite(area.x) && isNonNegativeFinite(area.y) &&
      isNonNegativeFinite(area.width) && isNonNegativeFinite(area.height)
    );
}

function isPhotoGroup(value: unknown): boolean {
  return isRecord(value) && isNonEmptyString(value.id) &&
    isNonNegativeInt(value.index) && isNonNegativeInt(value.total);
}

function isReplyTo(value: unknown): boolean {
  return isRecord(value) &&
    isNonEmptyString(value.id) &&
    isOptional(value.fromName, isString) &&
    isOptional(value.text, isString) &&
    isOptional(value.contentType, isNonEmptyString) &&
    isOptional(value.stickerUrl, isString);
}

function isReadBy(value: unknown): boolean {
  return isRecord(value) &&
    isNonNegativeInt(value.count) &&
    isBoolean(value.all);
}

function isLocation(value: unknown): boolean {
  return isRecord(value) &&
    isString(value.title) &&
    isString(value.address) &&
    isFiniteNumber(value.latitude) && Math.abs(value.latitude) <= 90 &&
    isFiniteNumber(value.longitude) && Math.abs(value.longitude) <= 180;
}

interface PluginMessageContext {
  expectedChat: string;
  textLength: number;
}

type PluginMessageFieldCheck = (
  value: unknown,
  ctx: PluginMessageContext,
) => boolean;

const PLUGIN_MESSAGE_FIELDS: Record<
  keyof PluginMessage,
  PluginMessageFieldCheck
> = {
  id: isNonEmptyString,
  chat: (value, ctx) => value === ctx.expectedChat,
  from: isString,
  fromName: isString,
  text: isString,
  time: isNonNegativeFinite,
  contentType: isNonEmptyString,
  decryptFailed: isBoolean,
  hasMedia: isBoolean,
  unsent: isBoolean,
  mediaState: isMediaState,
  expiresAt: (value) => isOptional(value, isNonNegativeFinite),
  mediaPath: (value) => isOptional(value, isString),
  mediaCached: (value) => isOptional(value, isBoolean),
  previewable: (value) => isOptional(value, isBoolean),
  altText: (value) => isOptional(value, isString),
  flexImages: (value) =>
    isOptional(
      value,
      (images) => Array.isArray(images) && images.every(isNonEmptyString),
    ),
  flexText: (value) => isOptional(value, isString),
  flexLinks: (value) =>
    isOptional(
      value,
      (links) =>
        Array.isArray(links) &&
        links.every((link) =>
          isRecord(link) && isString(link.label) && isNonEmptyString(link.url)
        ),
    ),
  richImage: (value) => isOptional(value, isRichImage),
  stickerUrl: (value) => isOptional(value, isString),
  stickerSoundUrl: (value) => isOptional(value, isNonEmptyString),
  stickerPackageId: (value) =>
    isOptional(value, (id) => isString(id) && /^[0-9]+$/.test(id)),
  photoGroup: (value) => isOptional(value, isPhotoGroup),
  fileName: (value) => isOptional(value, isString),
  fileSize: (value) => isOptional(value, isNonNegativeFinite),
  mentions: (value, ctx) =>
    isOptional(value, (mentions) => isMentionList(mentions, ctx.textLength)),
  sticons: (value, ctx) =>
    isOptional(value, (sticons) => isSticonList(sticons, ctx.textLength)),
  postEvent: (value) => isOptional(value, isPostEvent),
  chatEvent: (value) => isOptional(value, isChatEvent),
  replyTo: (value) => isOptional(value, isReplyTo),
  reactions: (value) => isOptional(value, isReactionList),
  readBy: (value) => isOptional(value, isReadBy),
  fromAvatar: (value) => isOptional(value, isString),
  requestId: (value) => isOptional(value, isString),
  edited: (value) => isOptional(value, isBoolean),
  audioMs: (value) => isOptional(value, (ms) => isFiniteNumber(ms) && ms > 0),
  location: (value) => isOptional(value, isLocation),
};

const PLUGIN_MESSAGE_CHECKS: readonly (
  readonly [string, PluginMessageFieldCheck]
)[] = Object.entries(PLUGIN_MESSAGE_FIELDS);

function isPluginMessage(value: unknown, expectedChat: string): boolean {
  if (
    !isRecord(value) || !Object.hasOwn(value, "text") || !isString(value.text)
  ) {
    return false;
  }
  const ctx: PluginMessageContext = {
    expectedChat,
    textLength: value.text.length,
  };
  for (const [key, validate] of PLUGIN_MESSAGE_CHECKS) {
    const field = Object.hasOwn(value, key) ? value[key] : undefined;
    if (!validate(field, ctx)) return false;
  }
  return true;
}

function isChatDraft(value: unknown, expectedChat: string): boolean {
  return isRecord(value) &&
    value.chat === expectedChat &&
    isString(value.text) &&
    isOptional(value.replyTo, isNonEmptyString) &&
    isNonNegativeFinite(value.updatedAt) &&
    (value.source === "human" || value.source === "agent");
}

function isDraftSuggestion(
  value: unknown,
  expectedChat: string,
): value is Record<string, unknown> & { id: string } {
  return isRecord(value) &&
    isNonEmptyString(value.id) &&
    value.chat === expectedChat &&
    isString(value.text) &&
    isOptional(value.replyTo, isNonEmptyString) &&
    isOptional(value.note, isString) &&
    isOptional(value.by, isString) &&
    isNonNegativeFinite(value.createdAt);
}

function hasEventBody(
  event: Record<string, unknown>,
  chat: string,
): event is Record<string, unknown> & PluginEvent {
  switch (event.kind) {
    case "message":
    case "edit":
      return isPluginMessage(event.message, chat);
    case "history":
      return Array.isArray(event.messages) &&
        event.messages.every((row) => isPluginMessage(row, chat));
    case "read":
      return isNonEmptyString(event.by) && isNonEmptyString(event.upTo);
    case "reaction":
      return isNonEmptyString(event.messageId) &&
        isReactionList(event.reactions);
    case "unsend":
    case "deleteMessage":
      return isNonEmptyString(event.messageId);
    case "deleteChat":
      return true;
    case "draft": {
      switch (event.draftAction) {
        case "set":
          return isChatDraft(event.draft, chat);
        case "clear":
          return true;
        case "suggest":
          return isDraftSuggestion(event.suggestion, chat) &&
            (event.draftId === undefined ||
              event.draftId === event.suggestion.id);
        case "approve":
        case "dismiss":
          return isNonEmptyString(event.draftId);
        default:
          return false;
      }
    }
  }
  return false;
}

export function parseEventRow(
  row: Record<string, unknown>,
): PluginEvent | null {
  const { seq, at, kind, chat, payload } = row;
  if (
    typeof payload !== "string" || typeof seq !== "number" ||
    !Number.isSafeInteger(seq) || seq <= 0 ||
    typeof at !== "number" || !Number.isSafeInteger(at) ||
    typeof chat !== "string" || !chat || typeof kind !== "string"
  ) return null;
  try {
    // A corrupt payload must not bypass the SQL chat/kind filters or advance
    // a client's cursor as if the row were complete.
    const parsed: unknown = JSON.parse(payload);
    if (
      isRecord(parsed) && parsed.seq === seq && parsed.at === at &&
      parsed.chat === chat &&
      parsed.kind === kind && hasEventBody(parsed, chat)
    ) return parsed;
  } catch { /* malformed payloads require reconciliation */ }
  return null;
}
