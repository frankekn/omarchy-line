/**
 * The account-restriction halt. When LINE answers any call with a code that
 * refuses the account (ABUSE_BLOCK, BANNED, EXCESSIVE_ACCESS; see
 * restrictionCode in text.ts), every automatic path -- the poll, the refresh
 * retry, the watchdog reconnect, the suspend-resume reconnect, the push
 * streams -- checks `restriction` and stands down. Only a user action lifts
 * it: a manual sync (syncNow), a login that succeeds (onLoggedIn), or a
 * logout once its teardown has cleared the token (logout). The teardown alone
 * (logoutClaimed) does not: it also cleans up a failed login.
 *
 * The halt outlives the process. It is kept in restriction.json in the state
 * dir, written before the halt returns and removed only by the lift, and the
 * next start reads it back before it resumes (restoreRestriction). Without
 * that, any restart -- the deliberate fatal exit on an unhandled rejection,
 * systemd's Restart=always, a reboot, a deploy -- cleared the halt, and the
 * boot resume logged the refused account straight back in with nobody asking.
 *
 * The session itself is kept: the token is not revoked, the chat list stays
 * published, and the panel keeps showing it with a link notice that says why
 * nothing is updating. Tearing the session down would wipe the drafts and
 * force a QR scan over what may be a one-hour rate limit.
 *
 * Dependency direction: imports env (RESTRICTION_PATH), state (setLink,
 * writeState), session (abortListen, client) and text. refresh, watchdog,
 * socket, login and daemon.ts import from here; this module imports none of
 * them.
 */
import { RESTRICTION_PATH } from "./env.ts";
import { setLink, writeState } from "./state.ts";
import { abortListen, cancelAutomaticWork, client } from "./session.ts";
import { errorLine, restrictionCode } from "./text.ts";
import type { Client } from "@evex/linejs";

type Restriction = { code: string; since: number };

/** The restriction in force, or null while LINE traffic may run. */
export let restriction: Restriction | null = null;

// The block between the enil:restrictionfile markers is sliced out verbatim
// by restriction_test.ts and run against a temp dir, so it may only reach for
// restriction, the Restriction type, RESTRICTION_PATH, errorLine,
// restrictionCode, Deno and console.
// enil:restrictionfile-begin
/**
 * Synchronous on purpose: a halt can be followed at once by the fatal exit
 * (onUnhandledRejection hands every other rejection to Deno) or by stop()'s
 * 2 s exit, and an async write would be lost on exactly the restart this file
 * is for. Calling it from the halt and the lift in order also means a save
 * and an erase can never land the wrong way round. A failure is logged and
 * the halt still holds in memory; it only cannot outlive this process.
 */
function saveRestriction(held: Restriction): void {
  const tmp = `${RESTRICTION_PATH}.${Deno.pid}.tmp`;
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(held));
    const file = Deno.openSync(tmp, {
      write: true,
      create: true,
      truncate: true,
      mode: 0o600,
    });
    try {
      let offset = 0;
      while (offset < bytes.byteLength) {
        const written = file.writeSync(bytes.subarray(offset));
        if (written <= 0) throw new Error(`${tmp} accepted no bytes`);
        offset += written;
      }
      file.syncSync();
    } finally {
      file.close();
    }
    Deno.renameSync(tmp, RESTRICTION_PATH);
    syncRestrictionDir();
  } catch (e) {
    try {
      Deno.removeSync(tmp);
    } catch { /* never written */ }
    console.error(`[line] could not keep the restriction: ${errorLine(e)}`);
  }
}

/** Only the lift calls this, and only a user action reaches the lift. */
function eraseRestriction(): void {
  try {
    Deno.removeSync(RESTRICTION_PATH);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return;
    console.error(`[line] could not clear the restriction: ${errorLine(e)}`);
    return;
  }
  syncRestrictionDir();
}

/**
 * The file's own fsync covers its bytes, not its name: without syncing the
 * directory a power loss can undo the rename (the account resumes at the next
 * boot) or the removal (a lifted halt comes back). Synchronous like the rest
 * of this block, so atomicfile.ts's syncDir() is not reused. A failure is
 * logged; the change itself already happened.
 */
function syncRestrictionDir(): void {
  try {
    const slash = RESTRICTION_PATH.lastIndexOf("/");
    const dir = Deno.openSync(
      slash < 0 ? "." : RESTRICTION_PATH.slice(0, slash) || "/",
      { read: true },
    );
    try {
      dir.syncSync();
    } finally {
      dir.close();
    }
  } catch (e) {
    console.error(`[line] could not sync the state dir: ${errorLine(e)}`);
  }
}

