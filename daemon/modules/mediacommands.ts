/**
 * Media download, thumbnail preview, and external image fetch command handlers
 * (`image`, `download`, `preview`).
 *
 * Enforces recall tombstones (`unsentBeforePublication`), expiry checks after
 * local cache hits, session currency guards, and account-restriction halts.
 */
import type { Client, TalkMessage } from "@evex/linejs";
import {
  cursors,
  limiter,
  mediaStateFor,
  rememberGoneMedia,
  unsentBeforePublication,
} from "./caches.ts";
import { imageCache, messageStore } from "./env.ts";
import { mediaSource } from "./media-backfill.ts";
import { cachedMediaPath, cacheMedia } from "./messages.ts";
import { previewableMessage } from "./protocol.ts";
import { haltForRestriction, restriction } from "./restriction.ts";
import { sessionIsCurrent } from "./session.ts";
import {
  classifyLoginError,
  downloadErrorText,
  EXPIRED_ERROR,
  mediaStateFrom,
  RESTRICTED_TEXT,
  UNSENT_ERROR,
} from "./text.ts";
import type { Json, TalkMsg } from "./types.ts";

export interface MediaCommandDeps {
  owner: Client;
  generation: number;
  signal?: AbortSignal;
  wrap(raw: TalkMessage["raw"], owner: Client): Promise<TalkMsg>;
}

const MEDIA_COMMANDS = new Set(["image", "download", "preview"]);
const manualMediaLimit = limiter(3);

/** Returns null for commands outside the media fetch family. */
export async function handleMediaCommand(
  req: Json,
  deps: MediaCommandDeps,
): Promise<Json | null> {
  const cmd = String(req.cmd ?? "");
  if (!MEDIA_COMMANDS.has(cmd)) return null;
  const { owner, generation, signal, wrap } = deps;

  if (cmd === "image") {
    try {
      const url = String(req.url ?? "");
      const path = await imageCache.get(url, req.invalidate === true, signal);
      if (!sessionIsCurrent(owner, generation)) {
        return { ok: false, error: "尚未登入" };
      }
      return {
        ok: true,
        data: { path },
      };
    } catch {
      return { ok: false, error: "圖片下載失敗" };
    }
  }

  if (cmd === "download") {
    const id = String(req.messageId ?? "");
    const cursor = cursors.get(id);
    if (!cursor || cursor.deleted) {
      return { ok: false, error: "訊息不在快取裡" };
    }
    if (cursor.chat !== String(req.chat ?? "")) {
      return { ok: false, error: "訊息不在這個聊天室" };
    }
    if (!!cursor.unsent || unsentBeforePublication.has(id)) {
      return { ok: false, error: UNSENT_ERROR };
    }
    const localPath = (await cachedMediaPath(id, false)) ??
      (cursor.contentType === "IMAGE" ? await cachedMediaPath(id, true) : null);
    let cached: { path: string } | { error: Error };
    if (localPath) {
      cached = { path: localPath };
    } else if (restriction) {
      return { ok: false, error: RESTRICTED_TEXT };
    } else {
      // Both refusals are answered from what the message already said. Asking
      // LINE first buys a round trip, a request timeout and an error text from
      // three layers down that says nothing the user can act on.
      const state = mediaStateFrom(false, cursor.expiresAt, Date.now());
      if (state === "expired") return { ok: false, error: EXPIRED_ERROR };
      const outcome = await manualMediaLimit(async () => {
        const source = await mediaSource(
          id,
          cursor,
          owner,
          generation,
          messageStore,
          wrap,
        );
        if ("error" in source) {
          return { ok: false as const, error: source.error };
        }
        return {
          ok: true as const,
          cached: await cacheMedia(source.tm, id, false, false, signal),
        };
      }, signal);
      if (!outcome.ok) return outcome;
      cached = outcome.cached;
    }
    if (!sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    if (
      "error" in cached && classifyLoginError(cached.error) === "restricted"
    ) {
      haltForRestriction(cached.error);
    }
    const current = cursors.get(id) ?? cursor;
    if (current.deleted) return { ok: false, error: "訊息不在快取裡" };
    if (!!current.unsent || unsentBeforePublication.has(id)) {
      return { ok: false, error: UNSENT_ERROR };
    }
    return "path" in cached
      ? { ok: true, data: { path: cached.path } }
      : { ok: false, error: downloadErrorText(cached.error) };
  }

  if (cmd === "preview") {
    const id = String(req.messageId ?? "");
    const cursor = cursors.get(id);
    if (!cursor || cursor.deleted) {
      return { ok: false, error: "訊息不在快取裡" };
    }
    if (cursor.chat !== String(req.chat ?? "")) {
      return { ok: false, error: "訊息不在這個聊天室" };
    }
    if (!!cursor.unsent || unsentBeforePublication.has(id)) {
      return { ok: false, error: "縮圖不可用" };
    }
    const localPath = req.invalidate !== true
      ? (await cachedMediaPath(id, true)) ??
        (cursor.contentType === "IMAGE"
          ? await cachedMediaPath(id, false)
          : null)
      : null;
    let cached: { path: string } | { error: Error };
    if (localPath) {
      cached = { path: localPath };
    } else if (restriction) {
      return { ok: false, error: RESTRICTED_TEXT };
    } else {
      const state = mediaStateFor(
        id,
        false,
        cursor.expiresAt,
        Date.now(),
      );
      if (state !== "ok") return { ok: false, error: "縮圖不可用" };
      const outcome = await manualMediaLimit(async () => {
        const source = await mediaSource(
          id,
          cursor,
          owner,
          generation,
          messageStore,
          wrap,
        );
        if ("error" in source) {
          return { ok: false as const, error: source.error };
        }
        const wrapped = source.tm;
        const raw = wrapped.raw;
        // An E2EE video has no cheap preview: asking for one downloads the whole
        // clip. The panel keeps its attachment placeholder for those.
        if (!previewableMessage(raw)) {
          return { ok: false as const, error: "縮圖不可用" };
        }
        return {
          ok: true as const,
          cached: await cacheMedia(
            wrapped,
            id,
            true,
            req.invalidate === true,
            signal,
          ),
        };
      }, signal);
      if (!outcome.ok) return outcome;
      cached = outcome.cached;
      if (!sessionIsCurrent(owner, generation)) {
        return { ok: false, error: "尚未登入" };
      }
      if (
        "error" in cached && classifyLoginError(cached.error) === "restricted"
      ) {
        haltForRestriction(cached.error);
      }
      // The same 404 came back on every open of a chat whose thumbnail LINE
      // had deleted; remembered, the next ask stops at the check above.
      if ("error" in cached) rememberGoneMedia(id, cached.error);
    }
    if (!sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    const current = cursors.get(id) ?? cursor;
    if (
      !!current.unsent || !!current.deleted || unsentBeforePublication.has(id)
    ) {
      return { ok: false, error: "縮圖不可用" };
    }
    return "path" in cached
      ? { ok: true, data: { path: cached.path } }
      : { ok: false, error: "縮圖下載失敗" };
  }

  return null;
}
