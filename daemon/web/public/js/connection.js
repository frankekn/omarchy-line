// WebSocket lifecycle, request correlation and reconnect backoff. The socket
// and clock are injectable.
import { makeStateDecoder } from "./state-wire.js";

/**
 * The page's event position, offered as a second subprotocol that the
 * server reads but never selects: the server then sends only the events
 * after it. A page that has seen no events asks for the tail (watermark only).
 * @param {{boot?: string, seq?: number, eventsSeen?: boolean}} model
 */
export function eventsProtocol(model) {
  const boot = String(model.boot || ""), seq = Number(model.seq);
  return model.eventsSeen && /^[A-Za-z0-9_-]{1,128}$/.test(boot) &&
      Number.isSafeInteger(seq) && seq >= 0
    ? `enil-events-v1.${boot}.${seq}`
    : "enil-events-v1.tail";
}

const WAKE_COOLDOWN_MS = 3000;
const STALE_SOCKET_MS = 105000;
const STALE_STATE_MS = 120000;
const FOCUS_HEARTBEAT_MS = 20000;

/**
 * @typedef {object} Socket
 * @property {number} readyState
 * @property {WebSocket["send"]} send
 * @property {WebSocket["close"]} close
 * @property {WebSocket["addEventListener"]} addEventListener
 * @typedef {{new(url: string, protocols?: string | string[]): Socket, OPEN: number}} SocketFactory
 * @param {object} options
 * @param {ReturnType<typeof import("./model.js").createModel>} options.model
 * @param {string} options.url
 * @param {SocketFactory} [options.WebSocketClass]
 * @param {(callback: () => void, delay: number) => number} [options.schedule]
 * @param {(timer: number) => void} [options.cancel]
 * @param {() => number} [options.now]
 * @param {(frame: object) => void} [options.onFrame]
 * @param {(status: string) => void} [options.onStatus]
 * @param {() => void} [options.onReady]
 * @param {(signal: AbortSignal) => Promise<boolean>} [options.onRejected]
 * @param {() => void} [options.onExpired]
 * @param {() => string} [options.offlineMessage]
 * @param {() => string} [options.errorMessage]
 * @param {EventTarget} [options.network] fires `online`: the window
 * @param {EventTarget & {visibilityState?: string}} [options.visibility]
 *   fires `visibilitychange`: the document
 */
