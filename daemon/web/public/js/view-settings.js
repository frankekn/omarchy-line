// Settings dialog: font sizes, theme and the new-message sound. js/boot.js owns
// storage and applies the theme before the first paint; this view edits it.
import { $, currentProfile, el } from "./dom.js";

function decodeVapidKey(b64) {
  const clean = String(b64).replace(/=+$/, "");
  const padded = clean.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (clean.length % 4)) % 4);
  const raw = atob(padded);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function sameBytes(a, b) {
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  const va = new Uint8Array(a.buffer ?? a, a.byteOffset ?? 0, a.byteLength);
  const vb = new Uint8Array(b.buffer ?? b, b.byteOffset ?? 0, b.byteLength);
  for (let i = 0; i < va.length; i++) if (va[i] !== vb[i]) return false;
  return true;
}

const THEME_NAMES = {
  "catppuccin": "Catppuccin",
  "catppuccin-latte": "Catppuccin Latte",
  "everforest": "Everforest",
  "flexoki-light": "Flexoki Light",
  "gruvbox": "Gruvbox",
  "kanagawa": "Kanagawa",
  "matte-black": "Matte Black",
  "nord": "Nord",
  "rose-pine": "Rosé Pine",
  "tokyo-night": "Tokyo Night",
};
// One chat sounds at most once in this window, so albums stay quiet.
const SOUND_GAP_MS = 2000;

