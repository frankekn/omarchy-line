/**
 * Session identity: the live LINE client and the generation counter that
 * marks which session asynchronous work belongs to.
 *
 * Both `client` and `sessionGeneration` are reassigned only here (login owns
 * the edges: onLoggedIn and logoutClaimed); every other module reads them as
 * ESM live bindings, so a read after a logout observes the new session. The
 * reassignments go through the setClient/bumpSessionGeneration accessors
 * because an imported binding cannot be assigned from outside its module --
 * the values, timing and ordering are unchanged.
 *
 * Dependency direction: session.ts is a leaf within the daemon. Every other
 * module may import from it.
 */
import type { Client } from "@evex/linejs";
import { AsyncLocalStorage } from "node:async_hooks";

// Closing linejs's event stream leaves queued decryptions running. Tag the
// reader's async work so the session fetch can distinguish a late key lookup
// from a user-initiated send on the same client.
const pushWork = new AsyncLocalStorage<true | AbortSignal>();

/**
 * The tag follows the reader and all its async descendants, including
 * event handlers, refresh timers and notification callbacks. Leave it in
 * place for automatic work. Only an explicit user action may exit it.
 */
export function withAutomaticTrafficGuard<T>(
  work: () => T,
  signal?: AbortSignal,
): T {
  if (automaticWorkCancelled()) return work();
  return pushWork.run(signal ?? pushWork.getStore() ?? true, work);
}

/** A nested key or name lookup can run after a halt has already been lifted. */
export function automaticWorkCancelled(): boolean {
  const guard = pushWork.getStore();
  return guard !== undefined && guard !== true && guard.aborted;
}

/**
 * linejs starts its persistent pusher loop synchronously inside
 * `poll.listenTalkEvents()` during `c.listen()`. Keep that loop tagged with
 * `true` instead of a single automatic-work signal so an aborted pre-lift
 * signal retires only the old reader's async descendants and never poisons a
 * pusher loop that survives an immediate restriction lift.
 */
function runWithPersistentPusherGuard<T>(c: Client, run: () => T): T {
  const poll = c.base?.poll;
  if (!poll || typeof poll.listenTalkEvents !== "function") return run();
  const own = Object.prototype.hasOwnProperty.call(poll, "listenTalkEvents");
  const previous = poll.listenTalkEvents;
  poll.listenTalkEvents = function (
    this: typeof poll | undefined,
    ...args: Parameters<typeof previous>
  ) {
    return pushWork.run(true, () => previous.apply(this ?? poll, args));
  };
  try {
    return run();
  } finally {
    if (own) poll.listenTalkEvents = previous;
    else Reflect.deleteProperty(poll, "listenTalkEvents");
  }
}

export function listenForPush(c: Client, signal: AbortSignal): void {
  withAutomaticTrafficGuard(
    () =>
      runWithPersistentPusherGuard(
        c,
        () => c.listen({ talk: true, square: false, signal }),
      ),
    automaticWorkSignal(c, sessionGeneration),
  );
}

/** Keep a user action and its continuations separate from the originating push. */
export function outsidePushWork<T>(action: () => T): T {
  return pushWork.exit(action);
}

export function inPushWork(): boolean {
  return pushWork.getStore() !== undefined;
}

let client: Client | null = null;
/**
 * listen() has no stop API; aborting this signal closes the event streams.
 * Login starts the listen, reconnectPush rebuilds it, and a restriction halt
 * ends it, so the handle lives with the session rather than with any of them.
 */
let listenAbort: AbortController | null = null;

/** The caller that starts a listen() registers its controller here. */
export function setListenAbort(ctrl: AbortController): AbortController {
  listenAbort = ctrl;
  return ctrl;
}

/** Aborts the current listen(), if any, and drops the handle. */
export function abortListen(): void {
  listenAbort?.abort();
  listenAbort = null;
}
/**
 * Monotonic owner for asynchronous session work. A client can finish a talk
 * request after logout (or after another account logged in); the generation
 * makes that completion observable as stale before it touches shared state.
 */
