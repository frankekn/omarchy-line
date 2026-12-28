/**
 * enil — a LINE daemon for the omarchy-line bar plugin.
 *
 * Owns the LINE session (the refresh token rotates on every login, so exactly
 * one process may hold it) and exposes the two interfaces the plugin reads:
 *
 *   ~/.local/state/enil/state.json   atomic writes, watched by the plugin
 *   ~/.local/state/enil/sock         line-delimited JSON request/response
 *
 * Protocol shapes are dictated by Panel.qml in the plugin repo, not by us.
 *
 * This file is only the entry point and assembly: every capability lives in
 * daemon/modules/* and is imported one-way from here. See each module's
 * header for its responsibility and dependency direction.
 */
import {
  AVATAR_DIR,
  BASE_STATE_DIR,
  debugLog,
  draftStore,
  errorSummary,
  eventLog,
  EVENTS_PATH,
  HEARTBEAT_MS,
  IMAGE_DIR,
  localDeletes,
  LOCK_PATH,
  LOG_LEVEL,
  MEDIA_DIR,
  MEDIA_RETENTION_MAX_AGE_MS,
  MEDIA_RETENTION_MAX_BYTES,
  messageIndex,
  MESSAGES_DIR,
  messageStore,
  NOTICES_PATH,
  POLL_MS,
  PROFILE,
  recoverClipboardStages,
  sentRequests,
  SOCK_PATH,
  STATE_DIR,
  STATE_PATH,
  STORAGE_PATH,
  WATCHDOG_MS,
} from "./modules/env.ts";
import { createMcpHandler, MCP_PROTOCOL_VERSIONS } from "./enil-mcp.ts";
import { resolveRemoteStartup, runRemoteProxy } from "./proxy.ts";
import {
  DEFAULT_PROFILE,
  defaultProfileSpawner,
  ProfileManager,
} from "./profiles.ts";
import { loadAvatarIndex, sweepAvatars } from "./modules/avatars.ts";
import { sweepAlbumMedia } from "./modules/albums.ts";
import { finishInterruptedDeletes } from "./modules/deletecleanup.ts";
import { errorLine } from "./modules/text.ts";
import { sweepStateLeftovers } from "./atomicfile.ts";
import { sweepSessionLeftovers } from "./sessionstore.ts";
import {
  categoryStore,
  flushStateFiles,
  HEARTBEAT_CHECKS,
  hydrateEventLog,
  loadHidden,
  login,
  mutedChats,
  pinnedChats,
  setLogin,
  setLoginState,
  setOnRefreshRecovered,
  setStateSink,
  writeState,
  writeStateHeartbeat,
} from "./modules/state.ts";
import { MEDIA_SWEEP_MS, sweepMedia } from "./modules/caches.ts";
import { pollBackstopRefresh } from "./modules/refresh.ts";
import { logResources, stopAutomaticWork } from "./modules/session.ts";
import {
  createLocalBridgeBus,
  serve,
  setProfileManager,
  wireSocketWorkers,
} from "./modules/socket.ts";
import {
  detectSleepMonitorEnv,
  installRejectionGuard,
  onSleepResume,
  reconnectAfterOutage,
  reconnectPush,
  shouldRunSleepMonitor,
  sleepMonitor,
  startSleepMonitor,
  watchdogTick,
} from "./modules/watchdog.ts";
import {
  afterLogouts,
  onLogoutCleanup,
  refuseLoginsForStop,
  removeQrImages,
  scheduleResumeRetry,
  tryResume,
} from "./modules/login.ts";
import { claimInstance } from "./modules/instance.ts";
import { restoreRestriction } from "./modules/restriction.ts";
import {
  enableNotices,
  flushNoticesFile,
  forgetNoticeHistory,
  noticesSince,
  subscribeNotices,
} from "./modules/notices.ts";
import { startWeb, type WebHandler } from "./web/server.ts";
import { parseHttpsSetting } from "./web/tls.ts";
import { notifyStateWritten } from "./web/bridge.ts";

/** Held for the life of the process: closing it would release the gate. */
let instanceLock: Deno.FsFile | null = null;

