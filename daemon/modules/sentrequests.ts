/**
 * Which LINE message answers which of this daemon's own sends
 * (`${STATE_DIR}/sent-requests.json`, mode `0600`).
 *
 * Clients tag every send with a `requestId` and later match the message that
 * comes back by that token, even after a dropped socket or a restart. The
 * token used to travel inside the LINE message's `contentMetadata`, where LINE
 * and every recipient's app could read it. The LINE app keeps that
 * correlation on the device instead (its sender registers each request by
 * reqSeq and its operation handlers look the request up again), so the daemon
 * does the same: the binding lives here and never leaves the machine.
 *
 * A binding comes from one of two places:
 * - the message LINE returns for the send (exact), or
 * - the first own message pushed to the same chat that has the same content
 *   while the send is in flight, or for a short time after it failed without
 *   an answer from LINE. That covers an echo that overtakes the reply and a
 *   reply that never arrived, the two cases where the reply cannot help.
 * The reply always wins over a content match for the same request.
 *
 * The file holds message ids and client tokens only: no text, no mids.
 *
 * Dependency direction: leaf module importing only `../atomicfile.ts`.
 */
import { writeAtomic } from "../atomicfile.ts";

/** Bindings older than this are of no use to any client and are dropped. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BINDINGS = 2_000;
/** How long a send that failed without LINE's answer may still be claimed. */
const UNANSWERED_CLAIM_MS = 2 * 60 * 1000;
/** LINE's createdTime against this machine's clock. */
const CLOCK_SKEW_MS = 60 * 1000;

const MESSAGE_ID_RE = /^[0-9]{1,24}$/;
/**
 * Client tokens are opaque ids (the panel's and web page's are short ASCII).
 * Anything else is not tracked, so message text pasted into the field never
 * reaches the file.
 */
const REQUEST_ID_RE = /^[\x21-\x7e]{1,128}$/;

/** What an own message pushed back from LINE has to look like to match. */
export interface SentContent {
  contentType: string;
  text?: string;
  sticker?: string;
}

export interface PushedOwnMessage extends SentContent {
  id: string;
  time: number;
}

/**
 * How a send ended, as far as the daemon can tell: LINE named the message,
 * the daemon knows nothing went out, LINE accepted it without naming the
 * message (a plain media upload answers with an object id only), or the call
 * failed (then `error` decides: LINE's own refusal means nothing was stored).
 */
export type SendOutcome =
  | { messageId: string; notSent?: undefined; sentWithoutId?: undefined }
  | { messageId?: undefined; notSent: true; sentWithoutId?: undefined }
  | { messageId?: undefined; notSent?: undefined; sentWithoutId: true }
  | {
    messageId?: undefined;
    notSent?: undefined;
    sentWithoutId?: undefined;
    error: unknown;
  };

interface Flight {
  readonly requestId: string;
  readonly chat: string;
  readonly content: SentContent;
  readonly startedAt: number;
  settledAt?: number;
  /** LINE accepted the send, so its echo is on the way. */
  delivered?: boolean;
  /** Set once a message id is known for this request. */
  bound: boolean;
  /** The pushed message a content match bound before the send settled. */
  claimedId?: string;
}

export type SendTicket = Readonly<Flight>;

export interface SentRequestStore {
  /** Starts tracking one send. No token, no tracking. */
  begin(
    chat: string,
    requestId: string,
    content: SentContent,
  ): SendTicket | null;
  /** Records how the send ended. */
  settle(ticket: SendTicket | null, outcome: SendOutcome): void;
  /**
   * The request an own message pushed from LINE answers, if any. Only for the
   * live push path: a history page can hold an older identical message.
   */
  claim(chat: string, message: PushedOwnMessage): string | undefined;
  /**
   * Runs one send under `begin`/`settle`. `messageIdOf` reads the id from
   * what the send resolved to; a send that resolves without one stays
   * claimable by its echo.
   */
  track<T>(
    chat: string,
    requestId: string,
    content: SentContent,
    send: () => Promise<T>,
    messageIdOf: (result: T) => unknown,
  ): Promise<T>;
  /** The request a stored message answers, by id only. */
  lookup(messageId: string): string | undefined;
  /**
   * Drops every send still waiting for its echo. On logout: the next
   * account's own messages answer none of them.
   */
  forgetInFlight(): void;
  /**
   * Removes bindings past their age from the file. A long-running daemon
   * otherwise keeps them on disk until its next send.
   */
  prune(): void;
  /** Resolves once every queued write has finished (for tests). */
  flushed(): Promise<void>;
}

