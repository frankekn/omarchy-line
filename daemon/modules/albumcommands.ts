/**
 * Album read and photo download command handlers (`albumsList`, `albumPhotos`,
 * `albumPhoto`).
 *
 * The socket owns the logged-in session gate and transport framing; this module
 * owns input validation, delegation to `albums.ts`, and session-currency checks.
 */
import type { Client } from "@evex/linejs";
import type { Json } from "./types.ts";

export interface AlbumCommandDeps {
  owner: Client;
  generation: number;
  isChatMid(mid: string): boolean;
  sessionIsCurrent(owner: Client, generation: number): boolean;
  listChatAlbums(
    owner: Client,
    generation: number,
    chat: string,
    opts: { refresh: boolean; cursor?: string },
  ): Promise<
    { albums: unknown[]; hasMore?: boolean; nextCursor?: string | null }
  >;
  listAlbumPhotos(
    owner: Client,
    generation: number,
    chat: string,
    albumId: string,
    opts: { cursor?: string; limit?: number },
  ): Promise<Json>;
  cacheAlbumPhoto(
    owner: Client,
    generation: number,
    chat: string,
    albumId: string,
    oid: string,
    sid: "a" | "v",
  ): Promise<Json>;
  refusalText(error: unknown): string;
}

const ALBUM_COMMANDS = new Set(["albumsList", "albumPhotos", "albumPhoto"]);

/** Returns null for commands outside the album family. */
export function handleAlbumCommand(
  req: Json,
  deps: AlbumCommandDeps,
): Promise<Json> | null {
  const cmd = String(req.cmd ?? "");
  if (!ALBUM_COMMANDS.has(cmd)) return null;
  return runAlbumCommand(cmd, req, deps);
}

async function runAlbumCommand(
  cmd: string,
  req: Json,
  deps: AlbumCommandDeps,
): Promise<Json> {
  const chat = String(req.chat ?? "");
  if (!chat) return { ok: false, error: "沒有指定是哪一間聊天室" };
  if (!deps.isChatMid(chat)) return { ok: false, error: "不支援的聊天室" };

  if (cmd === "albumsList") {
    const cursor = typeof req.cursor === "string" && req.cursor.trim()
      ? req.cursor.trim()
      : undefined;
    if (cursor && cursor.length > 512) {
      return { ok: false, error: "無效的分頁游標" };
    }
    try {
      const page = await deps.listChatAlbums(
        deps.owner,
        deps.generation,
        chat,
        { refresh: req.refresh === true, cursor },
      );
      if (!deps.sessionIsCurrent(deps.owner, deps.generation)) {
        return { ok: false, error: "尚未登入" };
      }
      return {
        ok: true,
        data: {
          albums: page.albums,
          ...(page.hasMore && page.nextCursor
            ? { hasMore: true, nextCursor: page.nextCursor }
            : {}),
        },
      };
    } catch (e) {
      return { ok: false, error: deps.refusalText(e) };
    }
  }

  if (cmd === "albumPhotos") {
    const albumId = String(req.albumId ?? "");
    const cursor = typeof req.cursor === "string" ? req.cursor : undefined;
    const limit = typeof req.limit === "number" ? req.limit : undefined;
    try {
      const data = await deps.listAlbumPhotos(
        deps.owner,
        deps.generation,
        chat,
        albumId,
        { cursor, limit },
      );
      if (!deps.sessionIsCurrent(deps.owner, deps.generation)) {
        return { ok: false, error: "尚未登入" };
      }
      return { ok: true, data };
    } catch (e) {
      return { ok: false, error: deps.refusalText(e) };
    }
  }

  const albumId = String(req.albumId ?? "");
  const oid = String(req.oid ?? "");
  const sid = req.sid === "v" ? "v" : "a";
  try {
    const cached = await deps.cacheAlbumPhoto(
      deps.owner,
      deps.generation,
      chat,
      albumId,
      oid,
      sid,
    );
    if (!deps.sessionIsCurrent(deps.owner, deps.generation)) {
      return { ok: false, error: "尚未登入" };
    }
    return { ok: true, data: cached };
  } catch (e) {
    return { ok: false, error: deps.refusalText(e) };
  }
}
