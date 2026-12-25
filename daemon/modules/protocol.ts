/**
 * Pure LINE protocol parsing, both directions: panel request correlation
 * tokens (requestid), preview-safe message classification (previewable),
 * MENTION metadata (mention), LINE emoji in REPLACE metadata, the reaction bar (reactions), raw talk
 * Operations (talkop) and read ranges (readrange). Each enil:-marker block is
 * sliced out verbatim by its test and pasted onto a stub prelude, so the
 * blocks themselves stay byte-identical; the module wrapper only adds imports
 * and exports.
 *
 * Dependency direction: imports nothing at runtime (Json and the plugin row
 * types are type-only imports from types.ts). Modules above it (messages,
 * push, socket) import its parsers; it never reaches back.
 */
import type {
  Json,
  PluginMessage,
  PluginPhotoGroup,
  PluginReaction,
  PluginReadBy,
} from "./types.ts";

/** A correlation token written by this panel, if LINE preserved it. */
function messageRequestId(meta: Json): string | undefined {
  const value = meta.ENIL_REQUEST_ID;
  return typeof value === "string" && value ? value : undefined;
}

/**
 * A panel-supplied send token. It stays on this machine (see
 * `sentrequests.ts`) and is never placed on the LINE message.
 */
function panelRequestId(req: Json): string {
  return typeof req.requestId === "string" && req.requestId
    ? req.requestId
    : "";
}

const ALBUM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const POST_OID_RE = /^[A-Za-z0-9_=-]{8,256}$/;

/**
 * Extracts and validates the albumId from `contentMetadata.albumId` or its
 * `postEndUrl` (`albumId=<id>`), returning undefined for missing or unsafe ids.
 */
