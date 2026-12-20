/**
 * Push-link health and repair: the staleness watchdog and its exponential
 * backoff (enil:watchdog block), the base-client log listener that reads the
 * push layer's only window (enil:pushlog block), the transport-failure
 * rejection guard (enil:unhandled block), and the logind suspend monitor.
 * The listen() abort handle lives in session.ts, next to the client it belongs to.
 *
 * Dependency direction: imports state (login, link via setLink, writeState),
 * session (client, the listen abort handle), restriction (the halt), refresh
 * (refreshChats, setForceFullRefresh) and text (classifyLoginError). login.ts
 * calls markPushAlive/reconnectPush/backoffDelay here; this module never
 * imports login.
 */
import { link, login, setLink, writeState } from "./state.ts";
import { refreshChats, setForceFullRefresh } from "./refresh.ts";
import {
  abortListen,
  automaticWorkSignal,
  client,
  listenAbort,
  listenForPush,
  sessionGeneration,
  setListenAbort,
  waitForAutomaticWork,
} from "./session.ts";
import { haltForRestriction, restriction } from "./restriction.ts";
import { classifyLoginError, errorLine } from "./text.ts";
import {
  debugLog,
  errorSummary,
  PUSH_REINIT_GRACE_MS,
  PUSH_STALE_MS,
  RECONNECT_BASE_MS,
  RECONNECT_CAP_MS,
  RESUME_DELAY_MS,
} from "./env.ts";
import { TextLineStream } from "@std/streams/text-line-stream";
import type { Json } from "./types.ts";

/** Last moment any push traffic was seen; the watchdog below reads it. */

/** Last moment any push traffic was seen; the watchdog below reads it. */
let lastPushAt = Date.now();
/** When reconnectPush last began a rebuild; its first ping is still to come. */
let lastReconnectAt = 0;
let reconnectAttempts = 0;
let nextReconnectAt = 0;
let sleepMonitor: Deno.ChildProcess | null = null;
let sleepResumeListener: (() => void) | null = null;

/** Register a hook invoked alongside reconnectPush when logind reports wake from sleep. */
function onSleepResume(listener: (() => void) | null): void {
  sleepResumeListener = listener;
}

const PORTABLE_CHASSIS_TYPES = new Set([8, 9, 10, 11, 14, 30, 31, 32]);

/** True when ENIL_WEB_ADDR binds a non-loopback address rather than localhost/127.x/::1. */
function isNonLoopbackWebAddr(raw: string | undefined): boolean {
  const trimmed = (raw ?? "").trim().toLowerCase();
  if (!trimmed) return false;
  if (/^:\d+$/.test(trimmed)) return true;
  let host: string;
  try {
    const authority = !trimmed.startsWith("[") &&
        trimmed.indexOf(":") !== trimmed.lastIndexOf(":")
      ? `[${trimmed}]`
      : trimmed;
    host = new URL(`http://${authority}/`).hostname;
  } catch {
    const colon = trimmed.indexOf(":");
    host = colon >= 0 ? trimmed.slice(0, colon) : trimmed;
  }
  const bare = host.startsWith("[") && host.endsWith("]")
    ? host.slice(1, -1)
    : host;
  return bare !== "localhost" &&
    bare !== "::1" &&
    !/^127\./.test(bare) &&
    !/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(bare);
}

/** Probe Linux system bus, battery, DMI chassis type, and Wayland session sockets (read-only). */
function detectSleepMonitorEnv(): {
  os: string;
  hasSystemBus: boolean;
  hasBattery: boolean;
  isPortableChassis: boolean;
  hasWaylandSocket: boolean;
} {
  let hasSystemBus = false;
  try {
    Deno.statSync("/run/dbus/system_bus_socket");
    hasSystemBus = true;
  } catch { /* absent or inaccessible */ }

  let hasBattery = false;
  try {
    for (const entry of Deno.readDirSync("/sys/class/power_supply")) {
      try {
        const kind = Deno.readTextFileSync(
          `/sys/class/power_supply/${entry.name}/type`,
        ).trim();
        if (kind === "Battery") {
          hasBattery = true;
          break;
        }
      } catch { /* ignore unreadable supply */ }
    }
  } catch { /* no power_supply class */ }

  let isPortableChassis = false;
  try {
    const chassis = Number(
      Deno.readTextFileSync("/sys/class/dmi/id/chassis_type").trim(),
    );
    isPortableChassis = PORTABLE_CHASSIS_TYPES.has(chassis);
  } catch { /* no DMI chassis type */ }

  let hasWaylandSocket = false;
  try {
    const status = Deno.readTextFileSync("/proc/self/status");
    const m = /^Uid:\s+(\d+)/m.exec(status);
    if (m) {
      for (const entry of Deno.readDirSync(`/run/user/${m[1]}`)) {
        if (/^wayland-\d+$/.test(entry.name)) {
          hasWaylandSocket = true;
          break;
        }
      }
    }
  } catch { /* no user runtime dir */ }

  return {
    os: Deno.build.os,
    hasSystemBus,
    hasBattery,
    isPortableChassis,
    hasWaylandSocket,
  };
}

