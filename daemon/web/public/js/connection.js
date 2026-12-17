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

/** Durable SQLite event-stream cursor, surviving daemon restarts when known. */
export function streamProtocol(model) {
  const streamId = String(model.streamId || ""), seq = Number(model.seq);
  return model.eventsSeen && /^[A-Za-z0-9_-]{1,128}$/.test(streamId) &&
      Number.isSafeInteger(seq) && seq >= 0
    ? `enil-events-v2.${streamId}.${seq}`
    : "";
}

const WAKE_COOLDOWN_MS = 3000;
const NETWORK_WAKE_COOLDOWN_MS = 1000;
const STALE_SOCKET_MS = 105000;
const STALE_STATE_MS = 120000;
const CONNECT_TIMEOUT_MS = 4000;
const MAX_CONNECT_TIMEOUT_MS = 12000;
const STALE_CONNECT_MS = 2000;
const RESUME_MIN_PROBE_MS = 1000;
const RESUME_PROBE_MS = 5000;
const PROBE_TIMEOUT_MS = 2000;
const FOREGROUND_PROBE_MS = 750;
const RECONNECT_FRAME_PROBE_MS = 1000;
const FAST_RETRY_DELAY_MS = 500;
const FOREGROUND_MAX_RETRY_DELAY_MS = 4000;
const BACKGROUND_MAX_RETRY_DELAY_MS = 15000;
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
 * @param {(callback: () => void, delay: number) => number} [options.setTimer]
 * @param {(timer: number) => void} [options.clearTimer]
 * @param {() => number} [options.now]
 * @param {(frame: object) => void} [options.onFrame]
 * @param {(status: string) => void} [options.onStatus]
 * @param {() => void} [options.onReady]
 * @param {(signal: AbortSignal) => Promise<boolean>} [options.onRejected]
 * @param {() => void} [options.onExpired]
 * @param {() => string} [options.offlineMessage]
 * @param {() => string} [options.errorMessage]
 * @param {(frame: object) => string} [options.formatError]
 * @param {EventTarget} [options.network] fires `online`/`focus`: the window
 * @param {EventTarget & {visibilityState?: string}} [options.visibility]
 *   fires `visibilitychange`: the document
 * @param {EventTarget & {type?: string, effectiveType?: string}} [options.netInfo]
 *   fires `change`: navigator.connection
 * @param {number} [options.connectTimeoutMs]
 * @param {number} [options.maxConnectTimeoutMs]
 * @param {number} [options.probeTimeoutMs]
 */