/**
 * Boot, before the resume: a halt an earlier run left stays in force. No file
 * means no restriction; a file that cannot be read or parsed counts as one,
 * since guessing "not restricted" is the guess that sends traffic to a
 * refused account. Nothing is published here: the resume that follows reports
 * it (tryResume), and there is no client yet to take the connect step from.
 */
export function restoreRestriction(): void {
  let held: Restriction = { code: "RESTRICTED", since: Date.now() };
  try {
    const parsed: unknown = JSON.parse(Deno.readTextFileSync(RESTRICTION_PATH));
    const record = parsed as Partial<Restriction> | null;
    if (
      typeof record?.code === "string" && record.code &&
      typeof record.since === "number"
    ) {
      held = { code: record.code, since: record.since };
    } else {
      console.error("[line] restriction file is malformed; treated as held");
    }
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return;
    console.error(
      `[line] restriction file unreadable; treated as held: ${errorLine(e)}`,
    );
  }
  restriction = held;
  console.error(
    `[line] ${held.code}: still in force from an earlier run; automatic ` +
      "traffic stays stopped until login or sync",
  );
}

/**
 * A login or resume LINE refused with a restriction code. No client holds a
 * session, so there is no listen or connect step to take away: what matters
 * is that the next start does not try again on its own. Recorded before the
 * failed attempt's cleanup (logoutClaimed) and before any await, since a
 * stop's forced exit can follow the first await. The cleanup keeps it.
 */
export function holdRestriction(e: unknown): void {
  if (restriction) return;
  restriction = { code: restrictionCode(e) ?? "RESTRICTED", since: Date.now() };
  console.error(
    `[line] ${restriction.code}: login refused; no automatic login until ` +
      "the user asks",
  );
  saveRestriction(restriction);
}
// enil:restrictionfile-end

// The block between the enil:restriction markers is sliced out verbatim by
// restriction_test.ts and run on stub module state, so it may only reach for
// what is declared above it: restriction, client, the Client type, setLink,
// writeState, abortListen, cancelAutomaticWork, saveRestriction, eraseRestriction, errorLine,
// restrictionCode and console.
// enil:restriction-begin
/**
 * The connect step the halt took away from the live client's pusher, kept so
 * the lift can hand back the very function. Owner-tagged because a logout and
 * a new login in between make a different client that never lost it.
 */
let haltedPusher: {
  owner: Client;
  initializeConn: Client["base"]["push"]["initializeConn"];
} | null = null;

/**
 * Stops automatic LINE traffic over one refused call. Idempotent on purpose:
 * a burst that fails three ways at once (the round, the push loop, an
 * unawaited fetch) must cost one log line and one state write, not three.
 *
 * The push streams are aborted so no further event reaches the handlers.
 * That alone leaves the producer running: linejs' pusher loop
 * (`while (client.authToken)`, vendor base/polling/mod.ts:158) ignores the
 * listen signal and opens a fresh /PUSH connection every ~4s whenever LINE
 * drops the socket of a refused account. Its only exits are a cleared token
 * and a connect step that throws (mod.ts:160-164). The token stays, so a
 * user's own send still goes out and is still refused honestly; instead the
 * client's connect step is replaced by one that rethrows this refusal and the
 * open connection is dropped. The loop wakes from its sleep, fails to connect
 * without touching the network, and ends with `islisten` cleared, which is
 * exactly the state a later listen() starts from.
 *
 * The link is published "down" with the reason, which is the field the
 * panel's notice line already renders, and its tap is the manual sync that
 * lifts the halt.
 */
function haltForRestriction(e: unknown): void {
  if (restriction) return;
  const code = restrictionCode(e) ?? "RESTRICTED";
  const since = Date.now();
  restriction = { code, since };
  cancelAutomaticWork();
  saveRestriction(restriction);
  console.error(
    `[line] ${code}: automatic traffic stopped until login or sync ` +
      `(${errorLine(e)})`,
  );
  abortListen();
  const owner = client;
  if (owner) {
    const push = owner.base.push;
    haltedPusher = { owner, initializeConn: push.initializeConn };
    push.initializeConn = () => Promise.reject(e);
    void push.conns[0]?.close();
  }
  setLink({ push: "down", since, reason: "restricted", code });
  void writeState();
}

/**
 * A user action asked to try again; the caller does the trying. The connect
 * step goes back to the client it was taken from, so the caller's listen()
 * starts a loop that can reach LINE again.
 */
function liftRestriction(): void {
  if (!restriction) return;
  console.log(`[line] ${restriction.code}: traffic resumed on user request`);
  restriction = null;
  eraseRestriction();
  if (haltedPusher) {
    if (haltedPusher.owner === client) {
      haltedPusher.owner.base.push.initializeConn = haltedPusher.initializeConn;
    }
    haltedPusher = null;
  }
}
// enil:restriction-end

export { haltForRestriction, liftRestriction };