/** Decide whether this daemon process should spawn dbus-monitor for PrepareForSleep. */
function shouldRunSleepMonitor(opts: {
  os?: string;
  isDefaultProfile: boolean;
  hasSystemBus: boolean;
  webAddr?: string;
  hasBattery: boolean;
  isPortableChassis: boolean;
  hasWaylandSocket: boolean;
}): boolean {
  if ((opts.os ?? Deno.build.os) !== "linux") return false;
  if (!opts.isDefaultProfile) return false;
  if (!opts.hasSystemBus) return false;
  const headlessWebHost = isNonLoopbackWebAddr(opts.webAddr) &&
    !opts.hasBattery && !opts.isPortableChassis && !opts.hasWaylandSocket;
  return !headlessWebHost;
}

// The block between the enil:watchdog markers is sliced out verbatim by the
// unit test harness and evaluated against stubs, so it must not reach for
// anything but the module state declared above.
// enil:watchdog-begin
// A retired grace wait may finish after another account started its own.
let reconnecting: AbortSignal | null = null;

/**
 * Exponential backoff, 1s doubling to a 60s ceiling, plus up to 25% jitter so
 * a daemon restarted by systemd does not retry in lockstep with this one.
 */
function backoffDelay(attempt: number): number {
  const base = Math.min(
    RECONNECT_BASE_MS * 2 ** Math.max(0, attempt - 1),
    RECONNECT_CAP_MS,
  );
  return base + Math.random() * base * 0.25;
}

/**
 * Moves the reported push link across an edge, and only across an edge: a live
 * session logs a [LEGY/PUSH] ping every 30s, so writing state on every call
 * would rewrite state.json faster than the heartbeat does. A no-op while
 * `link` is null (no session) -- the field must stay absent then.
 */
function setLinkState(next: "up" | "down"): void {
  if (!link || link.push === next) return;
  setLink({ push: next, since: Date.now() });
  void writeState();
}

/** Traffic is the only proof a reconnect worked, so it is what clears the backoff. */
function markPushAlive(): void {
  // A ping on the connection the halt left idle is not a repaired link, and
  // writing "up" here would erase the reason the panel is showing.
  if (restriction) return;
  lastPushAt = Date.now();
  reconnectAttempts = 0;
  nextReconnectAt = 0;
  setLinkState("up");
}

function pushIsStale(now: number = Date.now()): boolean {
  return now - lastPushAt > PUSH_STALE_MS;
}

/**
 * Rebuilds the push connection. Closing conns[0] is the load-bearing part: it
 * aborts the request stream, which is the only thing that can end the read()
 * hanging on a half-open socket.
 *
 * Concurrent calls share one rebuild. If a restriction removed the reader,
 * a manual lift can reattach it while the producer is still recovering.
 */
