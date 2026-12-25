import { TextLineStream } from "@std/streams/text-line-stream";
import {
  BRIDGE_BACKGROUND_COMMANDS,
  BRIDGE_COMMAND_BUSY_TEXT,
  BRIDGE_LOOKUP_COMMANDS,
  BRIDGE_MEDIA_BUSY_TEXT,
  BRIDGE_MEDIA_QUEUE_MAX,
  BRIDGE_MEMBERS_QUEUE_MAX,
  BRIDGE_MESSAGE_COMMANDS,
  BRIDGE_MUTATION_COMMANDS,
  BRIDGE_ORDINARY_QUEUE_MAX,
  BRIDGE_SESSION_INDEPENDENT_COMMANDS,
  bridgeMustAdmitRequest,
  createOrdinaryQueue,
} from "./bridge-contract.ts";
import { enrichWireError } from "./wire-errors.ts";

export type JsonReply = Record<string, unknown>;

export const PANEL_BACKGROUND_COMMANDS = BRIDGE_BACKGROUND_COMMANDS;
export const PANEL_LOOKUP_COMMANDS = BRIDGE_LOOKUP_COMMANDS;
export const PANEL_SESSION_INDEPENDENT_COMMANDS =
  BRIDGE_SESSION_INDEPENDENT_COMMANDS;
export const PANEL_MESSAGE_COMMANDS = BRIDGE_MESSAGE_COMMANDS;
export const PANEL_MUTATION_COMMANDS = BRIDGE_MUTATION_COMMANDS;

/**
 * Whether an ordinary request carries a side effect, so an overflowing queue
 * must answer it at once rather than park the refusal behind every accepted
 * reply. `history` only counts when it also marks the chat read; its plain
 * page is a read the panel can simply ask for again. Shared by the socket and
 * dispatch_test.ts so the suite drives the predicate the daemon runs.
 */
export function panelMustAdmitRequest(req: JsonReply): boolean {
  return bridgeMustAdmitRequest(req);
}
export const PANEL_ORDINARY_QUEUE_MAX = BRIDGE_ORDINARY_QUEUE_MAX;
export const PANEL_MEDIA_QUEUE_MAX = BRIDGE_MEDIA_QUEUE_MAX;
export const PANEL_MEMBERS_QUEUE_MAX = BRIDGE_MEMBERS_QUEUE_MAX;
export const PANEL_MEDIA_BUSY_TEXT = BRIDGE_MEDIA_BUSY_TEXT;
export const PANEL_COMMAND_BUSY_TEXT = BRIDGE_COMMAND_BUSY_TEXT;
export const PANEL_WRITE_TIMEOUT_MS = 5_000;
export const PANEL_OVERLOAD_WAIT_TIMEOUT_MS = 5_000;
/**
 * The longest request line, in UTF-16 units. The biggest real one is a text
 * message (LINE caps those at 10k characters) or a file path; this is two
 * orders of magnitude above either.
 */
export const PANEL_LINE_MAX_CHARS = 1 << 20;

export interface PanelConnection {
  readable: ReadableStream<Uint8Array>;
  write(bytes: Uint8Array): Promise<number>;
  close(): void;
}

export interface WorkLaneLike {
  tryRun<T>(
    work: () => Promise<T>,
    signal?: AbortSignal,
    priority?: boolean,
  ): Promise<T> | null;
}