function albumIdFromMeta(meta: Record<string, unknown>): string | undefined {
  const direct = meta.albumId;
  if (typeof direct === "string" || typeof direct === "number") {
    const id = String(direct).trim();
    if (ALBUM_ID_RE.test(id)) return id;
  }
  const rawUrl = meta.postEndUrl;
  if (typeof rawUrl !== "string" || rawUrl.length > 1024) return undefined;
  try {
    const url = new URL(rawUrl);
    if (
      url.protocol !== "line:" &&
      !(url.protocol === "https:" && url.host === "line.me")
    ) {
      return undefined;
    }
    const id = url.searchParams.get("albumId") ?? "";
    return ALBUM_ID_RE.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where a note POSTNOTIFICATION's first preview picture lives on OBS. Only the
 * note services: their objects download with the session's own headers,
 * while album objects use Moa channel tokens (`albumPreviewSource`).
 */
function postPreviewSource(meta: Record<string, unknown>): {
  svc: string;
  sid: string;
  oid: string;
} | null {
  let medias: unknown;
  try {
    medias = JSON.parse(String(meta.previewMedias ?? "[]"));
  } catch {
    return null;
  }
  const first = Array.isArray(medias) ? medias[0] : null;
  if (!first || typeof first !== "object") return null;
  const { svc, sid, mediaOid, mediaType } = first as Record<string, unknown>;
  const allowed = (svc === "privnote" && sid === "post") ||
    (svc === "scrap" && sid === "s");
  if (!allowed || mediaType !== "I") return null;
  if (typeof mediaOid !== "string" || !POST_OID_RE.test(mediaOid)) {
    return null;
  }
  return { svc: svc as string, sid: sid as string, oid: mediaOid };
}

/**
 * Where an album POSTNOTIFICATION's first preview picture lives on Moa/OBS.
 * Requires a valid albumId and an image item with svc="album" and sid="a".
 */
function albumPreviewSource(meta: Record<string, unknown>): {
  albumId: string;
  oid: string;
  prefix: "album/a";
} | null {
  const albumId = albumIdFromMeta(meta);
  if (!albumId) return null;
  let medias: unknown;
  try {
    medias = JSON.parse(String(meta.previewMedias ?? "[]"));
  } catch {
    return null;
  }
  const first = Array.isArray(medias) ? medias[0] : null;
  if (!first || typeof first !== "object") return null;
  const { svc, sid, mediaOid, mediaType } = first as Record<string, unknown>;
  if (svc !== "album" || sid !== "a" || mediaType !== "I") return null;
  if (typeof mediaOid !== "string" || !POST_OID_RE.test(mediaOid)) {
    return null;
  }
  return { albumId, oid: mediaOid, prefix: "album/a" };
}

/** A thumbnail request that cannot turn into a full encrypted video download. */
function previewableMessage(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const message = raw as {
    contentType?: unknown;
    contentMetadata?: unknown;
    chunks?: unknown;
  };
  const kind = String(message.contentType ?? "");
  if (kind === "IMAGE") return true;
  if (kind === "POSTNOTIFICATION") {
    const meta = message.contentMetadata &&
        typeof message.contentMetadata === "object"
      ? message.contentMetadata as Record<string, unknown>
      : {};
    // Only the note and album posts the clients draw: fetching any other
    // notification's picture would pull bytes nobody shows.
    const service = String(meta.serviceType ?? "");
    if (service === "GB" || service === "NT") {
      return postPreviewSource(meta) !== null;
    }
    if (service === "AB") {
      return albumPreviewSource(meta) !== null;
    }
    return false;
  }
  if (kind !== "VIDEO") return false;
  const meta = message.contentMetadata &&
      typeof message.contentMetadata === "object"
    ? message.contentMetadata as Record<string, unknown>
    : {};
  // Mirrors the fork's TalkMessage.getData branch exactly: its PREVIEW_URL
  // fetch only runs when DOWNLOAD_URL is set, a chunked video without it
  // falls through to downloadMediaByE2EE -- the whole clip -- and only a
  // non-chunked message honours isPreview on its own.
  return !!(meta.DOWNLOAD_URL && meta.PREVIEW_URL) ||
    !Array.isArray(message.chunks);
}

/**
 * One @mention. `start`/`end` are half-open offsets into the message text in
 * UTF-16 code units, which is the unit LINE means: linejs reads MENTIONEES'
 * S/E with parseInt and hands them to String.prototype.substring
 * (client/features/message/talk.ts:255-300), and a JS string indexes in code
 * units -- one per CJK character, two per an emoji outside the BMP. The panel
 * measures the same JS string, so neither end converts anything.
 */
interface Mention {
  start: number;
  end: number;
  /** Absent when `all` is set. */
  mid?: string;
  all?: boolean;
}

// A LINE user mid is `u` plus 32 lowercase hex. Anything else would go out on
// the wire verbatim and arrive as a mention of nobody.
const MENTION_MID = /^u[0-9a-f]{32}$/;

/**
 * One offset, or NaN. `Number()` on its own is far too generous for a value
 * that decides where the text gets cut: it reads `true` as 1, `null` and `[]`
 * as 0, `"0x10"` as 16 and `" 3 "` as 3, so an entry carrying no offset at all
 * would still land a span somewhere. The two spellings that are really
 * offsets are a JS number (what the panel sends) and a decimal string (what
 * LINE puts in S/E) -- everything else is dropped, which is what stub.py's
 * `isinstance(..., int)` plus its bool guard already did on its side.
 */
function mentionOffset(raw: unknown): number {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw === "string" && /^[0-9]+$/.test(raw)) return Number(raw);
  return NaN;
}

/**
 * Normalises one entry of either spelling: the panel's `{start, end, mid|all}`
 * and LINE's own `{S, E, M|A}`, whose S/E are decimal strings. Anything that
 * cannot be trusted comes back null and the caller drops it -- offsets that
 * are not integers, a range inverted or past the end of the text, a mid that
 * is not a mid. A malformed mention costs its own highlight, never the
 * message it is attached to.
 */
function normalizeMention(
  entry: unknown,
  textLength: number,
): Mention | null {
  if (!entry || typeof entry !== "object") return null;
  const e = entry as Record<string, unknown>;
  const start = mentionOffset(e.start ?? e.S);
  const end = mentionOffset(e.end ?? e.E);
  if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 0 || end <= start || end > textLength) return null;
  // Mirrors linejs's own test, `mention.A ? all : mid` (talk.ts:220): its
  // builder writes A: "1" and CHRLINE writes "true", so the flag is read for
  // truthiness rather than compared against either spelling.
  if (e.all === true || !!e.A) return { start, end, all: true };
  const mid = String(e.mid ?? e.M ?? "");
  return MENTION_MID.test(mid) ? { start, end, mid } : null;
}

