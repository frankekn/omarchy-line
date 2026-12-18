/**
 * The dependency-free transport contract between the daemon's command bus
 * and the Web adapter.
 *
 * This file deliberately has no imports. The Web server can run against a
 * stub or a Unix socket without importing daemon modules, while the daemon
 * socket implementation can satisfy the in-process bus without depending on
 * Web adapter implementation. Runtime policy lives here too so the two
 * transports cannot drift on admission semantics.
 */

/** Where a Web page's event cursor stands. */
export type EventsCursor = "tail" | {
  boot: string;
  seq: number;
  streamId?: string;
};

/** Only a new boot on the same durable stream can confirm a rollback. */
export function replayGap(
  cursor: EventsCursor | null,
  boot: string,
  streamId: string,
  head: number,
) {
  const regressed = cursor && cursor !== "tail" && cursor.boot &&
    cursor.boot !== boot && cursor.streamId === streamId && head < cursor.seq;
  return regressed
    ? { truncated: true, reason: "head-regressed" } as const
    : { truncated: true, reason: "gap" } as const;
}

/** The in-process bus exposed by the daemon to the embedded Web adapter. */
export interface LocalBridgeBus {
  dispatch(
    req: Record<string, unknown>,
    signal?: AbortSignal,
    requestValid?: () => boolean,
  ): Promise<Record<string, unknown>>;
  captureValidity?(): () => boolean;
  subscribe(send: (line: string) => void): () => void;
  /** Confirm the cursor only as part of a successful synchronous replay. */
  eventsFrame(
    cursor: EventsCursor | null,
    confirmCurrent?: () => void,
  ): string | null;
  streamId?(): string;
  onConnect?(): () => void;
}

export const BRIDGE_BACKGROUND_COMMANDS: ReadonlySet<string> = new Set([
  "members",
  "image",
  "preview",
  "download",
  "albumPhoto",
]);

export const BRIDGE_SESSION_INDEPENDENT_COMMANDS: ReadonlySet<string> = new Set(
  [
    "ping",
    "login",
    "sync",
    "hide",
    "unhide",
    "pin",
    "unpin",
    "mute",
    "unmute",
    "categories",
    "setCategory",
    "renameCategory",
    "deleteCategory",
    "moveCategory",
    "discardClipboardImage",
    "events",
    "subscribe",
    "draftsList",
    "draftSet",
    "draftClear",
    "draftSuggest",
    "draftDismiss",
    "profilesList",
    "profilesAdd",
    "profilesRemove",
    "profilesStart",
    "profilesStop",
  ],
);

export const BRIDGE_MESSAGE_COMMANDS: ReadonlySet<string> = new Set([
  "send",
  "reply",
  "draftApprove",
  "sendSticker",
  "sendFile",
  "sendClipboardImage",
]);

export const BRIDGE_MUTATION_COMMANDS: ReadonlySet<string> = new Set([
  "login",
  "logout",
  "hide",
  "unhide",
  "pin",
  "unpin",
  "mute",
  "unmute",
  "setCategory",
  "renameCategory",
  "deleteCategory",
  "moveCategory",
  "draftSet",
  "draftClear",
  "draftSuggest",
  "draftDismiss",
  "discardClipboardImage",
  "react",
  "unsend",
  "deleteChat",
  "deleteMessage",
  "probeClipboardImage",
  "markRead",
]);

export const BRIDGE_ORDINARY_QUEUE_MAX = 64;
export const BRIDGE_MEDIA_QUEUE_MAX = 16;
export const BRIDGE_MEMBERS_QUEUE_MAX = 16;
export const BRIDGE_MEDIA_BUSY_TEXT = "媒體請求過多，請稍後再試";
export const BRIDGE_COMMAND_BUSY_TEXT = "請求過多，請稍後再試";

export function bridgeMustAdmitRequest(
  req: Record<string, unknown>,
): boolean {
  const cmd = String(req.cmd ?? "");
  return BRIDGE_MUTATION_COMMANDS.has(cmd) ||
    (cmd === "history" && req.markRead === true);
}