export function createConnection(
  {
    model,
    url,
    WebSocketClass = globalThis.WebSocket,
    schedule = globalThis.setTimeout,
    cancel = globalThis.clearTimeout,
    now = Date.now,
    onFrame = () => {},
    onStatus = () => {},
    onReady = () => {},
    onRejected,
    onExpired = () => {},
    offlineMessage = () => "Disconnected",
    errorMessage = () => "Request failed",
    network = globalThis.window,
    visibility = globalThis.document,
  },
) {
  // Returning to the tab or regaining network skips backoff (throttled so a
  // burst of events opens only one socket) and replaces zombie half-open
  // sockets left behind after mobile/laptop sleep.
  let lastWakeAt = -Infinity;
  let lastFrameAt = 0;
  let lastSentFocus = null;
  let focusTimer = null;
  const focusSupported = typeof url === "string" && url.startsWith("wss:");
  const connectedWaiters = new Set();
  function clearFocusTimer() {
    if (focusTimer != null) {
      cancel(focusTimer);
      focusTimer = null;
    }
  }
  function scheduleFocusHeartbeat() {
    clearFocusTimer();
    if (!focusSupported || !model.connected) return;
    if (!model.chatOpen || visibility?.visibilityState === "hidden") return;
    if (!model.active) return;
    focusTimer = schedule(() => {
      focusTimer = null;
      reportFocus(true);
    }, FOCUS_HEARTBEAT_MS);
  }
  function reportFocus(force = false) {
    if (!focusSupported) return;
    if (!model.connected || model.socket?.readyState !== WebSocketClass.OPEN) {
      clearFocusTimer();
      return;
    }
    const chat = model.chatOpen && visibility?.visibilityState !== "hidden"
      ? String(model.active || "")
      : "";
    const endpoint = typeof model.pushEndpoint === "string"
      ? model.pushEndpoint
      : "";
    const sig = `${chat}\0${endpoint}`;
    if (force || sig !== lastSentFocus) {
      lastSentFocus = sig;
      try {
        model.socket.send(
          JSON.stringify(
            endpoint
              ? { web: "focus", chat, endpoint }
              : { web: "focus", chat },
          ),
        );
      } catch {
        lastSentFocus = null;
      }
    }
    if (chat) scheduleFocusHeartbeat();
    else clearFocusTimer();
  }
  function clearFocusNow() {
    clearFocusTimer();
    if (!focusSupported) return;
    if (!model.connected || model.socket?.readyState !== WebSocketClass.OPEN) {
      return;
    }
    const endpoint = typeof model.pushEndpoint === "string"
      ? model.pushEndpoint
      : "";
    const sig = `\0${endpoint}`;
    if (sig === lastSentFocus) return;
    lastSentFocus = sig;
    try {
      model.socket.send(
        JSON.stringify(
          endpoint
            ? { web: "focus", chat: "", endpoint }
            : { web: "focus", chat: "" },
        ),
      );
    } catch {
      lastSentFocus = null;
    }
  }
  function onVisibilityChange() {
    reportFocus();
    wake();
  }
  function resolveConnectedWaiters(connected) {
    for (const finish of [...connectedWaiters]) finish(connected);
  }
  function isStaleSocket(currentNow) {
    if (lastFrameAt > 0 && currentNow - lastFrameAt > STALE_SOCKET_MS) {
      return true;
    }
    const updatedAt = Number(model.state?.updatedAt);
    return Number.isFinite(updatedAt) && updatedAt > 0 &&
      currentNow - updatedAt > STALE_STATE_MS;
  }
  function wake() {
    if (!model.signedIn) return;
    if (visibility && visibility.visibilityState === "hidden") return;
    const currentNow = now();
    if (model.connected) {
      if (!isStaleSocket(currentNow)) return;
      const dead = model.socket;
      model.socket = null;
      model.connected = false;
      rejectPending(true);
      try {
        dead?.close();
      } catch { /* already closed */ }
      lastWakeAt = currentNow;
      connect(true);
      return;
    }
    // Only a pending retry is skipped: a socket that is still connecting is
    // left alone, so two events in a row open one socket.
    if (model.socket && model.socket.readyState < 2) return;
    if (model.retryTimer == null) return;
    if (currentNow - lastWakeAt < WAKE_COOLDOWN_MS) return;
    lastWakeAt = currentNow;
    connect();
  }
  function onPageShow(event) {
    reportFocus();
    if (event?.persisted) wake();
  }
  /**
   * Wait briefly for an open socket before giving up on a user action (such as
   * returning from a mobile photo picker while the tab was backgrounded).
   */
  function waitConnected(timeoutMs = 10000) {
    if (model.connected && model.socket?.readyState === WebSocketClass.OPEN) {
      return Promise.resolve(true);
    }
    if (!model.signedIn) return Promise.resolve(false);
    wake();
    return new Promise((resolve) => {
      let timer = null;
      const finish = (connected) => {
        if (!connectedWaiters.delete(finish)) return;
        if (timer != null) cancel(timer);
        resolve(connected);
      };
      connectedWaiters.add(finish);
      timer = schedule(() => finish(false), timeoutMs);
    });
  }
  function command(cmd, args = {}) {
    return new Promise((resolve, reject) => {
      if (
        !model.connected || model.socket?.readyState !== WebSocketClass.OPEN
      ) {
        reject(Object.assign(new Error(offlineMessage()), { unsent: true }));
        return;
      }
      const id = ++model.requestNumber;
      // onReady reloads the active chat's first page after a reconnect.
      const reloadOnResync = cmd === "history" && !("before" in args) &&
        String(args.chat || "") === model.active;
      model.requests.set(id, { resolve, reject, reloadOnResync });
      try {
        model.socket.send(JSON.stringify({ id, cmd, ...args }));
      } catch {
        model.requests.delete(id);
        reject(Object.assign(new Error(offlineMessage()), { unsent: true }));
      }
    });
  }
  function rejectPending(resync = false) {
    for (const request of model.requests.values()) {
      request.reject(
        Object.assign(new Error(offlineMessage()), {
          ambiguous: true,
          ...(resync && request.reloadOnResync ? { resync: true } : {}),
        }),
      );
    }
    model.requests.clear();
  }
  function connect(quiet = false) {
    if (!model.signedIn) return;
    cancel(model.retryTimer);
    model.retryTimer = null;
    if (!quiet) onStatus(model.everConnected ? "reconnecting" : "connecting");
    const socket = new WebSocketClass(url, [
      "enil-state-delta-v1",
      eventsProtocol(model),
    ]);
    const decodeState = makeStateDecoder();
    let gotFrame = false, resyncing = quiet;
    model.socket = socket;
    const reconnect = model.everConnected;
    let beforeFirstFrame = true;
    socket.addEventListener("message", (event) => {
      if (model.socket !== socket) return;
      let frame;
      try {
        frame = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object") return;
      lastFrameAt = now();
      if (frame.web === "version") {
        const version = typeof frame.version === "string" ? frame.version : "";
        if (version) {
          if (!model.assetsVersion) {
            model.assetsVersion = version;
          } else if (model.assetsVersion !== version) {
            let reloaded = "";
            try {
              reloaded = sessionStorage.getItem("enil.reloadedVersion") || "";
            } catch { /* ignore storage errors */ }
            if (reloaded !== version) {
              try {
                sessionStorage.setItem("enil.reloadedVersion", version);
              } catch { /* ignore storage errors */ }
              globalThis.location?.reload?.();
            }
          }
        }
        return;
      }
      const decoded = decodeState(frame);
      if (decoded.resync) {
        // One immediate, quiet reconnect recovers the missing snapshot. If
        // that connection also desynchronizes, use ordinary backoff.
        if (resyncing) {
          socket.close();
          return;
        }
        // Keep the visible status while the new socket connects. Commands
        // still check its readyState; a failed reconnect goes offline normally.
        model.socket = null;
        rejectPending(true);
        socket.close();
        connect(true);
        return;
      }
      if (!decoded.frame) return;
      frame = decoded.frame;
      const firstFrame = !gotFrame;
      gotFrame = true;
      if (frame.web === "state") resyncing = false;
      if (firstFrame) {
        cancelSessionCheck();
        model.connected = true;
        model.everConnected = true;
        model.retryDelay = 1000;
        lastWakeAt = -Infinity;
        lastSentFocus = null;
        onStatus("connected");
        reportFocus();
        resolveConnectedWaiters(true);
      }
      if (typeof frame.id === "number" && model.requests.has(frame.id)) {
        const request = model.requests.get(frame.id);
        model.requests.delete(frame.id);
        if (frame.ok) request.resolve(frame.data);
        else {request.reject(
            Object.assign(new Error(String(frame.error || errorMessage())), {
              refused: true,
            }),
          );}
      } else onFrame(frame);
      if (firstFrame && reconnect) onReady();
      beforeFirstFrame = false;
    });
    socket.addEventListener("close", () => {
      if (model.socket !== socket) return;
      clearFocusTimer();
      model.connected = false;
      rejectPending();
      onStatus("reconnecting");
      if (model.signedIn) {
        if (beforeFirstFrame) checkRejectedSession();
        model.retryTimer = schedule(connect, model.retryDelay);
        model.retryDelay = Math.min(model.retryDelay * 2, 15000);
      }
    });
  }
  function listen(on) {
    if (on) {
      network?.addEventListener("online", wake);
      network?.addEventListener("pageshow", onPageShow);
      network?.addEventListener("pagehide", clearFocusNow);
      visibility?.addEventListener("visibilitychange", onVisibilityChange);
      visibility?.addEventListener("freeze", clearFocusNow);
    } else {
      network?.removeEventListener("online", wake);
      network?.removeEventListener("pageshow", onPageShow);
      network?.removeEventListener("pagehide", clearFocusNow);
      visibility?.removeEventListener("visibilitychange", onVisibilityChange);
      visibility?.removeEventListener("freeze", clearFocusNow);
    }
  }
  function stop() {
    model.signedIn = false;
    listen(false);
    clearFocusTimer();
    cancelSessionCheck();
    cancel(model.retryTimer);
    model.retryTimer = null;
    resolveConnectedWaiters(false);
    model.socket?.close();
  }
  function start() {
    cancelSessionCheck();
    model.signedIn = true;
    lastWakeAt = -Infinity;
    lastFrameAt = 0;
    listen(true);
    connect();
  }
  let sessionCheck;
  function cancelSessionCheck() {
    if (!sessionCheck) return;
    clearTimeout(sessionCheck.timer);
    sessionCheck.controller.abort();
    sessionCheck = null;
  }
  function checkRejectedSession() {
    if (!onRejected || sessionCheck) return;
    const controller = new AbortController();
    const check = { controller, timer: 0 };
    sessionCheck = check;
    check.timer = setTimeout(() => {
      if (sessionCheck === check) sessionCheck = null;
      controller.abort();
    }, 10000);
    Promise.resolve().then(() => onRejected(controller.signal)).then(
      (expired) => {
        if (sessionCheck !== check) return;
        sessionCheck = null;
        if (expired && model.signedIn && !model.connected) {
          stop();
          onExpired();
        }
      },
    ).catch(() => {}).finally(() => {
      clearTimeout(check.timer);
      if (sessionCheck === check) sessionCheck = null;
    });
  }
  return { command, start, stop, waitConnected, reportFocus };
}
