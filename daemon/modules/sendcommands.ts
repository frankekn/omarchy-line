/**
 * Outbound messaging, reactions, recalls, group members, stickers, files,
 * and clipboard-image staging command handlers.
 *
 * `draftApprove` stays in `socket.ts` alongside `approvingDrafts` to preserve
 * its source-pinned module-scope lock contract.
 */
import type { Client } from "@evex/linejs";
import type { Json, MessageCursor, PluginMember } from "./types.ts";

export interface ClipboardStageBinding {
  owner: Client;
  generation: number;
  chat: string;
  claimed?: boolean;
}

type TalkMessageArgs = Parameters<Client["base"]["talk"]["sendMessage"]>[0];

export interface SendCommandDeps {
  owner: Client;
  generation: number;
  requestId: string;
  mediaDir: string;
  myMid(): string;
  sessionIsCurrent(owner: Client, generation: number): boolean;
  midKind(mid: string): "user" | "chat";
  isMe(mid: string): boolean;
  memberCache: Map<string, { at: number; list: PluginMember[] }>;
  membersTtlMs: number;
  warmNames(mids: string[]): Promise<void>;
  resolveName(
    mid: string,
    owner: Client,
    generation: number,
  ): Promise<string>;
  buildMentionMeta(
    mentions: unknown,
    text: string,
  ): Record<string, string> | undefined;
  sendArgs(
    to: string,
    text: string,
    meta: Record<string, string> | undefined,
    replyTo: string,
    requestId: string,
  ): TalkMessageArgs;
  localDeletes: {
    reviveChat(myMid: string, chat: string): boolean;
    save(): Promise<void>;
  };
  refreshChat(chat: string, reason?: string): void;
  stickerPackages(refresh: boolean): Promise<unknown[]>;
  stickerListRefusal(error: unknown): Json;
  sendSticker(
    req: Json,
    getPackages: (refresh: boolean) => Promise<unknown[]>,
    send: (args: TalkMessageArgs) => Promise<unknown>,
    requestId: string,
  ): Promise<Json>;
  reactionPickable: readonly string[];
  asMessageId(raw: string): number | bigint | null;
  cursors: Map<string, MessageCursor>;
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
  clipboard: {
    stageTtlMs: number;
    sessions: Map<string, ClipboardStageBinding>;
    wlPaste(args: string[]): Promise<{
      code: number;
      stdout: Uint8Array;
      stderr: string;
      missing?: boolean;
    }>;
    clipboardStage(
      mediaDir: string,
      id: string,
      paste: SendCommandDeps["clipboard"]["wlPaste"],
    ): Promise<Json>;
    discardClipboardStage(mediaDir: string, stage: string): Promise<void>;
    discardBoundClipboardStage(stage: string): Promise<void>;
    expireClipboardStage(
      mediaDir: string,
      stage: string,
      ttlMs: number,
      schedule: typeof setTimeout,
      onExpire: (mediaDir: string, stage: string) => Promise<void>,
    ): void;
    claimClipboardStageBinding(
      sessions: Map<string, ClipboardStageBinding>,
      stage: string,
      owner: Client,
      generation: number,
      chat: string,
    ): "claimed" | "missing" | "mismatch" | "busy";
    sendClipboardImageRequest(
      mediaDir: string,
      stage: string,
      id: string,
      paste: SendCommandDeps["clipboard"]["wlPaste"],
      send: (path: string, filename: string) => Promise<Json>,
    ): Promise<Json>;
  };
}