/**
 * Sorted by start with overlaps dropped: both ends walk the list once and
 * slice the text between the spans, so two spans over one character would
 * render -- or send -- that character twice.
 */
function normalizeMentions(list: unknown, text: string): Mention[] {
  if (!Array.isArray(list)) return [];
  const found: Mention[] = [];
  for (const entry of list) {
    const m = normalizeMention(entry, text.length);
    if (m) found.push(m);
  }
  found.sort((a, b) => a.start - b.start);
  const kept: Mention[] = [];
  for (const m of found) {
    if (kept.length && m.start < kept[kept.length - 1].end) continue;
    kept.push(m);
  }
  return kept;
}

/**
 * The contentMetadata a send carries, or undefined when nothing survived --
 * an empty MENTIONEES array is a key LINE has no use for. It travels in the
 * clear even on an E2EE message: talk.sendMessage merges contentMetadata with
 * the e2ee markers and never hands it to encryptE2EEMessage
 * (`#sendMessageOnce` in base/service/talk/mod.ts), so the offsets describe
 * the plaintext the recipient's client has after it decrypts, not the chunks
 * on the wire.
 */
function buildMentionMeta(
  list: unknown,
  text: string,
): { MENTION: string } | undefined {
  const mentions = normalizeMentions(list, text);
  if (!mentions.length) return undefined;
  // Decimal strings, because that is what the type says and what linejs's own
  // builder writes (client/features/message/utils.ts:68-88).
  const MENTIONEES = mentions.map((m) =>
    m.all
      ? { S: String(m.start), E: String(m.end), A: "true" }
      : { S: String(m.start), E: String(m.end), M: m.mid }
  );
  return { MENTION: JSON.stringify({ MENTIONEES }) };
}

/** The other direction: what an incoming message's metadata says. */
function parseMentionMeta(meta: unknown, text: string): Mention[] {
  const json = (meta ?? {}) as Record<string, unknown>;
  if (typeof json.MENTION !== "string" || !json.MENTION) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json.MENTION);
  } catch {
    // contentMetadata is whatever the sender's client wrote. A broken MENTION
    // costs that message its highlights, not the whole page of history.
    return [];
  }
  const list = parsed && typeof parsed === "object"
    ? (parsed as Record<string, unknown>).MENTIONEES
    : null;
  return normalizeMentions(list, text);
}

/**
 * One LINE emoji (sticon) in a text message. LINE keeps a readable stand-in
 * such as `(brown smile)` in the text and says in REPLACE which UTF-16 range
 * of it is an emoji, so `start`/`end` index the text exactly as a Mention's
 * do, and a client that ignores the field still shows the stand-in.
 */
interface Sticon {
  start: number;
  end: number;
  url: string;
}

// Both ids go into a URL path. productId is a 24-hex object id on current
// packs and a decimal counter on old ones; sticonId is a zero-padded counter.
const STICON_PRODUCT_ID = /^[0-9A-Za-z]{1,64}$/;
const STICON_ID = /^[0-9A-Za-z]{1,32}$/;

/** The still android PNG; an animated emoji has one too. */
function sticonImageUrl(productId: string, sticonId: string): string {
  return `https://stickershop.line-scdn.net/sticonshop/v1/sticon/${productId}/android/${sticonId}.png`;
}

/**
 * REPLACE.sticon.resources as sorted, non-overlapping spans with their image
 * URL -- the static android PNG, the same one linejs builds in
 * getTextDecorations (client/features/message/talk.ts:285). Like a mention, a
 * malformed entry costs only its own image.
 */
