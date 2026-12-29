/**
 * The session lifecycle: the QR login and token resume (both gated through
 * beginLogin/endLogin so a second caller can never race a live session), the
 * post-login wiring of push listeners, the idempotent logout and its claimed
 * teardown, the network-failure resume retry (enil:resumeretry block), the
 * error classification vocabulary (enil:loginerror block, which lives in
 * text.ts so refresh can classify without a cycle), and the manual sync
 * command (enil:sync block).
 *
 * Dependency direction: imports from below -- session, state, refresh, push,
 * notify, watchdog, stickers, avatars, caches, text, env. socket.ts calls
 * startLogin/logout/syncNow from here; nothing in this module reaches up.
 */
import {
  debugLog,
  draftStore,
  errorSummary,
  linejsInit,
  retireClipboardStages,
  retirePanelMediaLane,
  sentRequests,
  STATE_DIR,
  STORAGE_PATH,
} from "./env.ts";
import { type Client, loginWithAuthToken, loginWithQR } from "@evex/linejs";
import type { Json, TalkMsg } from "./types.ts";
import QRCode from "qrcode";
import {
  CREDENTIAL_KEYS,
  retireCredentials,
  SessionStore,
} from "../sessionstore.ts";
import { clearAlbumCache } from "./albums.ts";
import {
  blockStateWrites,
  bumpChatsRevision,
  cancelStateWrite,
  chats,
  chatSummaryStore,
  chatSummaryVersions,
  clearEvents,
  clearRefreshHealth,
  clearWanted,
  dirtyMids,
  invalidateStateWrites,
  link,
  login,
  refreshHealthValue,
  releaseStateWrites,
  setChatListHealth,
  setChats,
  setGroupKeyWarning,
  setLink,
  setLogin,
  setMe,
} from "./state.ts";
import {
  abortListen,
  automaticWorkCancelled,
  bumpSessionGeneration,
  client,
  inPushWork,
  listenForPush,
  sessionGeneration,
  sessionIsCurrent,
  setClient,
  setListenAbort,
} from "./session.ts";
import {
  holdRestriction,
  liftRestriction,
  restriction,
} from "./restriction.ts";
import { forgetNames, loadKeptNames } from "./names.ts";
import { loadPlainGroups } from "./plain-groups.ts";
import {
  backoffDelay,
  markPushAlive,
  onPushLog,
  reconnectPush,
} from "./watchdog.ts";
import {
  clearRefreshRetry,
  refreshChats,
  refreshDebouncer,
  refreshInFlight,
  refreshing,
  resetRefreshRound,
  setForceFullRefresh,
} from "./refresh.ts";
import { lastNotified, notify, notifyCall } from "./notify.ts";
import {
  onEditedMessage,
  onIncomingMessage,
  onTalkOp,
  prepareIncomingMessage,
} from "./push.ts";
import { resetStickerCache } from "./stickers.ts";
import { resetSticonCache } from "./sticons.ts";
import { noteAvatar, resetAvatarSession } from "./avatars.ts";
import {
  capMap,
  clearSessionCaches,
  NAME_CACHE_MAX,
  nameCache,
  trackIncomingMessage,
} from "./caches.ts";
import {
  classifyLoginError,
  errorLine,
  errorText,
  NET_DOWN_TEXT,
  qrLoginReason,
  RESTRICTED_TEXT,
  TOKEN_EXPIRED_TEXT,
} from "./text.ts";

const logoutCleanupHooks = new Set<() => void>();

/** Registers a session-cleanup callback executed during logout teardown. */
function onLogoutCleanup(fn: () => void): () => void {
  logoutCleanupHooks.add(fn);
  return () => logoutCleanupHooks.delete(fn);
}

/** Held from the first statement of a login attempt until it settles. */
let loginInFlight = false;
type LoginOperation = "manual" | "resume" | "logout" | null;
export let loginOperation: LoginOperation = null;
let loginSettled: Promise<void> = Promise.resolve();
let resolveLoginSettled: (() => void) | null = null;
let resumeCancelGeneration = 0;
let logoutRequested = false;
let activeLogout: Promise<Json> | null = null;
let logoutLiftsRestriction = false;
/** How many automatic resume retries have been scheduled since the last boot. */
let resumeRetries = 0;

// The block between the enil:logingate markers is sliced out verbatim by
// resume_test.ts, so it must stay self-contained.
// enil:logingate-begin
/**
 * The one gate both ways into a session -- a QR login and a token resume --
 * must pass, and the reason it is a flag rather than a status check.
 *
 * `client` alone is not enough: it is only assigned when onLoggedIn() runs,
 * after LINE accepted the login, so between "a login started" and "a login
 * succeeded" it is still null and every guard written against it waves the second caller
 * through. `login.status` is not enough either, because the first thing both
 * paths do is await -- tryResume() awaits three session-store reads before it
 * ever reaches setLogin("starting"). That gap is small but real, and the
 * automatic resume retry made it matter: the daemon can now be retrying for
 * minutes while the user stares at 「連不上 LINE，稍後重試」 and clicks 再試一次
 * at exactly the wrong moment. Both attempts would then run to completion, both
 * would reach onLoggedIn(), and the loser's Client would be orphaned with a
 * live push socket nobody owns.
 *
 * Claiming synchronously, before any await, is the whole fix: there is no
 * suspension point between the test and the set.
 */
function beginLogin(
  operation: Exclude<LoginOperation, null> = "manual",
): boolean {
  if (client || loginInFlight || logoutRequested || stopRequested) {
    return false;
  }
  loginInFlight = true;
  loginOperation = operation;
  loginSettled = new Promise((resolve) => {
    resolveLoginSettled = resolve;
  });
  return true;
}

function endLogin(): void {
  loginInFlight = false;
  loginOperation = null;
  const resolve = resolveLoginSettled;
  resolveLoginSettled = null;
  resolve?.();
}

/**
 * Set once by the daemon's stop(), and the gate above refuses every login
 * after it: the process exits within 2 s, and a resume retry or a QR click in
 * that window would reach LINE for a session nobody keeps. logout() claims
 * the gate without beginLogin, so a user's logout still runs.
 */