export function createSettingsView(ctx) {
  const model = ctx.model, t = ctx.t;
  const store = globalThis.enilSettings;
  let settings = store.read();
  let audio = null;
  let audioUnlockArmed = false;
  const lastSound = new Map();
  const dialog = $("settings");
  // The sidebar button, or the corner button while the sidebar is hidden.
  const openers = [$("settings-open"), $("corner-settings")];
  let opener = openers[0];

  function save() {
    store.apply(settings);
    if (!store.write(settings)) ctx.toast(t("settingsSaveFailed"));
  }
  function updateSetting(patch) {
    const next = { ...store.read(), ...patch };
    for (const [key, value] of Object.entries(next)) {
      if (value === undefined) delete next[key];
    }
    settings = next;
    save();
  }
  function unlockAudio() {
    const Context = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!Context) return;
    audio ??= new Context();
    // The toggle's click is the user gesture that lets audio start.
    audio.resume?.().catch(() => console.debug("[sound] resume failed"));
  }
  function onAudioGesture() {
    audioUnlockArmed = false;
    globalThis.removeEventListener("pointerdown", onAudioGesture, true);
    globalThis.removeEventListener("keydown", onAudioGesture, true);
    if (settings.sound) unlockAudio();
  }
  function armAudioUnlock() {
    if (audioUnlockArmed || audio?.state === "running") return;
    audioUnlockArmed = true;
    globalThis.addEventListener("pointerdown", onAudioGesture, {
      capture: true,
      once: true,
    });
    globalThis.addEventListener("keydown", onAudioGesture, {
      capture: true,
      once: true,
    });
  }
  if (settings.sound) armAudioUnlock();
  function beep() {
    if (!audio) unlockAudio();
    if (!audio) return;
    if (
      audio.state === "suspended" || audio.state === "interrupted" ||
      audio.state === "closed"
    ) {
      if (audio.state !== "closed") {
        audio.resume?.().catch(() => console.debug("[sound] resume failed"));
      }
      return;
    }
    const now = audio.currentTime;
    const tone = audio.createOscillator(), gain = audio.createGain();
    tone.type = "sine";
    tone.frequency.setValueAtTime(880, now);
    tone.frequency.exponentialRampToValueAtTime(660, now + 0.12);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.2, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.18);
    tone.connect(gain).connect(audio.destination);
    tone.start(now);
    tone.stop(now + 0.2);
  }
  /** Play the new-message sound for a live message from someone else. */
  function messageSound(chat, message) {
    if (!settings.sound || !message || message.from === model.account) return;
    if (chat === model.active && ctx.isViewingChat()) return;
    const row = model.chats.find((item) => String(item.mid) === chat);
    if (row?.hidden || row?.muted) return;
    const now = Date.now(), last = lastSound.get(chat);
    if (last !== undefined && now - last < SOUND_GAP_MS) return;
    lastSound.set(chat, now);
    beep();
  }

  function radio(group, name, value, text, checked, change) {
    const input = el("input");
    input.type = "radio";
    input.name = name;
    input.value = value;
    input.checked = checked;
    input.addEventListener("change", change);
    const label = el("label");
    label.append(input);
    if (name === "theme" && value !== "system") {
      const swatch = el("span", "theme-swatch");
      swatch.dataset.theme = value;
      swatch.setAttribute("aria-hidden", "true");
      label.append(swatch);
    }
    label.append(text);
    group.append(label);
  }
  const sizes = $("text-sizes");
  for (
    const [group, name, key] of [
      [sizes, "text-size", "textSize"],
      [$("message-text-sizes"), "message-text-size", "messageTextSize"],
    ]
  ) {
    for (const size of store.sizes) {
      radio(
        group,
        name,
        String(size),
        `${size}%`,
        size === settings[key],
        () => updateSetting({ [key]: size }),
      );
    }
  }
  // Radios, not a <select>: WebKit reports a style-src-attr CSP violation
  // whenever a <select> element is created.
  const themes = $("themes");
  for (const id of ["system", ...store.themes]) {
    radio(
      themes,
      "theme",
      id,
      id === "system" ? t("themeSystem") : THEME_NAMES[id] || id,
      id === settings.theme,
      () => updateSetting({ theme: id }),
    );
  }
  const sound = $("sound-toggle");
  sound.checked = settings.sound;
  sound.addEventListener("change", () => {
    updateSetting({ sound: sound.checked });
    if (settings.sound) unlockAudio();
  });
  const autoRead = $("auto-read-toggle");
  autoRead.checked = settings.autoRead !== false;
  autoRead.addEventListener("change", () => {
    // Closing this dialog marks the chat behind it read.
    updateSetting({ autoRead: autoRead.checked ? undefined : false });
  });
  function autoReadEnabled() {
    return settings.autoRead !== false;
  }
  const originalImage = $("original-image-toggle");
  originalImage.checked = settings.originalImage === true;
  originalImage.addEventListener("change", () => {
    updateSetting({ originalImage: originalImage.checked ? true : undefined });
  });
  function sendOriginalPhotos() {
    return settings.originalImage === true;
  }

  const pushSection = $("push-settings");
  const pushToggle = $("push-toggle");
  const pushHideRow = $("push-hide-preview-row");
  const pushHidePreview = $("push-hide-preview");
  const pushActions = $("push-actions");
  const pushTestButton = $("push-test");
  const pushHint = $("push-hint");
  let pushBusy = false;
  let pushGeneration = 0;

  function pushCapability() {
    const https = globalThis.location?.protocol === "https:";
    const sw = "serviceWorker" in navigator;
    if (!https || !sw) return "none";
    if ("PushManager" in globalThis && "Notification" in globalThis) {
      return "supported";
    }
    return "install";
  }

  function showPushHint(text) {
    pushHint.textContent = text;
    pushHint.hidden = !text;
  }

  function setPushBusy(busy) {
    pushBusy = busy;
    pushToggle.disabled = busy;
    pushHidePreview.disabled = busy;
    pushTestButton.disabled = busy;
  }

  function applyPushUi(subscribed, hidePreview) {
    pushToggle.checked = subscribed;
    pushHidePreview.checked = hidePreview;
    pushHideRow.hidden = !subscribed;
    pushActions.hidden = !subscribed;
  }

  async function ensureServiceWorkerReady() {
    let reg = await navigator.serviceWorker.getRegistration();
    if (!reg) reg = await navigator.serviceWorker.register("/sw.js");
    return await navigator.serviceWorker.ready;
  }

  async function refreshPushState() {
    const gen = ++pushGeneration;
    const cap = pushCapability();
    if (cap === "none") {
      pushSection.hidden = true;
      return;
    }
    pushSection.hidden = false;
    if (cap === "install") {
      applyPushUi(false, false);
      pushToggle.disabled = true;
      showPushHint(t("pushInstallHint"));
      return;
    }
    pushToggle.disabled = pushBusy;
    if (Notification.permission === "denied") showPushHint(t("pushDenied"));
    else showPushHint("");
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (gen !== pushGeneration) return;
      if (!sub) {
        applyPushUi(false, false);
        return;
      }
      const res = await fetch("/api/push/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpoint: sub.endpoint,
          profile: currentProfile(),
        }),
      });
      if (gen !== pushGeneration || !res.ok) return;
      const data = await res.json();
      if (gen !== pushGeneration) return;
      const subscribed = Boolean(data.subscribed);
      model.pushEndpoint = subscribed ? sub.endpoint : "";
      applyPushUi(subscribed, Boolean(data.hidePreview));
      ctx.reportFocus();
    } catch { /* keep current UI state */ }
  }

  pushToggle.addEventListener("change", async () => {
    if (pushBusy) return;
    pushGeneration++;
    const want = pushToggle.checked;
    setPushBusy(true);
    try {
      if (want) {
        // Request permission before any network await to preserve user gesture on iOS Safari.
        if (Notification.permission === "denied") {
          pushToggle.checked = false;
          showPushHint(t("pushDenied"));
          return;
        }
        if (Notification.permission !== "granted") {
          const perm = await Notification.requestPermission();
          if (perm !== "granted") {
            pushToggle.checked = false;
            showPushHint(perm === "denied" ? t("pushDenied") : "");
            return;
          }
        }
        ctx.refreshNotifications?.();
        const keyRes = await fetch("/api/push/key");
        if (!keyRes.ok) throw new Error(`key:${keyRes.status}`);
        const { publicKey } = await keyRes.json();
        if (!publicKey) throw new Error("key:empty");
        const keyBytes = decodeVapidKey(publicKey);
        const reg = await ensureServiceWorkerReady();
        let sub = await reg.pushManager.getSubscription();
        if (
          sub?.options?.applicationServerKey &&
          !sameBytes(sub.options.applicationServerKey, keyBytes)
        ) {
          await sub.unsubscribe();
          sub = null;
        }
        if (!sub) {
          sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: keyBytes,
          });
        }
        const jsonSub = sub.toJSON();
        const subRes = await fetch("/api/push/subscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            endpoint: jsonSub.endpoint,
            keys: jsonSub.keys,
            profile: currentProfile(),
            hidePreview: pushHidePreview.checked,
          }),
        });
        if (!subRes.ok) throw new Error(`subscribe:${subRes.status}`);
        model.pushEndpoint = jsonSub.endpoint;
        applyPushUi(true, pushHidePreview.checked);
        showPushHint("");
        ctx.reportFocus();
        ctx.toast(t("pushEnabled"), true);
      } else {
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = reg ? await reg.pushManager.getSubscription() : null;
        if (sub) {
          const res = await fetch("/api/push/unsubscribe", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              endpoint: sub.endpoint,
              profile: currentProfile(),
            }),
          });
          if (!res.ok) throw new Error(`unsubscribe:${res.status}`);
        }
        model.pushEndpoint = "";
        applyPushUi(false, pushHidePreview.checked);
        ctx.reportFocus();
        ctx.toast(t("pushDisabled"), true);
      }
    } catch (error) {
      console.error("[push] update failed:", error);
      ctx.logError?.("push", "subscription update failed", error);
      pushToggle.checked = !want;
      ctx.toast(t("pushFailed"));
    } finally {
      setPushBusy(false);
    }
  });

  pushHidePreview.addEventListener("change", async () => {
    if (pushBusy) return;
    pushGeneration++;
    const want = pushHidePreview.checked;
    setPushBusy(true);
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (!sub) {
        applyPushUi(false, false);
        return;
      }
      const jsonSub = sub.toJSON();
      const res = await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpoint: jsonSub.endpoint,
          keys: jsonSub.keys,
          profile: currentProfile(),
          hidePreview: want,
        }),
      });
      if (!res.ok) throw new Error(`hidePreview:${res.status}`);
    } catch (error) {
      console.error("[push] hidePreview failed:", error);
      ctx.logError?.("push", "hidePreview failed", error);
      pushHidePreview.checked = !want;
      ctx.toast(t("pushFailed"));
    } finally {
      setPushBusy(false);
    }
  });

  pushTestButton.addEventListener("click", async () => {
    if (pushBusy) return;
    pushGeneration++;
    setPushBusy(true);
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (!sub) {
        applyPushUi(false, false);
        ctx.toast(t("pushTestFailed"));
        return;
      }
      const res = await fetch("/api/push/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpoint: sub.endpoint,
          profile: currentProfile(),
        }),
      });
      if (res.status === 410) {
        await sub.unsubscribe().catch(() => {});
        model.pushEndpoint = "";
        applyPushUi(false, false);
        ctx.reportFocus();
        showPushHint(t("pushExpired"));
        ctx.toast(t("pushExpired"));
        return;
      }
      ctx.toast(res.ok ? t("pushTestSent") : t("pushTestFailed"), res.ok);
    } catch (error) {
      console.error("[push] test failed:", error);
      ctx.logError?.("push", "test notification failed", error);
      ctx.toast(t("pushTestFailed"));
    } finally {
      setPushBusy(false);
    }
  });

  const agentRow = $("agent-connect");
  let agentText = "";
  async function refreshAgentAccess() {
    try {
      const res = await fetch("/api/agent");
      if (!res.ok) throw new Error(`agent:${res.status}`);
      const { agent } = await res.json();
      const profile = currentProfile();
      const text = profile === "default"
        ? t("agentConnectText")
        : `${t("agentConnectText")}\n${t("agentConnectProfile")}`;
      const details = { ...agent, profile };
      agentText = agent
        ? text.replace(/\{(\w+)\}/g, (_, key) => details[key])
        : "";
      agentRow.hidden = !agent;
    } catch (error) {
      console.error("[agent] sign-in details failed:", error);
      ctx.logError?.("agent", "sign-in details failed", error);
    }
  }
  $("agent-connect-copy").addEventListener("click", () => {
    void ctx.copyText(agentText);
  });

  function closeSettings() {
    if (!dialog.open) return;
    dialog.close();
    opener.focus();
  }
  for (const button of openers) {
    button.addEventListener("click", () => {
      opener = button;
      dialog.showModal();
      sizes.querySelector("input:checked")?.focus();
      ctx.loadProfiles();
      void refreshPushState();
      void refreshAgentAccess();
      void ctx.refreshDebugLogConfig?.();
    });
  }
  $("settings-close").addEventListener("click", closeSettings);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeSettings();
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeSettings();
  });
  // Keep the app's Escape shortcut away from the open dialog while letting
  // native dialog controls keep their default key handling.
  globalThis.addEventListener("keydown", (event) => {
    if (
      !dialog.open || $("log-viewer")?.open || event.key !== "Escape" ||
      document.querySelector(".copy-dialog[open]") || event.isComposing
    ) return;
    event.preventDefault();
    event.stopPropagation();
    closeSettings();
  }, true);
  // A system theme follows the OS scheme, so keep theme-color in step.
  matchMedia("(prefers-color-scheme: light)").addEventListener(
    "change",
    () => store.apply(settings),
  );
  // Drag the sidebar's edge, or focus it and use the arrow keys. The width is
  // a setting like the font sizes; a double-click returns to the default.
  const resizer = $("sidebar-resizer"), sidebar = $("sidebar");
  const DEFAULT_SIDEBAR = 350;
  resizer.setAttribute(
    "aria-valuenow",
    String(settings.sidebarWidth ?? DEFAULT_SIDEBAR),
  );
  function setSidebarWidth(width, persist) {
    const room = $("workspace").clientWidth - 360;
    const next = Math.round(Math.max(240, Math.min(width, room)));
    resizer.setAttribute("aria-valuenow", String(next));
    if (persist) {
      updateSetting({ sidebarWidth: next });
    } else {
      settings = { ...settings, sidebarWidth: next };
      store.apply(settings);
    }
  }
  function syncSettingControls() {
    for (const input of sizes.querySelectorAll('input[name="text-size"]')) {
      input.checked = Number(input.value) === settings.textSize;
    }
    for (
      const input of $("message-text-sizes").querySelectorAll(
        'input[name="message-text-size"]',
      )
    ) {
      input.checked = Number(input.value) === settings.messageTextSize;
    }
    for (const input of themes.querySelectorAll('input[name="theme"]')) {
      input.checked = input.value === settings.theme;
    }
    sound.checked = settings.sound;
    autoRead.checked = settings.autoRead !== false;
    originalImage.checked = settings.originalImage === true;
    resizer.setAttribute(
      "aria-valuenow",
      String(settings.sidebarWidth ?? DEFAULT_SIDEBAR),
    );
  }
  globalThis.addEventListener("storage", (event) => {
    if (event.key !== "enil.settings") return;
    settings = store.read();
    store.apply(settings);
    syncSettingControls();
    if (settings.sound) armAudioUnlock();
  });
  resizer.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    resizer.setPointerCapture(event.pointerId);
    resizer.classList.add("dragging");
  });
  resizer.addEventListener("pointermove", (event) => {
    if (!resizer.hasPointerCapture(event.pointerId)) return;
    setSidebarWidth(event.clientX - sidebar.getBoundingClientRect().left);
  });
  for (const type of ["pointerup", "pointercancel"]) {
    resizer.addEventListener(type, (event) => {
      if (!resizer.hasPointerCapture(event.pointerId)) return;
      resizer.releasePointerCapture(event.pointerId);
      resizer.classList.remove("dragging");
      updateSetting({ sidebarWidth: settings.sidebarWidth });
    });
  }
  resizer.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: -16, ArrowRight: 16 }[event.key];
    if (!step) return;
    event.preventDefault();
    setSidebarWidth(sidebar.getBoundingClientRect().width + step, true);
  });
  resizer.addEventListener("dblclick", () => {
    resizer.setAttribute("aria-valuenow", String(DEFAULT_SIDEBAR));
    updateSetting({ sidebarWidth: undefined });
  });
  resizer.addEventListener("focus", () => {
    const width = Math.round(sidebar.getBoundingClientRect().width);
    resizer.setAttribute("aria-valuenow", String(width));
  });

  return { messageSound, closeSettings, autoReadEnabled, sendOriginalPhotos };
}