export interface PanelServerOptions {
  handle(req: JsonReply, signal?: AbortSignal): Promise<JsonReply>;
  lane: WorkLaneLike;
  backgroundCommands: ReadonlySet<string>;
  backgroundPriority?: (cmd: string) => boolean;
  encodeError: string;
  refusalText(error: unknown): string;
  /** Captures whether the session that accepted work is still live. */
  captureValidity?: () => () => boolean;
  allowStaleCommand?: (cmd: string) => boolean;
  backgroundSignal?: () => AbortSignal;
  onClosed?: () => void;
  /**
   * Hands the caller a `send(line)` that writes one complete unsolicited
   * line through the same serialized write lane as replies, so a push can
   * never interleave mid-reply. Sends after close are dropped.
   */
  attachPusher?: (send: (line: string) => void) => void;
  sessionIndependentCommands?: ReadonlySet<string>;
  messageCommands?: ReadonlySet<string>;
  mustAdmitRequest?: (req: JsonReply) => boolean;
  staleRequestError?: string;
  reportFailure(
    cmd: string,
    error: unknown,
    background: boolean,
  ): void;
  reportEncodingFailure(cmd: string, error: unknown): void;
  recordTiming(key: string, elapsedMs: number): void;
  now?: () => number;
  writeTimeoutMs?: number;
  overloadWaitTimeoutMs?: number;
  maxLineChars?: number;
}

const REPLY_ENCODER = new TextEncoder();

/** One JSON reply line, with a usable refusal if the payload cannot encode. */
export function encodeJsonReply(
  cmd: string,
  res: JsonReply,
  encodeError: string,
  reportFailure: (cmd: string, error: unknown) => void,
): Uint8Array {
  try {
    return REPLY_ENCODER.encode(JSON.stringify(enrichWireError(res)) + "\n");
  } catch (error) {
    reportFailure(cmd, error);
    let safeId: unknown;
    try {
      const encodedId = JSON.stringify(res.id);
      if (encodedId !== undefined) safeId = JSON.parse(encodedId);
    } catch {
      // The refusal itself must remain serializable.
    }
    const refusal: JsonReply = enrichWireError({
      ok: false,
      error: encodeError,
    });
    if (safeId !== undefined) refusal.id = safeId;
    return REPLY_ENCODER.encode(
      JSON.stringify(refusal) + "\n",
    );
  }
}

/** Every byte of a reply; Deno.Conn.write may accept only a prefix. */
export async function writeAll(
  writer: { write(bytes: Uint8Array): Promise<number> },
  bytes: Uint8Array,
): Promise<void> {
  let at = 0;
  while (at < bytes.byteLength) {
    const written = await writer.write(bytes.subarray(at));
    if (written <= 0) throw new Error("socket accepted no bytes");
    at += written;
  }
}

/**
 * Errors the stream once a line runs past `max` without a newline.
 * TextLineStream buffers a partial line without bound, so a peer that never
 * sends "\n" would otherwise grow the daemon until it is killed. The error
 * reaches the read loop like a reset and closes the connection.
 */
function lineLengthCap(max: number): TransformStream<string, string> {
  let pending = 0;
  return new TransformStream({
    transform(chunk, controller) {
      // Every line the chunk completes, then the partial one it leaves.
      let start = 0;
      for (
        let nl = chunk.indexOf("\n");
        nl >= 0;
        nl = chunk.indexOf("\n", start)
      ) {
        if (pending + nl - start > max) break;
        pending = 0;
        start = nl + 1;
      }
      pending += chunk.length - start;
      if (pending > max) {
        controller.error(new Error("panel request line too long"));
        return;
      }
      controller.enqueue(chunk);
    },
  });
}

/**
 * Serves one panel connection.
 *
 * Ordinary commands remain ordered. Background reads may reply out of order
 * by request id; only media uses the shared lane. Writes are always
 * serialized. EOF or a reset cancels background reads and returns without
 * waiting, while ordinary commands already read from the socket keep draining
 * in order. That admission boundary matters for side effects: the panel can
 * reconcile an accepted send by its request token, but cannot recover a frame
 * the server silently discarded after reading it.
 */