let stopRequested = false;
function refuseLoginsForStop(): void {
  stopRequested = true;
}
/** For the socket's refusals: a login click during the exit is not "busy". */
function stopping(): boolean {
  return stopRequested;
}
// enil:logingate-end

// The block between the enil:storageguard markers is sliced out verbatim by
// storageguard_test.ts, with SessionStore and STORAGE_PATH stubbed.
// enil:storageguard-begin
/**
 * Opens the session store, quarantining a file that no longer parses.
 * SessionStore writes atomically, but a file left by an older daemon (or by
 * linejs's FileStorage, which truncated in place) can still be half a JSON
 * document, and every get/set afterwards throws on the parse, wedging
 * resume and the next login on a corpse nobody can read. Rename it
 * aside once: the stored token is equally lost either way, this just keeps
 * the store usable. Any other read failure stays the caller's to report --
 * "cannot open" is not proof the file is corrupt, and tryResume already has
 * words for a store it cannot read.
 */
async function sessionStorage(): Promise<SessionStore> {
  try {
    const data: unknown = JSON.parse(await Deno.readTextFile(STORAGE_PATH));
    // Valid JSON that is not an object fails every later read the same way
    // (SessionStore.getAll), so it is set aside like a broken file.
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new SyntaxError("session file is not a JSON object");
    }
  } catch (e) {
    if (e instanceof SyntaxError) {
      const quarantined = `${STORAGE_PATH}.corrupt-${Date.now()}`;
      // It may still hold the keys, and FileStorage created files 0644. Moved
      // aside even when this fails (a file another user owns); the next
      // start's sweep tries the mode again. A move that fails leaves the file
      // in place, unchanged: reads keep failing, so resume and login report
      // an error instead of starting over on an empty store. Names only in
      // the log: the error messages carry the path.
      await Deno.chmod(STORAGE_PATH, 0o600).catch((err) =>
        console.error(
          `[storage] could not make the broken session file private: ${
            err instanceof Error ? err.name : err
          }`,
        )
      );
      await Deno.rename(STORAGE_PATH, quarantined).then(
        () =>
          console.error(`[storage] corrupt session moved to ${quarantined}`),
        (err) =>
          console.error(
            `[storage] could not move the broken session file aside: ${
              err instanceof Error ? err.name : err
            }`,
          ),
      );
    } else if (!(e instanceof Deno.errors.NotFound)) {
      throw e;
    }
  }
  return new SessionStore(STORAGE_PATH);
}
// enil:storageguard-end

/** True if this call started a login; false if the gate refused it. */
async function startLogin(): Promise<boolean> {
  // First statement, before any await: see beginLogin(). Returning is the same
  // answer the old `if (client) return` gave -- a login is already happening.
  // The boolean is what handle() needs: a refusal used to be silent, so a
  // click landing during a resume retry left the panel with nothing to show.
  if (!beginLogin("manual")) return false;
  let candidate: Client | null = null;
  let committed = false;
  // linejs emits the QR URL without awaiting the handler, so a QR write can
  // still be running when the login ends. `ended` is set as soon as LINE
  // answers, before any state write of the login's end: a write checks it
  // before each step, so no "qr" can follow the "ok" or "error". setLogin() changes the status at
  // once and queues its writes in call order. The end's sweep waits for the
  // writes, so no image lands after it.
  let ended = false;
  const qrWrites = new Set<Promise<void>>();
  try {
    const storage = await (await sessionStorage()).stageLogin();
    const session = gatedInit(storage);
    // A stop under way: no QR for a process about to exit. Checked before the
    // state write too, since a "starting" with no client makes the socket
    // refuse a logout until the exit. The staged store lives in memory only,
    // so nothing is left behind.
    if (stopRequested) return true;
    await setLogin("starting", { attempt: "manual" });
    debugLog.emit("info", "login", "manual login started");
    if (stopRequested) return true;
    const c = await loginWithQR({
      onReceiveQRUrl(url: string): Promise<void> {
        if (ended) return Promise.resolve();
        const write = (async () => {
          // A fresh filename every time: the plugin reloads the Image by path
          // change, so reusing one path shows a stale QR.
          const png = `${STATE_DIR}/qr-${Date.now()}.png`;
          await QRCode.toFile(png, url, { margin: 2, width: 320 });
          // The end's sweep, which waits for this write, removes the file.
          if (ended) return;
          await removeQrImages(png);
          if (ended) return;
          await setLogin("qr", { qrPng: png, url });
          debugLog.emit("info", "login", "QR generated");
        })();
        qrWrites.add(write);
        // linejs drops the promise, so a failure here would be unhandled and
        // end the daemon. The error, not the URL: that is the login code.
        return write.catch((e) => {
          const err = errorLine(e);
          console.error("[login] QR image failed:", err);
          debugLog.capture(
            "error",
            "login",
            "QR image write failed",
            errorSummary(e),
          );
        }).finally(() => qrWrites.delete(write));
      },
      onPincodeRequest(pin: string) {
        debugLog.emit("info", "login", "PIN requested");
        setLogin("pin", { pin });
      },
    }, session.init);
    sessionGates.set(c, session.gate);
    candidate = c;
    // No "qr" from here on: one set later would replace the "ok".
    ended = true;
    // Even if a previous logout could write neither SQLite nor its marker,
    // a new account must never inherit the previous replay stream.
    await clearEvents(true);
    await storage.commit(c.authToken);
    committed = true;
    await onLoggedIn(c);
  } catch (e) {
    // Kept before the first await, which a stop's forced exit can follow:
    // LINE refused this device or account, and the stored session this QR
    // did not replace must not be resumed on its own at the next start.
    const restricted = classifyLoginError(e) === "restricted";
    if (restricted) holdRestriction(e);
    ended = true;
    // A stop under way and the scan already on disk: revoking and deleting it
    // would throw away the login the user just made. The steps after the
    // commit catch their own failures today, so this guards a later change
    // that lets one through: the next start resumes the session, and a logout
    // during the exit still finds the client to revoke. An uncommitted
    // candidate is still revoked below: nothing keeps its token, so it would
    // stay a logged-in device on LINE's side.
    if (stopRequested && committed) {
      console.error("[login] setup cut short by the stop:", errorLine(e));
      return true;
    }
    // Before commit, candidate cleanup only touches its in-memory storage.
    // No candidate means readiness failed before the wrapper returned one.
    const terminal = committed && !restricted;
    const revoke = candidate !== null && !restricted;
    try {
      // A restriction during profile setup also forbids an automatic revoke.
      // Keep committed credentials behind the persisted halt, as resume does.
      await trackLogout(logoutClaimed(revoke, terminal, candidate));
    } catch (cleanupError) {
      console.error("[login] cleanup failed:", errorLine(cleanupError));
    }
    // `error` stays the raw text for backward compat; `reason` is what the
    // panel turns into advice. The teardown is transient, not settled: the
    // previous credentials survive any pre-commit failure, so the next boot
    // can still resume that account and its durable local state.
    const reason = qrLoginReason(e);
    debugLog.emit("error", "login", "manual login failed", {
      reason,
      terminal,
      ...errorSummary(e),
    });
    await setLogin("error", {
      error: errorText(e),
      reason,
      attempt: "manual",
      settled: terminal,
    });
  } finally {
    // The QR is spent whichever way the login ended. Before the gate opens:
    // a next login's QR must not be what this removes.
    ended = true;
    await Promise.allSettled([...qrWrites]);
    await removeQrImages();
    endLogin();
  }
  return true;
}

