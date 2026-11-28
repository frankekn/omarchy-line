/**
 * Local Unix-socket command dispatch for `proxy.ts`: local-only clipboard,
 * image caching, file upload streaming, profile management, and filtered
 * `subscribe` event buffering, while forwarding other commands upstream.
 */
import type { Client } from "@evex/linejs";
import type { ImageCache } from "./imagecache.ts";
import {
  type EventPushFilter,
  parseEventQuery,
} from "./modules/eventcommands.ts";
import { errorLine } from "./modules/text.ts";
import { DEFAULT_PROFILE, isValidProfileName } from "./profiles.ts";
import { asObject, isChatMid, type Json } from "./proxy-config.ts";
import type { RemoteAuth } from "./proxy-media.ts";
import type { ProxySessionState } from "./proxy-mirror.ts";
import { enrichWireError } from "./wire-errors.ts";

export interface LocalClient {
  conn: Deno.UnixConn;
  closed: boolean;
  filter: EventPushFilter | null;
  subscribingCount: number;
  subscribeBuffer: Json[];
  sendLine(line: string): void;
  close(): void;
}

export function matchesPushFilter(
  filter: EventPushFilter | null,
  frame: Json,
): boolean {
  if (!filter) return true;
  const ev = asObject(frame.event);
  if (ev) {
    if (filter.chat && ev.chat !== filter.chat) return false;
    if (
      filter.kinds &&
      (typeof ev.kind !== "string" || !filter.kinds.has(ev.kind))
    ) {
      return false;
    }
    return true;
  }
  if (asObject(frame.chat)) {
    return filter.includeChats === true;
  }
  return true;
}

export interface LocalCommandHandlerDeps {
  profile: string;
  mediaDir: string;
  target: {
    uploadUrl: string;
    profilesUrl: string;
  };
  auth: RemoteAuth;
  imageCache: ImageCache;
  clipboard: {
    discardClipboardStage(mediaDir: string, stage: string): Promise<void>;
    probeForSession(opts: {
      chat: string;
      owner: Client;
      generation: number;
      isCurrent(owner: Client, generation: number): boolean;
      validateTarget(chat: string): { ok: false; error: string } | null;
    }): Promise<Json>;
    consumeForSend(opts: {
      chat: string;
      stage: string;
      owner: Client;
      generation: number;
      validateTarget(chat: string): { ok: false; error: string } | null;
      send(stagedPath: string, filename: string): Promise<Json>;
    }): Promise<Json>;
  };
  sessionState(): ProxySessionState;
  sendUpstream(
    client: LocalClient,
    localId: unknown,
    cmd: string,
    payload: Json,
  ): void;
  sendUpstreamAndWait(cmd: string, payload: Json): Promise<Json>;
  log(line: string): void;
}

