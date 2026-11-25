/**
 * LINE Album (`MoaService`) client integration and local disk cache.
 *
 * Fetches chat albums, photo lists, and image/video bytes on demand via
 * `client.base.moa` (channel `1375220249`), respecting restriction halts and
 * refreshing expired album channel tokens once per request. Downloaded items are
 * cached atomically under `${MEDIA_DIR}/albums/<chatMid>/<albumId>/<oid>` with
 * mode `0600`.
 *
 * Dependency direction: sits alongside messages.ts/avatars.ts; imports only
 * runtime/env/state/session/restriction/text/names/types.
 */
import type { Client } from "@evex/linejs";
import { WorkLane } from "../runtime.ts";
import { nameCache } from "./caches.ts";
import {
  MEDIA_DIR,
  MEDIA_RETENTION_MAX_AGE_MS,
  MEDIA_RETENTION_MAX_BYTES,
} from "./env.ts";
import { haltForRestriction, restriction } from "./restriction.ts";
import { sessionIsCurrent } from "./session.ts";
import { isChatMid, me } from "./state.ts";
import { classifyLoginError, errorLine, RESTRICTED_TEXT } from "./text.ts";
import type { PluginAlbum, PluginAlbumPhoto } from "./types.ts";

const ALBUMS_DIR = `${MEDIA_DIR}/albums`;
const ALBUM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ALBUM_OID_RE = /^[A-Za-z0-9_=-]{8,256}$/;
const ALBUM_LIST_CACHE_MS = 30_000;
const ALBUM_LIST_PAGE_BUDGET = 100;

export interface ChatAlbumsPage {
  albums: PluginAlbum[];
  hasMore: boolean;
  nextCursor: string | null;
}

const albumPhotoLane = new WorkLane(4, 120, 1);
const pendingAlbumPhotos = new Map<string, Promise<{ path: string }>>();

let albumListCache: {
  myMid: string;
  generation: number;
  fetchedAt: number;
  albums: PluginAlbum[];
  nextCursor: string | null;
  seenCursors: Set<string>;
} | null = null;
let albumListInflight: {
  myMid: string;
  generation: number;
  cursor: string;
  promise: Promise<{ albums: PluginAlbum[]; nextCursor: string | null }>;
} | null = null;

/** Clears cached album list state (called on logout or session switch). */
export function clearAlbumCache(): void {
  albumListCache = null;
  albumListInflight = null;
}

/** Validates an album identifier for safe Moa/path use. */
export function isValidAlbumId(albumId: string): boolean {
  return ALBUM_ID_RE.test(albumId);
}

/** Validates an album media object id (`oid`). */
export function isValidAlbumOid(oid: string): boolean {
  return ALBUM_OID_RE.test(oid);
}

/** Returns the local cache path for an album photo or video. */
export function albumPhotoCachePath(
  chatMid: string,
  albumId: string,
  oid: string,
  albumsDir = ALBUMS_DIR,
): string {
  if (!isChatMid(chatMid)) {
    throw new Error("不支援的聊天室");
  }
  if (!ALBUM_ID_RE.test(albumId)) {
    throw new Error("無效的相簿識別碼");
  }
  if (!ALBUM_OID_RE.test(oid)) {
    throw new Error("無效的相簿媒體識別碼");
  }
  return `${albumsDir}/${chatMid}/${albumId}/${oid}`;
}

function isAlbumTokenAuthError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const info = (err as { info?: unknown }).info;
    if (info && typeof info === "object") {
      const status = (info as { status?: unknown }).status;
      if (status === 401 || status === 403) return true;
    }
    const status = (err as { status?: unknown }).status;
    if (status === 401 || status === 403) return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\bHTTP (?:401|403)\b/i.test(msg);
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("Aborted", "AbortError");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

/**
 * Executes a Moa call while honoring restriction halts and refreshing an
 * expired Moa channel token once on HTTP 401/403.
 */