/**
 * Removes the login QR images in STATE_DIR, except `keep`. A spent QR is no
 * use to anyone, and the file is the login code itself. Never throws: a QR
 * left behind is no reason to fail a login or its end.
 */
async function removeQrImages(keep = ""): Promise<void> {
  try {
    for await (const e of Deno.readDir(STATE_DIR)) {
      const path = `${STATE_DIR}/${e.name}`;
      if (
        e.name.startsWith("qr-") && e.name.endsWith(".png") && path !== keep
      ) {
        await Deno.remove(path).catch(() => {});
      }
    }
  } catch (e) {
    // No state dir, no QR in it.
    if (e instanceof Deno.errors.NotFound) return;
    console.error(
      `[login] could not remove spent QR images: ${
        e instanceof Error ? e.name : e
      }`,
    );
  }
}

/**
 * A client's own door to the network, on the fetch linejs is given. linejs
 * stops an ended client in request() only (`disabled`, set once logoutZ
 * succeeds): the re-send requestCore() makes after a token refresh skips
 * that check, and the pusher loop reconnects for as long as the client holds
 * a token. The push connection also keeps sending on its open upload
 * (status, sync, ACKs) after the fetch that opened it was let through,
 * including one still waiting for its response headers when the logout
 * began. Behind this, an ended session sends nothing.
 *
 * `revokeOnly` from the moment a logout takes the session, and for a `live`
 * one (onLoggedIn has run) once a stop begins: only the server logout gets
 * through. linejs's logoutZ() sends /RS4 alone and runs no refresh, so a
 * token refresh then can only be another request's, and is refused too.
 * `closed` once the logout is done. A login still authenticating is not held back by a stop: it ends
 * with a client a logout during the exit can revoke (see onLoggedIn).
 */
interface SessionGate {
  live: boolean;
  revokeOnly: boolean;
  closed: boolean;
}

const sessionGates = new WeakMap<object, SessionGate>();

function requestPath(input: RequestInfo | URL): string {
  const url = input instanceof Request ? input.url : String(input);
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

/** linejsInit() with the session's fetch behind a gate; see SessionGate. */
function gatedInit<S>(storage: S) {
  const init = linejsInit(storage);
  const gate: SessionGate = { live: false, revokeOnly: false, closed: false };
  const open = init.fetch;
  const refusal = (path: string): Error | null => {
    if (
      gate.closed ||
      ((gate.revokeOnly || (stopRequested && gate.live)) && path !== "/RS4")
    ) {
      return new Error("請求沒有送出：已登出，或 enil 正在關閉");
    }
    if (
      gate.live && (automaticWorkCancelled() ||
        (restriction && (path.startsWith("/PUSH/") || inPushWork())))
    ) {
      return new Error(RESTRICTED_TEXT);
    }
    return null;
  };
  const fetch: typeof open = (input, options) => {
    const path = requestPath(input);
    const blocked = refusal(path);
    if (blocked) return Promise.reject(blocked);
    if (!path.startsWith("/PUSH/")) return open(input, options);
    const req = new Request(input, options);
    if (!req.body) return open(req);
    // Each frame the push connection writes is checked as it goes out.
    const body = req.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, out) {
          const blocked = refusal(path);
          if (blocked) out.error(blocked);
          else out.enqueue(chunk);
        },
      }),
    );
    return open(new Request(req, { body }));
  };
  return { gate, init: { ...init, fetch } };
}