async function main() {
  installRejectionGuard();
  let stopping = false;
  // Deno reserves SIGUSR1 for the inspector. Register SIGUSR2 before any
  // startup await, including the remote proxy's long-lived main loop.
  if (PROFILE !== DEFAULT_PROFILE && Deno.build.os === "linux") {
    Deno.addSignalListener("SIGUSR2", () => {
      if (!stopping) void reconnectPush("resume");
    });
  }
  // The first state write happens before token storage can be inspected. Mark
  // it as transient so a panel holding unresolved sends does not mistake a
  // daemon restart for an explicit logout.
  setLoginState({ status: "starting", attempt: "resume" });
  // The state dir holds the session token: create it private rather than
  // leaving it 0755 until the chmod below catches up.
  await Deno.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
  await Deno.mkdir(AVATAR_DIR, { recursive: true }); // and MEDIA_DIR with it
  // Before anything else touches the state dir: a second daemon must not
  // resume the stored session, rewrite state.json or take over the socket.
  instanceLock = await claimInstance(LOCK_PATH);
  if (!instanceLock) {
    console.error(
      `enil: another daemon already holds ${LOCK_PATH}; refusing to start ` +
        `a second one on the same session`,
    );
    Deno.exit(1);
  }
  // Under the lock, before anything opens the session store.
  await sweepSessionLeftovers(STORAGE_PATH).then(
    (n) => n && console.log(`[storage] removed ${n} interrupted write(s)`),
    (error) =>
      console.error(
        `[storage] session leftover sweep failed: ${errorLine(error)}`,
      ),
  );
  await sweepStateLeftovers(STATE_DIR).then(
    (n) => n && console.log(`[state] removed ${n} interrupted temp file(s)`),
    (error) =>
      console.error(
        `[state] temp leftover sweep failed: ${errorLine(error)}`,
      ),
  );
  // A login the last run's exit cut short left its QR on disk.
  await removeQrImages();
  const remote = await resolveRemoteStartup({
    envUrl: Deno.env.get("ENIL_REMOTE_URL") ?? "",
    envKey: Deno.env.get("ENIL_REMOTE_KEY") ?? "",
    profile: PROFILE,
    stateDir: STATE_DIR,
  });
  if (remote) {
    await runRemoteProxy({
      remoteUrl: remote.url,
      remoteKey: remote.key,
      profile: remote.profile,
      stateDir: STATE_DIR,
      sockPath: SOCK_PATH,
      statePath: STATE_PATH,
      eventsPath: EVENTS_PATH,
    });
    return;
  }
  await recoverClipboardStages().catch((error) =>
    console.error(`[clipboard] stage recovery failed: ${errorLine(error)}`)
  );
  await loadAvatarIndex();
  // Before the first writeState(): a boot that published the list unstamped
  // would put every hidden row back on screen for one refresh.
  await loadHidden();
  // Same reason: pinned and muted rows and categories are stamped by the
  // first write too.
  await pinnedChats.load();
  await mutedChats.load();
  await categoryStore.load();
  await draftStore.load();
  await localDeletes.load();
  await finishInterruptedDeletes({
    localDeletes,
    messagesDir: MESSAGES_DIR,
    mediaDir: MEDIA_DIR,
    forgetIndexed: messageIndex.deleteChat,
  });
  // Before the socket opens and before the resume: a refusal an earlier run
  // recorded must be in force before anything can log in, or a login that
  // succeeds first would be marked restricted after the fact.
  restoreRestriction();
  await Deno.chmod(STATE_DIR, 0o700).catch(() => {});
  await Deno.chmod(STORAGE_PATH, 0o600).catch(() => {});
  try {
    hydrateEventLog(eventLog);
  } catch (e) {
    console.error(`[events] hydrate failed: ${errorLine(e)}`);
  }
  await writeState();

  await Deno.remove(SOCK_PATH).catch(() => {});
  const listener = Deno.listen({ transport: "unix", path: SOCK_PATH });
  // A failed accept, such as EMFILE when the web page holds every descriptor,
  // ends the iteration but not the listener. Unhandled, it would end the
  // daemon through the rejection guard, so accept again after a pause.
  (async () => {
    for (;;) {
      try {
        for await (const conn of listener) serve(conn).catch(() => {});
        return;
      } catch (e) {
        console.error(`[sock] accept failed: ${errorLine(e)}`);
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
  })();
  console.log(`enil: ${STATE_PATH} + ${SOCK_PATH}`);
  debugLog.capture("info", "boot", "daemon ready", {
    profile: PROFILE,
    logLevel: LOG_LEVEL,
  });
  let profileManager: ProfileManager | null = null;
  let webHandler: WebHandler | null = null;
  if (PROFILE === DEFAULT_PROFILE) {
    profileManager = new ProfileManager({
      baseStateDir: BASE_STATE_DIR,
      spawner: defaultProfileSpawner(
        BASE_STATE_DIR,
        new URL("./daemon.ts", import.meta.url).pathname,
      ),
      onRemoved: (name) => {
        void webHandler?.removeProfile?.(name);
      },
    });
    setProfileManager(profileManager);
    await profileManager.startAll().catch((e) =>
      console.error(`[profiles] startup failed: ${errorLine(e)}`)
    );
  }
  wireSocketWorkers();
  // The web page bridges onto the socket above, so it starts after it.
  const webAddr = Deno.env.get("ENIL_WEB_ADDR");
  if (webAddr) {
    const httpsRaw = Deno.env.get("ENIL_WEB_HTTPS");
    const httpsCfg = parseHttpsSetting(httpsRaw);
    if (httpsCfg.invalid) {
      console.error(
        `[web] invalid ENIL_WEB_HTTPS=${httpsRaw}; disabling HTTPS`,
      );
    }
    let latestStateSnapshot: { text: string; state: unknown } | null = null;
    setStateSink((text, state) => {
      if (typeof text === "string" && state !== undefined) {
        latestStateSnapshot = { text, state };
      }
      notifyStateWritten(STATE_PATH);
    });
    enableNotices();
    void startWeb({
      addr: webAddr,
      key: Deno.env.get("ENIL_WEB_KEY"),
      tailscaleLogin: Deno.env.get("ENIL_WEB_TAILSCALE_LOGIN"),
      publicOrigin: Deno.env.get("ENIL_WEB_PUBLIC_ORIGIN"),
      accessTeam: Deno.env.get("ENIL_WEB_ACCESS_TEAM"),
      accessAud: Deno.env.get("ENIL_WEB_ACCESS_AUD"),
      mcpClientId: Deno.env.get("ENIL_WEB_MCP_CLIENT_ID"),
      https: httpsCfg.enabled,
      httpsPort: httpsCfg.port,
      stateDir: STATE_DIR,
      notices: { since: noticesSince, subscribe: subscribeNotices },
      profiles: profileManager ?? undefined,
      localBus: createLocalBridgeBus(),
      mcp: {
        protocolVersions: MCP_PROTOCOL_VERSIONS,
        handle: createMcpHandler({
          baseDir: BASE_STATE_DIR,
          policy: {
            lockedProfile: null,
            readOnly: false,
            draftOnly: false,
            allowChats: null,
            rateLimitPerMin: 0,
          },
          hostFiles: false,
        }),
      },
      readStateMemory: () => latestStateSnapshot,
      onLog: (level, scope, msg, data) =>
        debugLog.emit(level, scope, msg, data),
      onReady: (handler) => {
        webHandler = handler;
      },
    }).catch((e) => {
      const err = errorLine(e);
      console.error(`[web] failed: ${err}`);
      debugLog.capture("error", "web", "web server failed", errorSummary(e));
    });
  } else if (PROFILE !== DEFAULT_PROFILE) {
    // Child profiles persist their notice ring so the parent web server's
    // WebPushManager applies the exact same notify()/notifyCall() policy.
    enableNotices(NOTICES_PATH);
  }
  onLogoutCleanup(forgetNoticeHistory);

  // Listening before the resume below, so a signal during the write that
  // empties notices.json after it flushes that write instead of killing it.
  // A signal during the resume itself exits before it can tell whether a
  // session is stored, and the next start empties the file.
  const stop = () => {
    if (stopping) return;
    stopping = true;
    // Before anything else: a resume in flight or a retry about to fire must
    // not reach LINE inside the exit cap below.
    refuseLoginsForStop();
    debugLog.emit("info", "stop", "daemon stopping");
    stopAutomaticWork();
    profileManager?.close();
    // The dbus-monitor child does not share our process group under systemd,
    // so it has to be killed explicitly or it outlives the daemon.
    try {
      sleepMonitor?.kill("SIGTERM");
    } catch { /* already gone */ }
    // A socket someone already removed must not throw here: that would skip
    // the store flush below and die with an uncaught error instead.
    try {
      Deno.removeSync(SOCK_PATH);
    } catch { /* already gone */ }
    // Store appends coalesce for 150ms; a signal inside that window would
    // drop records the daemon already confirmed it had seen. A send's
    // binding is written the same way, and a client reconnecting after the
    // restart needs it. notices.json writes wait up to 250ms too, and the one
    // a logout schedules is what empties it. Settled, not all: one failed
    // flush must not cut the others short. The timer caps the wait so a
    // stalled write cannot hold the process past it.
    void Promise.allSettled([
      messageStore.flush(),
      sentRequests.flushed(),
      flushNoticesFile(),
      flushStateFiles(),
      debugLog.close(),
    ]).then((results) => {
      for (const result of results) {
        if (result.status === "rejected") {
          console.error(`[stop] flush failed: ${errorLine(result.reason)}`);
        }
      }
    })
      // Then every logout, under the same cap; see afterLogouts(). A
      // logout's cleanup schedules the write that empties notices.json,
      // hence the flush after each.
      .then(() => afterLogouts(flushNoticesFile))
      .catch((error) =>
        console.error(`[stop] flush failed: ${errorLine(error)}`)
      )
      .finally(
        () => {
          messageIndex.close();
          eventLog.close();
          Deno.exit(0);
        },
      );
    setTimeout(() => Deno.exit(0), 2_000);
  };
  Deno.addSignalListener("SIGINT", stop);
  Deno.addSignalListener("SIGTERM", stop);

  const resumed = await tryResume();
  // A stop under way while startup awaited: start nothing it would not wait
  // for -- a resume retry would reach LINE inside the 2 s exit cap, and a
  // dbus-monitor started now would outlive the daemon.
  if (stopping) return;
  if (resumed === "none") {
    // Nothing stored: sit at "idle" so the panel shows its login button.
    // A QR is only worth minting when someone is holding a phone.
    // No account, so no notices: empty a notices.json an earlier boot left
    // (its titles and previews stay on disk otherwise until a next notice).
    forgetNoticeHistory();
    await setLogin("idle", { attempt: "resume", settled: true });
  } else if (resumed === "error" && String(login.reason) === "network") {
    scheduleResumeRetry();
  }
  // Nothing below awaits, so this check covers all of it.
  if (stopping) return;

  setInterval(writeStateHeartbeat, HEARTBEAT_MS / HEARTBEAT_CHECKS);
  // Sweep once at startup to catch what expired while we were down, then on an
  // interval. A failed sweep must never take the daemon with it.
  const sweep = () => {
    sweepMedia(
      MEDIA_DIR,
      Date.now(),
      MEDIA_RETENTION_MAX_AGE_MS,
      MEDIA_RETENTION_MAX_BYTES,
    ).catch(() => {});
    sweepAlbumMedia(
      undefined,
      Date.now(),
      MEDIA_RETENTION_MAX_AGE_MS,
      MEDIA_RETENTION_MAX_BYTES,
    ).catch(() => {});
    sweepMedia(IMAGE_DIR).catch(() => {});
    sweepAvatars().catch(() => {});
    sentRequests.prune();
  };
  sweep();
  setInterval(sweep, MEDIA_SWEEP_MS);

  setInterval(watchdogTick, WATCHDOG_MS);
  // A chat list that recovers from network failures proves the network is
  // back; push should not wait minutes for the watchdog to notice.
  setOnRefreshRecovered((reason, lastFailureAt) => {
    if (reason === "network") {
      debugLog.emit(
        "info",
        "watchdog",
        "refresh recovered; reconnecting push",
        {
          reason,
        },
      );
      reconnectAfterOutage(lastFailureAt);
    }
  });
  setInterval(() => {
    logResources();
    const { rss, heapUsed, external } = Deno.memoryUsage();
    debugLog.capture("info", "resources", "memory snapshot", {
      rss,
      heapUsed,
      external,
    });
  }, POLL_MS);
  setInterval(() => void pollBackstopRefresh(), POLL_MS);
  // logind exists only on Linux. Headless non-loopback servers without battery,
  // portable DMI chassis, or Wayland sessions skip dbus-monitor; child
  // profiles receive parent wake notifications via SIGUSR2 (registered at the
  // top of main() before any await) instead of spawning their own monitor.
  if (PROFILE === DEFAULT_PROFILE) {
    onSleepResume(() => {
      profileManager?.notifyResume();
    });
    if (
      Deno.build.os === "linux" &&
      shouldRunSleepMonitor({
        ...detectSleepMonitorEnv(),
        isDefaultProfile: true,
        webAddr,
      })
    ) {
      startSleepMonitor();
    }
  }
}

if (import.meta.main) await main();
