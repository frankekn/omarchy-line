/**
 * Outbound messaging, reactions, recalls, group members, stickers, files,
 * and clipboard-image staging command handlers.
 *
 * `draftApprove` stays in `socket.ts` alongside `approvingDrafts` to preserve
 * its source-pinned module-scope lock contract.
 */
import type { Client } from "@evex/linejs";
import { pooledMap } from "../pool.ts";
import { classifyWireError } from "../wire-errors.ts";
import type { ForwardMediaArgs } from "./forward-media.ts";
import type { CommandSession } from "./session.ts";
import type { SentRequestStore } from "./sentrequests.ts";
import { sticonReaction, summariseReactions } from "./protocol.ts";
import type { PluginSticonPackage } from "./sticons.ts";
import { errorChainText } from "./text.ts";
import type {
  Json,
  MessageCursor,
  PluginMember,
  PluginReactor,
} from "./types.ts";

type TalkMessageArgs = Parameters<Client["base"]["talk"]["sendMessage"]>[0];
/** Names looked up at once when the batch lookup missed them. */
const REACTOR_NAME_WIDTH = 4;

export interface SendCommandDeps {
  owner: Client;
  generation: number;
  requestId: string;
  commit: CommandSession["commit"];
  myMid(): string;
  sessionIsCurrent(owner: Client, generation: number): boolean;
  midKind(mid: string): "user" | "chat";
  isMe(mid: string): boolean;
  members(chat: string): Promise<PluginMember[]>;
  buildMentionMeta(
    mentions: unknown,
    text: string,
  ): Record<string, string> | undefined;
  sendArgs(
    to: string,
    text: string,
    meta: Record<string, string> | undefined,
    replyTo: string,
  ): TalkMessageArgs;
  sentRequests: Pick<SentRequestStore, "track">;
  localDeletes: {
    reviveChat(myMid: string, chat: string): boolean;
    save(): Promise<unknown>;
  };
  refreshChat(chat: string, reason?: string): void;
  stickerPackages(refresh: boolean): Promise<unknown[]>;
  stickerListRefusal(error: unknown): Json;
  sendSticker(
    req: Json,
    getPackages: (refresh: boolean) => Promise<unknown[]>,
    send: (args: TalkMessageArgs) => Promise<unknown>,
  ): Promise<Json>;
  /** With `error`, the packs may be too few or out of date. */
  sticonPackages(
    refresh: boolean,
  ): Promise<{ packages: PluginSticonPackage[]; error?: string }>;
  /** What a reaction says of its pack, or why there is none. */
  sticonPack(
    productId: string,
  ): Promise<{ version: number; animated: boolean } | string>;
  reactionPickable: readonly string[];
  /** message id -> reactor mid -> reaction type. */
  reactionsByMessage: ReadonlyMap<string, ReadonlyMap<string, string>>;
  warmNames(mids: string[]): Promise<unknown>;
  /** The mid itself when no name is known. */
  resolveName(mid: string): Promise<string>;
  avatar(mid: string): string | undefined;
  asMessageId(raw: string): number | bigint | null;
  messageCursor(chat: string, id: string): Promise<MessageCursor | undefined>;
  fileTargetRefusal(to: string): Json | null;
  sendFilePath(
    to: string,
    path: string,
    owner: Client,
    generation: number,
    requestId: string,
    filename?: string,
    original?: boolean,
  ): Promise<Json>;
  forwardMedia(args: ForwardMediaArgs): Promise<Json>;
  clipboard: {
    probeForSession(opts: {
      chat: string;
      owner: Client;
      generation: number;
      isCurrent: (owner: Client, generation: number) => boolean;
      validateTarget?: (chat: string) => Json | null;
    }): Promise<Json>;
    consumeForSend(opts: {
      chat: string;
      stage: string;
      owner: Client;
      generation: number;
      send: (path: string, filename: string) => Promise<Json>;
      validateTarget?: (chat: string) => Json | null;
    }): Promise<Json>;
  };
}

const SEND_COMMANDS = new Set([
  "members",
  "send",
  "reply",
  "stickers",
  "sendSticker",
  "sticons",
  "react",
  "reactions",
  "unsend",
  "sendFile",
  "forwardMedia",
  "probeClipboardImage",
  "sendClipboardImage",
]);

/**
 * Handles `discardClipboardImage` before the session gate so a panel moving to
 * another chat can still release a staged snapshot without a live session.
 */
export function handlePreLoginClipboardCommand(
  req: Json,
  mediaDir: string,
  discardClipboardStage: (dir: string, stage: string) => Promise<void>,
): Promise<Json> | null {
  if (String(req.cmd ?? "") !== "discardClipboardImage") return null;
  return discardClipboardStage(mediaDir, String(req.stage ?? "")).then(() => ({
    ok: true,
  }));
}