async function onLoggedIn(c: Client): Promise<void> {
  bumpSessionGeneration();
  setClient(c);
  if (c.base.e2ee) {
    const ownerGeneration = sessionGeneration;
    c.base.e2ee.guardGroupSends = true;
    c.base.e2ee.plainGroups = loadPlainGroups(STATE_DIR);
    c.base.e2ee.onGroupKeyWarning = (chat, warning) => {
      if (!sessionIsCurrent(c, ownerGeneration) || automaticWorkCancelled()) {
        return false;
      }
      setGroupKeyWarning(chat, warning);
    };
  }
  const gate = sessionGates.get(c);
  if (gate) gate.live = true;
  liftRestriction();
  const generation = sessionGeneration;
  // Attached before the write below and before any request (the getMyProfile
  // fallback is one), so every rotation from here on is stored.
  c.base.on("update:authtoken", async (token: string) => {
    // LINE hands back a rotated token in x-line-next-access; drop it and the
    // next start needs a fresh QR scan. The listener stays on after a logout
    // on purpose (linejs's off() could remove it): a request issued before the
    // logout can land after it and rotate the token of the session the user
    // just ended, and only this listener can clear that token again (below).
    // It must not rewrite the .auth logout() deleted. `client !== c` is that
    // test: logout() nulls client, and a later login is a different object,
    // so a listener from an ended session stores nothing for good.
    if (client !== c) {
      // A refresh linejs began before the logout sets base.authToken just
      // before it emits this event (tryRefreshToken), after logoutClaimed
      // already cleared it. Left set, the ended session's pusher loop
      // (`while (client.authToken)`) reconnects and its requests carry a
      // live token. emit() calls listeners synchronously, so this runs
      // before anything can await on the restored token.
      c.base.authToken = undefined;
      return;
    }
    await c.base.storage.set(".auth", token).catch((e) =>
      console.error("[auth] could not persist rotated token:", errorLine(e))
    );
  });
  // Store the token we just got BEFORE anything else can rotate it or hold it
  // up. The listener above only fires on later rotations -- it cannot see the
  // one that happened during login itself, which is how the first version
  // lost the session on every restart. Nothing has awaited since setClient,
  // so no logout can have retired this session yet.
  try {
    if (c.authToken) await c.base.storage.set(".auth", c.authToken);
  } catch (e) {
    console.error("[auth] could not persist token:", errorLine(e));
  }
  // A stop under way: keep the token above and the client (a logout during
  // the exit still revokes it), and set up nothing else.
  if (!sessionIsCurrent(c, generation) || stopRequested) return;
  try {
    // Every linejs login path ends in ready(), which has just fetched this
    // profile. Asking again cost a second identical request per login, and
    // when only that one failed the session ran without its own mid.
    const profile = c.base.profile ?? await c.getMyProfile();
    if (!sessionIsCurrent(c, generation) || stopRequested) return;
    setMe({ mid: profile.mid, displayName: profile.displayName });
    if (draftStore.bindOwner(String(profile.mid))) {
      await draftStore.save().catch(() => {});
      if (!sessionIsCurrent(c, generation) || stopRequested) return;
    }
    nameCache.set(String(profile.mid), String(profile.displayName ?? "我"));
    capMap(nameCache, NAME_CACHE_MAX);
    noteAvatar(String(profile.mid), profile);
    // Before the first round names the chat list: this account's names from
    // earlier runs, so neither the list nor the first opens wait on lookups.
    await loadKeptNames(String(profile.mid));
  } catch (e) {
    if (!sessionIsCurrent(c, generation)) return;
    // Both login paths persist a refusal before any asynchronous cleanup.
    if (classifyLoginError(e) === "restricted") throw e;
    console.error("[profile]", errorLine(e));
  }
  // Rechecked after each await from here on: a stop or a logout can land in
  // any of them.
  if (!sessionIsCurrent(c, generation) || stopRequested) return;
  // A fresh session starts healthy; the watchdog below owns every edge after
  // this one. Set before setLogin so both land in the same state write.
  setLink({ push: "up", since: Date.now() });
  await setLogin("ok");
  debugLog.emit("info", "login", "LINE session ready");
  if (!sessionIsCurrent(c, generation) || stopRequested) return;

  // Nothing else surfaces the push layer: without this listener a LegyPusher
  // failure is invisible in the journal and unrecoverable, and the watchdog has
  // no traffic clock finer than "a message arrived", which can be hours apart.
  c.base.on("log", (e: { type?: string; data?: unknown }) => {
    // initLegyPusher clears islisten in a `finally`, so it reads false exactly
    // when linejs' pusher loop has ended -- which is what tells a failure it
    // retries by itself from one only a second listen() can undo. onPushLog
    // has the rest of that argument.
    if (!sessionIsCurrent(c, generation)) return;
    onPushLog(
      String(e?.type ?? ""),
      e?.data as Json | undefined,
      c.base?.poll?.islisten !== false,
    );
  });
  // Every raw talk Operation, emitted before listen() decides what it is
  // (vendor/linejs client/client.ts:140). The read receipts, reactions and
  // unsends have no typed event of their own -- this is the only way to them.
  // Queued operations and delayed decryptions can outlive their connection.
  // Only the transport log above can prove a new link is receiving data.
  c.on("event", (op) => {
    if (!sessionIsCurrent(c, generation)) return;
    void notifyCall(op, c, generation);
    onTalkOp(op);
  });
  // Start independent decryption/name resolution immediately, then serialize
  // only publication. A slow earlier conversion cannot prevent later work
  // from making progress, while ring sequence and summaries retain listener
  // arrival order.
  let incomingPublication = Promise.resolve();
  c.on("message", (msg: TalkMsg) => {
    if (!sessionIsCurrent(c, generation)) return;
    // Notifications remain independent; only ring publication is serialized.
    void notify(msg, c, generation);
    const incomingId = String(msg.raw?.id ?? "");
    trackIncomingMessage(incomingId);
    const prepared = prepareIncomingMessage(msg, c, generation);
    incomingPublication = incomingPublication.then(() =>
      onIncomingMessage(incomingId, prepared, c, generation)
    );
    void incomingPublication;
  });
  // The sender rewrote a message (LINE's edit). Same conversion and the same
  // publication chain: an edit landing while its message is still being
  // prepared must apply after the original lands, not before.
  c.on("message:edit", (msg: TalkMsg) => {
    if (!sessionIsCurrent(c, generation)) return;
    const prepared = prepareIncomingMessage(msg, c, generation);
    incomingPublication = incomingPublication.then(() =>
      onEditedMessage(prepared, c, generation)
    );
    void incomingPublication;
  });
  markPushAlive();
  const abort = setListenAbort(new AbortController());
  listenForPush(c, abort.signal);

  // The first round of a fresh session -- QR login or resume alike -- is a
  // full one: there is no list yet that pushes could have kept current.
  setForceFullRefresh(true);
  void refreshChats();
}

/**
 * "none" and "error" are not the same thing: a missing token is the normal
 * first run and belongs at "idle", while a stored token that will not resume
 * is a failure the user has to be told about -- it used to fall through to the
 * same silent "idle", so an expired session looked exactly like a fresh box.
 * "busy" is none of those: another login already holds the gate, so this call
 * did nothing at all and must not touch login state -- overwriting it would
 * report the other attempt's progress as this one's failure. A stop before
 * authentication answers "busy" too, and the stored session is left for the
 * next start to judge; a stop after it answers "ok" from a session that keeps
 * its token and client but starts no push or refresh (see onLoggedIn).
 */
