// Debug logging toggle, diagnostic export, and live filterable log viewer modal.
import { $, currentProfile, el, profileApiBase } from "./dom.js";

const DEBUG_TTL_MS = 30 * 60 * 1000;
const POLL_INTERVAL_MS = 2500;
const FLUSH_WAIT_MS = 1500;
const MAX_VIEW_ROWS = 300;
const LEVEL_RANK = { debug: 10, info: 20, warn: 30, error: 40 };

function makeFormatStamp(ts) {
  try {
    const d = new Date(ts);
    const pad = (n, w = 2) => String(n).padStart(w, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${
      pad(d.getSeconds())
    }.${pad(d.getMilliseconds(), 3)}`;
  } catch {
    return "--:--:--";
  }
}

function makeFlushWithTimeout(flushFn, timeoutMs = FLUSH_WAIT_MS) {
  if (typeof flushFn !== "function") return Promise.resolve();
  let timer = null;
  return Promise.race([
    Promise.resolve().then(() => flushFn()).catch(() => {}),
    new Promise((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

export function createLogsView(ctx) {
  const t = ctx.t;
  const toggle = $("debug-log-toggle");
  const hint = $("debug-log-hint");
  const openBtn = $("debug-log-open");
  const settingsDownloadBtn = $("debug-log-download");

  const viewer = $("log-viewer");
  const closeBtn = $("log-viewer-close");
  const queryInput = $("log-viewer-query");
  const liveCheckbox = $("log-viewer-live");
  const refreshBtn = $("log-viewer-refresh");
  const downloadBtn = $("log-viewer-download");
  const statusEl = $("log-viewer-status");
  const listEl = $("log-viewer-list");
  const sourceInputs = [
    ...document.querySelectorAll('input[name="log-source"]'),
  ];
  const levelInputs = [...document.querySelectorAll('input[name="log-level"]')];

  let busyConfig = false;
  let envPinned = false;
  let opener = openBtn;
  let sourceFilter = "all";
  let levelFilter = "info";
  let queryFilter = "";
  let headSeq = 0;
  let inOfflineFallback = false;
  let entries = [];
  let pollTimer = null;
  let searchTimer = null;
  let hintTimer = null;
  let loadGen = 0;
  let loadInFlight = false;
  let loadAbort = null;

  function selectedValue(inputs, fallback) {
    return inputs.find((i) => i.checked)?.value || fallback;
  }

  function currentFiltersSnapshot() {
    return {
      source: selectedValue(sourceInputs, "all"),
      level: selectedValue(levelInputs, "info"),
      query: queryInput.value.trim(),
    };
  }

  function syncFiltersFromControls() {
    const snap = currentFiltersSnapshot();
    sourceFilter = snap.source;
    levelFilter = snap.level;
    queryFilter = snap.query;
    return snap;
  }

  function clearHintTimer() {
    if (hintTimer !== null) {
      clearTimeout(hintTimer);
      hintTimer = null;
    }
  }

  function applyDebugLogConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    clearHintTimer();
    const active = cfg.level === "debug";
    const hasTtl = typeof cfg.debugUntil === "number" &&
      cfg.debugUntil > Date.now();
    envPinned = active && cfg.baseLevel === "debug" && !hasTtl;
    toggle.checked = active;
    toggle.disabled = busyConfig || envPinned;
    if (!active) {
      hint.textContent = "";
      hint.hidden = true;
      return;
    }
    if (hasTtl) {
      const remMs = cfg.debugUntil - Date.now();
      const mins = Math.max(1, Math.ceil(remMs / 60_000));
      hint.textContent = t("debugLogUntilHint").replace("{min}", String(mins));
      const stepMs = remMs > 60_000 ? 60_000 : Math.max(50, remMs + 50);
      hintTimer = setTimeout(() => {
        hintTimer = null;
        if (typeof cfg.debugUntil === "number" && cfg.debugUntil > Date.now()) {
          applyDebugLogConfig(cfg);
        } else {
          applyDebugLogConfig({
            level: cfg.baseLevel || "info",
            baseLevel: cfg.baseLevel || "info",
            debugUntil: null,
          });
          void refreshDebugLogConfig();
        }
      }, stepMs);
    } else {
      hint.textContent = cfg.baseLevel === "debug"
        ? t("debugLogPersistentHint")
        : t("debugLogModeDebug");
    }
    hint.hidden = false;
  }

  function applyConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    ctx.syncDebugLogLevel?.(
      cfg.level,
      cfg.debugUntil ?? null,
      cfg.baseLevel ?? null,
    );
    applyDebugLogConfig(cfg);
  }

  async function refreshDebugLogConfig() {
    if (!ctx.model?.signedIn) return;
    const reqEpoch = ctx.debugLogConfigEpoch?.() ?? 0;
    try {
      const res = await fetch(`${profileApiBase()}/api/logs/config`, {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!res.ok) return;
      const payload = await res.json();
      if ((ctx.debugLogConfigEpoch?.() ?? 0) !== reqEpoch) return;
      if (payload?.ok && payload.data) {
        ctx.debugLogConfigEpoch?.(true);
        applyConfig(payload.data);
      }
    } catch { /* keep last known state */ }
  }

  toggle.addEventListener("change", async () => {
    if (busyConfig) return;
    const wantDebug = toggle.checked;
    ctx.debugLogConfigEpoch?.(true);
    busyConfig = true;
    toggle.disabled = true;
    try {
      const body = wantDebug
        ? { level: "debug", ttlMs: DEBUG_TTL_MS }
        : { reset: true };
      const res = await fetch(`${profileApiBase()}/api/logs/config`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(String(res.status));
      const payload = await res.json();
      if (!payload?.ok || !payload.data) throw new Error("invalid config");
      ctx.debugLogConfigEpoch?.(true);
      applyConfig(payload.data);
      const nowDebug = payload.data.level === "debug";
      if (wantDebug && nowDebug) {
        ctx.toast(t("debugLogEnabledToast"), true);
      } else if (!wantDebug && !nowDebug) {
        ctx.toast(t("debugLogDisabledToast"), true);
      } else if (!wantDebug && nowDebug) {
        ctx.toast(t("debugLogEnvPinnedToast"));
      } else {
        ctx.toast(t("debugLogUpdateFailed"));
      }
      if (viewer.open) await loadLogs(false);
    } catch (error) {
      toggle.checked = !wantDebug;
      ctx.logError?.("logs", "toggle debug log failed", error);
      ctx.toast(t("debugLogUpdateFailed"));
    } finally {
      busyConfig = false;
      toggle.disabled = envPinned;
    }
  });

  function renderEntries() {
    listEl.replaceChildren();
    if (entries.length === 0) {
      listEl.append(el("p", "log-empty muted", t("debugLogEmpty")));
      return;
    }
    listEl.append(logRows(entries));
    listEl.scrollTop = listEl.scrollHeight;
  }

  /**
   * Adds live rows and drops as many old ones as `entries` did. Rebuilding
   * the list would make a screen reader announce every row again.
   */
  function appendEntries(added) {
    const stickBottom =
      listEl.scrollHeight - listEl.clientHeight - listEl.scrollTop < 32;
    listEl.append(logRows(added));
    const height = listEl.scrollHeight;
    while (listEl.childElementCount > entries.length) {
      listEl.firstElementChild.remove();
    }
    if (stickBottom) listEl.scrollTop = listEl.scrollHeight;
    else listEl.scrollTop -= height - listEl.scrollHeight;
  }

  function logRows(records) {
    const frag = document.createDocumentFragment();
    for (const rec of records) {
      const row = el("div", "log-row");
      row.dataset.level = rec.level || "info";
      row.dataset.source = rec.source || "daemon";

      const meta = el("div", "log-row-meta");
      const lvl = el(
        "span",
        "log-row-level",
        String(rec.level || "info").toUpperCase(),
      );
      const src = el(
        "span",
        "log-row-source",
        `${rec.source || "daemon"}:${rec.scope || "general"}`,
      );
      const ts = el("time", "log-row-time", makeFormatStamp(rec.ts));
      ts.dateTime = rec.iso || "";
      meta.append(lvl, src, ts);

      const msg = el("p", "log-row-msg", rec.msg || "");
      row.append(meta, msg);
      if (rec.data && typeof rec.data === "object") {
        const kv = Object.entries(rec.data).map(([k, v]) => `${k}=${v}`).join(
          " ",
        );
        if (kv) row.append(el("p", "log-row-data", kv));
      }
      frag.append(row);
    }
    return frag;
  }

  function updateStatus(extraText = "") {
    const base = t("debugLogCount").replace("{count}", String(entries.length));
    statusEl.textContent = extraText ? `${base} · ${extraText}` : base;
  }

  function filterLocalFallback(filters = {
    source: sourceFilter,
    level: levelFilter,
    query: queryFilter,
  }) {
    const minRank = LEVEL_RANK[filters.level] ?? LEVEL_RANK.debug;
    const needle = String(filters.query || "").trim().toLowerCase();
    return (ctx.localDebugEntries?.() ?? []).filter((rec) => {
      if (filters.source !== "all" && rec.source !== filters.source) {
        return false;
      }
      if ((LEVEL_RANK[rec.level] ?? LEVEL_RANK.info) < minRank) return false;
      if (needle) {
        const hay = `${rec.scope} ${rec.msg} ${
          rec.data ? JSON.stringify(rec.data) : ""
        }`.toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    }).slice(-MAX_VIEW_ROWS);
  }

  async function loadLogs(incremental) {
    if (incremental && loadInFlight) return;
    if (!incremental) {
      loadGen++;
      loadAbort?.abort();
      loadAbort = null;
    }
    const gen = loadGen;
    const controller = new AbortController();
    loadAbort = controller;
    loadInFlight = true;
    syncFiltersFromControls();
    const useIncremental = incremental && !inOfflineFallback && headSeq > 0;
    let shouldReload = false;

    try {
      if (!incremental) {
        await makeFlushWithTimeout(() => ctx.flushDebugLogs?.());
      }
      if (!viewer.open || gen !== loadGen || controller.signal.aborted) return;

      const params = new URLSearchParams();
      params.set("level", levelFilter);
      if (sourceFilter !== "all") params.set("source", sourceFilter);
      if (queryFilter) params.set("q", queryFilter);
      params.set("limit", String(MAX_VIEW_ROWS));
      if (useIncremental) params.set("sinceSeq", String(headSeq));

      const reqEpoch = ctx.debugLogConfigEpoch?.() ?? 0;
      const res = await fetch(`${profileApiBase()}/api/logs?${params}`, {
        cache: "no-store",
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (!viewer.open || gen !== loadGen || controller.signal.aborted) return;
      if (!res.ok) throw new Error(String(res.status));
      const payload = await res.json();
      if (!viewer.open || gen !== loadGen || controller.signal.aborted) return;
      inOfflineFallback = false;
      const data = payload?.data ?? {};
      if (
        useIncremental &&
        typeof data.headSeq === "number" &&
        data.headSeq < headSeq
      ) {
        headSeq = 0;
        shouldReload = true;
        return;
      }
      if (data.config && (ctx.debugLogConfigEpoch?.() ?? 0) === reqEpoch) {
        ctx.debugLogConfigEpoch?.(true);
        applyConfig(data.config);
      }
      const next = Array.isArray(data.entries) ? data.entries : [];
      if (useIncremental) {
        const seen = new Set(entries.map((e) => e.seq));
        const added = next.filter((rec) => !seen.has(rec.seq));
        if (added.length > 0) {
          const wasEmpty = entries.length === 0;
          entries = entries.concat(added).slice(-MAX_VIEW_ROWS);
          if (wasEmpty) renderEntries();
          else appendEntries(added);
        }
      } else {
        entries = next.slice(-MAX_VIEW_ROWS);
        renderEntries();
      }
      if (typeof data.headSeq === "number") {
        headSeq = useIncremental
          ? Math.max(headSeq, data.headSeq)
          : data.headSeq;
      }
      updateStatus(
        data.config?.level === "debug" ? t("debugLogModeDebug") : "",
      );
    } catch {
      if (controller.signal.aborted || !viewer.open || gen !== loadGen) return;
      loadGen++;
      inOfflineFallback = true;
      headSeq = 0;
      entries = filterLocalFallback();
      renderEntries();
      updateStatus(t("debugLogOfflineFallback"));
    } finally {
      if (loadAbort === controller) {
        loadAbort = null;
        loadInFlight = false;
      }
      if (shouldReload && viewer.open && gen === loadGen) {
        void loadLogs(false);
      }
    }
  }

  function stopPolling() {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function syncPolling() {
    stopPolling();
    if (
      !viewer.open || !liveCheckbox.checked ||
      document.visibilityState === "hidden"
    ) {
      return;
    }
    pollTimer = setInterval(() => {
      void loadLogs(true);
    }, POLL_INTERVAL_MS);
  }

  function openViewer() {
    if (viewer.open) return;
    opener = openBtn;
    headSeq = 0;
    inOfflineFallback = false;
    entries = [];
    statusEl.textContent = t("loading");
    viewer.showModal();
    closeBtn.focus();
    void loadLogs(false);
    syncPolling();
  }

  function closeViewer() {
    if (!viewer.open) return;
    stopPolling();
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    loadGen++;
    loadAbort?.abort();
    loadAbort = null;
    loadInFlight = false;
    viewer.close();
    opener?.focus();
  }

  function saveBlobJson(filename, text) {
    const blob = new Blob([text], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = el("a");
    link.href = url;
    link.download = filename;
    link.hidden = true;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function downloadDiagnostics() {
    const fromViewer = viewer.open;
    const snapshot = fromViewer
      ? currentFiltersSnapshot()
      : { source: "all", level: "debug", query: "" };

    await makeFlushWithTimeout(() => ctx.flushDebugLogs?.());
    const params = new URLSearchParams();
    params.set("level", snapshot.level);
    if (fromViewer && snapshot.source !== "all") {
      params.set("source", snapshot.source);
    }
    if (fromViewer && snapshot.query) params.set("q", snapshot.query);
    params.set("limit", "500");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const profile = currentProfile() || "default";
    const filename = `enil-debug-${profile}-${stamp}.json`;
    try {
      const res = await fetch(`${profileApiBase()}/api/logs/export?${params}`, {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!res.ok) throw new Error(String(res.status));
      const text = await res.text();
      saveBlobJson(filename, text);
      ctx.toast(t("debugLogExportReady"), true);
    } catch {
      const local = fromViewer
        ? filterLocalFallback(snapshot)
        : (ctx.localDebugEntries?.() ?? []);
      saveBlobJson(
        filename,
        JSON.stringify(
          {
            format: "enil-debug-local-v1",
            exportedAt: new Date().toISOString(),
            profile,
            count: local.length,
            entries: local,
          },
          null,
          2,
        ),
      );
      ctx.toast(t("debugLogOfflineExport"), true);
    }
  }

  openBtn.addEventListener("click", openViewer);
  closeBtn.addEventListener("click", closeViewer);
  settingsDownloadBtn.addEventListener("click", () => {
    void downloadDiagnostics();
  });
  downloadBtn.addEventListener("click", () => {
    void downloadDiagnostics();
  });
  refreshBtn.addEventListener("click", () => {
    headSeq = 0;
    void loadLogs(false);
  });
  liveCheckbox.addEventListener("change", syncPolling);
  for (const input of [...sourceInputs, ...levelInputs]) {
    input.addEventListener("change", () => {
      headSeq = 0;
      void loadLogs(false);
    });
  }
  queryInput.addEventListener("input", () => {
    if (searchTimer !== null) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = null;
      headSeq = 0;
      void loadLogs(false);
    }, 250);
  });
  queryInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      headSeq = 0;
      void loadLogs(false);
    }
  });
  viewer.addEventListener("click", (event) => {
    if (event.target === viewer) closeViewer();
  });
  viewer.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeViewer();
  });
  globalThis.addEventListener("keydown", (event) => {
    if (!viewer.open || event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    closeViewer();
  }, true);
  document.addEventListener("visibilitychange", syncPolling);

  return { refreshDebugLogConfig, applyDebugLogConfig };
}