export async function withMoaTokenRetry<T>(
  owner: Client,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal);
  if (restriction) throw new Error(RESTRICTED_TEXT);
  try {
    return await fn();
  } catch (err) {
    if (classifyLoginError(err) === "restricted") {
      haltForRestriction(err);
      throw err;
    }
    if (signal?.aborted) throw err;
    if (!isAlbumTokenAuthError(err)) throw err;
    owner.base.moa.clearAlbumChannelToken();
    throwIfAborted(signal);
    if (restriction) throw new Error(RESTRICTED_TEXT);
    try {
      return await fn();
    } catch (retryErr) {
      if (classifyLoginError(retryErr) === "restricted") {
        haltForRestriction(retryErr);
      }
      throw retryErr;
    }
  }
}

/** Downloads raw bytes for an album photo (`album/a`) or video (`album/v`). */
export function downloadAlbumPhotoBytes(
  owner: Client,
  options: {
    chatId: string;
    albumId: string;
    oid: string;
    prefix?: "album/a" | "album/v";
    signal?: AbortSignal;
  },
): Promise<Uint8Array> {
  if (!isChatMid(options.chatId)) {
    return Promise.reject(new Error("不支援的聊天室"));
  }
  if (!ALBUM_ID_RE.test(options.albumId)) {
    return Promise.reject(new Error("無效的相簿識別碼"));
  }
  if (!ALBUM_OID_RE.test(options.oid)) {
    return Promise.reject(new Error("無效的相簿媒體識別碼"));
  }
  const prefix = options.prefix ?? "album/a";
  if (prefix !== "album/a" && prefix !== "album/v") {
    return Promise.reject(new Error("不支援的相簿媒體類型"));
  }
  const base = owner.base as unknown as {
    fetch?: typeof fetch;
    endpoint?: string;
    config?: { timeout?: number };
    request?: {
      getHeader?: (method: "GET" | "POST") => Record<string, string>;
    };
    moa: {
      getAlbumChannelToken?: () => Promise<string>;
      downloadPhoto: Client["base"]["moa"]["downloadPhoto"];
    };
  };
  if (
    options.signal &&
    typeof base.fetch === "function" &&
    typeof base.moa.getAlbumChannelToken === "function" &&
    typeof base.request?.getHeader === "function" &&
    typeof base.endpoint === "string" &&
    base.endpoint
  ) {
    const signal = options.signal;
    return withMoaTokenRetry(
      owner,
      async () => {
        throwIfAborted(signal);
        const token = await base.moa.getAlbumChannelToken!();
        throwIfAborted(signal);
        const headers: Record<string, string> = {
          ...base.request!.getHeader!("GET"),
          "X-Line-ChannelToken": token,
          "X-Line-Album": String(options.albumId),
          "X-Line-Mid": options.chatId,
        };
        const url = `https://${base.endpoint}/oa/r/${prefix}/${
          encodeURIComponent(options.oid)
        }`;
        const rawTimeout = base.config?.timeout;
        const timeoutMs =
          typeof rawTimeout === "number" && Number.isFinite(rawTimeout) &&
            rawTimeout > 0
            ? rawTimeout
            : 30_000;
        const combined = AbortSignal.any([
          AbortSignal.timeout(timeoutMs),
          signal,
        ]);
        const res = await base.fetch!(url, {
          method: "POST",
          headers,
          body: new Uint8Array(),
          signal: combined,
        });
        if (!res.ok) {
          throw Object.assign(
            new Error(`OBS ${options.oid} HTTP ${res.status}`),
            { info: { status: res.status } },
          );
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        throwIfAborted(signal);
        return bytes;
      },
      signal,
    );
  }
  return withMoaTokenRetry(
    owner,
    async () => {
      throwIfAborted(options.signal);
      const bytes = await owner.base.moa.downloadPhoto({
        chatId: options.chatId,
        albumId: options.albumId,
        oid: options.oid,
        prefix,
      });
      throwIfAborted(options.signal);
      return bytes;
    },
    options.signal,
  );
}

/** Lists albums belonging to `chatMid` via Moa, sorted newest first. */
export async function listChatAlbums(
  owner: Client,
  generation: number,
  chatMid: string,
  opts: {
    refresh?: boolean;
    cursor?: string;
    maxPages?: number;
    now?: () => number;
  } = {},
): Promise<ChatAlbumsPage> {
  if (!isChatMid(chatMid)) throw new Error("不支援的聊天室");
  const now = opts.now ?? (() => Date.now());
  const myMid = String(me.mid ?? "");
  const startCursor = typeof opts.cursor === "string" ? opts.cursor.trim() : "";
  if (startCursor.length > 512) {
    throw new Error("無效的分頁游標");
  }
  const pageBudget = typeof opts.maxPages === "number" &&
      Number.isInteger(opts.maxPages) &&
      opts.maxPages > 0
    ? Math.min(ALBUM_LIST_PAGE_BUDGET, opts.maxPages)
    : ALBUM_LIST_PAGE_BUDGET;

  if (
    !opts.refresh &&
    !startCursor &&
    albumListCache &&
    albumListCache.myMid === myMid &&
    albumListCache.generation === generation &&
    now() - albumListCache.fetchedAt < ALBUM_LIST_CACHE_MS
  ) {
    return {
      albums: albumListCache.albums.filter((a) => a.chatId === chatMid),
      hasMore: Boolean(albumListCache.nextCursor),
      nextCursor: albumListCache.nextCursor,
    };
  }

  let batch: { albums: PluginAlbum[]; nextCursor: string | null };
  if (
    !opts.refresh &&
    albumListInflight &&
    albumListInflight.myMid === myMid &&
    albumListInflight.generation === generation &&
    albumListInflight.cursor === startCursor
  ) {
    batch = await albumListInflight.promise;
  } else {
    const continuingCache = Boolean(
      !opts.refresh &&
        startCursor &&
        albumListCache &&
        albumListCache.myMid === myMid &&
        albumListCache.generation === generation &&
        albumListCache.nextCursor === startCursor,
    );
    const byKey = new Map<string, PluginAlbum>();
    if (continuingCache && albumListCache) {
      for (const a of albumListCache.albums) {
        byKey.set(`${a.chatId}\0${a.albumId}`, a);
      }
    }
    const seenCursors = new Set<string>(
      continuingCache && albumListCache ? albumListCache.seenCursors : [],
    );
    if (startCursor) seenCursors.add(startCursor);

    const job = (async (): Promise<
      { albums: PluginAlbum[]; nextCursor: string | null }
    > => {
      let cursor = startCursor;
      let nextCursor: string | null = null;
      for (let page = 0; page < pageBudget; page++) {
        if (!sessionIsCurrent(owner, generation)) {
          throw new Error("尚未登入");
        }
        const res = await withMoaTokenRetry(
          owner,
          () => owner.base.moa.getAlbums({ cursor }),
        );
        if (!sessionIsCurrent(owner, generation)) {
          throw new Error("尚未登入");
        }
        const result = res.result;
        const rows = Array.isArray(result?.albums) ? result.albums : [];
        for (const item of rows) {
          const albumId = String(item.albumId ?? "");
          const rowChatId = String(item.chatId ?? "");
          if (!ALBUM_ID_RE.test(albumId) || !isChatMid(rowChatId)) continue;
          const rawCount = Number(item.photoCount ?? 0);
          byKey.set(`${rowChatId}\0${albumId}`, {
            albumId,
            chatId: rowChatId,
            title: String(item.title ?? ""),
            photoCount: Number.isFinite(rawCount) && rawCount >= 0
              ? Math.trunc(rawCount)
              : 0,
            createTime: Number.isFinite(item.createTime)
              ? Number(item.createTime)
              : 0,
            updateTime: Number.isFinite(item.updateTime)
              ? Number(item.updateTime)
              : 0,
          });
        }
        const next = String(result?.nextCursor ?? result?.cursor ?? "");
        if (!next || seenCursors.has(next) || result?.hasMore === false) {
          nextCursor = null;
          break;
        }
        if (page + 1 >= pageBudget) {
          nextCursor = next;
          break;
        }
        seenCursors.add(next);
        cursor = next;
      }
      const albums = [...byKey.values()].sort((a, b) =>
        (b.updateTime || b.createTime) - (a.updateTime || a.createTime)
      );
      if (
        sessionIsCurrent(owner, generation) &&
        (!startCursor || continuingCache)
      ) {
        albumListCache = {
          myMid,
          generation,
          fetchedAt: now(),
          albums,
          nextCursor,
          seenCursors,
        };
      }
      return { albums, nextCursor };
    })();
    const tracked = { myMid, generation, cursor: startCursor, promise: job };
    albumListInflight = tracked;
    try {
      batch = await job;
    } finally {
      if (albumListInflight === tracked) albumListInflight = null;
    }
  }
  return {
    albums: batch.albums.filter((a) => a.chatId === chatMid),
    hasMore: Boolean(batch.nextCursor),
    nextCursor: batch.nextCursor,
  };
}

/** Lists one page of photos/videos inside `albumId` for `chatMid`. */
export async function listAlbumPhotos(
  owner: Client,
  generation: number,
  chatMid: string,
  albumId: string,
  opts: { cursor?: string; limit?: number; albumsDir?: string } = {},
): Promise<{
  albumId: string;
  photos: PluginAlbumPhoto[];
  nextCursor: string | null;
}> {
  if (!isChatMid(chatMid)) throw new Error("不支援的聊天室");
  if (!ALBUM_ID_RE.test(albumId)) throw new Error("無效的相簿識別碼");
  if (!sessionIsCurrent(owner, generation)) throw new Error("尚未登入");

  const requestedLimit = Number(opts.limit);
  const pageSize = Number.isInteger(requestedLimit) && requestedLimit > 0
    ? Math.min(100, requestedLimit)
    : 60;
  const cursor = typeof opts.cursor === "string" ? opts.cursor : "";
  const albumsDir = opts.albumsDir ?? ALBUMS_DIR;

  const res = await withMoaTokenRetry(
    owner,
    () =>
      owner.base.moa.getPhotos({
        chatId: chatMid,
        albumId,
        cursor,
        pageSize,
      }),
  );
  if (!sessionIsCurrent(owner, generation)) throw new Error("尚未登入");

  const rawPhotos = Array.isArray(res.result?.photos) ? res.result.photos : [];
  const photos: PluginAlbumPhoto[] = [];
  for (const raw of rawPhotos) {
    const oid = String(raw.obsResourceId?.oid ?? raw.oid ?? "");
    if (!ALBUM_OID_RE.test(oid)) continue;
    const sid: "a" | "v" = raw.obsResourceId?.sid === "v" ||
        String(raw.resourceType ?? "").toUpperCase() === "VIDEO"
      ? "v"
      : "a";
    const id = String(raw.id ?? raw.photoId ?? oid);
    const ownerMid = typeof raw.ownerMid === "string"
      ? raw.ownerMid
      : typeof raw.createUserMid === "string"
      ? raw.createUserMid
      : undefined;
    const ownerName = ownerMid ? nameCache.get(ownerMid) : undefined;
    const cachePath = albumPhotoCachePath(chatMid, albumId, oid, albumsDir);
    let localPath: string | undefined;
    try {
      const st = await Deno.stat(cachePath);
      if (st.isFile && st.size > 0) localPath = cachePath;
    } catch { /* not cached yet */ }
    photos.push({
      id,
      oid,
      sid,
      isVideo: sid === "v",
      ...(typeof raw.width === "number" && raw.width > 0
        ? { width: raw.width }
        : {}),
      ...(typeof raw.height === "number" && raw.height > 0
        ? { height: raw.height }
        : {}),
      shotTime: Number.isFinite(raw.shotTime) ? Number(raw.shotTime) : 0,
      ...(ownerMid ? { ownerMid } : {}),
      ...(ownerName ? { ownerName } : {}),
      ...(localPath ? { localPath } : {}),
    });
  }
  const next = typeof res.result?.nextCursor === "string" &&
      res.result.nextCursor
    ? res.result.nextCursor
    : null;
  return { albumId, photos, nextCursor: next };
}

/** Downloads and atomically caches an album photo/video to local storage. */
export async function cacheAlbumPhoto(
  owner: Client,
  generation: number,
  chatMid: string,
  albumId: string,
  oid: string,
  sid: "a" | "v" = "a",
  opts: { albumsDir?: string } = {},
): Promise<{ path: string }> {
  const path = albumPhotoCachePath(chatMid, albumId, oid, opts.albumsDir);
  if (!sessionIsCurrent(owner, generation)) throw new Error("尚未登入");

  try {
    const st = await Deno.stat(path);
    if (st.isFile && st.size > 0) return { path };
  } catch { /* cache miss */ }

  const inflight = pendingAlbumPhotos.get(path);
  if (inflight) return await inflight;

  const job = albumPhotoLane.run(async () => {
    if (!sessionIsCurrent(owner, generation)) throw new Error("尚未登入");
    const bytes = await downloadAlbumPhotoBytes(owner, {
      chatId: chatMid,
      albumId,
      oid,
      prefix: sid === "v" ? "album/v" : "album/a",
    });
    if (!bytes.byteLength) throw new Error("empty album media response");
    const dir = path.slice(0, path.lastIndexOf("/"));
    await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp-${crypto.randomUUID()}`;
    try {
      await Deno.writeFile(tmp, bytes, { mode: 0o600 });
      await Deno.chmod(tmp, 0o600).catch(() => {});
      await Deno.rename(tmp, path);
    } catch (e) {
      await Deno.remove(tmp).catch(() => {});
      throw e;
    }
    return { path };
  }).finally(() => {
    if (pendingAlbumPhotos.get(path) === job) pendingAlbumPhotos.delete(path);
  });
  pendingAlbumPhotos.set(path, job);
  return await job;
}

/**
 * Evicts aged-out or over-quota cached album items across the fixed
 * `<albumsDir>/<chatMid>/<albumId>/<oid>` hierarchy without following symlinks.
 */
export async function sweepAlbumMedia(
  albumsDir = ALBUMS_DIR,
  now = Date.now(),
  maxAgeMs = MEDIA_RETENTION_MAX_AGE_MS,
  maxBytes = MEDIA_RETENTION_MAX_BYTES,
): Promise<{ removed: number; freed: number; kept: number; bytes: number }> {
  const files: {
    path: string;
    albumDir: string;
    chatDir: string;
    mtime: number;
    size: number;
  }[] = [];
  try {
    for await (const chatEntry of Deno.readDir(albumsDir)) {
      if (!chatEntry.isDirectory || chatEntry.isSymlink) continue;
      const chatDir = `${albumsDir}/${chatEntry.name}`;
      let albumEntries: Deno.DirEntry[];
      try {
        albumEntries = [];
        for await (const ae of Deno.readDir(chatDir)) albumEntries.push(ae);
      } catch {
        continue;
      }
      for (const albumEntry of albumEntries) {
        if (!albumEntry.isDirectory || albumEntry.isSymlink) continue;
        const albumDir = `${chatDir}/${albumEntry.name}`;
        let itemEntries: Deno.DirEntry[];
        try {
          itemEntries = [];
          for await (const ie of Deno.readDir(albumDir)) itemEntries.push(ie);
        } catch {
          continue;
        }
        for (const itemEntry of itemEntries) {
          if (
            !itemEntry.isFile ||
            itemEntry.isSymlink ||
            itemEntry.name.includes(".tmp-")
          ) {
            continue;
          }
          const path = `${albumDir}/${itemEntry.name}`;
          try {
            const st = await Deno.lstat(path);
            if (!st.isFile) continue;
            files.push({
              path,
              albumDir,
              chatDir,
              mtime: st.mtime?.getTime() ?? now,
              size: st.size,
            });
          } catch { /* raced with download or deleteChat */ }
        }
      }
    }
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) {
      console.error("[media] albums-sweep:", errorLine(e));
    }
    return { removed: 0, freed: 0, kept: 0, bytes: 0 };
  }

  files.sort((a, b) => a.mtime - b.mtime);
  let total = files.reduce((n, f) => n + f.size, 0);
  let removed = 0;
  let freed = 0;
  const touchedAlbums = new Set<string>();
  const touchedChats = new Set<string>();
  for (const f of files) {
    const aged = now - f.mtime > maxAgeMs;
    if (!aged && total <= maxBytes) break;
    try {
      await Deno.remove(f.path);
      removed++;
      freed += f.size;
      total -= f.size;
      touchedAlbums.add(f.albumDir);
      touchedChats.add(f.chatDir);
    } catch { /* already gone */ }
  }
  for (const albumDir of touchedAlbums) {
    await Deno.remove(albumDir).catch(() => {});
  }
  for (const chatDir of touchedChats) {
    await Deno.remove(chatDir).catch(() => {});
  }
  const kept = files.length - removed;
  console.log(
    `[media] albums: removed ${removed} (${(freed / 1e6).toFixed(1)} MB), ` +
      `kept ${kept} (${(total / 1e6).toFixed(1)} MB)`,
  );
  return { removed, freed, kept, bytes: total };
}