async function tryResume(): Promise<"ok" | "none" | "error" | "busy"> {
  // First statement, before any await: see beginLogin().
  if (!beginLogin("resume")) return "busy";
  const cancellation = resumeCancelGeneration;
  const cancelled = () =>
    logoutRequested || cancellation !== resumeCancelGeneration;
  try {
    const storage = await sessionStorage();
    let token: unknown;
    try {
      token = await storage.get(".auth");
    } catch (e) {
      if (cancelled()) return "none";
      // An unreadable store is not proof that the account logged out. Keep
      // credentials and drafts intact so a later retry can recover them.
      const error = errorText(e);
      console.error("[resume] auth storage:", error);
      await setLogin("error", {
        error,
        reason: "unknown",
        // Same provenance as every other boot-time resume failure, so a
        // panel can tell "the store broke" from "no session was stored".
        attempt: "resume",
        settled: false,
      });
      return "error";
    }
    if (typeof token !== "string" || !token) return "none";
    // Pass the refresh token too, so an expired access token is renewed in
    // place (MUST_REFRESH_V3_TOKEN) instead of forcing another scan.
    const refreshToken = await storage.get("refreshToken").catch(() =>
      undefined
    );
    const expire = await storage.get("expire").catch(() => undefined);
    // A stop under way authenticates nothing, unless a logout also asked:
    // that one still needs the token authenticated to revoke it. Checked
    // before the state write too, for a retry: its "error" stays as it was,
    // where a "starting" with no client would make the socket refuse a logout
    // until the exit. At boot the state is "starting" already.
    if (stopRequested && !cancelled()) return "busy";
    // LINE refused this account and nobody has asked since (restoreRestriction
    // brings an earlier run's refusal back at boot). Resuming is automatic
    // traffic, so it reports the refusal instead of sending a request, and
    // writes no "starting" on the way. The answer is the one a refused resume
    // gives below, so the panel and the retry chain already know it: no
    // retry, and the login button is the user's way back. A logout under way
    // still authenticates, to revoke the token it was asked to end.
    if (restriction && !cancelled()) {
      await setLogin("error", {
        error: RESTRICTED_TEXT,
        reason: "restricted",
        attempt: "resume",
        settled: false,
      });
      return "error";
    }
    let candidate: Client | null = null;
    try {
      // Once a token has been read, a concurrent logout must still take it
      // through authentication so logoutZ can revoke the server-side session.
      // Skipping straight to local deletion would leave a copied token valid.
      if (!cancelled()) await setLogin("starting", { attempt: "resume" });
      // Again for a stop that began during that write.
      if (stopRequested && !cancelled()) return "busy";
      const session = gatedInit(storage);
      const c = await loginWithAuthToken({
        accessToken: token,
        refreshToken: typeof refreshToken === "string"
          ? refreshToken
          : undefined,
        expire: typeof expire === "number" ? expire : undefined,
      }, session.init);
      sessionGates.set(c, session.gate);
      candidate = c;
      if (cancelled()) {
        // Authentication completed after the user chose logout. Revoke the
        // remote session while the candidate still owns its auth token; the
        // waiting logout will then finish the idempotent local cleanup.
        await logoutClaimed(true, false, candidate);
        return "none";
      }
      // A stop under way still goes through onLoggedIn: it keeps the token and
      // sets the client a later logout revokes, then starts no push or refresh.
      await onLoggedIn(c);
      if (cancelled()) return "none";
      return "ok";
    } catch (e) {
      const kind = classifyLoginError(e);
      // Kept before the first await, which a stop's forced exit can follow,
      // or the next start would send the same refused login. A resume a
      // logout cancelled is held too: the logout lifts it only once the token
      // is off disk, and one that leaves the token must not let the next
      // start resume into the refused account.
      if (kind === "restricted") holdRestriction(e);
      if (cancelled()) {
        if (candidate) await logoutClaimed(true, false, candidate);
        return "none";
      }
      // A stop under way: revoking or deleting the stored session would race
      // the exit, so the next start judges it instead.
      if (stopRequested) return "busy";
      // Only a confirmed dead token ends the stored session. Network and
      // unclassified setup failures preserve credentials and drafts.
      const terminal = kind === "token_expired";
      await logoutClaimed(terminal, terminal, candidate);
      const error = errorText(e);
      console.error("[resume] failed:", error);
      debugLog.capture("error", "login", "session resume failed", {
        reason: kind,
        terminal,
        ...errorSummary(e),
      });
      await setLogin("error", {
        error,
        reason: kind,
        attempt: "resume",
        settled: terminal,
      });
      return "error";
    }
  } finally {
    endLogin();
  }
}

// The block between the enil:resumeretry markers is sliced out verbatim by
// resume_test.ts, so it must stay self-contained.
// enil:resumeretry-begin
/**
 * Retries a resume that failed for a network reason, on the push watchdog's
 * backoff (1s doubling to 60s, jittered).
 *
 * The unit is ordered After=graphical-session.target, not
 * network-online.target, so a login at boot regularly loses a race with Wi-Fi
 * association. Without this the daemon parked at "error" until someone
 * happened to open the panel and press 再試一次 -- a working token and a
 * working network, and still no LINE, because of three seconds at boot.
 *
 * The status check at fire time is the interlock with startLogin() -- anything
 * other than a network error means someone else owns the session now (the user
 * pressed 登入, or an earlier retry already succeeded), and a second
 * loginWithAuthToken against the same storage file would race whoever that is.
 * Dropping the chain there is the whole of the coordination -- there is no
 * cancellation to get wrong.
 */