export function createConnection(
  {
    model,
    url,
    WebSocketClass = globalThis.WebSocket,
    schedule = globalThis.setTimeout,
    cancel = globalThis.clearTimeout,
    setTimer = globalThis.setTimeout,
    clearTimer = globalThis.clearTimeout,
    now = Date.now,
    onFrame = () => {},
    onStatus = () => {},
    onReady = () => {},
    onRejected,
    onExpired = () => {},
    offlineMessage = () => "Disconnected",
    errorMessage = () => "Request failed",
    formatError = (frame) => String(frame.error || errorMessage()),
    network = globalThis.window,
    visibility = globalThis.document,
    netInfo = globalThis.navigator?.connection,
    connectTimeoutMs = CONNECT_TIMEOUT_MS,
    maxConnectTimeoutMs = connectTimeoutMs === CONNECT_TIMEOUT_MS
      ? MAX_CONNECT_TIMEOUT_MS
      : connectTimeoutMs,
    probeTimeoutMs = PROBE_TIMEOUT_MS,
  },
) {
  // Returning to the tab or regaining network skips backoff (throttled so a
  // burst of events opens only one socket) and replaces zombie half-open or
  // hung CONNECTING sockets left behind after mobile sleep or VPN restarts.
  let lastWakeAt = -Infinity;
  let lastFrameAt = 0;
  let connectStartedAt = 0;
  // A quiet resync keeps the UI connected while the new socket initializes.
  let snapshotReady = false;
  let connectTimer = null;
  let frameTimer = null;
  let probeTimer = null;
  let lastFastRetryAt = -Infinity;
  let retryStarted = null;
  let probeStarted = null;
  let probeSentAt = 0;
  let slowProbe = false;
  let recoveryStarted = null;
  let lastSentFocus = null;
  let focusTimer = null;
  let wasHidden = visibility?.visibilityState === "hidden";
  let pendingFreezeResume = false;
  let connectStartedWhileHidden = false;
  let currentConnectTimeoutMs = connectTimeoutMs;
  const focusSupported = typeof url === "string" && url.startsWith("wss:");
  const connectedWaiters = new Set();
  const netSignature = () =>
    `${netInfo?.type ?? ""}\0${netInfo?.effectiveType ?? ""}`;
  let lastNetSig = netSignature();
  // Only the latest duration per stage is kept in this tab's Performance
  // timeline. No URLs, identifiers, payloads, storage or network reporting.
  function measure(stage, start) {
    if (start == null) return;
    const name = `enil.ws.${stage}`;
    try {
      performance.clearMeasures(name);
      performance.measure(name, { start });
    } catch { /* User Timing is optional */ }
  }
  function clearConnectTimer() {
    if (frameTimer != null) {
      clearTimer(frameTimer);
      frameTimer = null;
    }
    if (connectTimer != null) {
      clearTimer(connectTimer);
      connectTimer = null;
    }
  }
  function clearProbeTimer() {
    if (probeTimer != null) {
      clearTimer(probeTimer);
      probeTimer = null;
      probeStarted = null;
    }
  }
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
    if (!isTransportReady()) {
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
    if (!isTransportReady()) return;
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
    if (visibility?.visibilityState === "hidden") {
      wasHidden = true;
      reportFocus();
      return;
    }
    const resumed = wasHidden || pendingFreezeResume;
    const forceProbe = pendingFreezeResume;
    wasHidden = false;
    pendingFreezeResume = false;
    reportFocus();
    wake(false, resumed, forceProbe);
  }
  function onResume() {
    reportFocus();
    // Frozen pages resume into "hidden"; preserve freeze state so the
    // following visibilitychange carries resumed=true and forceProbe=true.
    if (visibility?.visibilityState === "hidden") {
      wasHidden = true;
      pendingFreezeResume = true;
      return;
    }
    wasHidden = false;
    pendingFreezeResume = false;
    wake(false, true, true);
  }
  function onWindowFocus() {
    wake();
  }
  function onNetworkChange() {
    wake(true);
  }
  function onNetInfoChange() {
    const hasMeta = netInfo != null &&
      ("type" in netInfo || "effectiveType" in netInfo);
    const next = netSignature();
    if (!model.connected || !hasMeta || next !== lastNetSig) {
      lastNetSig = next;
      wake(true);
      return;
    }
    if (
      model.signedIn && visibility?.visibilityState !== "hidden" &&
      lastFrameAt > 0 && now() - lastFrameAt >= RESUME_PROBE_MS
    ) {
      probeLiveSocket();
    }
  }
  function isTransportReady() {
    return snapshotReady && model.connected &&
      model.socket?.readyState === WebSocketClass.OPEN;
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
  function teardownSocket(
    socket,
    {
      resync = false,
      resetBackoff = false,
      close = true,
      preserveConnected = false,
    } = {},
  ) {
    clearConnectTimer();
    clearProbeTimer();
    clearFocusTimer();
    if (socket && model.socket === socket) model.socket = null;
    if (!preserveConnected) model.connected = false;
    rejectPending(resync);
    if (resetBackoff) {
      model.retryDelay = 1000;
      currentConnectTimeoutMs = connectTimeoutMs;
    }
    if (close && socket) {
      try {
        socket.close();
      } catch { /* already closed */ }
    }
  }
  function scheduleReconnect(wasLive = false) {
    const foreground = visibility?.visibilityState === "visible";
    const cap = foreground
      ? FOREGROUND_MAX_RETRY_DELAY_MS
      : BACKGROUND_MAX_RETRY_DELAY_MS;
    // Retry a lost foreground connection on the next turn. Rate-limit this
    // shortcut if a server keeps sending a snapshot and closing immediately.
    const fast = wasLive && foreground &&
      now() - lastFastRetryAt >= FOREGROUND_MAX_RETRY_DELAY_MS;
    if (fast) lastFastRetryAt = now();
    const delay = fast ? 0 : Math.min(
      cap,
      foreground ? model.retryDelay : Math.max(1000, model.retryDelay),
    );
    retryStarted = performance.now();
    model.retryTimer = schedule(() => connect(), delay);
    model.retryDelay = fast ? FAST_RETRY_DELAY_MS : Math.min(delay * 2, cap);
  }
  function escalateConnectTimeout() {
    if (connectTimeoutMs <= 0) return;
    currentConnectTimeoutMs = Math.min(
      currentConnectTimeoutMs * 2,
      maxConnectTimeoutMs,
    );
  }
  function replaceLiveSocket(resync = true) {
    teardownSocket(model.socket, { resync, resetBackoff: true });
    connect({ quiet: false, connectingStatus: true, resyncing: resync });
  }
  function probeLiveSocket({ backoffOnTimeout = false } = {}) {
    if (
      probeTimer != null || probeTimeoutMs <= 0 ||
      !model.signedIn || model.socket?.readyState !== WebSocketClass.OPEN
    ) return;
    const probed = model.socket;
    const wasConnected = isTransportReady();
    // Keep the slower budget across replacement and wake backoff resets
    // until an actual pong confirms the faster deadline is safe again.
    const fast = !slowProbe && model.everConnected &&
      currentConnectTimeoutMs === connectTimeoutMs &&
      visibility?.visibilityState === "visible";
    probeStarted = performance.now();
    probeSentAt = now();
    function onProbeDead() {
      slowProbe = true;
      measure("probe", probeStarted);
      recoveryStarted ??= probeStarted;
      probeStarted = null;
      if (wasConnected) {
        lastWakeAt = now();
        replaceLiveSocket(true);
      } else if (backoffOnTimeout) {
        teardownSocket(probed, { resync: false, resetBackoff: false });
        onStatus("reconnecting");
        checkRejectedSession();
        escalateConnectTimeout();
        scheduleReconnect();
      } else {
        lastWakeAt = now();
        teardownSocket(probed, { resync: false, resetBackoff: false });
        connect();
      }
    }
    try {
      probed.send(JSON.stringify({ web: "ping" }));
    } catch {
      onProbeDead();
      return;
    }
    probeTimer = setTimer(() => {
      probeTimer = null;
      if (!model.signedIn || model.socket !== probed) return;
      onProbeDead();
    }, fast ? Math.min(probeTimeoutMs, FOREGROUND_PROBE_MS) : probeTimeoutMs);
  }
  function wake(networkChanged = false, resumed = false, forceProbe = false) {
    if (!model.signedIn) return;
    if (visibility && visibility.visibilityState === "hidden") return;
    const currentNow = now();
    if (resumed) {
      model.retryDelay = 1000;
      currentConnectTimeoutMs = connectTimeoutMs;
      lastWakeAt = -Infinity;
    }
    const probeAfter = resumed ? RESUME_MIN_PROBE_MS : RESUME_PROBE_MS;
    if (isTransportReady()) {
      if (isStaleSocket(currentNow)) {
        lastWakeAt = currentNow;
        replaceLiveSocket(true);
        return;
      }
      if (
        networkChanged || forceProbe ||
        (lastFrameAt > 0 && currentNow - lastFrameAt >= probeAfter)
      ) {
        probeLiveSocket();
      }
      return;
    }
    // A CONNECTING socket bound to a dead VPN interface can hang for minutes.
    // Abort background attempts immediately on resume, bound foreground wake
    // bursts to short windows, and probe OPEN sockets awaiting the first frame.
    if (model.socket && model.socket.readyState === 0) {
      const minAge = connectStartedWhileHidden
        ? 0
        : networkChanged
        ? NETWORK_WAKE_COOLDOWN_MS
        : STALE_CONNECT_MS;
      if (currentNow - connectStartedAt < minAge) return;
      teardownSocket(model.socket, { resync: false, resetBackoff: resumed });
      lastWakeAt = currentNow;
      connect({ connectingStatus: resumed });
      return;
    }
    if (model.socket && model.socket.readyState === WebSocketClass.OPEN) {
      if (
        networkChanged || forceProbe ||
        currentNow - connectStartedAt >= probeAfter
      ) {
        probeLiveSocket({ backoffOnTimeout: false });
      }
      return;
    }
    if (model.retryTimer == null) return;
    const cooldown = networkChanged
      ? NETWORK_WAKE_COOLDOWN_MS
      : WAKE_COOLDOWN_MS;
    if (currentNow - lastWakeAt < cooldown) return;
    lastWakeAt = currentNow;
    connect({ connectingStatus: resumed });
  }
  /** Force-abort any hung or half-open socket and reconnect immediately. */
  function reconnectNow() {
    if (!model.signedIn) return;
    cancel(model.retryTimer);
    model.retryTimer = null;
    teardownSocket(model.socket, { resync: false, resetBackoff: true });
    lastWakeAt = -Infinity;
    connect({ connectingStatus: true });
  }
  function onPageShow(event) {
    reportFocus();
    if (!event?.persisted) return;
    if (visibility?.visibilityState === "hidden") {
      wasHidden = true;
      pendingFreezeResume = true;
      return;
    }
    wasHidden = false;
    pendingFreezeResume = false;
    wake(false, true, true);
  }
  /**
   * Wait for an open socket before acting (bounded by `timeoutMs` when > 0,
   * or until reconnect/stop when `timeoutMs <= 0`).
   */
  function waitConnected(timeoutMs = 10000) {
    if (isTransportReady()) {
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
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = schedule(() => finish(false), timeoutMs);
      }
    });
  }
  function command(cmd, args = {}) {
    return new Promise((resolve, reject) => {
      if (!isTransportReady()) {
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
  function connect(
    { quiet = false, connectingStatus = false, resyncing = quiet } = {},
  ) {
    if (!model.signedIn) return;
    clearConnectTimer();
    clearProbeTimer();
    cancel(model.retryTimer);
    model.retryTimer = null;
    if (!quiet) {
      onStatus(
        connectingStatus || !model.everConnected
          ? "connecting"
          : "reconnecting",
      );
    }
    measure("wait", retryStarted);
    retryStarted = null;
    const started = performance.now();
    let opened = null;
    connectStartedAt = now();
    connectStartedWhileHidden = visibility?.visibilityState === "hidden";
    const attemptConnectTimeoutMs = currentConnectTimeoutMs;
    const protocols = ["enil-state-delta-v1", eventsProtocol(model)];
    const sp = streamProtocol(model);
    if (sp) protocols.push(sp);
    const socket = new WebSocketClass(url, protocols);
    const decodeState = makeStateDecoder();
    snapshotReady = false;
    let isResyncing = resyncing;
    model.socket = socket;
    const reconnect = model.everConnected;
    if (reconnect) recoveryStarted ??= started;
    function timeoutAttempt() {
      if (!model.signedIn || model.socket !== socket || snapshotReady) return;
      teardownSocket(socket);
      onStatus("reconnecting");
      checkRejectedSession();
      escalateConnectTimeout();
      scheduleReconnect();
    }
    socket.addEventListener("open", () => {
      if (model.socket !== socket || snapshotReady) return;
      clearConnectTimer();
      opened = performance.now();
      measure("handshake", started);
      if (attemptConnectTimeoutMs <= 0) return;
      // A pong proves the transport is alive, not that the bridge supplied
      // a usable frame. Control messages cannot extend this deadline.
      const fast = reconnect && !connectStartedWhileHidden &&
        attemptConnectTimeoutMs === connectTimeoutMs;
      const probeAfter = fast
        ? Math.min(RECONNECT_FRAME_PROBE_MS, attemptConnectTimeoutMs)
        : attemptConnectTimeoutMs;
      frameTimer = setTimer(
        timeoutAttempt,
        Math.max(
          attemptConnectTimeoutMs,
          probeAfter + probeTimeoutMs,
        ),
      );
      if (probeTimeoutMs > 0) {
        connectTimer = setTimer(() => {
          if (!model.signedIn || model.socket !== socket || snapshotReady) {
            return;
          }
          connectTimer = null;
          probeLiveSocket({ backoffOnTimeout: true });
        }, probeAfter);
      }
    });
    if (attemptConnectTimeoutMs > 0) {
      connectTimer = setTimer(() => {
        if (socket.readyState === 0) timeoutAttempt();
      }, attemptConnectTimeoutMs);
    }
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
      if (frame.web === "pong" && probeStarted != null) {
        slowProbe = lastFrameAt - probeSentAt >= FOREGROUND_PROBE_MS;
      }
      measure("probe", probeStarted);
      clearProbeTimer();
      if (frame.web === "pong") return;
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
      if (frame.web === "stream") {
        if (typeof frame.streamId === "string" && frame.streamId) {
          model.nextStreamId = frame.streamId;
        }
        return;
      }
      const decoded = decodeState(frame);
      if (decoded.resync) {
        // One immediate, quiet reconnect recovers the missing snapshot. If
        // that connection also desynchronizes, use ordinary backoff.
        if (isResyncing) {
          socket.close();
          return;
        }
        // Keep the visible status while the new socket connects. Commands
        // still check its readyState; a failed reconnect goes offline normally.
        teardownSocket(socket, {
          resync: true,
          resetBackoff: false,
          preserveConnected: true,
        });
        connect({ quiet: true });
        return;
      }
      if (!decoded.frame) return;
      frame = decoded.frame;
      // A queued event or reply can race the initial snapshot. Deliver it,
      // but wait for state before enabling commands and cancelling the timer.
      const firstFrame = !snapshotReady && frame.web === "state";
      if (frame.web === "state") isResyncing = false;
      if (firstFrame) {
        snapshotReady = true;
        measure("first-frame", opened);
        measure("reconnect", recoveryStarted);
        recoveryStarted = null;
        clearConnectTimer();
        cancelSessionCheck();
        model.connected = true;
        model.everConnected = true;
        model.retryDelay = 1000;
        currentConnectTimeoutMs = connectTimeoutMs;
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
        else {
          request.reject(
            Object.assign(new Error(formatError(frame)), {
              refused: true,
              ...(typeof frame.code === "string" ? { code: frame.code } : {}),
              ...(frame.params && typeof frame.params === "object"
                ? { params: frame.params }
                : {}),
            }),
          );
        }
      } else onFrame(frame);
      if (firstFrame && reconnect) onReady();
    });
    socket.addEventListener("close", () => {
      if (model.socket !== socket) return;
      teardownSocket(socket, {
        resync: false,
        resetBackoff: false,
        close: false,
      });
      onStatus("reconnecting");
      if (model.signedIn) {
        if (!snapshotReady) checkRejectedSession();
        else recoveryStarted = performance.now();
        scheduleReconnect(snapshotReady);
      }
    });
  }
  function listen(on) {
    if (on) {
      network?.addEventListener("online", onNetworkChange);
      network?.addEventListener("focus", onWindowFocus);
      network?.addEventListener("pageshow", onPageShow);
      network?.addEventListener("pagehide", clearFocusNow);
      visibility?.addEventListener("visibilitychange", onVisibilityChange);
      visibility?.addEventListener("freeze", clearFocusNow);
      visibility?.addEventListener("resume", onResume);
      netInfo?.addEventListener?.("change", onNetInfoChange);
    } else {
      network?.removeEventListener("online", onNetworkChange);
      network?.removeEventListener("focus", onWindowFocus);
      network?.removeEventListener("pageshow", onPageShow);
      network?.removeEventListener("pagehide", clearFocusNow);
      visibility?.removeEventListener("visibilitychange", onVisibilityChange);
      visibility?.removeEventListener("freeze", clearFocusNow);
      visibility?.removeEventListener("resume", onResume);
      netInfo?.removeEventListener?.("change", onNetInfoChange);
    }
  }
  function stop() {
    model.signedIn = false;
    retryStarted = null;
    recoveryStarted = null;
    lastFastRetryAt = -Infinity;
    slowProbe = false;
    pendingFreezeResume = false;
    currentConnectTimeoutMs = connectTimeoutMs;
    listen(false);
    cancelSessionCheck();
    cancel(model.retryTimer);
    model.retryTimer = null;
    resolveConnectedWaiters(false);
    teardownSocket(model.socket, { resync: false, resetBackoff: false });
  }
  function start() {
    cancelSessionCheck();
    model.signedIn = true;
    lastWakeAt = -Infinity;
    lastFrameAt = 0;
    wasHidden = visibility?.visibilityState === "hidden";
    pendingFreezeResume = false;
    connectStartedWhileHidden = false;
    currentConnectTimeoutMs = connectTimeoutMs;
    lastNetSig = netSignature();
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
  return {
    command,
    start,
    stop,
    waitConnected,
    reportFocus,
    reconnectNow,
    isTransportReady,
  };
}