function parseSticonMeta(meta: unknown, text: string): Sticon[] {
  const json = (meta ?? {}) as Record<string, unknown>;
  if (typeof json.REPLACE !== "string" || !json.REPLACE) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json.REPLACE);
  } catch {
    return [];
  }
  const sticon = parsed && typeof parsed === "object"
    ? (parsed as Record<string, unknown>).sticon
    : null;
  const list = sticon && typeof sticon === "object"
    ? (sticon as Record<string, unknown>).resources
    : null;
  if (!Array.isArray(list)) return [];
  const found: Sticon[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const start = mentionOffset(e.S);
    const end = mentionOffset(e.E);
    if (!Number.isInteger(start) || !Number.isInteger(end)) continue;
    if (start < 0 || end <= start || end > text.length) continue;
    const productId = typeof e.productId === "string" ? e.productId : "";
    const sticonId = typeof e.sticonId === "string" ? e.sticonId : "";
    if (!STICON_PRODUCT_ID.test(productId) || !STICON_ID.test(sticonId)) {
      continue;
    }
    found.push({
      start,
      end,
      url: sticonImageUrl(productId, sticonId),
    });
  }
  found.sort((a, b) => a.start - b.start);
  const kept: Sticon[] = [];
  for (const s of found) {
    if (kept.length && s.start < kept[kept.length - 1].end) continue;
    kept.push(s);
  }
  return kept;
}

/**
 * MessageReactionType by value (vendor/linejs packages/types/line_types.ts
 * :2649). The panel is told the name and never the number -- LINE has
 * renumbered enums before, and the six on screen are a fixed vocabulary.
 */
const REACTION_NAMES = [
  "ALL",
  "UNDO",
  "NICE",
  "LOVE",
  "FUN",
  "AMAZING",
  "SAD",
  "OMG",
];
/** What `react` accepts: the six a user can pick, plus taking it back. */
const REACTION_PICKABLE = REACTION_NAMES.filter((n) => n !== "ALL");

/**
 * History arrives through the thrift renamer, which has already swapped the
 * enum for its name; the reaction ops carry LINE's own JSON, where it is still
 * a number. Both shapes reach here.
 */
function reactionName(raw: unknown): string {
  if (typeof raw === "number") return REACTION_NAMES[raw] ?? "";
  const name = String(raw ?? "");
  return REACTION_NAMES.includes(name) ? name : "";
}

/** A LINE emoji as a reaction type: `sticon:<productId>:<emojiId>`. */
function sticonReaction(
  type: string,
): { productId: string; emojiId: string } | null {
  const [kind, productId = "", emojiId = "", ...rest] = type.split(":");
  return kind === "sticon" && !rest.length &&
      STICON_PRODUCT_ID.test(productId) && STICON_ID.test(emojiId)
    ? { productId, emojiId }
    : null;
}

/** The picture of a LINE emoji reaction; the six names have none. */
function reactionUrl(type: string): string | undefined {
  const emoji = sticonReaction(type);
  return emoji ? sticonImageUrl(emoji.productId, emoji.emojiId) : undefined;
}

/**
 * LINE's ReactionType -> our reaction type, or "". The schema once lacked
 * `paidReactionType`, so older archives hold it under its Thrift field ids.
 */
function reactionTypeOf(raw: unknown): string {
  const r = (raw ?? {}) as Json;
  const paid = (r.paidReactionType ?? r["2"]) as Json | null | undefined;
  if (paid && typeof paid === "object") {
    const productId = paid.productId ?? paid["1"];
    const emojiId = paid.emojiId ?? paid["2"];
    const type = `sticon:${productId ?? ""}:${emojiId ?? ""}`;
    if (sticonReaction(type)) return type;
  }
  return reactionName(r.predefinedReactionType);
}

/**
 * The reverse, for the archive. Our type does not carry the pack's version or
 * resource type, and nothing reads them back.
 */
function rawReactionType(type: string): Json {
  const paidReactionType = sticonReaction(type);
  return paidReactionType
    ? { paidReactionType }
    : { predefinedReactionType: type };
}