const SEND_COMMANDS = new Set([
  "members",
  "send",
  "reply",
  "stickers",
  "sendSticker",
  "react",
  "unsend",
  "sendFile",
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

function reviveAndRefresh(deps: SendCommandDeps, chat: string): void {
  if (deps.localDeletes.reviveChat(deps.myMid(), chat)) {
    void deps.localDeletes.save();
  }
  if (deps.sessionIsCurrent(deps.owner, deps.generation)) {
    deps.refreshChat(chat);
  }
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
    const hit = deps.memberCache.get(chatMid);
    if (hit && Date.now() - hit.at < deps.membersTtlMs) {
      return { ok: true, data: hit.list };
    }
    const chat = await owner.getChat(chatMid);
    if (!deps.sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    const group = chat?.raw?.extra?.groupExtra;
    const mids: string[] = group?.memberMids
      ? Object.keys(group.memberMids)
      : [];
    if (!mids.length) {
      return {
        ok: false,
        error: chatMid.startsWith("r")
          ? "多人聊天室（room）拿不到成員名單"
          : "這個聊天室沒有成員名單",
      };
    }
    await deps.warmNames(mids);
    const list: PluginMember[] = [];
    for (const mid of mids) {
      if (deps.isMe(mid)) continue;
      list.push({ mid, name: await deps.resolveName(mid, owner, generation) });
      if (!deps.sessionIsCurrent(owner, generation)) {
        return { ok: false, error: "尚未登入" };
      }
    }
    list.sort((a, b) => a.name.localeCompare(b.name, "zh-Hant"));
    if (!deps.sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    deps.memberCache.set(chatMid, { at: Date.now(), list });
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
    await owner.base.talk.sendMessage(
      deps.sendArgs(to, text, meta, replyTo, requestId),
    );
    reviveAndRefresh(deps, to);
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
      return owner.base.talk.sendMessage(args);
    }, requestId);
    if (res.ok) {
      const to = String(req.chat ?? "");
      if (to) reviveAndRefresh(deps, to);
    }
    return res;
  }

  if (cmd === "react") {
    const messageId = String(req.messageId ?? "");
    const type = String(req.type ?? "").toUpperCase();
    if (!deps.reactionPickable.includes(type)) {
      return { ok: false, error: "不支援的表情" };
    }
    const id = deps.asMessageId(messageId);
    if (id === null) return { ok: false, error: "訊息 id 不對" };
    type Reaction = Parameters<typeof owner.base.talk.react>[0]["reaction"];
    await owner.base.talk.react({ id, reaction: type as Reaction });
    if (deps.sessionIsCurrent(owner, generation)) {
      deps.refreshChat(String(req.chat ?? ""));
    }
    return { ok: true };
  }

  if (cmd === "unsend") {
    const messageId = String(req.messageId ?? "");
    const cursor = deps.cursors.get(messageId);
    if (!cursor || cursor.deleted) {
      return { ok: false, error: "訊息不在快取裡" };
    }
    if (!deps.isMe(String(cursor.from ?? ""))) {
      return { ok: false, error: "只能收回自己傳的訊息" };
    }
    const seq = await owner.base.getReqseq();
    if (!deps.sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    await owner.base.talk.unsendMessage({ seq, messageId });
    if (deps.sessionIsCurrent(owner, generation)) {
      deps.refreshChat(String(cursor.chat ?? ""), "unsend");
    }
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
    if (res.ok && deps.localDeletes.reviveChat(deps.myMid(), to)) {
      void deps.localDeletes.save();
    }
    return res;
  }

  if (cmd === "probeClipboardImage") {
    const to = String(req.chat ?? "");
    const bad = deps.fileTargetRefusal(to);
    if (bad) return bad;
    const result = await deps.clipboard.clipboardStage(
      deps.mediaDir,
      crypto.randomUUID(),
      deps.clipboard.wlPaste,
    );
    const stage = String((result.data as Json | undefined)?.stage ?? "");
    if (result.ok === true && stage) {
      if (!deps.sessionIsCurrent(owner, generation)) {
        await deps.clipboard.discardClipboardStage(deps.mediaDir, stage);
        return { ok: false, error: "尚未登入" };
      }
      deps.clipboard.sessions.set(stage, { owner, generation, chat: to });
      deps.clipboard.expireClipboardStage(
        deps.mediaDir,
        stage,
        deps.clipboard.stageTtlMs,
        setTimeout,
        async (_dir, expiredStage) =>
          await deps.clipboard.discardBoundClipboardStage(expiredStage),
      );
    }
    return result;
  }

  const to = String(req.chat ?? "");
  const stage = String(req.stage ?? "");
  if (!stage) {
    const bad = deps.fileTargetRefusal(to);
    if (bad) return bad;
  } else {
    const claim = deps.clipboard.claimClipboardStageBinding(
      deps.clipboard.sessions,
      stage,
      owner,
      generation,
      to,
    );
    if (claim !== "claimed") {
      if (claim === "mismatch") {
        await deps.clipboard.discardClipboardStage(deps.mediaDir, stage);
      }
      return { ok: false, error: "剪貼簿暫存已失效" };
    }
  }
  try {
    const res = await deps.clipboard.sendClipboardImageRequest(
      deps.mediaDir,
      stage,
      crypto.randomUUID(),
      deps.clipboard.wlPaste,
      (path, filename) =>
        deps.sendFilePath(
          to,
          path,
          owner,
          generation,
          requestId,
          filename,
        ),
    );
    if (res.ok && deps.localDeletes.reviveChat(deps.myMid(), to)) {
      void deps.localDeletes.save();
    }
    return res;
  } finally {
    if (stage) deps.clipboard.sessions.delete(stage);
  }
}
