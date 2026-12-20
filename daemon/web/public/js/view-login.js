// Authentication, LINE login and connection notices. Uses shared model and DOM
// helpers.
import { $, currentProfile, el, fileUrl, icon, setAvatar } from "./dom.js";
import { isRestricted } from "./model.js";

// While the computer that runs the daemon is unreachable the page keeps asking.
// Nothing on the phone fires when that computer comes back, so a timer must.
const SESSION_RETRY_MIN_MS = 2000;
const SESSION_RETRY_MAX_MS = 30000;

export function createLoginView(ctx) {
  const model = ctx.model, t = ctx.t;
  const url = new URL(location.href), linkLocked = url.searchParams.has("key");
  if (linkLocked) {
    url.searchParams.delete("key");
    try {
      history.replaceState(
        history.state,
        "",
        url.pathname + url.search + url.hash,
      );
    } catch {
      /* The form remains usable if the browser refuses this change. */
    }
  }
  let noticeSignature = "";
  let webSessionExpired = false;
  let connectionPhase = "connecting";
  let syncGeneration = 0, syncAccount = model.account;
  // A logout that left its token in storage.json (LOGOUT_TOKEN_KEPT). The
  // daemon still ends the session, so the sign-in screen holds the reason and
  // a way to log out again: a logout sent while idle reruns the teardown.
  // Cleared by the user, by a logout that succeeds, or by a new session.
  // Not cleared when another client's logout settles: the state reads the same
  // (idle, attempt "logout", settled) whether that logout removed the token or
  // kept it, and the reply that says which goes only to the client that sent
  // it. Clearing on that state would hide a token that is still on disk.
  let logoutKept = "";
  // The line's retry is waiting for its answer; a second press is ignored.
  // The answer, when it is not a success and the line is still shown, goes on
  // the line's second row (setKeptNote), so the reason above stays true.
  let keptRetryPending = false;
  // The login state the card last showed, so the kept line can update without
  // repainting the card from a state it was never meant to show.
  let lastLogin = null;
  let lastLoginStatus = "";
  let loginGeneration = 0;
  function toast(message, success = false) {
    const elToast = $("toast");
    elToast.setAttribute("role", success ? "status" : "alert");
    elToast.classList.toggle("success", success);
    elToast.textContent = String(message || t("genericError"));
    elToast.hidden = false;
    try {
      if (!elToast.matches?.(":popover-open")) elToast.showPopover?.();
    } catch { /* ignore unsupported popover */ }
    ctx.scheduleToastHide(() => {
      try {
        if (elToast.matches?.(":popover-open")) elToast.hidePopover?.();
      } catch { /* ignore unsupported popover */ }
      elToast.hidden = true;
    });
  }
  function displayError(error) {
    toast(error?.message || t("genericError"));
  }
  function renderNotices() {
    const notices = [], state = model.state;
    const staleDaemon = connectionPhase !== "connecting" &&
      Boolean(
        state?.updatedAt && Date.now() - Number(state.updatedAt) > 180000,
      );
    const offline = (!model.connected && connectionPhase !== "connecting") ||
      staleDaemon;
    const restricted = isRestricted(state);
    const pushDown = !restricted && state?.link?.push === "down";
    const stale = Number(state?.refresh?.failures || 0) >= 2;
    // The daemon drops `call` after a minute at most. The age check only
    // guards a page that stopped hearing it, loosely, since this clock is
    // not the daemon's.
    const call = state?.call && Date.now() - Number(state.call.at) < 300000
      ? String(state.call.chat)
      : "";
    const caller = call &&
      String(
        model.chats.find((row) => String(row.mid) === call)?.name || "LINE",
      );
    const signature = webSessionExpired ? "expired" : JSON.stringify([
      offline,
      restricted,
      restricted ? state?.link?.code : "",
      pushDown,
      stale,
      model.syncing,
      call,
      caller,
    ]);
    if (signature === noticeSignature) return;
    noticeSignature = signature;
    if (webSessionExpired) {
      const notice = el("div", "notice", t("sessionExpiredNotice"));
      const link = el("a", "notice-action", t("signInAgain"));
      const profile = currentProfile();
      link.href = profile !== "default"
        ? `/?profile=${encodeURIComponent(profile)}`
        : "/";
      notice.append(link);
      $("notices").replaceChildren(notice);
      $("notices").hidden = false;
      return;
    }
    if (call) {
      const button = el("button", "notice notice-call");
      button.append(
        icon("call"),
        el("span", "", `${caller} ${t("incomingCall")}`),
      );
      button.type = "button";
      button.addEventListener("click", () => ctx.openChat(call));
      notices.push(button);
    }
    if (offline) {
      const button = el(
        "button",
        "notice notice-action",
        `${t("daemonOffline")} — ${t("retrySync")}`,
      );
      button.type = "button";
      button.addEventListener("click", () => ctx.reconnectNow());
      notices.push(button);
    }
    if (restricted) {
      const button = el(
        "button",
        "notice notice-action",
        `${t("restricted")} (${String(state.link.code || "?")}) — ${
          t(model.syncing ? "syncing" : "retrySync")
        }`,
      );
      button.type = "button";
      button.disabled = model.syncing;
      button.addEventListener("click", syncNow);
      notices.push(button);
    } else if (pushDown) {
      const button = el(
        "button",
        "notice notice-action",
        `${t("pushDown")} — ${t(model.syncing ? "syncing" : "retrySync")}`,
      );
      button.type = "button";
      button.disabled = model.syncing;
      button.addEventListener("click", syncNow);
      notices.push(button);
    }
    if (stale) notices.push(t("stale"));
    $("notices").replaceChildren(
      ...notices.map((s) => typeof s === "string" ? el("div", "notice", s) : s),
    );
    $("notices").hidden = notices.length === 0;
  }
  function setSyncLabel(key) {
    const label = t(key), button = $("sync");
    button.textContent = label;
    button.title = label;
    button.setAttribute("aria-label", label);
  }
  async function syncNow() {
    if (model.syncing) return;
    const generation = ++syncGeneration, account = model.account;
    model.syncing = true;
    $("sync").disabled = true;
    setSyncLabel("syncing");
    renderNotices();
    try {
      const data = await ctx.command("sync");
      if (generation !== syncGeneration || account !== model.account) return;
      const at = Number(data?.at) || Date.now();
      toast(
        `${t("synced")} ${
          new Date(at).toLocaleTimeString(ctx.english ? "en" : "zh-TW", {
            hour: "2-digit",
            minute: "2-digit",
          })
        }`,
        true,
      );
      if (model.active) {
        ctx.loadHistory(model.active, ctx.isViewingChat(), true);
      }
    } catch (error) {
      if (generation === syncGeneration && account === model.account) {
        displayError(error);
      }
    } finally {
      if (generation === syncGeneration && account === model.account) {
        resetSync();
      }
    }
  }
  function resetSync() {
    model.syncing = false;
    $("sync").disabled = false;
    setSyncLabel("sync");
    renderNotices();
  }
  function connectionStatus(status) {
    connectionPhase = status;
    const text = webSessionExpired ? t("signInRequired") : t(status);
    // The sidebar shows the status when signed in to LINE; the corner shows
    // it before the first state and on the LINE sign-in screen.
    for (const id of ["connection", "corner-connection"]) {
      $(`${id}-text`).textContent = text;
      $(id).classList.toggle(
        "connected",
        !webSessionExpired && status === "connected",
      );
    }
    renderNotices();
    ctx.renderTitle();
  }
  // The kept line on the sign-in card. Shown only in idle or error: the daemon
  // refuses a logout during a QR/PIN login.
  function renderKeptLine(loggedIn, status) {
    const shown = !loggedIn && Boolean(logoutKept) &&
      ["idle", "error"].includes(status);
    const kept = $("logout-kept");
    const hadFocus = kept.contains(document.activeElement);
    kept.hidden = !shown;
    if (shown) {
      if ($("logout-kept-message").textContent !== logoutKept) {
        $("logout-kept-message").textContent = logoutKept;
      }
      return;
    }
    // Emptied while hidden: showing the same reason again is then a change
    // the alert region announces.
    $("logout-kept-message").textContent = "";
    setKeptNote("");
    if (hadFocus && !loggedIn) {
      // The buttons went away with the line; leave focus on the card, not on
      // the page body. The sign-in button shows only in idle and error.
      const button = ["idle", "error"].includes(status);
      (button ? $("line-login-button") : $("line-login-title")).focus();
    }
  }
  // The note's region stays in the DOM: a live region that is hidden when its
  // text arrives is not reliably announced. A retry empties it when the request
  // goes out, so the same answer again is a change the alert sees.
  function setKeptNote(text) {
    $("logout-kept-note").textContent = text;
  }
  function renderLogin(state) {
    const login = state.login || { status: "idle" },
      loggedIn = login.status === "ok";
    if ($("workspace").hidden === loggedIn) {
      // The settings button moves between the corner and the sidebar; keep
      // keyboard focus on it.
      const from = $(loggedIn ? "corner-settings" : "settings-open");
      const keep = document.activeElement === from;
      // A login from any client hides the card. Focus on it (the sign-in
      // button, the kept line, or the card heading that took focus from them
      // when they hid in starting, QR or PIN) would fall to the page body;
      // the chat list takes it instead, and opens no on-screen keyboard.
      const fromCard = loggedIn &&
        $("line-login").contains(document.activeElement);
      $("workspace").hidden = !loggedIn;
      if (keep) $(loggedIn ? "settings-open" : "corner-settings").focus();
      else if (fromCard) $("chat-list").focus({ preventScroll: true });
    }
    if ($("line-login").hidden !== loggedIn) $("line-login").hidden = loggedIn;
    $("line-logout-row").hidden = !loggedIn;
    // Only the turn into ok: the reply can beat the idle state, and a
    // heartbeat of the ending session must not wipe it.
    if (loggedIn && lastLoginStatus && lastLoginStatus !== "ok") {
      logoutKept = "";
      loginGeneration++;
    }
    lastLoginStatus = login.status;
    lastLogin = { loggedIn, status: login.status };
    renderKeptLine(loggedIn, login.status);
    if (loggedIn) return;
    const text = login.status === "qr"
      ? t("lineQr")
      : login.status === "pin"
      ? t("linePin")
      : login.status === "error"
      ? `${t("lineError")} ${String(login.error || "")}`
      : login.status === "starting"
      ? t("lineStarting")
      : t("lineIdle");
    if ($("line-login-message").textContent !== text) {
      $("line-login-message").textContent = text;
    }
    const button = $("line-login-button");
    const hideButton = !["idle", "error"].includes(login.status);
    // Pressing it turns the state to starting, which hides it; keyboard focus
    // on it would fall to the page body. The card heading takes it instead.
    const buttonHadFocus = hideButton && document.activeElement === button;
    button.hidden = hideButton;
    if (buttonHadFocus) $("line-login-title").focus();
    button.textContent = login.status === "error"
      ? t("lineRetry")
      : t("lineLogin");
    $("qr-image").hidden = login.status !== "qr" || !login.qrPng;
    if (!$("qr-image").hidden) $("qr-image").src = fileUrl(login.qrPng);
    $("login-pin").hidden = login.status !== "pin";
    $("login-pin").textContent = String(login.pin || "");
  }
  function renderAccount(me, account) {
    if (account !== syncAccount) {
      syncAccount = account;
      syncGeneration++;
      if (model.syncing) resetSync();
    }
    const name = String(me?.displayName || account);
    if ($("account-name").textContent !== name) {
      $("account-name").textContent = name;
    }
    setAvatar($("account-avatar"), "", me?.displayName || account);
  }
  let sessionController = null;
  let sessionRetryArmed = false;
  let sessionRetryTimer = null;
  let sessionRetryDelay = SESSION_RETRY_MIN_MS;
  // Set once the user picks the key form while waiting; later failed retries
  // keep that form up instead of yanking them back to the waiting screen.
  let keyFormChosen = false;
  function retrySessionIfNeeded() {
    if (
      !sessionRetryArmed || sessionController || model.signedIn ||
      document.visibilityState === "hidden"
    ) return;
    void beginSession();
  }
  function clearSessionRetryTimer() {
    if (sessionRetryTimer === null) return;
    clearTimeout(sessionRetryTimer);
    sessionRetryTimer = null;
  }
  function scheduleSessionRetry() {
    clearSessionRetryTimer();
    const delay = sessionRetryDelay;
    sessionRetryDelay = Math.min(delay * 2, SESSION_RETRY_MAX_MS);
    sessionRetryTimer = setTimeout(() => {
      sessionRetryTimer = null;
      retrySessionIfNeeded();
    }, delay);
  }
  function setSessionRetryListeners(on) {
    if (!on) {
      clearSessionRetryTimer();
      sessionRetryDelay = SESSION_RETRY_MIN_MS;
    }
    if (on === sessionRetryArmed) return;
    sessionRetryArmed = on;
    const op = on ? "addEventListener" : "removeEventListener";
    globalThis[op]?.("online", retrySessionIfNeeded);
    globalThis[op]?.("focus", retrySessionIfNeeded);
    document[op]?.("visibilitychange", retrySessionIfNeeded);
    navigator.connection?.[op]?.("change", retrySessionIfNeeded);
  }
  function showConnecting(on) {
    const screen = $("connecting-screen");
    if (screen) screen.hidden = !on;
  }
  function showApp(useBootstrap = false) {
    sessionController?.abort();
    sessionController = null;
    setSessionRetryListeners(false);
    webSessionExpired = false;
    const active = document.activeElement;
    if (
      typeof active?.blur === "function" &&
      $("signin-screen")?.contains?.(active)
    ) active.blur();
    $("signin-screen").hidden = true;
    showConnecting(false);
    $("app").hidden = false;
    ctx.renderTitle();
    // Hydrate cached chats only once /api/session or /api/signin confirms the
    // browser session is authenticated, keeping #app hidden on unverified loads.
    ctx.hydrateFromCache();
    ctx.start();
    void ctx.refreshDebugLogConfig?.();
    if (useBootstrap) void ctx.hydrateFromBootstrap?.();
  }
  async function beginSession() {
    if (sessionController || model.signedIn) return;
    const controller = new AbortController();
    sessionController = controller;
    const timer = setTimeout(() => controller.abort(), 8000);
    let unreachable = false;
    try {
      const response = await fetch("/api/session", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (model.signedIn || sessionController !== controller) return;
      if (response.status !== 401) {
        if (!response.ok) throw new Error("session unavailable");
        const { signedIn } = await response.json();
        if (model.signedIn || sessionController !== controller) return;
        if (signedIn === true) {
          showApp(true);
          return;
        }
        if (signedIn !== false) throw new Error("invalid session response");
      }
      setSessionRetryListeners(false);
      if (!keyFormChosen) $("signin-error").hidden = true;
      (ctx.clearAllProfilesLocalCache ?? ctx.clearAllLocalCache)();
      ctx.clearMediaCache();
    } catch {
      if (model.signedIn || sessionController !== controller) return;
      unreachable = true;
    } finally {
      clearTimeout(timer);
      if (sessionController === controller) sessionController = null;
    }
    if (model.signedIn) return;
    // No answer is not a sign-out: keep the cache and the key form out of the
    // way, and wait for the computer. Only a 401 or signedIn:false asks for
    // the key.
    if (unreachable) {
      setSessionRetryListeners(true);
      scheduleSessionRetry();
      // A shell cached before the waiting screen existed has no such node:
      // fall back to the key form with the old error instead of a blank page.
      if ($("connecting-screen") && !keyFormChosen) {
        $("signin-screen").hidden = true;
        showConnecting(true);
      } else {
        showConnecting(false);
        if (!keyFormChosen) {
          $("signin-error").textContent = t("signinFailed");
          $("signin-error").hidden = false;
        }
        $("signin-screen").hidden = false;
      }
      ctx.renderTitle();
      return;
    }
    showConnecting(false);
    if (linkLocked && $("signin-error").hidden) {
      $("signin-error").textContent = t("linkRateLimited");
      $("signin-error").hidden = false;
    }
    $("signin-screen").hidden = false;
    ctx.renderTitle();
  }
  async function checkRejectedSession(signal) {
    const response = await fetch("/api/session", { cache: "no-store", signal });
    if (response.status === 401) return true;
    if (!response.ok) return false;
    return (await response.json())?.signedIn === false;
  }
  function sessionExpired() {
    webSessionExpired = true;
    (ctx.clearAllProfilesLocalCache ?? ctx.clearAllLocalCache)();
    ctx.clearMediaCache();
    connectionStatus("reconnecting");
  }
  $("connecting-use-key")?.addEventListener("click", () => {
    keyFormChosen = true;
    showConnecting(false);
    $("signin-error").hidden = true;
    $("signin-screen").hidden = false;
    ctx.renderTitle();
    $("web-key").focus();
  });
  $("connecting-retry")?.addEventListener("click", () => {
    sessionRetryDelay = SESSION_RETRY_MIN_MS;
    clearSessionRetryTimer();
    void beginSession();
  });
  $("signin-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = event.currentTarget.querySelector("button");
    button.disabled = true;
    $("signin-error").hidden = true;
    try {
      const response = await fetch("/api/signin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: $("web-key").value }),
      });
      if (response.status !== 204) {
        $("signin-error").textContent = response.status === 401
          ? t("invalidKey")
          : response.status === 429
          ? t("rateLimited")
          : t("signinFailed");
        $("signin-error").hidden = false;
        return;
      }
      $("web-key").value = "";
      showApp();
    } catch {
      $("signin-error").textContent = t("signinFailed");
      $("signin-error").hidden = false;
    } finally {
      button.disabled = false;
    }
  });
  $("web-signout").addEventListener("click", async () => {
    try {
      let sub = null;
      try {
        if ("serviceWorker" in navigator) {
          const reg = await navigator.serviceWorker.getRegistration();
          sub = reg ? await reg.pushManager?.getSubscription() : null;
        }
      } catch { /* ignore unavailable push subscription */ }
      const init = sub?.endpoint
        ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint: sub.endpoint }),
        }
        : { method: "POST" };
      const response = await fetch("/api/signout", init);
      if (!response.ok) throw new Error(t("genericError"));
      if (sub) await sub.unsubscribe().catch(() => {});
      await Promise.all([
        (ctx.clearAllProfilesLocalCache ?? ctx.clearAllLocalCache)(),
        ctx.clearMediaCache(),
      ]);
      ctx.stop();
      location.href = "/";
    } catch (error) {
      displayError(error);
    }
  });
  $("line-login-button").addEventListener(
    "click",
    () => ctx.command("login").catch(displayError),
  );
  function setLogoutKept(message) {
    logoutKept = message;
    if (lastLogin) renderKeptLine(lastLogin.loggedIn, lastLogin.status);
  }
  // retrying: the line's own button. It stays focused while the request is in
  // flight (aria-disabled, not disabled: a disabled button drops focus), and a
  // second press is ignored until the answer comes back.
  function logout(retrying = false) {
    const generation = loginGeneration;
    const retry = $("logout-kept-retry");
    if (retrying) {
      if (keptRetryPending) return;
      keptRetryPending = true;
      retry.setAttribute("aria-disabled", "true");
      $("logout-kept").setAttribute("aria-busy", "true");
      setKeptNote("");
    }
    const settle = () => {
      if (!retrying) return;
      keptRetryPending = false;
      retry.removeAttribute("aria-disabled");
      $("logout-kept").removeAttribute("aria-busy");
    };
    ctx.command("logout").then(
      () => {
        settle();
        setLogoutKept("");
      },
      (error) => {
        settle();
        const kept = error.code === "LOGOUT_TOKEN_KEPT";
        if (kept && generation !== loginGeneration) return;
        // Only the line's own retry answers on the line, and only while the
        // line is shown. A logout from settings is signed in, where the line
        // is hidden even if a late reply left a reason behind. A retry whose
        // line was closed, or hidden by a login that another client started,
        // while it waited has nowhere to answer either: a note written on the
        // hidden line is not announced and would come back stale with idle.
        if (!retrying || $("logout-kept").hidden) {
          if (kept) setLogoutKept(error.message);
          else displayError(error);
          return;
        }
        // The reason is up and the token is still on disk, whatever this retry
        // says. Its answer goes on the line's second row; no toast repeats the
        // reason as if it were new.
        setKeptNote(kept ? t("logoutStillKept") : error.message);
      },
    );
  }
  $("line-logout").addEventListener("click", () => {
    if (!confirm(t("confirmLogout"))) return;
    ctx.closeSettings();
    logout();
  });
  $("logout-kept-retry").addEventListener("click", () => logout(true));
  $("logout-kept-dismiss").addEventListener(
    "click",
    () => setLogoutKept(""),
  );
  $("sync").addEventListener("click", syncNow);
  return {
    toast,
    displayError,
    renderNotices,
    connectionStatus,
    renderLogin,
    renderAccount,
    beginSession,
    checkRejectedSession,
    sessionExpired,
  };
}