/** A message's `reactions` array -> reactor mid -> reaction type. */
function reactionsFromRaw(list: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    const r = (entry ?? {}) as Json;
    const mid = String(r.fromUserMid ?? "");
    const type = reactionTypeOf(r.reactionType);
    // UNDO is how an op says "taken back"; it is never a row in the bar.
    if (!mid || !type || type === "UNDO" || type === "ALL") continue;
    out.set(mid, type);
  }
  return out;
}

/**
 * Photos sent in one go share a `GID`; `GSEQ` is this one's place among
 * `GTOTAL`. LINE's apps draw such a set as one grid. "0" is what a sender
 * puts there before LINE has assigned the set its id.
 */
function photoGroupOf(meta: Record<string, unknown>): PluginPhotoGroup | null {
  const id = String(meta.GID ?? "");
  const index = Number(meta.GSEQ), total = Number(meta.GTOTAL);
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(id) || id === "0" ||
    !Number.isSafeInteger(index) || !Number.isSafeInteger(total) ||
    total < 2 || total > 100 || index < 1 || index > total
  ) return null;
  return { id, index, total };
}

/** Moves one person's choice. UNDO (or nothing) drops their row. */
function applyReaction(
  byUser: Map<string, string>,
  mid: string,
  type: string,
): Map<string, string> {
  if (!mid) return byUser;
  // Deleted first: a changed choice counts as the newest one.
  if (byUser.get(mid) !== type) byUser.delete(mid);
  if (type && type !== "UNDO" && type !== "ALL") byUser.set(mid, type);
  return byUser;
}

function applyQueuedReactions(
  byUser: Map<string, string>,
  queued: Map<string, string> | undefined,
): Map<string, string> {
  if (!queued) return byUser;
  for (const [mid, type] of queued) applyReaction(byUser, mid, type);
  return byUser;
}

/**
 * One row per type, so that the bar never reshuffles: the six in the enum's
 * order, then LINE emoji by count, and by who came first when that is equal.
 */
function summariseReactions(
  byUser: Map<string, string> | undefined,
  selfMid: string,
): PluginReaction[] {
  if (!byUser?.size) return [];
  const rows = new Map<string, PluginReaction>();
  for (const [mid, type] of byUser) {
    let row = rows.get(type);
    if (!row) {
      const url = reactionUrl(type);
      row = { type, count: 0, mine: false, ...(url ? { url } : {}) };
      rows.set(type, row);
    }
    row.count++;
    if (mid && mid === selfMid) row.mine = true;
  }
  return [...rows.values()].sort((a, b) =>
    a.url || b.url
      ? Number(Boolean(a.url)) - Number(Boolean(b.url)) || b.count - a.count
      : REACTION_NAMES.indexOf(a.type) - REACTION_NAMES.indexOf(b.type)
  );
}

/** What one raw talk Operation means, for the three the panel can draw. */
interface TalkOp {
  kind: "read" | "reaction" | "unsend";
  chat: string;
  messageId: string;
  /** read: who read it. reaction: who reacted. Unset for an unsend. */
  by?: string;
  /** reaction: the reactor's new choice, "UNDO" when they took it back. */
  reaction?: string;
}

interface TalkMetadataChange {
  kind: "chat" | "profile";
  mid: string;
}

/**
 * The fields these helpers read off a wire talk Operation. The generated
 * LINETypes.Operation already satisfies this structurally, so callers pass
 * the raw object itself instead of asserting it into Json.
 */
export interface RawOperationFields {
  type?: unknown;
  param1?: unknown;
  param2?: unknown;
  param3?: unknown;
  createdTime?: unknown;
}

/**
 * The fields chatMidOf reads off a wire Message. The generated
 * LINETypes.Message satisfies this structurally, so callers pass raw
 * directly, with no assertion.
 */
interface RawMessageEnvelope {
  toType?: unknown;
  to?: unknown;
  from?: unknown;
}