async function reconnectPush(
  reason: "stale" | "resume" | "error" | "manual" | "outage",
): Promise<void> {
  const c = client;
  if (!c || login.status !== "ok") return; // no session to repair
  if (restriction) return; // halted: only syncNow or a login may reconnect
  const signal = automaticWorkSignal(c, sessionGeneration);
  if (signal.aborted) return;
  const subscribe = () => {
    abortListen();
    const abort = setListenAbort(new AbortController());
    listenForPush(c, abort.signal);
  };
  // Only coalesce reconnects within the same automatic work lifetime.
  if (reconnecting === signal) {
    if (c.base.poll.islisten && !listenAbort) subscribe();
    return;
  }
  // A reconnect that is about to happen is already a broken link, whatever the
  // reason -- the resume path gets here before the watchdog ever sees a gap.
  setLinkState("down");
  reconnecting = signal;
  lastReconnectAt = Date.now();
  // The counter and the gate are the *watchdog's* pacing: they exist so an
  // automatic retry that keeps failing backs off instead of hammering LINE.
  // A manual sync is a person deciding to try right now, so it must not spend
  // that budget -- pressing 同步 three times used to walk the automatic retry
  // window out toward 60s, which is the exact opposite of what pressing it was
  // for. It still reconnects; it just leaves the safety net where it was.
  if (reason !== "manual") {
    reconnectAttempts++;
    nextReconnectAt = Date.now() + backoffDelay(reconnectAttempts);
  }
  // No attempt number for a manual one: it did not take one, and printing the
  // counter untouched reads as "attempt 3 failed" in the journal.
  console.log(
    `[push] reconnect reason=${reason}` +
      (reason === "manual" ? "" : ` attempt=${reconnectAttempts}`),
  );
  try {
    void c.base.push.conns[0]?.close();
    // Keep the same reader across retries. It may still be decrypting an
    // earlier event, which must finish before the next event is delivered.
    if (c.base.poll.islisten && !listenAbort) subscribe();
    if (!await waitForAutomaticWork(signal, PUSH_REINIT_GRACE_MS)) return;
    if (
      signal.aborted || client !== c || restriction || login.status !== "ok"
    ) return;
    if (!c.base.poll.islisten || !listenAbort) subscribe();
    // The link just came back from the dead -- anything could have happened on
    // the server while it was down, so the first round answers for the whole
    // list instead of only the chats pushes happened to name.
    setForceFullRefresh(true);
    void refreshChats();
  } catch (e) {
    console.error("[push] reconnect failed:", errorLine(e));
  } finally {
    if (reconnecting === signal) reconnecting = null;
  }
}

function watchdogTick(): void {
  if (!client || login.status !== "ok" || restriction) return;
  if (!pushIsStale()) return;
  // Before the backoff gate: staleness is what the panel has to show, and a
  // long backoff must not leave it claiming the link is fine for a minute.
  setLinkState("down");
  if (Date.now() < nextReconnectAt) return; // still inside the backoff window
  void reconnectPush("stale");
}

/** Longer than one 30s push ping: a quiet link this long missed one. */
const PUSH_QUIET_MS = 45_000;

/**
 * A chat-list round just succeeded after network failures, so the network is
 * back now. If push has been quiet through the outage its socket is most
 * likely dead; rebuild it at once instead of waiting out the 3-minute
 * staleness check, the minute-long watchdog tick and the backoff gate.
 */
function reconnectAfterOutage(lastFailureAt: number): void {
  if (!client || login.status !== "ok" || restriction) return;
  if (Date.now() - lastPushAt <= PUSH_QUIET_MS) return; // push stayed alive
  // The round that ended the outage may be the one a reconnect itself just
  // started: a link rebuilt after the last failed round is young, not dead.
  // One rebuilt before it was made while the network was down; redo it.
  if (
    (reconnecting && !reconnecting.aborted) || lastReconnectAt > lastFailureAt
  ) return;
  void reconnectPush("outage");
}
// enil:watchdog-end

// The block between the enil:pushlog markers is sliced out verbatim by
// pushlog_test.ts on top of the watchdog block, so it may only reach for what
// that block declares.
// enil:pushlog-begin
/**
 * One `log` event off the base client. It is the only window onto the push
 * layer we have: linejs owns the `for await` behind listen(), so nothing here
 * ever sees the op stream itself end.
 *
 * Opening a connection and writing the initial frames also log `[LEGY/PUSH]`.
 * Normally only readByte proves liveness. ConnManager reports a retrying
 * sign-on failure for any non-restricted, non-permanent Talk sync refusal and
 * backs off `maintenanceRetryMs` until a successful reply emits Talk sync
 * resumed. Pings during maintenance keep the transport clock current without
 * claiming that sync has recovered.
 *
 * `LegyPusherError` is one type for three different failures, and `loopAlive`
 * is what tells them apart (vendor/linejs base/polling/mod.ts:163-204 and
 * client/client.ts:144):
 *
 *   - a decrypt or a listener throwing on one event. The pusher loop is
 *     untouched and the next event still arrives, so rebuilding the connection
 *     over one message that would not decrypt is the worse bug -- and a sender
 *     whose messages keep failing would ask for it over and over.
 *   - `InitAndRead` failing inside initLegyPusher. That loop sleeps 4s and
 *     reconnects itself. The watchdog leaves that retry to the producer.
 *   - initializeConn failing, which rethrows out of initLegyPusher. That one is
 *     terminal: #startLegyPusher errors both shared streams, so every listen
 *     loop over them ends and nothing is ever delivered again -- upstream
 *     v3.4.1 documents the host as the one who must call listen() a second
 *     time. Before it, a laptop that lost Wi-Fi at the wrong moment stayed
 *     silently deaf until the 3-minute staleness check happened to notice.
 *
 * Only the terminal one leaves `poll.islisten` false: initLegyPusher clears it
 * in a `finally`, which has already run by the time that rejection is reported,
 * while the other two are reported with the loop still running and it still
 * true.
 *
 * The repair is the watchdog's rather than a second loop of our own: zeroing
 * the traffic clock and ticking goes through the same backoff gate, so the two
 * logs one terminal failure produces -- the pusher's own, and the one client.ts
 * writes when the errored stream rejects its `for await` -- cost one reconnect
 * between them instead of one each. That rejection is caught inside linejs, so
 * it never reaches onUnhandledRejection either.
 */
