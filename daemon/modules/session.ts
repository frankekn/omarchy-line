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
const pushWork = new AsyncLocalStorage<boolean>();

/**
 * The tag follows the reader and all its async descendants, including
 * event handlers, refresh timers and notification callbacks. Leave it in
 * place for automatic work. Only an explicit user action may exit it.
 */
export function withAutomaticTrafficGuard<T>(work: () => T): T {
  return pushWork.run(true, work);
}

export function listenForPush(c: Client, signal: AbortSignal): void {
  withAutomaticTrafficGuard(() =>
    c.listen({ talk: true, square: false, signal })
  );
}

/** Keep a user action and its continuations separate from the originating push. */
export function outsidePushWork<T>(action: () => T): T {
  return pushWork.exit(action);
}

export function inPushWork(): boolean {
  return pushWork.getStore() === true;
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

/** Login/logout are the only writers; see the module doc above. */
export function setClient(c: Client | null): void {
  client = c;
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
}

export { client, listenAbort, sessionGeneration, sessionIsCurrent };