/** The id of the message a sendMessage call resolved to, if it has one. */
export function sentMessageId(message: unknown): string | undefined {
  const id = (message as { id?: unknown } | null | undefined)?.id;
  return id === undefined || id === null ? undefined : String(id);
}

/** What LINE's refusal of a LINE emoji means, or null for any other error. */
function sticonRefusal(error: unknown): string | null {
  const text = errorChainText(error);
  if (/USER_NOT_STICON_OWNER|(?:^|\s|"code":\s*"?)121\b/.test(text)) {
    return "你沒有這組 LINE 表情貼";
  }
  return /invalid paidReactionType/i.test(text)
    ? "LINE 不接受這個表情貼"
    : null;
}

// A send can succeed after logout. Keep its outcome, but never revive a
// chat or schedule refresh work for the session that replaced it.
function publishSend(
  deps: SendCommandDeps,
  chat: string,
  refresh = true,
): void {
  deps.commit(() => {
    if (deps.localDeletes.reviveChat(deps.myMid(), chat)) {
      void deps.localDeletes.save();
    }
    if (refresh) deps.refreshChat(chat);
  });
}

async function messageInChat(
  req: Json,
  deps: SendCommandDeps,
): Promise<{ cursor: MessageCursor } | { ok: false; error: string }> {
  const chat = String(req.chat ?? "");
  const cursor = await deps.messageCursor(chat, String(req.messageId ?? ""));
  if (!deps.sessionIsCurrent(deps.owner, deps.generation)) {
    return { ok: false, error: "尚未登入" };
  }
  if (!cursor || cursor.deleted) {
    return { ok: false, error: "訊息不在快取裡" };
  }
  return cursor.chat === chat
    ? { cursor }
    : { ok: false, error: "訊息不在這個聊天室" };
}

/** Returns null for commands outside the send/interact family. */
export function handleSendCommand(
  req: Json,
  deps: SendCommandDeps,
): Promise<Json> | null {
  const cmd = String(req.cmd ?? "");
  if (!SEND_COMMANDS.has(cmd)) return null;
  return runSendCommand(cmd, req, deps);
}

async function runSendCommand(
  cmd: string,
  req: Json,
  deps: SendCommandDeps,
): Promise<Json> {
  const { owner, generation, requestId } = deps;

  if (cmd === "members") {
    const chatMid = String(req.chat ?? "");
    if (!chatMid || deps.midKind(chatMid) === "user") {
      return { ok: false, error: "這不是群組，沒有成員名單" };
    }
    const list = await deps.members(chatMid);
    if (!deps.sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    return { ok: true, data: list };
  }

  if (cmd === "send" || cmd === "reply") {
    const to = String(req.chat ?? "");
    const text = String(req.text ?? "");
    const replyTo = cmd === "reply" ? String(req.replyTo ?? "") : "";
    if (cmd === "reply" && !replyTo) {
      return { ok: false, error: "沒有指定要回覆哪一則訊息" };
    }
    const meta = deps.buildMentionMeta(req.mentions, text);
    await deps.sentRequests.track(
      to,
      requestId,
      { contentType: "NONE", text },
      () => owner.base.talk.sendMessage(deps.sendArgs(to, text, meta, replyTo)),
      sentMessageId,
    );
    publishSend(deps, to);
    return { ok: true };
  }

  if (cmd === "stickers") {
    try {
      const packages = await deps.stickerPackages(req.refresh === true);
      return { ok: true, data: { packages } };
    } catch (e) {
      return deps.stickerListRefusal(e);
    }
  }

  if (cmd === "sendSticker") {
    const res = await deps.sendSticker(req, deps.stickerPackages, (args) => {
      if (!deps.sessionIsCurrent(owner, generation)) {
        throw new Error("尚未登入");
      }
      return deps.sentRequests.track(
        args.to,
        requestId,
        {
          contentType: "STICKER",
          sticker: String(args.contentMetadata?.STKID ?? ""),
        },
        () => owner.base.talk.sendMessage(args),
        sentMessageId,
      );
    });
    if (res.ok) {
      const to = String(req.chat ?? "");
      if (to) publishSend(deps, to);
    }
    return res;
  }

  if (cmd === "sticons") {
    const data = await deps.sticonPackages(req.refresh === true);
    return {
      ok: true,
      data: { ...data, ...(data.error ? classifyWireError(data.error) : {}) },
    };
  }

  if (cmd === "react") {
    const messageId = String(req.messageId ?? "");
    const emoji = sticonReaction(String(req.type ?? ""));
    const type = String(req.type ?? "").toUpperCase();
    if (!emoji && !deps.reactionPickable.includes(type)) {
      return { ok: false, error: "不支援的表情" };
    }
    const id = deps.asMessageId(messageId);
    if (id === null) return { ok: false, error: "訊息 id 不對" };
    const found = await messageInChat(req, deps);
    if ("error" in found) return found;
    type Reaction = Parameters<typeof owner.base.talk.react>[0]["reaction"];
    let reaction = type as Reaction;
    if (emoji) {
      const pack = await deps.sticonPack(emoji.productId);
      if (typeof pack === "string") return { ok: false, error: pack };
      if (!deps.sessionIsCurrent(owner, generation)) {
        return { ok: false, error: "尚未登入" };
      }
      reaction = {
        ...emoji,
        resourceType: pack.animated ? 2 : 1,
        version: pack.version || 1,
      };
    }
    try {
      await owner.base.talk.react({ id, reaction });
    } catch (error) {
      const refused = emoji && sticonRefusal(error);
      if (!refused) throw error;
      return { ok: false, error: refused };
    }
    deps.commit(() => deps.refreshChat(String(req.chat ?? "")));
    return { ok: true };
  }

  if (cmd === "reactions") {
    const byUser = deps.reactionsByMessage.get(String(req.messageId ?? ""));
    if (!byUser?.size) return { ok: true, data: [] };
    // Copied before the lookups: a reaction can arrive while they run.
    const picked = summariseReactions(new Map(byUser), "").flatMap((
      { type, url },
    ) =>
      [...byUser].filter(([, chosen]) => chosen === type).map(([mid]) => ({
        mid,
        type,
        url,
      }))
    );
    // One request for the names nobody has asked for yet, like `members`.
    await deps.warmNames(picked.map(({ mid }) => mid));
    const current = () => deps.sessionIsCurrent(owner, generation);
    const names = await pooledMap(
      picked,
      REACTOR_NAME_WIDTH,
      ({ mid }) => deps.resolveName(mid),
      current,
    );
    if (!names || !current()) return { ok: false, error: "尚未登入" };
    const data = picked.map(({ mid, type, url }, i): PluginReactor => {
      const avatarPath = deps.avatar(mid);
      return {
        mid,
        name: names[i] === mid ? "" : names[i],
        type,
        ...(url ? { url } : {}),
        mine: deps.isMe(mid),
        ...(avatarPath ? { avatarPath } : {}),
      };
    });
    return { ok: true, data };
  }

  if (cmd === "unsend") {
    const messageId = String(req.messageId ?? "");
    const found = await messageInChat(req, deps);
    if ("error" in found) return found;
    const { cursor } = found;
    if (!deps.isMe(String(cursor.from ?? ""))) {
      return { ok: false, error: "只能收回自己傳的訊息" };
    }
    const seq = await owner.base.getReqseq();
    if (!deps.sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    await owner.base.talk.unsendMessage({ seq, messageId });
    deps.commit(() => deps.refreshChat(String(cursor.chat ?? ""), "unsend"));
    return { ok: true };
  }

  if (cmd === "sendFile") {
    const to = String(req.chat ?? "");
    const res = await deps.sendFilePath(
      to,
      String(req.path ?? ""),
      owner,
      generation,
      requestId,
      "",
      req.original === true,
    );
    if (res.ok) publishSend(deps, to, false);
    return res;
  }

  if (cmd === "forwardMedia") {
    const to = String(req.to ?? "");
    // Before the original is fetched for a chat that cannot take it.
    const refused = deps.fileTargetRefusal(to);
    if (refused) return refused;
    const res = await deps.forwardMedia({
      chat: String(req.chat ?? ""),
      messageId: String(req.messageId ?? ""),
      to,
      requestId,
    });
    if (res.ok) publishSend(deps, to, false);
    return res;
  }

  if (cmd === "probeClipboardImage") {
    return await deps.clipboard.probeForSession({
      chat: String(req.chat ?? ""),
      owner,
      generation,
      isCurrent: deps.sessionIsCurrent,
      validateTarget: deps.fileTargetRefusal,
    });
  }

  const to = String(req.chat ?? "");
  const stage = String(req.stage ?? "");
  const res = await deps.clipboard.consumeForSend({
    chat: to,
    stage,
    owner,
    generation,
    validateTarget: deps.fileTargetRefusal,
    send: (path, filename) =>
      deps.sendFilePath(
        to,
        path,
        owner,
        generation,
        requestId,
        filename,
      ),
  });
  if (res.ok) publishSend(deps, to, false);
  return res;
}