function onPushLog(
  type: string,
  data: Json | undefined,
  loopAlive: boolean,
): void {
  // The keepalive noop (every third ping) and the square fetchMyEvents run
  // unawaited inside the pusher (vendor base/push/connManager.ts). A failure
  // there used to be an unhandled rejection that restarted the daemon; linejs
  // now logs it under the same "[LEGY/PUSH] " prefix as its traffic. Neither
  // one means the pusher loop is gone: it is journalled and checked for a
  // restriction, never reconnected. A talk path that stays broken (a dead
  // token, a moved endpoint) is the refresh round's to report: it runs at
  // least every POLL_MS, classifies the same errors, and puts the reason in
  // front of the user (refreshErrorHint). A restart would not have fixed
  // either one -- resume fails the same way.
  const talkFailure = type === "[LEGY/PUSH] sign-on failed" ||
    type === "[LEGY/PUSH] noop failed" ||
    type === "[LEGY/PUSH] fetchMyEvents failed";
  if (type === "[LEGY/PUSH] readByte" && client?.base.push.maintenanceRetryMs) {
    if (!restriction) lastPushAt = Date.now();
    return;
  }
  if (
    type === "[LEGY/PUSH] readByte" || type === "[LEGY/PUSH] Talk sync resumed"
  ) {
    markPushAlive();
    return;
  }
  const pusherError = type.startsWith("LegyPusherError");
  if (!pusherError && !talkFailure) return;
  // Type and message only -- log data carries raw frames (order 8).
  const err = data?.error as Error | undefined;
  console.error(`[push] ${type}:`, err ? errorLine(err) : "?");
  // A refused account is the one push failure a reconnect must not answer.
  if (classifyLoginError(err) === "restricted") {
    haltForRestriction(err);
    return;
  }
  if (
    classifyLoginError(err) === "token_expired" && data?.retrying !== true
  ) {
    if (!restriction) setLinkState("down");
    return;
  }
  // The maintenance reply itself counted as incoming bytes. The producer
  // closes that connection and owns the delayed retry. A late failure must
  // preserve the restriction code and pause timestamp already shown to users.
  if (
    type === "[LEGY/PUSH] sign-on failed" && data?.retrying === true &&
    !restriction
  ) {
    setLinkState("down");
  }
  if (!pusherError || loopAlive) return;
  lastPushAt = 0;
  watchdogTick();
}
// enil:pushlog-end

// The block between the enil:unhandled markers is sliced out verbatim by
// unhandled_test.ts on top of the watchdog and loginerror blocks, so it may
// only reach for what those declare.
// enil:unhandled-begin
/**
 * linejs' push loop fires a fetch nobody awaits (3.3.2 base/push/conn.ts:122
 * calling base/core/mod.ts:251), so a reset socket surfaces as an unhandled
 * rejection and Deno kills the process: the daemon exited and systemd
 * restarted it 5s later, flickering the panel through idle/QR while a perfectly
 * good session was still stored. Swallowing that one keeps the session; the
 * repair stays with the watchdog rather than a second reconnect loop of our
 * own.
 *
 * Returns whether the rejection was handled, i.e. whether the caller may
 * cancel it. Only a transport failure is one -- our own bug may
 * have left module state half-written, and a daemon that keeps serving a stale
 * state.json after one is harder to diagnose than one that dies and comes back
 * -- so it is logged and then left to Deno's fatal exit and the systemd
 * restart.
 *
 * Only the error's class and redacted message are logged (errorLine) -- the
 * linejs text is a transport diagnostic, never message content.
 */
