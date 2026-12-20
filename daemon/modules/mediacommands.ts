/**
 * Media download, thumbnail preview, and external image fetch command handlers
 * (`image`, `download`, `preview`).
 *
 * Enforces recall tombstones (`unsentBeforePublication`), expiry checks after
 * local cache hits, session currency guards, and account-restriction halts.
 */
import type { Client, TalkMessage } from "@evex/linejs";
import { WorkLane } from "../runtime.ts";
import {
  cursors,
  mediaStateFor,
  rememberGoneMedia,
  unsentBeforePublication,
} from "./caches.ts";
import { debugLog, errorSummary, imageCache, messageStore } from "./env.ts";
import { isRecalledOrDeleted, mediaSource } from "./media-backfill.ts";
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
import type { Json, MessageCursor, TalkMsg } from "./types.ts";

export interface MediaCommandDeps {
  owner: Client;
  generation: number;
  signal?: AbortSignal;
  wrap(raw: TalkMessage["raw"], owner: Client): Promise<TalkMsg>;
}

const MEDIA_COMMANDS = new Set(["image", "download", "preview"]);
// Keep the three-transfer ceiling, reserving one slot for previews even
// when every original is a long-running download.
const manualMediaLane = new WorkLane(3, 60, 1, "alternate");

async function fetchManualMedia(
  deps: MediaCommandDeps,
  id: string,
  cursor: MessageCursor,
  preview: boolean,
  invalidate = false,
) {
  const { owner, generation, signal, wrap } = deps;
  const blocked = () => {
    signal?.throwIfAborted();
    if (!sessionIsCurrent(owner, generation)) return "尚未登入";
    if (restriction) return RESTRICTED_TEXT;
    const current = cursors.get(id) ?? cursor;
    if (current.chat !== cursor.chat || current.deleted) {
      return "訊息不在快取裡";
    }
    if (current.unsent || isRecalledOrDeleted(id)) {
      return preview ? "縮圖不可用" : UNSENT_ERROR;
    }
    if (preview) {
      if (mediaStateFor(id, false, current.expiresAt, Date.now()) !== "ok") {
        return "縮圖不可用";
      }
    } else if (
      mediaStateFrom(false, current.expiresAt, Date.now()) === "expired"
    ) {
      return EXPIRED_ERROR;
    }
    return null;
  };
  return await manualMediaLane.run(
    async () => {
      const before = blocked();
      if (before) return { ok: false as const, error: before };
      try {
        const source = await mediaSource(
          id,
          cursor,
          owner,
          generation,
          messageStore,
          wrap,
          signal,
        );
        const after = blocked();
        if (after) return { ok: false as const, error: after };
        if ("error" in source) {
          return { ok: false as const, error: source.error };
        }
        if (preview && !previewableMessage(source.tm.raw)) {
          return { ok: false as const, error: "縮圖不可用" };
        }
        const cached = await cacheMedia(
          source.tm,
          id,
          preview,
          invalidate,
          signal,
        );
        if (
          "error" in cached && classifyLoginError(cached.error) === "restricted"
        ) {
          throw cached.error;
        }
        if ("error" in cached && restriction) {
          return {
            ok: false as const,
            error: RESTRICTED_TEXT,
          };
        }
        return { ok: true as const, cached };
      } catch (error) {
        // Handle both source failures and transfer refusals before handing
        // the slot to a waiter. Never halt a replacement account.
        if (!sessionIsCurrent(owner, generation)) {
          return {
            ok: false as const,
            error: "尚未登入",
          };
        }
        if (classifyLoginError(error) !== "restricted") throw error;
        if (!restriction) haltForRestriction(error);
        return { ok: false as const, error: RESTRICTED_TEXT };
      }
    },
    signal,
    preview,
  );
}

/** Returns null for commands outside the media fetch family. */
export async function handleMediaCommand(
  req: Json,
  deps: MediaCommandDeps,
): Promise<Json | null> {
  const cmd = String(req.cmd ?? "");
  if (!MEDIA_COMMANDS.has(cmd)) return null;
  const { owner, generation, signal } = deps;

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
    } catch (error) {
      debugLog.emit(
        "warn",
        "media",
        "public image fetch failed",
        errorSummary(error),
      );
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
      const outcome = await fetchManualMedia(deps, id, cursor, false);
      if (!outcome.ok) return outcome;
      cached = outcome.cached;
    }
    if (!sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "尚未登入" };
    }
    const current = cursors.get(id) ?? cursor;
    if (current.deleted) return { ok: false, error: "訊息不在快取裡" };
    if (!!current.unsent || unsentBeforePublication.has(id)) {
      return { ok: false, error: UNSENT_ERROR };
    }
    if ("path" in cached) return { ok: true, data: { path: cached.path } };
    debugLog.emit(
      "warn",
      "media",
      "media download failed",
      errorSummary(cached.error),
    );
    return { ok: false, error: downloadErrorText(cached.error) };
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
      const outcome = await fetchManualMedia(
        deps,
        id,
        cursor,
        true,
        req.invalidate === true,
      );
      if (!outcome.ok) return outcome;
      cached = outcome.cached;
      if (!sessionIsCurrent(owner, generation)) {
        return { ok: false, error: "尚未登入" };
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
    if ("path" in cached) return { ok: true, data: { path: cached.path } };
    debugLog.emit(
      "debug",
      "media",
      "media preview failed",
      errorSummary(cached.error),
    );
    return { ok: false, error: "縮圖下載失敗" };
  }

  return null;
}