/**
 * True when LINE itself answered the request with a refusal, so the message
 * was certainly not stored. Anything else (a timeout, a dropped connection)
 * leaves the outcome open.
 */
export function lineAnswered(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === "object" && depth < 5; depth++) {
    const err = cur as { data?: { code?: unknown }; cause?: unknown };
    const code = err.data?.code;
    if (typeof code === "string" && code) return true;
    cur = err.cause;
  }
  return false;
}

function sameContent(sent: SentContent, seen: SentContent): boolean {
  if (sent.contentType !== seen.contentType) return false;
  if (sent.text !== undefined && sent.text !== seen.text) return false;
  if (sent.sticker !== undefined && sent.sticker !== seen.sticker) return false;
  return true;
}

/**
 * `neverSent` names failures that left no request at LINE (linejs marks them,
 * for example a closed client or a failed key lookup). Like a refusal, such a
 * send is never the source of a later echo.
 */
export function createSentRequests(
  path: string,
  now: () => number = Date.now,
  neverSent: (error: unknown) => boolean = () => false,
): SentRequestStore {
  // Insertion order is binding order: a rebinding deletes before it sets.
  let bindings: Map<string, { requestId: string; at: number }> | null = null;
  // A file this run could not read may still hold a month of matches, so the
  // run never writes over it. Its own bindings then live in memory only.
  let unreadable = false;
  const flights: Flight[] = [];
  let writing: Promise<void> = Promise.resolve();

  function table(): Map<string, { requestId: string; at: number }> {
    if (bindings) return bindings;
    bindings = new Map();
    const cutoff = now() - KEEP_MS;
    let dropped = false;
    let text: string;
    try {
      text = Deno.readTextFileSync(path);
    } catch (error) {
      // Missing: start empty. Old messages then match the way they did before
      // this file existed, by the legacy metadata token.
      if (!(error instanceof Deno.errors.NotFound)) unreadable = true;
      return bindings;
    }
    let parsed: { bindings?: unknown } | null = null;
    try {
      parsed = JSON.parse(text) as { bindings?: unknown } | null;
    } catch {
      // Damaged: handled with a wrong shape below.
    }
    if (!Array.isArray(parsed?.bindings)) dropped = true;
    else {
      for (const row of parsed.bindings) {
        if (!Array.isArray(row) || row.length !== 3) {
          dropped = true;
          continue;
        }
        const [id, requestId, at] = row;
        if (
          typeof id === "string" && MESSAGE_ID_RE.test(id) &&
          typeof requestId === "string" && REQUEST_ID_RE.test(requestId) &&
          typeof at === "number" && Number.isFinite(at) && at >= cutoff
        ) {
          bindings.set(id, { requestId, at });
        } else {
          dropped = true;
        }
      }
    }
    // Expired or damaged rows leave the file at the first use after a
    // restart, not only at the next send.
    if (dropped) save();
    return bindings;
  }

  function save(): void {
    if (unreadable) return;
    const rows = [...table()].map(([id, b]) => [id, b.requestId, b.at]);
    const data = JSON.stringify({ version: 1, bindings: rows });
    writing = writing.then(() => writeAtomic(path, data)).catch(() => {
      // A lost write costs a reconnecting client one exact match; the ids
      // and tokens it would carry are not worth a log line.
    });
  }

  function bind(messageId: string, requestId: string): void {
    if (!MESSAGE_ID_RE.test(messageId)) return;
    const t = table();
    for (const [id, b] of t) {
      // One request, one message: a reply that corrects a content match
      // takes the token back from the message that was guessed.
      if (b.requestId === requestId && id !== messageId) t.delete(id);
    }
    t.delete(messageId);
    t.set(messageId, { requestId, at: now() });
    dropExpired(t);
    for (const id of t.keys()) {
      if (t.size <= MAX_BINDINGS) break;
      t.delete(id);
    }
    save();
  }

  /**
   * Scans every row. Insertion order is binding order, but a clock set back
   * leaves an older `at` behind a newer one, so the first live row proves
   * nothing about the rows after it.
   */
  function dropExpired(
    t: Map<string, { requestId: string; at: number }>,
  ): boolean {
    const cutoff = now() - KEEP_MS;
    let dropped = false;
    for (const [id, b] of t) {
      if (b.at >= cutoff) continue;
      t.delete(id);
      dropped = true;
    }
    return dropped;
  }

  /** Takes back a token a content match gave a message the send never made. */
  function unclaim(flight: Flight): void {
    const id = flight.claimedId;
    if (!id || table().get(id)?.requestId !== flight.requestId) return;
    table().delete(id);
    save();
  }

  function expire(): void {
    const cutoff = now() - UNANSWERED_CLAIM_MS;
    for (let i = flights.length - 1; i >= 0; i--) {
      const f = flights[i];
      if (f.bound || (f.settledAt !== undefined && f.settledAt < cutoff)) {
        flights.splice(i, 1);
      }
    }
  }

  const store: SentRequestStore = {
    begin(chat, requestId, content) {
      if (!chat || !REQUEST_ID_RE.test(requestId)) return null;
      expire();
      const flight: Flight = {
        requestId,
        chat,
        content,
        startedAt: now(),
        bound: false,
      };
      flights.push(flight);
      return flight;
    },

    settle(ticket, outcome) {
      // A ticket is the flight itself; a claimed one may already be expired
      // from the list and still needs its outcome.
      const flight = ticket as Flight | null;
      if (!flight) return;
      if (outcome.messageId) {
        bind(outcome.messageId, flight.requestId);
        flight.bound = true;
      } else if (
        outcome.notSent ||
        ("error" in outcome &&
          (lineAnswered(outcome.error) || neverSent(outcome.error)))
      ) {
        // No message will ever answer this request, so an earlier content
        // match was another device's message.
        flight.bound = true;
        unclaim(flight);
      } else if (!flight.bound) {
        flight.settledAt = now();
        flight.delivered = outcome.sentWithoutId === true;
      }
      expire();
    },

    claim(chat, message) {
      const known = store.lookup(message.id);
      if (known) return known;
      expire();
      const candidates = flights.filter((f) =>
        !f.bound && f.chat === chat &&
        message.time >= f.startedAt - CLOCK_SKEW_MS &&
        sameContent(f.content, message)
      );
      if (!candidates.length) return undefined;
      // A send LINE already accepted comes first: its echo is the one due,
      // and a second upload still running must not take it. A send still in
      // flight comes before one that failed: a retry of the same text must
      // not have its echo spent on the failed attempt, which would show a
      // send that never left as delivered.
      const rank = (f: Flight) =>
        f.delivered ? 0 : f.settledAt === undefined ? 1 : 2;
      candidates.sort((a, b) => rank(a) - rank(b) || a.startedAt - b.startedAt);
      const flight = candidates[0];
      flight.bound = true;
      flight.claimedId = message.id;
      bind(message.id, flight.requestId);
      return flight.requestId;
    },

    async track(chat, requestId, content, send, messageIdOf) {
      const ticket = store.begin(chat, requestId, content);
      let result;
      try {
        result = await send();
      } catch (error) {
        store.settle(ticket, { error });
        throw error;
      }
      const id = messageIdOf(result);
      store.settle(
        ticket,
        typeof id === "string" && id
          ? { messageId: id }
          : { sentWithoutId: true },
      );
      return result;
    },

    lookup(messageId) {
      const b = table().get(messageId);
      return b && b.at >= now() - KEEP_MS ? b.requestId : undefined;
    },

    forgetInFlight() {
      flights.length = 0;
    },

    prune() {
      if (dropExpired(table())) save();
    },

    flushed() {
      return writing;
    },
  };
  return store;
}