let sessionGeneration = 0;
function sessionIsCurrent(c: Client, generation: number): boolean {
  return client === c && sessionGeneration === generation;
}

/** Manual commands retain their original owner across every suspension.
 * Publication must be synchronous. Automatic work additionally needs its
 * original cancellation signal, even after a same-client restriction lift. */
export function captureSession(owner: Client, generation = sessionGeneration) {
  const isCurrent = () => sessionIsCurrent(owner, generation);
  function commit<T>(
    publish: () => T extends PromiseLike<unknown> ? never : T,
  ): T | undefined {
    if (isCurrent()) return publish();
  }
  return { owner, generation, isCurrent, commit } as const;
}

export type CommandSession = ReturnType<typeof captureSession>;

let shuttingDown = false;
let automaticWorkAbort: {
  owner: Client;
  generation: number;
  controller: AbortController;
} | null = null;
let cancellingWork: { owner: Client; generation: number } | null = null;

/**
 * Aborts automatic background work for the current session synchronously.
 * Detaches the controller before aborting so reentrant listeners cannot
 * clobber a successor session's controller or re-arm the work being cancelled.
 * After an explicit restriction lift, the next valid request lazily creates a
 * fresh signal.
 */
export function cancelAutomaticWork(): void {
  const previous = automaticWorkAbort;
  automaticWorkAbort = null;
  if (!previous) return;
  const outer = cancellingWork;
  cancellingWork = {
    owner: previous.owner,
    generation: previous.generation,
  };
  try {
    previous.controller.abort();
  } finally {
    cancellingWork = outer;
  }
}

/**
 * Returns the abort signal shared by automatic background work for
 * `(owner, generation)`, lazily creating one while that session is current,
 * or an already-aborted signal if the session is stale, mid-cancellation, or
 * running inside a cancelled automatic-work descendant.
 */
export function automaticWorkSignal(
  owner: Client,
  generation: number,
): AbortSignal {
  if (
    shuttingDown ||
    client === null ||
    !sessionIsCurrent(owner, generation) ||
    automaticWorkCancelled()
  ) {
    return AbortSignal.abort();
  }
  if (
    cancellingWork !== null &&
    cancellingWork.owner === owner &&
    cancellingWork.generation === generation
  ) {
    return AbortSignal.abort();
  }
  if (!automaticWorkAbort) {
    automaticWorkAbort = {
      owner,
      generation,
      controller: new AbortController(),
    };
  }
  return automaticWorkAbort.controller.signal;
}

/** Shutdown is permanent. A late timer cannot start a new lifetime. */
export function stopAutomaticWork(): void {
  shuttingDown = true;
  cancelAutomaticWork();
}

/** Cancel the timer itself and detach the listener on normal expiry. */
export function waitForAutomaticWork(
  signal: AbortSignal,
  ms: number,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve(!signal.aborted);
    }, ms);
    function cancel() {
      clearTimeout(timer);
      resolve(false);
    }
    signal.addEventListener("abort", cancel, { once: true });
  });
}

/** Login/logout are the only writers; see the module doc above. */
export function setClient(c: Client | null): void {
  const changed = client !== c;
  client = c;
  if (changed) cancelAutomaticWork();
}

/** Log only aggregate counts and byte sizes, never the request contents. */
export function logResources(): void {
  if (!client) return;
  const { push } = client.base;
  const { rss, heapUsed, external } = Deno.memoryUsage();
  console.log(
    `[resources] rss=${rss} heapUsed=${heapUsed} external=${external}` +
      ` pushConnections=${push.conns.length} attempts=${push.connectionAttempts}` +
      ` pending=${Object.keys(push.signOnRequests).length}`,
  );
}

/** Advances the generation, retiring every in-flight task of the old session. */
export function bumpSessionGeneration(): void {
  sessionGeneration++;
  cancelAutomaticWork();
}

export { client, listenAbort, sessionGeneration, sessionIsCurrent };