/** Metadata operations that must invalidate a cached chat-list label. */
function talkMetadataChange(
  op: RawOperationFields,
  selfMid: string,
): TalkMetadataChange | null {
  const type = String(op.type ?? "");
  const p1 = String(op.param1 ?? "");
  if (type === "UPDATE_CHAT" || type === "NOTIFIED_UPDATE_CHAT") {
    return p1 ? { kind: "chat", mid: p1 } : null;
  }
  if (type === "UPDATE_PROFILE") {
    return selfMid ? { kind: "profile", mid: selfMid } : null;
  }
  if (
    type === "NOTIFIED_UPDATE_PROFILE" ||
    type === "NOTIFIED_UPDATE_PROFILE_CONTENT" ||
    type === "NOTIFIED_BUDDY_UPDATE_PROFILE"
  ) {
    return p1 ? { kind: "profile", mid: p1 } : null;
  }
  return null;
}

/**
 * The three params are positional and mean something different in every op,
 * and the forms that report our own action from another device do not repeat
 * our mid -- hence selfMid. Shapes taken from linejs's own decoders in
 * vendor/linejs/example/_event/talk-class.ts, where param[N] is paramN.
 */
function talkOpEvent(op: RawOperationFields, selfMid: string): TalkOp | null {
  const p1 = String(op.param1 ?? "");
  const p2 = String(op.param2 ?? "");
  const p3 = String(op.param3 ?? "");
  switch (String(op.type ?? "")) {
    // 55: chat, reader, message id.
    case "NOTIFIED_READ_MESSAGE":
      if (!p1 || !p2 || !p3) return null;
      return { kind: "read", chat: p1, messageId: p3, by: p2 };
    // 40: we read it somewhere else. Chat, message id, and no reader field.
    case "SEND_CHAT_CHECKED":
      if (!p1 || !p2) return null;
      return { kind: "read", chat: p1, messageId: p2, by: selfMid };
    // 139/140: message id, then a JSON *string* (not thrift) carrying the chat
    // and the new reaction; only the NOTIFIED_ form names the reactor.
    case "SEND_REACTION":
    case "NOTIFIED_SEND_REACTION": {
      if (!p1) return null;
      let data: Json;
      try {
        data = JSON.parse(p2) as Json;
      } catch {
        return null;
      }
      const chat = String(data.chatMid ?? "");
      if (!chat) return null;
      return {
        kind: "reaction",
        chat,
        messageId: p1,
        by: p3 || selfMid,
        reaction: reactionTypeOf(data.curr),
      };
    }
    // 64/65: chat, message id. Ours and theirs carry the same two.
    case "DESTROY_MESSAGE":
    case "NOTIFIED_DESTROY_MESSAGE":
      if (!p1 || !p2) return null;
      return { kind: "unsend", chat: p1, messageId: p2 };
  }
  return null;
}

/**
 * Op 42: the server declares our view of the boxes inconsistent and carries
 * nothing to reconcile by -- the same authority problem as an own-device
 * read, which is why the caller answers it with the full round.
 */
function talkOpNeedsFullSync(op: RawOperationFields): boolean {
  return String(op.type ?? "") === "NOTIFIED_FORCE_SYNC";
}

/**
 * Ops 50 and 51, a call ringing and being cancelled, as one journal line --
 * the evidence for whether this login hears calls at all. Only the op type,
 * param3's call kind (`k`, e.g. CA) and group flag (`g`), and the server's
 * and our clock are kept, so the gap between them is the delivery delay: the
 * mids, tokens and route that op 50 carries stay out of the journal.
 */
function callOpLine(op: RawOperationFields): string | null {
  const type = String(op.type ?? "");
  if (type !== "NOTIFIED_RECEIVED_CALL" && type !== "CANCEL_CALL") return null;
  let detail: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(String(op.param3 ?? ""));
    if (parsed && typeof parsed === "object") detail = parsed;
  } catch {
    // CANCEL_CALL's param3 is a reason, not JSON.
  }
  const kind = /^[A-Z]{1,8}$/.test(String(detail.k)) ? String(detail.k) : "-";
  const group = detail.g ? "group" : "-";
  const sent = /^\d{1,16}$/.test(String(op.createdTime))
    ? String(op.createdTime)
    : "-";
  return `[call] ${type} ${kind} ${group} ${sent} ${Date.now()}`;
}