function scheduleResumeRetry(): void {
  resumeRetries++;
  const attempt = resumeRetries;
  setTimeout(() => {
    if (
      String(login.status) !== "error" || String(login.reason) !== "network"
    ) return;
    console.log(`[resume] retry attempt=${attempt}`);
    void tryResume().then((result) => {
      // Only a network failure is worth another round: "ok" and "none" are
      // done, an expired token will not heal by waiting, and "busy" means a
      // QR login took the gate -- that login owns the session now.
      if (result === "error" && String(login.reason) === "network") {
        scheduleResumeRetry();
      }
    });
  }, backoffDelay(attempt));
}
// enil:resumeretry-end

/**
 * Ends the session and drops back to "idle". Idempotent: it is also the way
 * out of a half-open session. A server that refuses the logout is not a
 * failure -- the local token is gone, which is what the user asked for -- but
 * a token the disk would not let go of is: the next start would resume it.
 */
async function logout(keepRestriction = false): Promise<Json> {
  return await trackLogout(logoutNow(keepRestriction));
}

/**
 * Counts `run` among the logouts a stop waits for (afterLogouts()). Also the
 * revoke a failed QR login runs on its uncommitted candidate: cut short by
 * the exit, that one leaves a device logged in on LINE's side whose token no
 * file holds. A cancelled resume's revoke needs none: the logout that
 * cancelled it is tracked and waits for it. Nor does a resume's own failure,
 * which revokes only a session LINE already called expired. A stop does not
 * wait for a login still running, so a QR commit that fails after the stop's
 * last afterLogouts() pass is cut by the exit; that window is a few disk
 * operations wide.
 */
function trackLogout<T>(run: Promise<T>): Promise<T> {
  logoutsBegun++;
  pendingLogouts.add(run);
  return run.finally(() => pendingLogouts.delete(run));
}

/** Every tracked logout not yet finished, joined ones included. */
const pendingLogouts = new Set<Promise<unknown>>();
/** How many trackLogout() runs (logouts, and failed QR logins' revokes)
 * have begun; see afterLogouts(). */
let logoutsBegun = 0;

/**
 * Settles once every logout running now has finished; never rejects. One
 * that starts meanwhile is not in it; afterLogouts() waits for those too.
 */
function logoutsSettled(): Promise<void> {
  return Promise.allSettled([...pendingLogouts]).then(() => {});
}

/**
 * Waits for every logout, then runs `after`, and again until a pass sees no
 * logout begin. The daemon's stop() runs it inside its exit cap with the
 * notices flush: a logout the exit cut short leaves the token it was asked to
 * end valid on LINE's side, or on disk, and the next start resumes the
 * session the user ended. A connection opened before the socket path went
 * away can still send one at any await, and a logout that begins and ends
 * while `after` runs schedules a write `after` did not wait for, hence the
 * count rather than whether one is running. A pass whose `after` fails still
 * gets the next one, so a logout is never cut short for it; then rejects with
 * the first failure.
 */
async function afterLogouts(after: () => Promise<void>): Promise<void> {
  let seen: number;
  let failure: { error: unknown } | null = null;
  do {
    seen = logoutsBegun;
    await logoutsSettled();
    try {
      await after();
    } catch (e) {
      failure ??= { error: e };
    }
  } while (logoutsBegun !== seen);
  if (failure) throw failure.error;
}

async function logoutNow(keepRestriction: boolean): Promise<Json> {
  debugLog.emit("info", "login", "logout requested");
  // A user logout supersedes an automatic resume, including the early window
  // where it is still reading the session store and login.status remains
  // unchanged.
  // Keep manual QR/PIN login non-cancellable because its UI has a distinct
  // in-progress contract.
  if (loginInFlight) {
    if (loginOperation === "logout") {
      if (!keepRestriction) logoutLiftsRestriction = true;
      const active = activeLogout;
      if (active) return await active;
      await loginSettled;
      return { ok: true };
    }
    if (loginOperation !== "resume") {
      return { ok: false, error: "登入中，請稍候" };
    }
    logoutRequested = true;
    resumeCancelGeneration++;
    await loginSettled;
  }
  // Another logout waiter may have claimed the gate in the same microtask
  // turn after the cancelled resume released it. Join that idempotent cleanup
  // instead of reporting a spurious login-in-progress error.
  if (loginInFlight && loginOperation === "logout") {
    if (!keepRestriction) logoutLiftsRestriction = true;
    const active = activeLogout;
    if (active) return await active;
    await loginSettled;
    return { ok: true };
  }
  // beginLogin() observes logoutRequested, so no manual or retry login can
  // claim the gap between the awaited resume and this cleanup operation.
  if (loginInFlight) return { ok: false, error: "登入中，請稍候" };
  loginInFlight = true;
  loginOperation = "logout";
  logoutLiftsRestriction = !keepRestriction;
  loginSettled = new Promise((resolve) => {
    resolveLoginSettled = resolve;
  });
  const operation: Promise<Json> = (async () => {
    try {
      const result = await logoutClaimed();
      // Only a user's logout lifts a halt; a failed login's cleanup also runs
      // logoutClaimed() and keeps it. After the teardown cleared the token:
      // lifted earlier, a halted client's pusher would get its connect step
      // back while logoutZ is still out. A token left on disk keeps the halt,
      // or the next start would resume it into the restricted account.
      if (result.ok === true && logoutLiftsRestriction) liftRestriction();
      return result;
    } finally {
      logoutRequested = false;
      activeLogout = null;
      endLogin();
    }
  })();
  activeLogout = operation;
  return await operation;
}