function onUnhandledRejection(reason: unknown): boolean {
  console.error(`[unhandled] ${errorLine(reason)}`);
  const kind = classifyLoginError(reason);
  // linejs' unawaited push fetch is where a refusal of the account surfaces
  // when the push side is the one LINE turned away; it is handled, but by
  // standing down rather than by reconnecting.
  if (kind === "restricted") {
    haltForRestriction(reason);
    return true;
  }
  // Anything but a transport failure says nothing about the push link, and
  // tearing a working connection down over it would be the worse bug.
  if (kind !== "network") return false;
  // Report it as the gap it is and let the existing path take over: going
  // through watchdogTick keeps the backoff gate, so a burst of resets still
  // costs one reconnect instead of one each.
  lastPushAt = 0;
  watchdogTick();
  return true;
}
// enil:unhandled-end

/**
 * Installed before anything can reject, i.e. first thing in main(). Only the
 * rejections onUnhandledRejection claims -- transport failures it has already
 * handed to the watchdog -- are cancelled; every other one falls through to
 * Deno's exit 1 and the systemd restart on purpose, because an unknown bug must
 * not leave the daemon serving stale state. An uncaught synchronous throw is
 * not intercepted at all, for the same reason.
 */
function installRejectionGuard(): void {
  globalThis.addEventListener("unhandledrejection", (e) => {
    // preventDefault is what stops Deno exiting 1 on the spot, so it is spent
    // only on the failures we know how to repair.
    if (onUnhandledRejection(e.reason)) e.preventDefault();
  });
}

/**
 * A user unit cannot hook suspend.target, so the resume is taken from logind's
 * PrepareForSleep signal -- the same source omarchy-system-sleep-monitor uses.
 */
function startSleepMonitor(): void {
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command("dbus-monitor", {
      args: [
        "--system",
        "type='signal',sender='org.freedesktop.login1'," +
        "interface='org.freedesktop.login1.Manager',member='PrepareForSleep'",
      ],
      stdout: "piped",
      stderr: "null",
    }).spawn();
  } catch (e) {
    const err = errorLine(e);
    console.error("[push] no dbus-monitor, watchdog only:", err);
    debugLog.capture(
      "warn",
      "push",
      "dbus-monitor unavailable",
      errorSummary(e),
    );
    return;
  }
  sleepMonitor = child;
  (async () => {
    const lines = child.stdout
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new TextLineStream());
    for await (const line of lines) {
      // dbus-monitor still prints its own NameAcquired handshake ahead of the
      // filtered signals; matching on the substring is safe only because no
      // line but the PrepareForSleep payload ever contains "boolean".
      if (line.includes("boolean true")) {
        console.log("[push] suspending");
        debugLog.capture("info", "push", "system suspending");
      } else if (line.includes("boolean false")) {
        console.log("[push] resumed");
        debugLog.capture("info", "push", "system resumed");
        // The profile fan-out belongs to the process. Only this profile's
        // delayed reconnect belongs to the session that saw the wake.
        const signal = client && !restriction
          ? automaticWorkSignal(client, sessionGeneration)
          : null;
        setTimeout(() => {
          if (signal && !signal.aborted) void reconnectPush("resume");
          sleepResumeListener?.();
        }, RESUME_DELAY_MS);
      }
    }
    console.error("[push] dbus-monitor exited, watchdog only");
    debugLog.capture("warn", "push", "dbus-monitor exited");
    sleepMonitor = null;
    respawnSleepMonitor();
  })().catch((e) => {
    const err = errorLine(e);
    console.error("[push] dbus-monitor:", err);
    debugLog.capture("error", "push", "dbus-monitor error", errorSummary(e));
    sleepMonitor = null;
    respawnSleepMonitor();
  });
}

/**
 * A monitor that was running and died is a host event (dbus restart), not a
 * negotiation problem, so retry on a delay -- the staleness watchdog covers
 * push health across the gap either way. A spawn failure gets no retry: a
 * missing binary does not come back, and logging it once is enough.
 */
function respawnSleepMonitor(): void {
  setTimeout(() => {
    if (!sleepMonitor) startSleepMonitor();
  }, 30_000);
}

export {
  backoffDelay,
  detectSleepMonitorEnv,
  installRejectionGuard,
  isNonLoopbackWebAddr,
  markPushAlive,
  onPushLog,
  onSleepResume,
  reconnectAfterOutage,
  reconnectPush,
  shouldRunSleepMonitor,
  sleepMonitor,
  startSleepMonitor,
  watchdogTick,
};