/**
 * Which box the panel files a message under. `toType` is USER only in a 1:1,
 * where `to` is whoever received it -- so our own message points at the peer
 * and theirs points at us, and the box is keyed by the peer either way.
 */
function chatMidOf(raw: RawMessageEnvelope, selfMid: string): string {
  const toType = String(raw.toType ?? "");
  if (!(toType === "USER" || toType === "0")) return String(raw.to ?? "");
  const from = String(raw.from ?? "");
  return from && from === selfMid ? String(raw.to ?? "") : from;
}

// The block between the enil:readrange markers is sliced out verbatim by
// daemon/readrange_test.ts / reaction_test.ts / markread_test.ts; it is pure.
// enil:readrange-begin
/** LINE writes i64s that reach us as a bigint, a number or a decimal string. */
function asMessageId(raw: unknown): bigint | null {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) ? BigInt(raw) : null;
  }
  const s = String(raw ?? "");
  return /^\d+$/.test(s) ? BigInt(s) : null;
}

/**
 * getMessageReadRange answers with a map whose value type the thrift renamer
 * has no definition for ("th"), so TMessageReadRangeEntry's fields come back
 * either named or as bare field ids -- 2 is endMessageId, 1 is startMessageId.
 * Read both, and take the end: that is the newest message the member read.
 */
function rangeEndId(entry: unknown): bigint | null {
  if (!entry || typeof entry !== "object") return null;
  const o = entry as Json;
  return asMessageId(o.endMessageId ?? o["2"]) ??
    asMessageId(o.startMessageId ?? o["1"]);
}

/**
 * A list the renamer had no definition for does not arrive as an Array: it is
 * an object keyed by its own indices, "0" upwards. Measured against real LINE,
 * each member's ranges are exactly that -- `{"0": {"1": start, "2": end, …}}`
 * -- which the first version read as an entry with no fields it knew, so every
 * id came back null and no message ever carried 已讀.
 *
 * A thrift struct's field ids start at 1, and a decoded list always starts at
 * index 0: that gap is the entire discriminator. Nothing here looks at how big
 * a number is, so a 13-digit timestamp can never be mistaken for a message id.
 */
function indexedEntries(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return null;
  const o = value as Json;
  // Integer-like keys enumerate in ascending numeric order, so this is exactly
  // "the keys are 0..n-1"; a struct's 1,2,3,4 fails on the first one.
  const keys = Object.keys(o);
  if (!keys.length) return null;
  for (let i = 0; i < keys.length; i++) if (keys[i] !== String(i)) return null;
  return keys.map((k) => o[k]);
}

/** How many list wrappers to unpick before calling the shape unrecognisable. */
const RANGE_MAX_DEPTH = 4;

/** A member's ranges, however deeply wrapped; the newest end wins. */
function lastReadOf(value: unknown, depth: number = 0): bigint | null {
  const list = depth < RANGE_MAX_DEPTH ? indexedEntries(value) : null;
  if (!list) return rangeEndId(value);
  let best: bigint | null = null;
  for (const e of list) {
    const id = lastReadOf(e, depth + 1);
    if (id !== null && (best === null || id > best)) best = id;
  }
  return best;
}

/** One TMessageReadRange -> member mid -> newest message id they have read. */
function readRangeToMap(entry: unknown): Map<string, bigint> {
  const out = new Map<string, bigint>();
  const ranges = ((entry ?? {}) as Json).ranges;
  if (!ranges || typeof ranges !== "object") return out;
  for (const [mid, value] of Object.entries(ranges as Json)) {
    const id = lastReadOf(value);
    if (mid && id !== null) out.set(mid, id);
  }
  return out;
}

/**
 * Everyone but us, by how far they have read, sorted. Built once per chat and
 * then binary-searched, because the alternative is a scan of the whole member
 * list for every bubble on screen -- a real group came back with 553 members,
 * and a page of 30 messages would have been 16,590 comparisons for a
 * decoration.
 */