async function logoutClaimed(
  revokeCredentials = true,
  publishIdle = true,
  retiringClient: Client | null = client,
): Promise<Json> {
  const c = retiringClient;
  // Before anything awaits: from here this session's requests are the
  // revoke or nothing. Closed below, once the revoke is done or skipped.
  const gate = c ? sessionGates.get(c) : undefined;
  if (gate) gate.revokeOnly = true;
  // Nulling client first is what kills this session's "update:authtoken"
  // listener (see onLoggedIn) -- do it before anything that can trigger a
  // request. It also makes handle() refuse the rest of the commands.
  const retiredGeneration = sessionGeneration;
  bumpSessionGeneration();
  const clipboardRetired = retireClipboardStages(c, retiredGeneration).catch(
    (error) =>
      console.error(
        `[clipboard] retired stage cleanup failed: ${errorLine(error)}`,
      ),
  );
  const mediaRetired = retirePanelMediaLane();
  blockStateWrites();
  // Login keys the revoke below could not delete; see the result.
  let kept = 0;
  // Released however this ends: a throw that left state writes blocked kept
  // every later session from writing state.json until a restart.
  try {
    const stateInvalidated = invalidateStateWrites();
    cancelStateWrite();
    setClient(null);
    // Retire the old refresh round immediately. The login gate remains held
    // until cleanup and the idle state write finish.
    resetRefreshRound(sessionGeneration);
    abortListen();
    // A retry armed by the last failed refresh would otherwise fire into a
    // session that no longer exists.
    clearRefreshRetry();
    refreshDebouncer.clear();
    // Clear the link first: markPushAlive() below would otherwise write one more
    // state file for an "up" edge on a session that no longer exists.
    setLink(null);
    // Same rule as `link`: `refresh` must be absent while there is no session,
    // and the "idle" write below is what takes it out of the file.
    clearRefreshHealth();
    // Leave no backoff behind: the next login must be able to reconnect at once.
    markPushAlive();

    if (c) {
      // logoutZ invalidates the token server-side. Best effort: an expired token
      // cannot be logged out, and that is exactly the case where the local
      // cleanup below matters most.
      if (revokeCredentials) {
        // The live push conn first, so it does not sit open while logoutZ
        // waits on LINE; the gate already refuses its frames. linejs's close()
        // is async (it starts after `await 0`) and swallows its own errors.
        try {
          c.base.push?.conns?.[0]?.close();
        } catch (e) {
          console.error("[logout] push teardown:", errorLine(e));
        }
        try {
          await c.base.auth.logoutZ();
        } catch (e) {
          console.error("[logout] server logout failed:", errorLine(e));
        }
      }
      if (gate) gate.closed = true;
      // Aborting listen() only closes the consumer streams (and those renew
      // themselves anyway); the producer is Polling.initLegyPusher, a
      // `while (client.authToken)` loop that reconnects every 4s. Clearing the
      // token is what ends it -- the library's own NOT_AUTHORIZED_DEVICE path
      // does the same -- and closing the live conn drops the socket now instead
      // of at the next ping.
      try {
        c.base.authToken = undefined;
        c.base.push?.conns?.[0]?.close();
      } catch (e) {
        console.error("[logout] push teardown:", errorLine(e));
      }
    }

    // The client's own storage instance, when we have it: the retire below has
    // to reach the object linejs still writes through. Writes are serialised
    // per file (every SessionStore on STORAGE_PATH shares one chain), and a
    // staged QR store also queues its own, so the deletes land after a set()
    // the library already has in flight.
    // A file the guard cannot open (an unreadable state dir) counts every
    // login key as kept for the reply. It must not throw: the caches below
    // would keep the ended account's chats, profile and drafts.
    let noFile = false;
    const storage = c?.base?.storage ??
      await sessionStorage().catch(async (e) => {
        console.error(
          `[logout] could not open the session file: ${
            e instanceof Error ? e.name : "error"
          }`,
        );
        // An unwritable state dir with no session file: SessionStore cannot
        // create one, and no key is on disk to keep.
        noFile = await Deno.lstat(STORAGE_PATH).then(
          () => false,
          (err) => err instanceof Deno.errors.NotFound,
        );
        return null;
      });
    // e2ee*/qrCert are kept: they are inert without a token, and a re-login as
    // the same account reuses them instead of re-negotiating.
    if (revokeCredentials && !storage && !noFile) {
      kept = CREDENTIAL_KEYS.length;
    }
    if (revokeCredentials && storage) {
      // After logoutZ, which reads the refresh token itself; before the
      // deletes, so a refresh still in flight cannot write them back. Only on a
      // revoke: when the credentials are kept, a late rotated refresh token must
      // still land or the stored session dies at its next refresh.
      retireCredentials(storage);
      for (const key of CREDENTIAL_KEYS) {
        try {
          await storage.delete(key);
        } catch (e) {
          // The name only: a parse error's message quotes the file's text.
          kept++;
          console.error(
            `[logout] could not delete ${key}: ${
              e instanceof Error ? e.name : "error"
            }`,
          );
        }
      }
    }

    setMe({});
    setChats([]);
    bumpChatsRevision();
    setChatListHealth(null);
    // A hand-off pointing at a chat this process can no longer open would have
    // the panel jump to an empty conversation the moment it starts.
    clearWanted();
    forgetNames();
    resetAvatarSession();
    lastNotified.clear();
    // Box and message ids are LINE-global, so a re-login as another account
    // sharing a group would otherwise hit this account's cached summary.
    chatSummaryStore.summaryCache.clear();
    chatSummaryStore.lastRefreshSummaryEpoch = 0;
    chatSummaryVersions.clear();
    chatSummaryStore.chatSummaryMessageIds.clear();
    // Box and message ids are LINE-global like the rest of the caches above,
    // and the next session's first round is a full one regardless.
    dirtyMids.clear();
    // A send still in flight would otherwise claim the next account's own
    // message with the same content as its echo.
    sentRequests.forgetInFlight();
    setForceFullRefresh(true);
    clearSessionCaches();
    // A different account owns different packages, and the picker is the one
    // place that would show the previous one's.
    resetStickerCache();
    resetSticonCache();
    clearAlbumCache();
    for (const cleanup of logoutCleanupHooks) {
      try {
        cleanup();
      } catch { /* best-effort logout hook */ }
    }
    // The ring is this session's history; replaying it into the next account
    // would hand it messages, reactions and 已讀 that are not its own. `eventSeq`
    // deliberately does not reset -- a seq that went backwards inside one bootId
    // is the one thing the panel cannot make sense of.
    await clearEvents();
    if (revokeCredentials && publishIdle && draftStore.clearAll()) {
      await draftStore.save().catch(() => {});
    }
    await clipboardRetired;
    await mediaRetired;
    await stateInvalidated;
  } finally {
    releaseStateWrites();
  }
  // Only an explicit user logout publishes a completed idle attempt. Login
  // failures publish their own error state immediately after transient cleanup.
  if (publishIdle) {
    await setLogin("idle", { attempt: "logout", settled: true });
  }
  // The session is over in this process either way, but the token is still on
  // disk and the next start may resume it: the user has to hear that. The
  // panel and the web page keep this reply on the login screen with a retry,
  // which runs this logout again from idle. SAFETY.md names the way out.
  if (kept > 0) {
    return {
      ok: false,
      error: "已登出，但登入資料還留在磁碟上的 storage.json",
    };
  }
  return { ok: true };
}