/** Build the handler for one local NDJSON command from QML / enil-ctl / enil-mcp. */
export function createLocalCommandHandler(
  deps: LocalCommandHandlerDeps,
): (client: LocalClient, req: Json) => Promise<void> {
  const {
    profile,
    mediaDir,
    target,
    auth,
    imageCache,
    clipboard,
    sessionState,
    sendUpstream,
    sendUpstreamAndWait,
    log,
  } = deps;

  /** Stream a local file up to remote /api/upload and return the remote upload path. */
  const uploadLocalFile = async (
    localPath: string,
    overrideName?: string,
  ): Promise<
    { ok: true; remotePath: string } | { ok: false; error: string }
  > => {
    if (!localPath) return { ok: false, error: "找不到要傳送的檔案" };
    const stat = await Deno.stat(localPath).catch(() => null);
    if (!stat || !stat.isFile) {
      return { ok: false, error: "找不到要傳送的檔案" };
    }
    if (stat.size === 0) {
      return { ok: false, error: "無法傳送空檔案" };
    }
    const rawName = overrideName || localPath.split(/[\\/]/).pop() || "file";
    const url = `${target.uploadUrl}?name=${encodeURIComponent(rawName)}`;

    const attempt = async (): Promise<Response> => {
      const file = await Deno.open(localPath, { read: true });
      const headers = new Headers({
        "content-type": "application/octet-stream",
        "content-length": String(stat.size),
      });
      const cookie = await auth.cookieHeader();
      if (cookie) headers.set("cookie", cookie);
      try {
        return await fetch(url, {
          method: "POST",
          headers,
          body: file.readable,
        });
      } catch (e) {
        try {
          file.close();
        } catch { /* closed by stream */ }
        throw e;
      }
    };

    try {
      let res = await attempt();
      if (res.status === 401 && auth.hasKey) {
        await res.body?.cancel();
        auth.invalidate();
        res = await attempt();
      }
      if (!res.ok) {
        const text = (await res.text().catch(() => "")).trim();
        return {
          ok: false,
          error: text || `遠端上傳失敗 (${res.status})`,
        };
      }
      const body = asObject(await res.json().catch(() => null));
      const remotePath = typeof body?.path === "string" ? body.path : "";
      if (!remotePath) return { ok: false, error: "遠端上傳回傳異常" };
      return { ok: true, remotePath };
    } catch (e) {
      log(`[proxy] upload failed: ${errorLine(e)}`);
      return { ok: false, error: "遠端上傳連線失敗" };
    }
  };

  return async (client: LocalClient, req: Json): Promise<void> => {
    const localId = req.id;
    const cmd = typeof req.cmd === "string" ? req.cmd : "";
    const reply = (body: Json) => {
      if (!client.closed) {
        client.sendLine(
          JSON.stringify(enrichWireError({ id: localId, ...body })),
        );
      }
    };

    if (!cmd) {
      reply({ ok: false, error: "bad request" });
      return;
    }
    if (cmd === "ping") {
      reply({ ok: true });
      return;
    }
    if (cmd === "discardClipboardImage") {
      await clipboard.discardClipboardStage(mediaDir, String(req.stage ?? ""));
      reply({ ok: true });
      return;
    }
    if (cmd === "image") {
      try {
        const url = String(req.url ?? "");
        const path = await imageCache.get(url, req.invalidate === true);
        reply({ ok: true, data: { path } });
      } catch {
        reply({ ok: false, error: "圖片下載失敗" });
      }
      return;
    }
    if (
      cmd === "profilesList" || cmd === "profilesAdd" ||
      cmd === "profilesRemove" || cmd === "profilesStart" ||
      cmd === "profilesStop"
    ) {
      if (profile !== DEFAULT_PROFILE) {
        reply({ ok: false, error: "只有 default daemon 支援 profile 管理" });
        return;
      }
      try {
        if (cmd === "profilesList") {
          const res = await auth.fetchAuthed(
            target.profilesUrl,
            () => ({ method: "GET" }),
          );
          if (!res.ok) {
            await res.body?.cancel();
            reply({
              ok: false,
              error: `遠端取得帳號列表失敗 (${res.status})`,
            });
            return;
          }
          const data = asObject(await res.json().catch(() => null));
          reply({
            ok: true,
            data: {
              profiles: Array.isArray(data?.profiles) ? data.profiles : [],
            },
          });
          return;
        }
        const name = String(req.name ?? "").trim().toLowerCase();
        if (!isValidProfileName(name)) {
          reply({ ok: false, error: "profile 名稱格式錯誤" });
          return;
        }
        if (cmd === "profilesAdd") {
          const res = await auth.fetchAuthed(target.profilesUrl, () => ({
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name }),
          }));
          if (!res.ok) {
            const text = (await res.text().catch(() => "")).trim();
            reply({
              ok: false,
              error: text || `遠端新增帳號失敗 (${res.status})`,
            });
            return;
          }
          const data = asObject(await res.json().catch(() => null));
          reply({ ok: true, data: { profile: data?.profile ?? null } });
          return;
        }
        if (cmd === "profilesRemove") {
          const purge = req.purge === true ? "?purge=1" : "";
          const res = await auth.fetchAuthed(
            `${target.profilesUrl}/${encodeURIComponent(name)}${purge}`,
            () => ({ method: "DELETE" }),
          );
          if (!res.ok) {
            const text = (await res.text().catch(() => "")).trim();
            reply({
              ok: false,
              error: text || `遠端移除帳號失敗 (${res.status})`,
            });
            return;
          }
          await res.body?.cancel();
          reply({ ok: true });
          return;
        }
        const action = cmd === "profilesStart" ? "start" : "stop";
        const res = await auth.fetchAuthed(
          `${target.profilesUrl}/${encodeURIComponent(name)}/${action}`,
          () => ({ method: "POST" }),
        );
        if (!res.ok) {
          const text = (await res.text().catch(() => "")).trim();
          reply({
            ok: false,
            error: text || `遠端${action}帳號失敗 (${res.status})`,
          });
          return;
        }
        await res.body?.cancel();
        reply({ ok: true });
      } catch (e) {
        log(`[proxy] ${cmd} failed: ${errorLine(e)}`);
        reply({ ok: false, error: "遠端 daemon 無法連線" });
      }
      return;
    }
    if (cmd === "probeClipboardImage") {
      const to = String(req.chat ?? "");
      const session = sessionState();
      const result = await clipboard.probeForSession({
        chat: to,
        owner: session.owner,
        generation: session.generation,
        isCurrent: (_owner, gen) => gen === sessionState().generation,
        validateTarget: (chat) =>
          isChatMid(chat) ? null : { ok: false, error: "不支援的聊天室" },
      });
      reply(result);
      return;
    }
    if (cmd === "sendClipboardImage") {
      const to = String(req.chat ?? "");
      const stage = String(req.stage ?? "");
      const start = sessionState();
      if (!start.accountMid) {
        reply({ ok: false, error: "尚未登入" });
        return;
      }
      const result = await clipboard.consumeForSend({
        chat: to,
        stage,
        owner: start.owner,
        generation: start.generation,
        validateTarget: (chat) =>
          isChatMid(chat) ? null : { ok: false, error: "不支援的聊天室" },
        send: async (stagedPath, filename) => {
          const uploaded = await uploadLocalFile(stagedPath, filename);
          if (!uploaded.ok) return { ok: false, error: uploaded.error };
          const now = sessionState();
          if (
            now.generation !== start.generation ||
            now.accountMid !== start.accountMid
          ) {
            return { ok: false, error: "帳號已變更，請重新傳送" };
          }
          return await sendUpstreamAndWait("sendFile", {
            cmd: "sendFile",
            chat: to,
            path: uploaded.remotePath,
            ...(req.requestId !== undefined
              ? { requestId: req.requestId }
              : {}),
            ...(req.replyTo !== undefined ? { replyTo: req.replyTo } : {}),
          });
        },
      });
      reply(result);
      return;
    }
    if (cmd === "sendFile") {
      const start = sessionState();
      if (!start.accountMid) {
        reply({ ok: false, error: "尚未登入" });
        return;
      }
      const uploaded = await uploadLocalFile(String(req.path ?? ""));
      if (!uploaded.ok) {
        reply({ ok: false, error: uploaded.error });
        return;
      }
      const now = sessionState();
      if (
        now.generation !== start.generation ||
        now.accountMid !== start.accountMid
      ) {
        reply({ ok: false, error: "帳號已變更，請重新傳送" });
        return;
      }
      sendUpstream(client, localId, "sendFile", {
        ...req,
        path: uploaded.remotePath,
      });
      return;
    }

    if (cmd === "subscribe") {
      const query = parseEventQuery(req, isChatMid);
      if ("error" in query) {
        reply({ ok: false, error: query.error });
        return;
      }
      const upstreamPayload: Json = {
        cmd: "events",
        sinceSeq: query.sinceSeq,
        limit: query.limit,
        ...(query.chat ? { chat: query.chat } : {}),
        ...(query.kinds ? { kinds: query.kinds } : {}),
      };
      client.subscribingCount++;
      let res: Json;
      try {
        res = await sendUpstreamAndWait("events", upstreamPayload);
      } finally {
        client.subscribingCount--;
      }
      if (client.closed) {
        client.subscribeBuffer.length = 0;
        return;
      }
      if (res.ok === true) {
        client.filter = {
          chat: query.chat,
          kinds: query.kinds ? new Set(query.kinds) : undefined,
          includeChats: query.includeChats,
        };
      }
      reply(res);
      if (client.subscribingCount === 0 && client.subscribeBuffer.length > 0) {
        for (const queued of client.subscribeBuffer.splice(0)) {
          if (matchesPushFilter(client.filter, queued)) {
            client.sendLine(JSON.stringify(queued));
          }
        }
      }
      return;
    }

    sendUpstream(client, localId, cmd, req);
  };
}