function readIndexOf(
  lastRead: Map<string, bigint> | undefined,
  selfMid: string,
): bigint[] {
  if (!lastRead?.size) return [];
  const out: bigint[] = [];
  for (const [mid, upTo] of lastRead) if (mid !== selfMid) out.push(upTo);
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

/**
 * 已讀 for one of our own messages, off readIndexOf's array. The denominator
 * is everyone LINE reported a range for, minus ourselves: in a 1:1 that is the
 * one peer, so `all` is exactly 「已讀」; in a group it stays 「已讀 N」 until
 * everyone the daemon knows about has caught up. Absent rather than zero when
 * there are no ranges at all -- the panel must not print 已讀 0 for a chat we
 * know nothing about, and an absent field is the contract's way of saying so.
 */
function readByAt(
  sorted: bigint[],
  messageId: string,
): PluginReadBy | undefined {
  const id = asMessageId(messageId);
  if (!sorted.length || id === null) return undefined;
  // First index whose value is >= id; everything from there on has read it.
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < id) lo = mid + 1;
    else hi = mid;
  }
  const count = sorted.length - lo;
  return { count, all: count === sorted.length };
}
// enil:readrange-end

/** The fields a revalidated history row is compared on. */
function historyShape(m: PluginMessage): string {
  return `${m.id}|${m.text}|${m.unsent === true}|${m.edited === true}|${
    JSON.stringify(m.reactions ?? [])
  }|${m.readBy?.count ?? -1}|${JSON.stringify(m.sticons ?? [])}|${
    m.stickerSoundUrl ?? ""
  }`;
}

/**
 * The rows of a revalidated head page that a `history` event must carry: new
 * ids and rows whose shape changed. Every client merges a history event by id
 * and keeps what it does not cover, so sending only these is the same update
 * as the whole page -- a 100-row page used to put ~50 KB in the event ring
 * every time one read count moved.
 */
/** What `count` means when the caller did not say. */
const HISTORY_COUNT = 30;
/**
 * The most messages one `history` call will ask LINE for. The panel's own
 * setting stops at 200 too; this is the other half of that pair, because the
 * panel is not the only thing that can open the socket and `messagesCount`
 * went straight into the LINE request with no bound at all.
 */
const HISTORY_COUNT_MAX = 200;

/** Clamps a valid numeric history page size into [1, HISTORY_COUNT_MAX]. */
function historyCount(value: unknown): number {
  if (typeof value === "string") {
    if (value.trim() === "") return HISTORY_COUNT;
  } else if (typeof value !== "number") {
    return HISTORY_COUNT;
  }
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return HISTORY_COUNT;
  return Math.max(1, Math.min(HISTORY_COUNT_MAX, n));
}

function historyDelta(
  served: PluginMessage[],
  fresh: PluginMessage[],
): PluginMessage[] {
  const before = new Map(served.map((m) => [String(m.id), historyShape(m)]));
  return fresh.filter((m) => before.get(String(m.id)) !== historyShape(m));
}

export {
  albumIdFromMeta,
  albumPreviewSource,
  applyQueuedReactions,
  applyReaction,
  asMessageId,
  buildMentionMeta,
  callOpLine,
  chatMidOf,
  HISTORY_COUNT,
  HISTORY_COUNT_MAX,
  historyCount,
  historyDelta,
  indexedEntries,
  lastReadOf,
  MENTION_MID,
  messageRequestId,
  normalizeMentions,
  panelRequestId,
  parseMentionMeta,
  parseSticonMeta,
  photoGroupOf,
  postPreviewSource,
  previewableMessage,
  RANGE_MAX_DEPTH,
  rangeEndId,
  rawReactionType,
  REACTION_NAMES,
  REACTION_PICKABLE,
  reactionName,
  reactionsFromRaw,
  readByAt,
  readIndexOf,
  readRangeToMap,
  STICON_ID,
  STICON_PRODUCT_ID,
  sticonImageUrl,
  sticonReaction,
  summariseReactions,
  talkMetadataChange,
  talkOpEvent,
  talkOpNeedsFullSync,
};
export type { Mention, Sticon, TalkMetadataChange, TalkOp };
