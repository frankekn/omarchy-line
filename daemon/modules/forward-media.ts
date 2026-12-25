/**
 * `forwardMedia`: sends a received picture, video or file to another chat.
 * The original comes from the `download` command's own path and goes out
 * through `sendFilePath`, so both keep one set of refusals.
 *
 * Dependency direction: imports mediacommands and media-send; socket.ts hands
 * this to the send command family.
 */
import type { Client } from "@evex/linejs";
import { cursors, rawsById } from "./caches.ts";
import { debugLog, errorSummary, localDeletes, messageStore } from "./env.ts";
import { isRecalledOrDeleted } from "./media-backfill.ts";
import { magicKind, MEDIA_HEAD_BYTES, readHead } from "./media-rules.ts";
import { sendFilePath } from "./media-send.ts";
import { uploadNeverSent } from "./media-upload.ts";
import { handleMediaCommand, type MediaCommandDeps } from "./mediacommands.ts";
import { e2eeFilePayload, fileNameOf } from "./messages.ts";
import { restriction } from "./restriction.ts";
import { lineAnswered } from "./sentrequests.ts";
import { automaticWorkSignal, sessionIsCurrent } from "./session.ts";
import { me } from "./state.ts";
import { tagAt } from "./video.ts";
import {
  classifyLoginError,
  downloadErrorText,
  errorLine,
  refusal,
  RESTRICTED_TEXT,
  UNSENT_ERROR,
} from "./text.ts";
import type { Json } from "./types.ts";

/** What can be forwarded, and its name when the message carries none. */
const FALLBACK_NAMES: Record<string, string> = {
  IMAGE: "image.jpg",
  VIDEO: "video.mp4",
  FILE: "file",
};

export interface ForwardMediaArgs {
  chat: string;
  messageId: string;
  /** Already checked: a chat that takes files. */
  to: string;
  requestId: string;
}

interface LocalRecord {
  type: string;
  time: number;
  raw: unknown;
  meta: Json;
}

/** What this machine already knows about the message; never asks LINE. */
async function localRecord(chat: string, id: string): Promise<LocalRecord> {
  const raw = rawsById.get(id) ??
    await messageStore.get(String(me.mid ?? ""), chat, id);
  const cursor = cursors.get(id);
  return {
    type: String(cursor?.contentType ?? raw?.contentType ?? ""),
    time: Number(
      cursor?.deliveredTime ?? raw?.deliveredTime ?? raw?.createdTime ?? 0,
    ),
    raw,
    meta: (raw?.contentMetadata ?? {}) as Json,
  };
}

async function originalName(
  { type, raw, meta }: LocalRecord,
  owner: Client,
  generation: number,
): Promise<string> {
  return fileNameOf(meta) ||
    fileNameOf({}, await e2eeFilePayload(raw, owner, generation)) ||
    FALLBACK_NAMES[type];
}

/** What a QuickTime movie without `ftyp` can open with. */
const MOV_BOXES = new Set(["moov", "mdat", "wide", "free", "skip"]);

/**
 * Whether the file is what the message says it is. An expired link can answer
 * with an error page, and an older version may have cached one.
 */
async function holdsMedia(type: string, path: string): Promise<boolean> {
  if (type === "FILE") return true;
  const head = await readHead(path, MEDIA_HEAD_BYTES);
  const kind = magicKind(head);
  return type === "VIDEO"
    ? kind === "video" || MOV_BOXES.has(tagAt(head, 4, 4))
    : kind === "image" || kind === "gif";
}

export async function forwardMedia(
  args: ForwardMediaArgs,
  deps: Pick<MediaCommandDeps, "owner" | "generation" | "wrap">,
): Promise<Json> {
  const { owner, generation, wrap } = deps;
  const { chat, messageId: id, to, requestId } = args;
  if (restriction) return { ok: false, error: RESTRICTED_TEXT };
  // Unlike `restriction`, this stays aborted when the user lifts a halt that
  // came while the original was on its way.
  const signal = automaticWorkSignal(owner, generation);
  const myMid = String(me.mid ?? "");
  const { type: known, time } = await localRecord(chat, id);
  const stopped = (): string | null => {
    if (!sessionIsCurrent(owner, generation)) return "尚未登入";
    if (restriction) return RESTRICTED_TEXT;
    if (signal.aborted) return "已取消";
    // Deleting the whole chat drops the cursor, so ask the deletion itself.
    if (
      cursors.get(id)?.deleted ||
      localDeletes.isMessageHidden(myMid, chat, id, time)
    ) return "訊息不在快取裡";
    return isRecalledOrDeleted(id) ? UNSENT_ERROR : null;
  };

  if (known && !Object.hasOwn(FALLBACK_NAMES, known)) {
    return { ok: false, error: "這種訊息無法轉傳" };
  }
  let source: Json | null;
  try {
    source = await handleMediaCommand(
      { cmd: "download", chat, messageId: id },
      { owner, generation, signal, wrap, originalOnly: true },
    );
  } catch (error) {
    const stop = stopped();
    if (stop) return { ok: false, error: stop };
    debugLog.emit(
      "warn",
      "media",
      "forward download failed",
      errorSummary(error),
    );
    // Not the network wording: that one leaves open whether a message went
    // out, and here none did.
    return {
      ok: false,
      error: downloadErrorText(
        error instanceof Error ? error : new Error(String(error)),
      ),
    };
  }
  const path = (source?.data as { path?: string } | undefined)?.path;
  if (!path) return source ?? { ok: false, error: "下載失敗" };
  // Read again: the download may have been what brought the message here.
  const record = await localRecord(chat, id);
  record.type ||= known;
  const name = await originalName(record, owner, generation);
  const stop = stopped();
  if (stop) return { ok: false, error: stop };
  if (!await holdsMedia(record.type, path).catch(() => false)) {
    return { ok: false, error: "下載失敗" };
  }

  try {
    const sent = await sendFilePath(
      to,
      path,
      owner,
      generation,
      requestId,
      name,
      true,
      // A picture that was sent as a file stays a file, name included.
      { stopped, ...(record.type === "FILE" ? { kind: "file" } : {}) },
    );
    // The long form of a refusal names the daemon's own cache path.
    return typeof sent.logText === "string"
      ? { ok: false, error: sent.logText }
      : sent;
  } catch (error) {
    if (
      classifyLoginError(error) === "restricted" || uploadNeverSent(error) ||
      lineAnswered(error)
    ) throw error;
    // Nothing says whether LINE took the message.
    return refusal("傳送失敗", errorLine(error));
  }
}
