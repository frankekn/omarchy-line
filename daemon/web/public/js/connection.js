// WebSocket lifecycle, request correlation and reconnect backoff. The socket
// and clock are injectable.
import { makeStateDecoder } from "./state-wire.js";
import {
  createSyncEngine,
  eventsProtocol,
  streamProtocol,
} from "./sync-engine.js";

export { eventsProtocol, streamProtocol };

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
const MIN_PROBE_MS = 300;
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
 * @param {ReturnType<typeof import("./sync-engine.js").createSyncEngine>} [options.sync]
 * @param {string} options.url
 * @param {SocketFactory} [options.WebSocketClass]
 * @param {(callback: () => void, delay: number) => number} [options.schedule]
 * @param {(timer: number) => void} [options.cancel]
 * @param {(callback: () => void, delay: number) => number} [options.setTimer]
 * @param {(timer: number) => void} [options.clearTimer]
 * @param {() => number} [options.now]
 * @param {(frame: object, recovery?: {current: boolean}) => void} [options.onFrame]
 * @param {(status: string) => void} [options.onStatus]
 * @param {(online: boolean) => void} [options.onNetworkStatus]
 * @param {() => void} [options.onReady]
 * @param {(signal: AbortSignal) => Promise<boolean>} [options.onRejected]
 * @param {() => void} [options.onExpired]
 * @param {() => string} [options.offlineMessage]
 * @param {() => string} [options.errorMessage]
 * @param {(frame: object) => string} [options.formatError]
 * @param {EventTarget} [options.network] fires `online`/`offline`/`focus`: the window
 * @param {EventTarget & {visibilityState?: string}} [options.visibility]
 *   fires `visibilitychange`: the document
 * @param {EventTarget & {type?: string, effectiveType?: string}} [options.netInfo]
 *   fires `change`: navigator.connection
 * @param {() => void} [options.onUpdateReady]
 * @param {() => boolean} [options.hasUnsentFiles]
 * @param {() => number} [options.presenceLeft]
 * @param {number} [options.connectTimeoutMs]
 * @param {number} [options.maxConnectTimeoutMs]
 * @param {number} [options.probeTimeoutMs]
 */