export async function servePanelConnection(
  conn: PanelConnection,
  options: PanelServerOptions,
): Promise<void> {
  const now = options.now ?? (() => performance.now());
  const writeTimeoutMs = options.writeTimeoutMs ?? PANEL_WRITE_TIMEOUT_MS;
  const overloadWaitTimeoutMs = options.overloadWaitTimeoutMs ??
    PANEL_OVERLOAD_WAIT_TIMEOUT_MS;
  const lines = conn.readable
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(lineLengthCap(options.maxLineChars ?? PANEL_LINE_MAX_CHARS))
    .pipeThrough(new TextLineStream());
  const reader = lines.getReader();
  let writing = Promise.resolve();
  const ordinary = createOrdinaryQueue();
  let ordinaryDepth = 0;
  let closed = false;
  let closeReported = false;
  const background = new Set<Promise<void>>();
  const lookups = new Set<Promise<void>>();
  const connection = new AbortController();
  type BufferedRead = {
    result: ReadableStreamReadResult<string>;
    queuedAt: number;
    stillValid: () => boolean;
  };
  function readNext(): Promise<BufferedRead> {
    const pending = reader.read().then((result) => ({
      result,
      queuedAt: now(),
      stillValid: options.captureValidity?.() ?? (() => true),
    }));
    // Reads intentionally stay pending while a refusal is written. Observe a
    // reset immediately so the runtime never treats that detached rejection
    // as unhandled; takeNextRead still receives the original rejection.
    void pending.catch(() => {});
    return pending;
  }
  let nextRead = readNext();
  let nextReadAvailable = true;
  const heldReads: BufferedRead[] = [];

  async function takeNextRead(): Promise<BufferedRead> {
    const pending = nextRead;
    nextReadAvailable = false;
    return await pending;
  }

  function scheduleNextRead(): void {
    nextRead = readNext();
    nextReadAvailable = true;
  }

  function reportClosed(): void {
    if (closeReported) return;
    closeReported = true;
    options.onClosed?.();
  }

  // Unsolicited pushes (live events) ride the same `writing` chain as
  // replies: the chain is what guarantees a line lands whole. A failed push
  // takes the connection down exactly like a failed reply -- a torn JSON
  // line is unrecoverable either way. They go through writeReply for its
  // timeout: a peer that stops reading would otherwise park the chain on one
  // push forever, with every later push and reply queued behind it.
  options.attachPusher?.((line: string) => {
    if (closed || connection.signal.aborted) return;
    writing = writing.then(async () => {
      if (!closed && !connection.signal.aborted) {
        await writeReply(REPLY_ENCODER.encode(line + "\n"));
      }
    }).catch(() => {
      connection.abort();
      closed = true;
      reportClosed();
      void reader.cancel().catch(() => {});
    });
  });

  function trackBackground(
    job: Promise<void>,
    cmd: string,
    tracking: Set<Promise<void>>,
  ): Promise<void> {
    tracking.add(job);
    return job.then(
      () => {
        tracking.delete(job);
      },
      (error) => {
        tracking.delete(job);
        if (!(error instanceof DOMException && error.name === "AbortError")) {
          options.reportFailure(cmd, error, true);
        }
      },
    );
  }

  function queueOrdinary(
    req: JsonReply,
    queuedAt: number,
    stillValid: () => boolean,
  ): Promise<void> {
    const cmd = String(req.cmd ?? "");
    const sessionIndependent = options.sessionIndependentCommands?.has(cmd) ??
      false;
    ordinaryDepth++;
    const job = ordinary.run(
      req,
      () =>
        sessionIndependent || stillValid() || options.allowStaleCommand?.(cmd)
          ? dispatch(req, queuedAt)
          : dispatch(req, queuedAt, undefined, {
            ok: false,
            error: options.staleRequestError ?? "request is stale",
          }),
    );
    void job.catch((error) => {
      options.reportFailure(cmd, error, false);
    }).finally(() => {
      ordinaryDepth--;
    });
    return job;
  }

  // A complete ordinary frame has crossed the socket boundary once read. Even
  // when overload forces the connection closed, enqueue its mutation with the
  // session identity captured on arrival.
  function admitBufferedOrdinary(
    input: BufferedRead,
  ): void {
    if (input.result.done || !input.result.value.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.result.value);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const req = parsed as JsonReply;
    const cmd = String(req.cmd ?? "");
    if (options.backgroundCommands.has(cmd)) return;
    queueOrdinary(
      req,
      input.queuedAt,
      input.stillValid,
    );
  }

  /**
   * Apply input backpressure while a refusal waits for its socket write, but
   * keep one read pending so EOF/reset can still cancel the connection.
   */
  async function waitForReplyOrInputEnd(
    job: Promise<void>,
  ): Promise<{ open: boolean; input?: BufferedRead[] }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), overloadWaitTimeoutMs);
    });
    const retained: BufferedRead[] = [];

    function admitRetainedOrdinary(): void {
      while (heldReads.length > 0) admitBufferedOrdinary(heldReads.shift()!);
      while (retained.length > 0) admitBufferedOrdinary(retained.shift()!);
    }

    async function endConnection(
      forceClose: boolean,
      accountOutstandingRead = false,
    ): Promise<{ open: false }> {
      if (forceClose) {
        try {
          conn.close();
        } catch {
          // The peer may have closed at the same instant.
        }
      }
      if (accountOutstandingRead && nextReadAvailable) {
        try {
          const outstanding = await takeNextRead();
          if (!outstanding.result.done) retained.push(outstanding);
        } catch {
          // A reset has no frame to preserve.
        }
      }
      admitRetainedOrdinary();
      connection.abort();
      closed = true;
      reportClosed();
      return { open: false };
    }

    try {
      while (true) {
        if (heldReads.length + retained.length >= PANEL_ORDINARY_QUEUE_MAX) {
          return await endConnection(true, true);
        }
        const outcome = await Promise.race([
          job.then(() => "reply" as const),
          nextRead.then(
            (next) => next.result.done ? "end" as const : "input" as const,
            () => "end" as const,
          ),
          timeout,
        ]);
        if (outcome === "reply") {
          if (closed) return await endConnection(false, true);
          return retained.length > 0
            ? { open: true, input: retained }
            : { open: true };
        }
        if (outcome === "end") return await endConnection(false);
        if (outcome === "timeout") {
          return await endConnection(true, true);
        }

        const input = await takeNextRead();
        if (input.result.done) return await endConnection(false);
        retained.push(input);
        if (
          heldReads.length + retained.length >= PANEL_ORDINARY_QUEUE_MAX
        ) {
          return await endConnection(true);
        }
        scheduleNextRead();
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function writeReply(
    bytes: Uint8Array,
    retireSignal?: AbortSignal,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try {
          conn.close();
        } catch {
          // The peer may have closed at the same instant.
        }
        reject(new Error("panel reply write timed out"));
      }, writeTimeoutMs);
    });
    // A success the retirement race already admitted can still be mid-write
    // when the abort lands (blocked or partial socket write). Close the
    // socket so those bytes can never complete into the old session's
    // panel; the refusal path passes no signal and keeps delivering.
    let onRetired: (() => void) | undefined;
    const retired = retireSignal === undefined
      ? null
      : new Promise<never>((_, reject) => {
        onRetired = () => {
          try {
            conn.close();
          } catch {
            // The peer may have closed at the same instant.
          }
          reject(new Error("retired session reply aborted mid-write"));
        };
        if (retireSignal.aborted) onRetired();
        else retireSignal.addEventListener("abort", onRetired, { once: true });
      });
    try {
      await Promise.race(
        retired === null
          ? [writeAll(conn, bytes), timeout]
          : [writeAll(conn, bytes), timeout, retired],
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onRetired !== undefined && retireSignal !== undefined) {
        retireSignal.removeEventListener("abort", onRetired);
      }
    }
  }

  async function dispatch(
    req: JsonReply,
    started: number,
    signal?: AbortSignal,
    preset?: JsonReply,
    onCompleted?: () => void,
  ): Promise<void> {
    const cmd = String(req.cmd ?? "");
    let completed = false;
    try {
      // Cancelled work skips the run entirely: a queued media job whose
      // connection or session died before starting has nobody to answer.
      // A job that already started is different -- its reply is gated below
      // on the peer, not on this signal, so a retirement with a live socket
      // still delivers an answer and the panel's in-flight dedup clears.
      if (signal?.aborted) return;
      // A refusal belongs to the account that dispatched the command. Keep
      // the caller's reply but never apply that refusal to a successor.
      const current = options.captureValidity?.() ?? (() => true);
      let res: JsonReply;
      try {
        // Background reads get the dispatch signal so a disconnect or
        // retirement cancels their work; ordinary commands pass
        // undefined and keep their ordered, unabortable path.
        res = preset ?? await options.handle(req, signal);
        if (res.ok === false) {
          if (current()) {
            options.reportFailure(cmd, res.logText ?? res.error ?? "", false);
          }
          delete res.logText;
        }
      } catch (error) {
        if (PANEL_LOOKUP_COMMANDS.has(cmd) && signal?.aborted) {
          res = { ok: false, error: "已取消" };
        } else {
          if (current()) options.reportFailure(cmd, error, false);
          res = { ok: false, error: options.refusalText(error) };
        }
      }
      res.id = req.id;
      const bytes = encodeJsonReply(
        cmd,
        res,
        options.encodeError,
        options.reportEncodingFailure,
      );
      writing = writing.then(async () => {
        // The peer, not the retirement, decides whether a *refusal* can
        // land: aborted work still owes its request an answer on a live
        // socket, so the panel's in-flight dedup entry clears. A successful
        // result that outlived its session is dropped instead -- the next
        // session has no use for it, and the panel's download path delivers
        // any late success that still finds an openWanted entry.
        if (
          !closed && !connection.signal.aborted &&
          !(signal?.aborted && res.ok === true)
        ) {
          await writeReply(
            bytes,
            signal !== undefined && res.ok === true ? signal : undefined,
          );
          completed = true;
        }
      }).catch(() => {
        connection.abort();
        closed = true;
        reportClosed();
        void reader.cancel().catch(() => {});
      });
      await writing;
    } finally {
      if (completed) {
        options.recordTiming(`cmd.${cmd || "unknown"}`, now() - started);
        onCompleted?.();
      }
    }
  }

  try {
    while (true) {
      const fromLookAhead = heldReads.length > 0;
      const buffered = fromLookAhead
        ? heldReads.shift()!
        : await takeNextRead();
      if (buffered.result.done) break;
      if (closed) {
        admitBufferedOrdinary(buffered);
        break;
      }
      if (!fromLookAhead) scheduleNextRead();
      const line = buffered.result.value;
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      const req = parsed as JsonReply;
      const cmd = String(req.cmd ?? "");
      const queuedAt = buffered.queuedAt;
      const stillValid = buffered.stillValid;
      if (options.backgroundCommands.has(cmd)) {
        const isLookup = PANEL_LOOKUP_COMMANDS.has(cmd);
        const tracking = isLookup ? lookups : background;
        const queueMax = isLookup
          ? PANEL_MEMBERS_QUEUE_MAX
          : PANEL_MEDIA_QUEUE_MAX;
        const busyText = isLookup
          ? PANEL_COMMAND_BUSY_TEXT
          : PANEL_MEDIA_BUSY_TEXT;
        const retirementSignal = options.backgroundSignal?.();
        const backgroundSignal = retirementSignal
          ? AbortSignal.any([connection.signal, retirementSignal])
          : connection.signal;
        // Bound lookups and media separately for each connection. An
        // explicit refusal keeps the request/reply contract intact. One
        // look-ahead read keeps EOF observable while its write is pending.
        if (tracking.size >= queueMax) {
          const refusal = trackBackground(
            dispatch(req, queuedAt, undefined, {
              ok: false,
              error: busyText,
            }),
            cmd,
            tracking,
          );
          const waited = await waitForReplyOrInputEnd(refusal);
          if (!waited.open) break;
          if (waited.input) heldReads.push(...waited.input);
          continue;
        }
        const work = () =>
          stillValid()
            ? dispatch(req, queuedAt, backgroundSignal)
            : dispatch(req, queuedAt, backgroundSignal, {
              ok: false,
              error: options.staleRequestError ?? "request is stale",
            });
        // Let a lookup check its cache before it queues network work.
        const job = isLookup ? work() : options.lane.tryRun(
          work,
          backgroundSignal,
          options.backgroundPriority?.(cmd) === true,
        );
        if (!job) {
          const refusal = trackBackground(
            dispatch(req, queuedAt, undefined, {
              ok: false,
              error: PANEL_MEDIA_BUSY_TEXT,
            }),
            cmd,
            tracking,
          );
          const waited = await waitForReplyOrInputEnd(refusal);
          if (!waited.open) break;
          if (waited.input) heldReads.push(...waited.input);
          continue;
        }
        // WorkLane retirement rejects jobs that have not started yet. The
        // socket itself can still be open (logout retires the process-wide
        // media lane), so turn that cancellation into the request's refusal.
        // Connection shutdown also rejects queued jobs with AbortError, but
        // there is deliberately no peer left to answer in that case.
        const answering = job.catch((error) => {
          if (
            error instanceof DOMException && error.name === "AbortError" &&
            !connection.signal.aborted && !closed
          ) {
            return dispatch(req, queuedAt, undefined, {
              ok: false,
              error: options.staleRequestError ?? "request is stale",
            });
          }
          throw error;
        });
        trackBackground(answering, cmd, tracking);
      } else {
        if (ordinaryDepth >= PANEL_ORDINARY_QUEUE_MAX) {
          if (
            options.messageCommands?.has(cmd) ||
            options.mustAdmitRequest?.(req)
          ) {
            // A side effect that has not entered the ordered lane is safe to
            // refuse immediately. The correlated reply lets the panel restore
            // its local state instead of turning a server-side queue limit
            // into an ambiguous operation. Waiting for this small reply also
            // applies socket backpressure before another frame is read.
            let refusalDelivered = false;
            const refusal = dispatch(
              req,
              queuedAt,
              undefined,
              { ok: false, error: PANEL_COMMAND_BUSY_TEXT },
              () => refusalDelivered = true,
            );
            // Do not read ahead while the refusal is written. Its own write
            // deadline closes a peer that is no longer consuming replies;
            // an open peer receives one outcome before the next frame enters
            // memory.
            await refusal;
            if (!refusalDelivered) {
              // A refusal only becomes the request's outcome after the whole
              // reply reaches the peer. If delivery fails, admit this one
              // request so reconnect reconciliation can find its token in
              // history. The queue grows by at most this single fallback.
              queueOrdinary(req, queuedAt, stillValid);
              break;
            }
            continue;
          }
          // The refusal is still the reply for the next ordinary request, so
          // place it behind every ordinary reply already accepted. Keep one
          // read pending for EOF, but apply backpressure before retaining any
          // more requests behind a stalled handler or socket write.
          ordinary.run(req, () =>
            dispatch(req, queuedAt, undefined, {
              ok: false,
              error: PANEL_COMMAND_BUSY_TEXT,
            })).catch((error) => {
              options.reportFailure(cmd, error, false);
            });
          const waited = await waitForReplyOrInputEnd(ordinary.idle());
          if (!waited.open) break;
          if (waited.input) heldReads.push(...waited.input);
          continue;
        }
        // Reading an ordinary frame admits it. Do not bind it to the socket's
        // lifetime: after EOF the reply has nowhere to go, but a queued send
        // must still reach LINE so its request token can settle ambiguity.
        // It does remain bound to the session that admitted it: otherwise a
        // send queued behind a slow command could run after another panel
        // replaced the global client and publish under the wrong account.
        queueOrdinary(req, queuedAt, stillValid);
      }
    }
  } finally {
    connection.abort();
    closed = true;
    reportClosed();
    try {
      conn.close();
    } catch {
      // A write failure or overload path may already have closed it.
    }
    while (heldReads.length > 0) admitBufferedOrdinary(heldReads.shift()!);
    if (nextReadAvailable) {
      try {
        const outstanding = await takeNextRead();
        if (!outstanding.result.done) admitBufferedOrdinary(outstanding);
      } catch {
        // A reset has no completed frame to preserve.
      }
    }
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
