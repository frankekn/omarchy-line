// Top-bar profile switcher and add/remove controls for multi-profile daemons.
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

  function render(profiles) {
    const bar = $("profile-bar");
    const list = $("profile-list");
    const removeBtn = $("remove-profile");
    if (!bar || !list) return;
    list.textContent = "";
    // Buttons, not a <select>: WebKit reports a style-src-attr CSP violation
    // whenever a <select> element is created.
    for (const item of profiles) {
      const name = String(item.name || "default");
      const display = item.me?.displayName
        ? `${name} (${item.me.displayName})`
        : name;
      const badge = item.unread > 0 ? ` [${item.unread}]` : "";
      const btn = el("button", "profile-pill", `${display}${badge}`);
      btn.type = "button";
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", String(name === active));
      btn.addEventListener("click", () => {
        if (name !== active) location.href = profileUrl(name);
      });
      list.append(btn);
    }
    if (removeBtn) removeBtn.hidden = active === "default";
    bar.hidden = false;
  }

  async function loadProfiles() {
    try {
      const res = await fetch("/api/profiles", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data?.profiles)) render(data.profiles);
    } catch {
      /* Ignore transient errors; page still works on the active profile. */
    }
  }

  $("add-profile")?.addEventListener("click", async () => {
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
  });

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