export function createConnection(
  {
    model,
    sync,
    url,
    WebSocketClass = globalThis.WebSocket,
    schedule = globalThis.setTimeout,
    cancel = globalThis.clearTimeout,
    setTimer = globalThis.setTimeout,
    clearTimer = globalThis.clearTimeout,
    now = Date.now,
    onFrame = () => {},
    onStatus = () => {},
    onNetworkStatus = () => {},
    // A new version is waiting for the user, or no longer is.
    onUpdateReady = () => {},
    hasUnsentFiles = () => false,
    // How long the user still counts as present (presence.js).
    presenceLeft = () => Infinity,
    onReady = () => {},
    onRejected,
    onExpired = () => {},
    onLog = () => {},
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
  const syncEngine = sync ?? createSyncEngine();
  // Returning to the tab or regaining network skips backoff (throttled so a
  // burst of events opens only one socket) and replaces zombie half-open or
  // hung CONNECTING sockets left behind after mobile sleep or VPN restarts.
  let lastWakeAt = -Infinity;
  let lastFrameAt = 0;
  let connectStartedAt = 0;
  let connectTimer = null;
  let frameTimer = null;
  let probeTimer = null;
  let lastFastRetryAt = -Infinity;
  let retryStarted = null;
  let probeStarted = null;
  let probeSentAt = 0;
  let probeBudget = FOREGROUND_PROBE_MS;
  let numberedProbes = false;
  let nextProbeId = 0;
  let pendingProbeId = 0;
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
    }
    probeStarted = null;
    pendingProbeId = 0;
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
    const left = presenceLeft();
    if (left <= 0) return;
    // Also wake when the user turns idle, to release the chat then.
    focusTimer = schedule(() => {
      focusTimer = null;
      reportFocus(true);
    }, Math.min(FOCUS_HEARTBEAT_MS, left));
  }
  function reportFocus(force = false) {
    if (!focusSupported) return;
    if (!isTransportReady()) {
      clearFocusTimer();
      return;
    }
    const chat = model.chatOpen && visibility?.visibilityState !== "hidden" &&
        presenceLeft() > 0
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
    reportFocus();
    wake();
  }
  function onNetworkChange() {
    onNetworkStatus(true);
    wake(true);
  }
  function onNetworkOffline() {
    onNetworkStatus(false);
    if (isTransportReady()) probeLiveSocket();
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
    return syncEngine.isSnapshotReady() && model.connected &&
      model.socket?.readyState === WebSocketClass.OPEN;
  }
  function onAssetsVersion(version) {
    if (!model.assetsVersion) model.assetsVersion = version;
    let waiting = "";
    if (model.assetsVersion !== version) {
      let reloaded = "";
      try {
        reloaded = sessionStorage.getItem("enil.reloadedVersion") || "";
      } catch { /* ignore storage errors */ }
      if (reloaded !== version) {
        if (!hasUnsentFiles()) {
          reloadFor(version);
          return;
        }
        waiting = version;
      }
    }
    if (model.updateVersion === waiting) return;
    model.updateVersion = waiting;
    onUpdateReady();
  }
  function reloadFor(version) {
    try {
      sessionStorage.setItem("enil.reloadedVersion", version);
    } catch { /* ignore storage errors */ }
    globalThis.location?.reload?.();
  }
  /** The user chose to load the waiting version. */
  function reloadForUpdate() {
    if (model.updateVersion) reloadFor(model.updateVersion);
  }
  function resolveConnectedWaiters(connected) {
    for (const finish of [...connectedWaiters]) finish(connected);
  }
  function isStaleSocket(currentNow) {
    if (lastFrameAt > 0 && currentNow - lastFrameAt > STALE_SOCKET_MS) {
      return true;
    }
    return model.stateAt > 0 && currentNow - model.stateAt > STALE_STATE_MS;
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
    const isActiveSocket = !socket || model.socket === socket;
    if (socket && model.socket === socket) model.socket = null;
    if (isActiveSocket) syncEngine.onDisconnect();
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
  function probeLiveSocket({ backoffOnTimeout = false, sample = false } = {}) {
    if (
      probeTimer != null || probeTimeoutMs <= 0 ||
      !model.signedIn || model.socket?.readyState !== WebSocketClass.OPEN
    ) return;
    const probed = model.socket;
    const wasConnected = isTransportReady();
    // Only shorten the live probe once this link has answered a timed ping.
    // Pre-snapshot probes must still allow for a slow bridge or event replay.
    const foreground = model.everConnected &&
      currentConnectTimeoutMs === connectTimeoutMs &&
      visibility?.visibilityState === "visible";
    const budget = wasConnected
      ? probeBudget
      : Math.max(probeBudget, FOREGROUND_PROBE_MS);
    const timeout = foreground
      ? Math.min(probeTimeoutMs, budget)
      : probeTimeoutMs;
    probeStarted = performance.now();
    probeSentAt = now();
    pendingProbeId = numberedProbes ? ++nextProbeId : 0;
    function onProbeDead() {
      probeBudget = probeTimeoutMs;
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
      probed.send(
        JSON.stringify(
          pendingProbeId
            ? { web: "ping", probe: pendingProbeId }
            : { web: "ping" },
        ),
      );
    } catch {
      if (sample) clearProbeTimer();
      else onProbeDead();
      return;
    }
    // A one-shot measurement never tears down a working socket. A wake
    // supersedes it with a new id and its own liveness deadline.
    if (sample) return;
    probeTimer = setTimer(() => {
      if (!model.signedIn || model.socket !== probed) return;
      probeTimer = null;
      onProbeDead();
    }, timeout);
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
    const { attemptId, protocols, reconnect } = syncEngine.beginAttempt(
      model,
      { quiet, resyncing },
    );
    onLog("debug", "ws", "connecting", { reconnect, quiet });
    const socket = new WebSocketClass(url, protocols);
    const decodeState = makeStateDecoder();
    numberedProbes = false;
    // A new route may be slower. Retain a conservative budget until its
    // own numbered probe comes back, even if the old route was very fast.
    probeBudget = Math.max(FOREGROUND_PROBE_MS, probeBudget);
    model.socket = socket;
    if (reconnect) recoveryStarted ??= started;
    function timeoutAttempt() {
      if (
        !model.signedIn || model.socket !== socket ||
        syncEngine.isSnapshotReady()
      ) return;
      onLog("warn", "ws", "socket connect/probe timed out");
      teardownSocket(socket);
      onStatus("reconnecting");
      checkRejectedSession();
      escalateConnectTimeout();
      scheduleReconnect();
    }
    socket.addEventListener("open", () => {
      if (model.socket !== socket || syncEngine.isSnapshotReady()) return;
      onLog("debug", "ws", "socket opened");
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
          if (
            !model.signedIn || model.socket !== socket ||
            syncEngine.isSnapshotReady()
          ) {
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
      const pong = frame.web === "pong";
      if (
        pong &&
        (probeStarted == null ||
          (pendingProbeId && frame.probe !== pendingProbeId))
      ) return;
      lastFrameAt = now();
      if (pong) {
        const rtt = lastFrameAt - probeSentAt;
        // Leave room for jitter. Untagged legacy pongs prove liveness but
        // cannot safely identify a particular RTT sample.
        probeBudget = pendingProbeId && rtt >= 0
          ? Math.min(probeTimeoutMs, Math.max(MIN_PROBE_MS, 4 * rtt + 100))
          : rtt >= FOREGROUND_PROBE_MS
          ? probeTimeoutMs
          : FOREGROUND_PROBE_MS;
        measure("probe", probeStarted);
        clearProbeTimer();
        return;
      }
      // Other traffic proves liveness, but must not be timed as a pong.
      if (probeTimer != null) clearProbeTimer();
      if (frame.web === "version") {
        numberedProbes = frame.probeIds === true;
        const version = typeof frame.version === "string" ? frame.version : "";
        if (version) onAssetsVersion(version);
        return;
      }
      if (frame.web === "stream") {
        syncEngine.confirmStream(attemptId, frame, model);
        return;
      }
      const ageMs = Number(frame.ageMs);
      const decoded = decodeState(frame);
      if (decoded.resync) {
        // One immediate, quiet reconnect recovers the missing snapshot. If
        // that connection also desynchronizes, use ordinary backoff.
        const decision = syncEngine.onStateResync(attemptId);
        if (decision === "close") {
          socket.close();
          return;
        }
        if (decision !== "quiet-resync") return;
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
      // The server measured the age: `updatedAt` is on the daemon's clock,
      // which this browser's clock may not match.
      if (frame.web === "state") {
        model.stateAt = lastFrameAt - (ageMs > 0 ? ageMs : 0);
      }
      // A queued event or reply can race the initial snapshot. Deliver it,
      // but wait for state before enabling commands and cancelling the timer.
      const stateTransition = frame.web === "state"
        ? syncEngine.onStateFrame(attemptId, frame, model)
        : null;
      const firstFrame = Boolean(stateTransition);
      if (firstFrame) {
        onLog("info", "ws", "connected", {
          reconnect: Boolean(stateTransition?.reconnect),
        });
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
        if (numberedProbes && visibility?.visibilityState === "visible") {
          probeLiveSocket({ sample: true });
        }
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
      } else if (stateTransition?.recovery) {
        onFrame(frame, stateTransition.recovery);
      } else onFrame(frame);
      if (firstFrame && stateTransition?.reconnect) onReady();
    });
    socket.addEventListener("close", () => {
      if (model.socket !== socket) return;
      const wasReady = syncEngine.isSnapshotReady();
      onLog(wasReady ? "warn" : "info", "ws", "socket closed", { wasReady });
      teardownSocket(socket, {
        resync: false,
        resetBackoff: false,
        close: false,
      });
      onStatus("reconnecting");
      if (model.signedIn) {
        if (!wasReady) checkRejectedSession();
        else recoveryStarted = performance.now();
        scheduleReconnect(wasReady);
      }
    });
  }
  function listen(on) {
    if (on) {
      network?.addEventListener("online", onNetworkChange);
      network?.addEventListener("offline", onNetworkOffline);
      network?.addEventListener("focus", onWindowFocus);
      network?.addEventListener("blur", clearFocusNow);
      network?.addEventListener("pageshow", onPageShow);
      network?.addEventListener("pagehide", clearFocusNow);
      visibility?.addEventListener("visibilitychange", onVisibilityChange);
      visibility?.addEventListener("freeze", clearFocusNow);
      visibility?.addEventListener("resume", onResume);
      netInfo?.addEventListener?.("change", onNetInfoChange);
    } else {
      network?.removeEventListener("online", onNetworkChange);
      network?.removeEventListener("offline", onNetworkOffline);
      network?.removeEventListener("focus", onWindowFocus);
      network?.removeEventListener("blur", clearFocusNow);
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
    probeBudget = FOREGROUND_PROBE_MS;
    pendingFreezeResume = false;
    currentConnectTimeoutMs = connectTimeoutMs;
    listen(false);
    cancelSessionCheck();
    cancel(model.retryTimer);
    model.retryTimer = null;
    resolveConnectedWaiters(false);
    teardownSocket(model.socket, { resync: false, resetBackoff: false });
    syncEngine.onStopped();
  }
  function start() {
    cancelSessionCheck();
    model.signedIn = true;
    lastWakeAt = -Infinity;
    lastFrameAt = 0;
    model.stateAt = 0;
    wasHidden = visibility?.visibilityState === "hidden";
    pendingFreezeResume = false;
    connectStartedWhileHidden = false;
    currentConnectTimeoutMs = connectTimeoutMs;
    lastNetSig = netSignature();
    listen(true);
    if (typeof globalThis.navigator?.onLine === "boolean") {
      onNetworkStatus(globalThis.navigator.onLine);
    }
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
          onLog("warn", "ws", "session rejected");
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
    reloadForUpdate,
    isTransportReady,
  };
}
