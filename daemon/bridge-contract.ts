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

/**
 * Background reads that only look something up: people, stored messages, packs
 * of LINE emoji. They have a bounded queue of their own, so neither media nor
 * a send waits for a slow one.
 */
export const BRIDGE_LOOKUP_COMMANDS: ReadonlySet<string> = new Set([
  "chatMedia",
  "members",
  "reactions",
  "sticons",
]);

export const BRIDGE_BACKGROUND_COMMANDS: ReadonlySet<string> = new Set([
  ...BRIDGE_LOOKUP_COMMANDS,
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
    "profilesList",
    "profilesAdd",
    "profilesRemove",
    "profilesStart",
    "profilesStop",
    "logsQuery",
    "logsConfig",
    "logsIngest",
  ],
);

export const BRIDGE_MESSAGE_COMMANDS: ReadonlySet<string> = new Set([
  "send",
  "reply",
  "draftApprove",
  "sendSticker",
  "sendFile",
  "forwardMedia",
  "sendClipboardImage",
]);

/**
 * Message commands that fetch before they send. They wait their turn like any
 * other, but later commands do not wait for them.
 */
const DETACHED_COMMANDS: ReadonlySet<string> = new Set(["forwardMedia"]);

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
  "setPhoneNotifications",
]);

/**
 * Commands a page read may overtake when the client asks for it. A send waits
 * on LINE, and draft and receipt updates queue behind that send, but none of
 * them decides which stored messages a page contains. Everything else, such
 * as a local delete, an unsend or a logout, still comes first.
 */
const READ_OVERTAKES: ReadonlySet<string> = new Set([
  ...BRIDGE_MESSAGE_COMMANDS,
  "draftSet",
  "draftClear",
  "draftSuggest",
  "draftDismiss",
  "draftsList",
  "markRead",
]);

/**
 * One connection's ordinary commands, in receive order, with three exceptions.
 * A `history` carrying `overtakeSends: true` skips the commands above, so
 * opening another chat does not wait for LINE to accept a message. Reads keep
 * their own order. A detached command starts in order, but nothing behind it
 * waits for it to finish. A `react` may have to look its pack up first, so only
 * the next `react` waits for it: a change or an undo never passes the reaction
 * it follows.
 */
export function createOrdinaryQueue() {
  let all: Promise<void> = Promise.resolve();
  let reads: Promise<void> = Promise.resolve();
  let reacting: Promise<void> | null = null;
  return {
    run(
      req: Record<string, unknown>,
      work: () => Promise<void>,
    ): Promise<void> {
      const cmd = String(req.cmd ?? "");
      const overtakes = cmd === "history" && req.overtakeSends === true;
      const earlier = all;
      if (cmd === "react") {
        return earlier.then(() => {
          const job = reacting ? reacting.then(work) : work();
          const settled = job.catch(() => {}).then(() => {
            if (reacting === settled) reacting = null;
          });
          reacting = settled;
          return job;
        });
      }
      const job = (overtakes ? reads : earlier).then(work);
      if (DETACHED_COMMANDS.has(cmd)) return job;
      const settled = job.catch(() => {});
      all = overtakes ? earlier.then(() => settled) : settled;
      if (!READ_OVERTAKES.has(cmd)) reads = settled;
      return job;
    },
    /** Resolves once everything queued so far, bar detached work, is done. */
    idle: (): Promise<void> => all.then(() => reacting ?? undefined),
  };
}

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