// ------------------------------------------------------------ manual sync

// The block between the enil:sync markers is sliced out verbatim by
// daemon/sync_test.ts, so it must stay self-contained: the only module state it
// may read is what a stub prelude can provide (client, chats, link,
// refreshHealth, refreshing, refreshInFlight) plus
// reconnectPush/refreshChats.
// enil:sync-begin
/** The advice that goes with the last refresh failure, never the raw error. */
function refreshErrorHint(): string {
  // Same wording the panel already shows for a failed login with the same
  // classification -- one vocabulary for "your token died" / "the net died".
  if (restriction) return RESTRICTED_TEXT;
  const reason = refreshHealthValue()?.reason;
  if (reason === "token_expired") return TOKEN_EXPIRED_TEXT;
  if (reason === "network") return NET_DOWN_TEXT;
  if (reason === "restricted") return RESTRICTED_TEXT;
  return "LINE 沒有回應，稍後再試";
}

/**
 * The manual override for "this list looks stale": rebuild the push link and
 * refetch now, instead of waiting out the 60s watchdog tick or the 5-minute
 * poll. A suspend, a flaky network or plain doubt all land here.
 *
 * reconnectPush is deliberately not awaited. It sleeps PUSH_REINIT_GRACE_MS
 * (8s) by design, to let linejs' own pusher loop heal before we fight it for
 * conns[0], and a button that answers after 8s reads as broken. Nothing in the
 * refetch needs the new link either: getMessageBoxes is an ordinary request,
 * not a push event. So the reply lands in the time one fetch takes and the
 * link finishes repairing behind it.
 *
 * The reported link is read *before* the reconnect: reconnectPush sets it down
 * synchronously and holds it there for the grace window, so reading afterwards
 * would answer "down" to every sync ever made and say nothing about anything.
 * Read here it answers the question the field exists for -- was the link the
 * thing that was broken?
 *
 * A round already on the wire is waited out rather than joined. refreshChats()
 * answers the coalescing `true` immediately, which is right for the callers
 * that only want the list to end up fresh -- but this one has to report on a
 * round that ran *after* the press, or 已同步 would stamp a count read before
 * the press and a failure in that round could never surface at all. Waiting
 * costs the tail of the round in flight (bounded by guardedFetch) and the panel
 * says 同步中… throughout, which is the truth.
 */
async function syncNow(): Promise<Json> {
  // Same string as handle()'s gate: to the panel it is the same situation.
  const owner = client;
  const generation = sessionGeneration;
  if (!owner) return { ok: false, error: "尚未登入" };
  // No user data: a count of manual syncs is the whole point of the line.
  console.log("[sync] requested");
  // The one way out of a restriction halt besides a login: the user asked.
  liftRestriction();
  // A manual sync is a statement about the whole list, not about the chats
  // pushes happen to have touched -- it is the button the user presses when
  // they suspect the list is stale in a way pushes cannot see.
  setForceFullRefresh(true);
  const push = String(link?.push ?? "up");
  void reconnectPush("manual");
  // Never rejects today (runRefresh catches everything), but this must not be
  // the one await that can throw a sync away.
  if (refreshing && refreshInFlight) await refreshInFlight.catch(() => false);
  if (!sessionIsCurrent(owner, generation)) {
    return { ok: false, error: "登入狀態已變更，請再試一次" };
  }
  // Its own round. It may still coalesce -- but only onto a round that started
  // after the press, which is just as fresh.
  if (!await refreshChats(true)) {
    if (!sessionIsCurrent(owner, generation)) {
      return { ok: false, error: "登入狀態已變更，請再試一次" };
    }
    return { ok: false, error: `同步失敗：${refreshErrorHint()}` };
  }
  // A push that overtook that boxes snapshot can preserve its preview, but
  // unread counts still belong to the server. Reconcile through the newest
  // epoch known at this point exactly once, so continuous traffic cannot keep
  // the button pending forever.
  if (
    chatSummaryStore.lastRefreshSummaryEpoch <
      chatSummaryStore.chatSummaryEpoch
  ) {
    const requiredEpoch = chatSummaryStore.chatSummaryEpoch;
    let reconciled = true;
    while (chatSummaryStore.lastRefreshSummaryEpoch < requiredEpoch) {
      // A coalesced successor may have captured an older epoch just before
      // this press observed requiredEpoch. Keep joining/starting rounds until
      // one actually covers the fixed boundary captured above.
      if (!await refreshChats(true)) {
        reconciled = false;
        break;
      }
      if (!sessionIsCurrent(owner, generation)) break;
    }
    if (
      !reconciled ||
      chatSummaryStore.lastRefreshSummaryEpoch < requiredEpoch
    ) {
      if (!sessionIsCurrent(owner, generation)) {
        return { ok: false, error: "登入狀態已變更，請再試一次" };
      }
      return { ok: false, error: `同步失敗：${refreshErrorHint()}` };
    }
  }
  if (!sessionIsCurrent(owner, generation)) {
    return { ok: false, error: "登入狀態已變更，請再試一次" };
  }
  return {
    ok: true,
    data: { chats: chats.length, link: push, at: Date.now() },
  };
}
// enil:sync-end

export {
  afterLogouts,
  beginLogin,
  endLogin,
  logout,
  logoutClaimed,
  onLogoutCleanup,
  refuseLoginsForStop,
  removeQrImages,
  scheduleResumeRetry,
  startLogin,
  stopping,
  syncNow,
  tryResume,
};
