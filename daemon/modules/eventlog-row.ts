/** Validate persisted event envelopes and nested data before projecting them into client state. */
import type { PluginEvent } from "./types.ts";

const MEDIA_STATES = new Set<unknown>(["ok", "unsent", "expired"]);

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

function isReaction(value: unknown): boolean {
  return isRecord(value) &&
    isNonEmptyString(value.type) &&
    isPositiveInt(value.count) &&
    isBoolean(value.mine);
}

function isReactionList(value: unknown): boolean {
  return Array.isArray(value) && value.every(isReaction);
}

function isMention(value: unknown): boolean {
  return isRecord(value) &&
    isNonNegativeInt(value.start) &&
    isNonNegativeInt(value.end) &&
    value.end > value.start &&
    isString(value.name) &&
    isOptional(value.all, isBoolean) &&
    isOptional(value.mid, isNonEmptyString) &&
    (value.all === true || isNonEmptyString(value.mid));
}

function isSticon(value: unknown): boolean {
  return isRecord(value) &&
    isNonNegativeInt(value.start) &&
    isNonNegativeInt(value.end) &&
    value.end > value.start &&
    isNonEmptyString(value.url);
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
  return isRecord(value) &&
    value.kind === "announcement" &&
    isString(value.actor);
}

function isReplyTo(value: unknown): boolean {
  return isRecord(value) &&
    isNonEmptyString(value.id) &&
    isOptional(value.fromName, isString) &&
    isOptional(value.text, isString);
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

function isPluginMessage(value: unknown, expectedChat: string): boolean {
  return isRecord(value) &&
    isNonEmptyString(value.id) &&
    value.chat === expectedChat &&
    isString(value.from) &&
    isString(value.fromName) &&
    isString(value.text) &&
    isNonNegativeFinite(value.time) &&
    isNonEmptyString(value.contentType) &&
    isBoolean(value.decryptFailed) &&
    isBoolean(value.hasMedia) &&
    isBoolean(value.unsent) &&
    MEDIA_STATES.has(value.mediaState) &&
    isOptional(value.expiresAt, isNonNegativeFinite) &&
    isOptional(value.mediaPath, isString) &&
    isOptional(value.mediaCached, isBoolean) &&
    isOptional(value.previewable, isBoolean) &&
    isOptional(value.altText, isString) &&
    isOptional(
      value.flexImages,
      (images) => Array.isArray(images) && images.every(isNonEmptyString),
    ) &&
    isOptional(value.stickerUrl, isString) &&
    isOptional(value.fileName, isString) &&
    isOptional(value.fileSize, isNonNegativeFinite) &&
    isOptional(
      value.mentions,
      (mentions) => Array.isArray(mentions) && mentions.every(isMention),
    ) &&
    isOptional(
      value.sticons,
      (sticons) => Array.isArray(sticons) && sticons.every(isSticon),
    ) &&
    isOptional(value.postEvent, isPostEvent) &&
    isOptional(value.chatEvent, isChatEvent) &&
    isOptional(value.replyTo, isReplyTo) &&
    isOptional(value.reactions, isReactionList) &&
    isOptional(value.readBy, isReadBy) &&
    isOptional(value.fromAvatar, isString) &&
    isOptional(value.requestId, isString) &&
    isOptional(value.edited, isBoolean) &&
    isOptional(value.audioMs, (ms) => isFiniteNumber(ms) && ms > 0) &&
    isOptional(value.location, isLocation);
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
