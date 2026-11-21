// Profile switcher (both quick dialog from sidebar and settings section) and
// add/remove controls for multi-profile daemons.
import { $, currentProfile, el } from "./dom.js";

function profileUrl(name) {
  const url = new URL(location.href);
  url.searchParams.delete("chat");
  if (name === "default") url.searchParams.delete("profile");
  else url.searchParams.set("profile", name);
  return url.pathname + url.search;
}

export function createProfilesView(ctx) {
  const t = ctx.t;
  const active = currentProfile();
  const dialog = $("profile-switcher");
  const opener = $("profile-switcher-open");
  let cachedProfiles = null;

  function renderButtons(container, profiles, style) {
    container.textContent = "";
    // Buttons, not a <select>: WebKit reports a style-src-attr CSP violation
    // whenever a <select> element is created.
    for (const item of profiles) {
      const name = String(item.name || "default");
      const display = item.me?.displayName
        ? `${name} (${item.me.displayName})`
        : name;
      const badge = item.unread > 0 ? ` [${item.unread}]` : "";
      const btn = el("button", style, `${display}${badge}`);
      btn.type = "button";
      if (style === "profile-pill") {
        btn.setAttribute("role", "tab");
        btn.setAttribute("aria-selected", String(name === active));
      } else if (name === active) {
        btn.setAttribute("aria-current", "page");
        btn.classList.add("active");
      }
      btn.addEventListener("click", () => {
        if (name !== active) location.href = profileUrl(name);
        else closeQuickSwitcher();
      });
      container.append(btn);
    }
  }

  function render(profiles) {
    cachedProfiles = profiles;
    const bar = $("profile-bar");
    const list = $("profile-list");
    const removeBtn = $("remove-profile");
    if (bar && list) {
      renderButtons(list, profiles, "profile-pill");
      if (removeBtn) removeBtn.hidden = active === "default";
      bar.hidden = false;
    }
    const quickList = $("quick-profile-list");
    if (quickList) {
      renderButtons(quickList, profiles, "quick-profile-item");
    }
  }

  async function loadProfiles() {
    try {
      const res = await fetch("/api/profiles", { cache: "no-store" });
      if (!res.ok) return null;
      const data = await res.json();
      if (Array.isArray(data?.profiles)) {
        render(data.profiles);
        return data.profiles;
      }
    } catch {
      /* Ignore transient errors; page still works on the active profile. */
    }
    return null;
  }

  async function addProfile() {
    const raw = prompt(t("profilePrompt"));
    if (raw === null) return;
    const name = raw.trim().toLowerCase();
    if (!name) return;
    try {
      const res = await fetch("/api/profiles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `${res.status}`);
      }
      location.href = profileUrl(name);
    } catch (error) {
      ctx.displayError(error);
    }
  }

  function closeQuickSwitcher() {
    if (!dialog?.open) return;
    dialog.close();
    opener?.focus();
  }

  async function openQuickSwitcher() {
    if (!dialog) return;
    const quickList = $("quick-profile-list");
    if (quickList && !cachedProfiles) {
      quickList.replaceChildren(
        el("div", "loading-message", t("loading")),
      );
    }
    if (!dialog.open) dialog.showModal();
    const profiles = await loadProfiles();
    if (!profiles && quickList && !cachedProfiles) {
      quickList.replaceChildren(
        el("div", "loading-message", t("genericError")),
      );
    }
  }

  opener?.addEventListener("click", () => void openQuickSwitcher());
  document.querySelector(".sidebar-bottom .account")?.addEventListener(
    "click",
    () => void openQuickSwitcher(),
  );
  $("profile-switcher-close")?.addEventListener("click", closeQuickSwitcher);
  dialog?.addEventListener("click", (event) => {
    if (event.target === dialog) closeQuickSwitcher();
  });
  dialog?.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeQuickSwitcher();
  });
  globalThis.addEventListener("keydown", (event) => {
    if (!dialog?.open) return;
    event.stopPropagation();
    if (event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      closeQuickSwitcher();
    }
  }, true);

  $("add-profile")?.addEventListener("click", () => void addProfile());
  $("quick-add-profile")?.addEventListener("click", () => void addProfile());

  $("remove-profile")?.addEventListener("click", async () => {
    if (active === "default") return;
    if (!confirm(t("confirmRemoveProfile"))) return;
    try {
      const res = await fetch(
        `/api/profiles/${encodeURIComponent(active)}`,
        { method: "DELETE" },
      );
      if (!res.ok && res.status !== 204) {
        const text = await res.text();
        throw new Error(text || `${res.status}`);
      }
      location.href = profileUrl("default");
    } catch (error) {
      ctx.displayError(error);
    }
  });

  return { loadProfiles };
}
