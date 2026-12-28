# Architecture

[繁體中文](architecture.zh-TW.md)

omarchy-line has two halves that run as separate processes. This page
explains how they divide the work and how they recover from sleep and
network loss. The exact file formats and socket commands are in
[protocol.md](protocol.md).

## Two halves

- **The plugin** is a QML bar widget for the Omarchy shell: `Panel.qml`,
  `LinePanel.qml`, `LineWindow.qml`, `DraftWriter.qml`, `manifest.json`, and
  the `.pragma library` files `EventLog.js`, `PanelKit.js`, `DraftStore.js`,
  `DraftController.js`, and `Strings.js`. It never talks to LINE. It reads
  local JSON files and talks to one local unix socket. `EventLog.js` merges
  events and messages, `PanelKit.js` holds pure UI helpers, `DraftStore.js`
  keeps drafts, `DraftController.js` reconciles persisted ambiguous sends, and
  `Strings.js` holds the UI text in both languages. `Panel.qml` holds the
  state machine, socket, `FileView` wiring, drafts and focus management.
  It moves one content tree between `LinePanel` and `LineWindow` to preserve
  the editor and scroll positions. `qml/` contains `LoginPane`,
  `MessageDelegate`, `StickerPicker`, `StickerCell`, `Lightbox` and shared
  avatar, image and wheel components. Each gets the panel explicitly.
  Message delegates use a stable row key to read the current `RowModel`.
- **The daemon**, `enil`, is the half that logs in to LINE. It is a Deno
  program. `daemon/daemon.ts` is the composition root; `daemon/modules/`
  contains the application and domain modules (including pure DI config and
  service assembly `config.ts` / `services.ts`, canonical storage primitives
  `jsonl.ts` / `sqlite.ts`, `media-rules.ts`, `media-backfill.ts`, `history.ts`,
  `mediacommands.ts`, shared error classification/text helpers `text.ts`, and
  focused socket command handlers `*commands.ts`); root-level leaf modules
  provide shared infrastructure, structured wire errors (`wire-errors.ts`),
  agent control helpers (`ctl-core.ts`), and the thin remote proxy
  (`proxy.ts`, `proxy-config.ts`, `proxy-media.ts`, `proxy-mirror.ts`,
  `proxy-commands.ts`); and `daemon/web/`
  is a self-contained Web adapter (`server.ts`, `assets.ts`, `https.ts`,
  `bridge.ts`, `state-feed.ts`, `event-replay.ts`, `files.ts`, `media-sniff.ts`,
  `transcode.ts`, `uploads.ts`,
  `push.ts`, `push-store.ts`, `push-watchers.ts`, `auth.ts`, `tailscale.ts`,
  `cloudflare-access.ts`, `mcp.ts`,
  `tls.ts`, `notices.ts`, `http.ts`, `shared.ts`, plus `public/js/*` including
  `message-node.js` and `view-messages.js`).
- **The TUI**, `enil-tui`, under `tui/src/`, connects to the same local Unix
  socket and `state.json` contract (`lib.rs` exposing `client` and `model`,
  plus `main.rs`, `app/{mod,sidebar,chat,composer,updates}.rs`, `keymap.rs`,
  `mouse.rs`, and `ui/{mod,sidebar,chat,composer,overlays}.rs`).
  The dependency rule is stated as `importer → dependency`, not
  as an up/down directory rule. `daemon/bridge-contract.ts` contains the
  dependency-free bridge contract between the daemon's in-process bus and the
  Web adapter, including shared command admission policy. LINE's refresh token
  rotates on every login, so only one process may
  hold the session at a time. The daemon takes an advisory lock on
  `~/.local/state/enil/lock` through Deno's `FsFile.tryLock` at startup, and a
  second daemon on the same state directory exits instead of sharing the
  session. The `flock` command is not needed.

The name `enil` is "LINE" spelled backwards.

The daemon talks to LINE through [linejs](https://github.com/evex-dev/linejs),
vendored as a git submodule. [vendoring.md](vendoring.md) explains the fork.

## Import boundaries

Arrows show selected production imports. `daemon.ts` assembles both sides.
The socket and Web adapters share two dependency-free modules for admission,
wire types and error handling. Browser code has its own module graph.

```mermaid
flowchart LR
  root[daemon.ts] --> socket[modules/socket.ts]
  root --> server[web/server.ts]
  server --> bridge[web/bridge.ts]
  socket --> contract[bridge-contract.ts]
  bridge --> contract
  socket --> errors[wire-errors.ts]
  bridge --> errors
  bridge --> feed[web/state-feed.ts]
  bridge --> replay[web/event-replay.ts]
  replay --> contract
  services[modules/services.ts] --> store[modules/store.ts]
  services --> index[modules/index.ts]
  index --> lifecycle[modules/index-lifecycle.ts]
```

Run `deno task lint:architecture` in `daemon/` after changing these boundaries.
The [development guide](development.md) lists the failure cases that require
runtime tests.

## How the halves talk

The daemon stores four state artifacts in `~/.local/state/enil/` (or
`$XDG_STATE_HOME/enil/`), and the panel reads the relevant files and socket:

- `state.json` holds the login state, the chat list, and unread counts. The
  daemon checks for unpublished list or refresh changes every 30 seconds.
  An idle daemon writes one complete snapshot every 90 seconds. The Web
  bridge forwards each new `heartbeatSeq` even after a recent chat change.
- `events.json` is a ring of the newest 200 live events: new messages, reads,
   reactions, unsends, and edits.
- `eventlog.db` is the durable SQLite event log. The daemon restores the event
  sequence and recent ring from it; the JSON ring remains the file-based
  catch-up projection for the QML panel, standalone Web servers, and remote
  proxy. The embedded Web bus can catch up from SQLite with its stream cursor.
- `sock` is a unix socket. The panel sends one JSON request per line and gets
  one JSON reply per line. While the panel is connected, the daemon also
  pushes each new event over the socket, so new messages appear within a
  second. `events.json` is the catch-up path after the socket drops.

`captureSession()` binds a command to its original client and generation.
Its `commit` callback publishes synchronous changes only while that pair is
current. Recheck before the next publication after any await. A completed
send keeps its outcome after logout, but cannot revive a chat or approve a
draft on the next account. Queries also check ownership before looking up
names. Automatic work must additionally retain its original abort signal.

`eventlog-clear.ts` protects replay across account changes. It creates an
empty `eventlog.db.clear-pending` marker before clearing SQLite with full WAL
synchronization. It removes the marker and syncs the directory before accepting
new events. If cleanup fails, the next access retries it. A new QR login
checks cleanup again before committing credentials, including after a restart
where storage had prevented both the marker and the database write. If startup
cannot read the sequence, live events can still reach clients. Once the log is
available the daemon leaves a gap for those events and resumes above the last
durable sequence.

The daemon uses SQLite for cold history pages and single-message lookups.
`history_rows` stores merged messages with a decimal sort key. `history_sources`
records the size, timestamp and inode of each source file. A successful JSONL
append folds its batch and advances the file markers in one SQLite transaction.
Search updates remain immediately visible. An older search-only database gains
the page tables during the next account scan. An unexpected file change requires
replaying that chat because the earlier bytes may also have changed.
Reconciliation skips a chat with pending writes to avoid restoring an older
version over a live recall. Each profile retains at most two recent SQLite
pages with at most 100 rows and 128 Ki UTF-16 code units per page. Index
writes invalidate both pages.

`index-lifecycle.ts` tracks pending writes and repairs separately for each
account and chat. A rolled-back search update cannot advance the archive
stamp. A failed JSONL append invalidates the loaded cache and hides the affected
search rows until reconciliation. The store keeps minimal recall and deletion
markers in memory for the next append or explicit flush. Other failed writes
require a fresh fetch. An interrupted read stays eligible for a retry.

JSONL remains the recovery archive. Pending writes, a stale or unavailable
index, unsupported ids or a local visibility filter can require file replay.
The store scans files over 64 KiB in chunks and applies edits, recalls and
deletions in order. Each store
retains up to 64 chats with up to 8,000 ordered messages per chat. A 24 MiB
budget estimates the serialized size of live records plus 96 bytes per entry.
The store evicts the least recently used idle chats first. Pending writes and
compaction can temporarily exceed the budget. A chat larger than the budget
is served without keeping its index after the work finishes.

The parent process shares the Web gateway and browser push delivery across
profiles. Keep each profile's LINE session, keys, restriction state, event
sequence, media and message caches in its own process and state directory.
Combining those processes would require isolating every module-level cache
and would enlarge the impact of a crash. Compare per-profile `[resources]`
samples and cache misses before changing those boundaries.

When `state.json`'s `updatedAt` has not moved for 3 minutes, the panel shows
`DAEMON OFFLINE`. In remote proxy mode it shows `REMOTE HOST OFFLINE` and a
**Retry** button.

The web page ([web.md](web.md)) is one more client of the daemon, not a third
session owner. When `ENIL_WEB_ADDR` is set, the daemon also serves
`daemon/web/`. The default profile uses the in-process bridge bus; standalone
servers and named child profiles use the profile's Unix socket. Both paths
share the command, reply, session-capture, and queue-admission contract. Their
v2 event cursors use the durable SQLite log. The embedded bus reads it directly.
The socket bridge queries the profile's `events` command over a short-lived
connection while live pushes queue on the original connection. A gap requires
a history reload. Legacy clients still use `events.json`. After an
atomic `state.json` write, the embedded daemon immediately notifies a shared
feed; standalone servers use a 500 ms poll for external file changes.
Intermediate snapshots may be skipped. Large chat lists use versioned row
patches when smaller for pages that negotiate the state-delta subprotocol;
older pages continue to get full snapshots. Each connection starts with a
full snapshot and reconnects if a patch has no matching base. The bridge
applies Web-specific allowlists, upload ownership, and clipboard restrictions
before forwarding allowed commands.
`bridge.ts` manages sockets, command admission and upload ownership.
`state-feed.ts` shares snapshot reads across subscribers, tracks the delta
base and verifies that the account is still current before replay.
`event-replay.ts` parses offered cursors and validates the returned sequence
before building the frames. An invalid replay triggers reconciliation.

Each Web page shares one `sync-engine.js` instance across the connection and
controllers. It tracks the first snapshot for each socket, validates the event
cursor and decides which reads to repeat after recovery. A confirmed cursor
can save a history or draft read for up to 30 seconds. An interrupted member
lookup can resume independently. `connection.js` owns timers, probes and
pending commands. The controllers apply the decisions and check for local
edits before reusing drafts.

`draft-sync.js` owns pending writes, echo suppression and reconciliation of
shared drafts. A local write uses the same dispatch path whether triggered by
a timer, a hidden page or a reconnect. Live suggestion changes are applied in
order over a delayed list response. `controller-composer.js` owns the editor,
mentions and suggestion actions. `preview-loader.js` handles preview requests,
cache invalidation and retries. It discards callbacks from retired chats and
keeps deferred invalidations until the transport is ready.

The bridge caps concurrent WebSockets at 32, refuses the daemon host's
clipboard commands, and accepts `sendFile` paths only from web uploads.
Each browser keeps its own drafts and unconfirmed sends in local storage.
The page reconciles chat and message rows by key, retaining unchanged DOM
nodes across updates.
The web server checks `Host` against `ENIL_WEB_ADDR` and rejects browser
sign-ins marked `cross-site` or `same-site` by `Sec-Fetch-Site`; see
[web.md](web.md#known-limitations) for the HTTP limitation.
If descriptor exhaustion stops the web listener, it retries. The daemon socket
also retries a failed accept, so freeing descriptors allows service to resume.

## Chat list sectioning

The daemon owns shared chat preferences (`pinned`, `muted`, and
`categories.json`), while each interactive client intentionally renders its own
section order for its layout:

- **QML panel**: categories -> uncategorized -> official accounts (ignores
  `pinned`; categories serve as top placement in the compact dropdown).
- **Web UI**: pinned -> categories -> uncategorized -> official accounts.
- **TUI (`enil-tui`)**: pinned -> categories -> groups -> direct messages ->
  official accounts.

## Keeping the daemon running

The systemd user unit `daemon/enil.service` uses `Restart=always`, so any exit
brings the daemon back after 5 seconds. The panel also checks an offline
state every 15 seconds. It waits for the `state.json` reload to finish and
requests recovery only if that result is still offline. A newly created
state directory therefore recovers without restarting a healthy daemon. The
systemd unit sets `LimitNOFILE=8192`; the macOS launchd plist requests soft
and hard `NumberOfFiles` limits of 8192.

`DaemonSupervisor.qml` is a singleton shared by every panel and screen. It
coalesces recovery requests, with a 45-second automatic cooldown and a
3-second manual guard. First it sends a local socket `ping`. Any matching
reply, including a refusal from an older daemon, cancels recovery. No LINE
request is made. If the probe fails, it queries systemd: an inactive or
failed unit gets `start`, not `restart`. An active PID must fail probes for
at least 10 seconds before it gets one `restart`. A changed PID or a systemd
transition resets that grace period. Failed status queries never authorize
a service operation. Each recovery attempt can issue at most one operation.

The open panel still retries its own socket every 1.5 seconds and requests
shared recovery after seven failed attempts. Closing one panel does not
cancel another panel's recovery or give it a separate cooldown.

`daemon/enil-run.sh` is the unit's `ExecStart`. It does these steps in
order:

1. It checks the linejs submodule with `git submodule status`. If the
   submodule was never checked out, or is checked out at a commit other than
   the one this checkout pins, the script prints the two `git submodule`
   commands that fix it and exits with code 78. Outside a git checkout, it
   checks that `daemon/vendor/linejs` has files, and exits with code 78 if it
   is empty.
2. It runs the compiled `enil` binary if `enil.rev` matches the checkout's
   source fingerprint and binary hash. The fingerprint covers file names and
   contents under `daemon/`, including modules, vendored sources, configuration
   and lockfiles. A missing, legacy or failed fingerprint falls back to source.
3. Otherwise it looks for `deno` on `PATH`, then at `~/.deno/bin/deno`. A user
   unit gets systemd's `PATH`, not your login shell's, so the second location
   covers the upstream Deno installer. If it finds neither, it exits with code
   127.
4. It runs `daemon.ts` with `deno run` and the permissions from
   `daemon/enil-flags.sh`.

A failed start does not stop the unit. `Restart=always` starts it again every
5 seconds, so the same message repeats in the journal until you fix the cause.
The checks exist because the alternative is a restart loop on an import error
that names a file inside `vendor/`.

On macOS, `daemon/enil.plist` runs the same launcher as a launchd agent. Its
`KeepAlive` and 5-second `ThrottleInterval` restart an exited daemon. The
agent's `PATH` includes Apple Silicon Homebrew and its output goes to
`~/Library/Logs/enil/enil.log`. See [web.md](web.md#run-it-on-a-mac) for setup
and for stopping the agent.

## Deno permissions

`daemon/enil-flags.sh` defines the daemon's Deno permissions in one place.
`enil-run.sh` uses it for `deno run`, and `deno task build` uses it for
`deno compile`, so the source run and the binary cannot drift apart.
`permissions_test.ts` boots `daemon.ts` with exactly this set. Only the
development tasks `deno task test`, `deno task no-any`, and the benchmarks
still use `-A`.

- `--allow-net` has no host list. LINE's hosts would be enough for talk and
  push, but FLEX messages and link previews fetch images from whatever HTTPS
  URL the message carries (`imagecache.ts`). That set is not known in
  advance.
- `--allow-read` has no path list. **Send file** accepts any path you pick in
  the panel, and the thumbnailer reads the file where it is.
- `--allow-write` covers only the state directory: `state.json`, the socket,
  the lock, the session store, decrypted media, and avatars. Every temporary
  file the daemon makes is there too, so there is no `/tmp` entry.
- `--allow-run` names the programs the daemon starts: `dbus-monitor`
  (sleep and wake, `watchdog.ts`), `wl-paste` (`clipboard.ts`),
  `ffmpegthumbnailer`, `ffmpeg` and `vips` (`video.ts` and `web/files.ts`;
  `vips` decodes tiled HEIC photos, which FFmpeg before 8.1 cannot), `omarchy-shell`
  and `notify-send` (`notify.ts`), the Tailscale CLI (`web/tailscale.ts`) for
  optional owner authentication (inside `Tailscale.app` on macOS), plus `deno`,
  `enil`, and (when set by `enil-build.sh` / `enil-run.sh`) the resolved
  daemon executable path (`ENIL_RUN_SELF`) for multi-profile child spawning even
  when `enil` or `deno` is outside `PATH`.
- `--allow-env` names the variables that `modules/env.ts` reads: `HOME`,
  `XDG_STATE_HOME`, `ENIL_DEVICE`, `ENIL_LEGY`, `ENIL_INCREMENTAL`, `ENIL_CHAT_LIMIT`,
  `ENIL_PUSH_STALE_MS`, `ENIL_REQUEST_TIMEOUT_MS`, `ENIL_LINE_IPV4`,
  `ENIL_MEDIA_MAX_AGE_DAYS`,
  `ENIL_MEDIA_MAX_MB`, `ENIL_MEDIA_AUTO_DOWNLOAD`,
  `ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB`, `ENIL_READ_RECEIPT_MODE`,
  `ENIL_WEB_ADDR`, `ENIL_WEB_KEY`, `ENIL_WEB_TAILSCALE_LOGIN`,
  `ENIL_WEB_PUBLIC_ORIGIN`, `ENIL_WEB_ACCESS_TEAM`,
  `ENIL_WEB_ACCESS_AUD`, and `ENIL_WEB_MCP_CLIENT_ID`. It also names
  `Q_DEBUG` and `NODE_DEBUG`. Two npm dependencies read them through Node's
  `process.env`, which throws for an unlisted name, and the daemon does not
  boot without `Q_DEBUG`.
- There is no `--allow-sys`. If a dependency ever needs a system API,
  `permissions_test.ts` fails and names it.

`enil-flags.sh` computes the state directory from `XDG_STATE_HOME` the same
way `modules/env.ts` does. A compiled binary keeps both that directory and
the resolved executable path (`ENIL_RUN_SELF`, passed by `enil-build.sh` for
spawning child profile daemons) from the location where `deno task build` ran.
If you move `XDG_STATE_HOME` or move the checkout/plugin directory after the
build, rebuild the binary so its permissions match the new location.
`enil-run.sh` falls back to `deno run` only when `enil.rev` is stale, not when
the directory moved.

State and resolved executable paths may contain spaces. They cannot contain a
newline or comma: the shell and Deno use those characters to separate flags and
permission paths. The launcher rejects such paths before starting Deno.

## When LINE restricts the account

`ABUSE_BLOCK`, `BANNED`, and `EXCESSIVE_ACCESS` mean that LINE refused the
account, not one request. Nothing the daemon retries on its own can change
that answer, and retrying is what turns a rate limit into a ban. When any LINE
call fails with one of these codes, `haltForRestriction` in
`daemon/modules/restriction.ts` stops every automatic path: the poll, the
refresh retry, the watchdog reconnect, the reconnect after wake, and the push
loop. It writes one journal line and publishes the link in `state.json` as
`push: "down"` with `reason: "restricted"` and the code (see
[protocol.md](protocol.md)).

`session.ts` gives automatic work a shared `AbortSignal` for the current
client and generation. A restriction cancels that signal synchronously. A
manual lift lets new work acquire a fresh signal, so a pending refresh cannot
publish its old snapshot or start another key lookup. Refresh timers and push
reconnect waits use the same signal. Media backfill stops scanning and drops
its download subscriptions. A shared download stops when its last subscriber
leaves. A late refusal still applies to the same account, even after a lift.
Changing the client or generation cancels prior work. Shutdown also prevents
new work from acquiring a live signal.

The panel shows the link as its notice line, with a **Retry** button:

- English: `LINE restricted this account (EXCESSIVE_ACCESS); connection paused`
- Traditional Chinese: `LINE 限制了這個帳號（EXCESSIVE_ACCESS），已暫停連線`

If a login attempt fails with one of these codes, the login screen shows
`LINE restricted this account — log in later`, and the daemon keeps the
stored credentials and waits.

Only you can lift the halt. The Retry button runs a manual sync, and a
login lifts it too. The daemon keeps the session while it waits: it does not
revoke the token, and the chat list and your drafts stay. Ending the session
would force a new QR scan over what may be a one-hour rate limit.

The halt survives a restart. `haltForRestriction` writes `restriction.json`
(the code and the time) before it returns, without an await, so the fatal
exit on an unhandled rejection or a stop right after it cannot lose it. Only
the lift removes the file: a login that succeeds, a manual sync, or a user's
logout, the last one after its teardown has cleared the token. A failed
login's cleanup runs the same teardown and keeps the file, and so does a
logout that could not delete the token from `storage.json`: the next start
would otherwise resume that token into the restricted account. At the next start, `restoreRestriction` reads it
back before the socket opens, and the resume then answers `error` with
`reason: "restricted"` without sending a request: the login screen shows the
same `log in later` text, there is no automatic retry, and logging in is the
way back. A file that cannot be read or parsed counts as a restriction. A
login or resume that LINE refuses with one of these codes is recorded the
same way, before the failed attempt's cleanup reaches its first await, so a
stop during the cleanup cannot lose it and the next start does not send it
again.

The halt ends linejs' push loop, not only its event stream. linejs runs that
loop for as long as the client holds a token, and the daemon keeps the token.
So the halt replaces the client's push connect step with one that fails with
the same refusal, and it closes the open connection. The loop's next connect
attempt fails without contacting LINE, and the loop exits. A manual sync or a
login puts the original connect step back and starts a new loop.

While LINE refuses the account, the daemon makes no LINE request on its own.
What you do in the panel still goes to LINE, such as a message you send or a
chat you open. If LINE refuses that request, the panel shows LINE's error.

Permanent authentication codes (`NOT_AUTHORIZED_DEVICE`, `AUTHENTICATION_FAILED`,
`V3_TOKEN_CLIENT_LOGGED_OUT`) on Talk sync clear the expired token and end the
push loop without backoff. Any other non-restricted Talk sync refusal (such as
`MAINTENANCE_ERROR` or `MUST_REFRESH_V3_TOKEN`) leaves no successor request, even
if the connection keeps receiving pings: the daemon marks the link down and
linejs closes that stream (`MUST_REFRESH_V3_TOKEN` triggers one token refresh
before reconnecting). The same producer retries from the saved revision after 4,
8, 16, 32 and then 60 seconds. During retries, pings keep the transport clock
current. Only a successful Talk sync restores the link and resets the delay.
`NOT_AVAILABLE_USER` can come from the target of one request, such as a send to
a deleted account. `ACCOUNT_NOT_MATCHED` belongs to the login flow. Both fail
only the request that got them.

## Sleep and disconnects

While a laptop sleeps, LINE's push connection half-opens: the kernel still
sees ESTABLISHED, but the daemon stops receiving anything. On Linux the primary
daemon listens for logind's `PrepareForSleep`. Three seconds after wake it
reconnects and sends `SIGUSR2` to child profiles. Deno reserves `SIGUSR1` for
its inspector. Children share the primary's monitor. A server listening on a
non-loopback address skips `dbus-monitor` if it has no battery, portable
chassis or Wayland session.

Every daemon checks once a minute for more than three minutes of silence on
the push connection. It reconnects with a backoff starting at 1 s and capped
at 60 s. When the chat list recovers from network failures, the network is
back, so a push link that has been quiet for over 45 s is rebuilt right away
instead of waiting for that check. A full chat-list refetch also runs as a backstop every 5 minutes when degraded or dirty, relaxing to 30 minutes while push and refresh stay healthy.
Errors the push connection throws with nobody listening are journaled as
`[unhandled]`. Anything judged a network problem takes the reconnect path
above and does not restart the daemon. Anything else is journaled the same way
but still lets the daemon exit for systemd to restart. That case is the daemon's
own bug, and running on would only serve stale state.

**The linejs pusher loop dying outright is a different path**: when it cannot
connect it errors both shared streams at once, the `for await` inside
`listen()` ends, and no event arrives again until someone calls `listen()`
once more (upstream v3.4.1 states that is the caller's job). The daemon spots
this on the `log` channel via `LegyPusherError` and decides by `poll.islisten`:
linejs clears it in `finally`, so only the pass where the loop truly ended
reads false. A single message failing to decrypt, or an `InitAndRead` failure
linejs itself sleeps 4 s and retries, reports the identical type while the
loop is alive. Reconnecting then would just fight over `conns[0]`, so those
two are journaled and the connection left alone. A real death zeroes the push
clock and hands back to the same watchdog above (no second backoff): one
failure writes two `LegyPusherError` lines (one from the pusher, one from the
`for await` after the streams errored) that share one backoff gate, so only
one reconnect happens. Before this, the only detector was the three-minute
quiet check.

Every request to LINE also has a header wait cap: 30 s normally, 180 s for the
obs upload host (uploads answer headers only after the whole body is sent).
A QR or PIN login poll carries `x-lst`, the time the server holds it open
while it waits for the phone. That poll gets its `x-lst` plus 15 s. The
observed 2 × 150 s login failed after 60 s under the old 30 s cap.
Only exhaustion at the library's QR/PIN polling boundary produces
`QR_POLLING_EXPIRED` and the panel's `qr_expired` advice. Network timeouts
elsewhere, including the profile request after a scan, stay network errors.
The cap bounds headers, not bodies, so the push connection and media downloads
with hours-long bodies are never cut by this header timer. This layer is an
additional bound; the pinned linejs transport now forwards its caller's abort
signal as well. An older transport rebuilt the request and dropped that
signal, which meant no timeout at all. After a laptop woke, the keep-alive
connection was long dead while the kernel disagreed, and one chat-list request
sat there for ten minutes blocking every refresh behind it. Now the worst case
is a 30 s failure plus an automatic refetch 15 s later, without waiting for the five-minute degraded-state backstop poll. Tune with `ENIL_REQUEST_TIMEOUT_MS` (milliseconds).
A timed-out request also retires the connection it used, so the next request
opens a new one. Without that, a brief network drop that changed the host's
address left every request on the dead connection until the kernel gave up on
it: sends failed for minutes, while push could still deliver if it happened to
be on another connection. Only a timeout before the response headers retires
the connection; when a body stalls instead, one more request may have to time
out first. The timed-out request itself is never sent again, and requests and
streams already open on the retired connection keep running. Avatars and
sticker lists use a second connection with the same rule, so a slow image host
does not retire the one used for messages.
The timeout itself (`TimeoutError`/`AbortError`) counts as a network problem
and takes the same path as a severed connection: previously it was classified
as an unknown error, where a single timed-out request nobody answered was
enough to kill the daemon for a systemd restart.

Both layers above are automatic but both make you wait: the watchdog checks
once a minute, and the backstop poll runs every five minutes when degraded or dirty (or thirty minutes while healthy). To skip the wait, press **Sync** in
the controls beside the list search box, or below it when the list is narrow
(keyboard `r`, or click the "LINE link down, reconnecting" line under the
title). It rebuilds the push connection and refetches the chat list
immediately, re-reading the open conversation too. The button
reads "Syncing…" while working, usually settling on "Synced HH:MM" within
seconds (if a refetch was already in flight it waits out that round and the
button stays on "Syncing…" meanwhile). A failure prints its reason
(`Sync failed: Can't reach LINE — try again later` and similar), never
silence. The refetch runs independently of push recovery. If the push loop
is still running, the daemon keeps its reader so in-flight decryption stays
in order. If a restriction removed that reader, a manual sync restores it
even during the eight-second recovery window. The replacement stream buffers
incoming events until the previous reader finishes decryption and drains its
queue, so an edit cannot overtake its original. When that window ends,
`listen()` starts a new loop only if the previous one has exited. Each
attempt cancels its streams on exit and releases its pending requests.
Only incoming bytes mark the link healthy.

Every five minutes `[resources]` records process memory in bytes (`rss`,
`heapUsed`, `external`), tracked push connections, total connection attempts
for the session and pending push requests. Compare samples from the same PID
and session to track growth across reconnects.

Reconnect records live here:

```bash
journalctl --user -u enil | grep '\[push\]'
```

A manual sync appears in the journal as `[sync] requested`.

Push-driven refreshes no longer refetch the whole list either: the push itself
says which chats moved, the daemon debounces them, then issues one
"recent messages" request per affected chat and updates the rows in place,
with no sweep of every box for a few rows. It falls back to the full
`getMessageBoxes` only on login, reconnect, manual sync, a read on another
device, a rename, a burst (more than 8 chats), or a failed incremental round.
The only server-side source of unread counts lives there, and the full pass is
always the corrector. Disable the whole path with `ENIL_INCREMENTAL=0` (on by
default). With it off, every round is the original full refetch.

While push is alive none of this waiting applies: new messages, reads,
reactions and unsends reach the event ring within a second, and with the panel
open the daemon pushes each event over the already-connected socket (see the
push frames in [protocol.md](protocol.md#push-frames)). Not even the file throttle stands in the
way. When the socket drops, the panel still catches up through `events.json`.
Things that happened while disconnected stay on LINE's side and come back via
chat-list and history refetches. `events` only keeps the newest 200 entries,
and a restarted daemon renumbers from scratch (`bootId` changes), so it is the
fast path, not the only path.

## Public images

For the panel, stickers, the sticker picker, and FLEX images (including the
lightbox) are downloaded by the daemon into
`~/.local/state/enil/media/public-images/`.
QML only ever reads local files, so those image requests never enter the
shell's Qt TLS stack. Downloads of the same URL merge, at most 4 run at once,
and each is capped at 10 MiB with a 20-second timeout. The cache shares the
sweep policy of `media/`. A failed download never falls back to HTTPS from
QML.

The daemon accepts only `https://` image addresses and refuses hosts that
resolve to private addresses. The request carries no cookies and no LINE
token.

The web page loads stickers and FLEX images directly in the browser; see
[web.md](web.md#what-the-page-can-and-cannot-do).

## Media pipeline

`history` returns text and media fields first. The rows actually visible ask
the daemon for thumbnails separately. Videos only fetch thumbnails when LINE
offers a real preview URL or the path isn't encrypted chunks. An encrypted
video never degrades into downloading the whole file for one preview and
stays a 📎 attachment row.

**Avatars get their own cache**: `media/avatars/`, filenames are
`sha1(mid + that version's picture token)`. The token is included because a
new photo must mean a new filename, or the old one would sit on screen
forever. Fetches run **at most four at a time** (a cold start needs over a
hundred, and firing them all at the CDN is a fetch storm), and the rest queue.
Failures leave the field absent and never block the chat list or
messages. Only an answer without a picture is remembered as "no picture". A
download that failed (a timeout, a body that broke off, a 429 or 5xx) can be
tried again after five minutes, the next time the picture is needed. The
avatar lands in `state.json` later. Which CDN host and whether to append
`/preview` are probed once and recorded in `avatars.json`, never
re-probed. This cache **ignores age** (the contact you haven't spoken to in a
month is exactly the one whose face you need) with only a 20 MB cap, sweeping
the oldest when full.

**Clicking an image zooms inside the panel** (lightbox): it opens on the
thumbnail instantly while the original is fetched and swapped in. A failed
original keeps the thumbnail plus a hint line. Wheel zooms 1×–4× around the
cursor, drag pans while zoomed, double-click toggles 1×/2×. ←/→ (or h/l)
walks the same chat's images with a "n / N" title. `o` opens externally, Esc
or a backdrop click closes. FLEX (carousel) images are public CDN URLs.
Clicking enters the lightbox without a `download` first. That path is for
LINE's encrypted media, while public URLs are fetched into cache by `image`.

**Videos and file attachments (the 📎 row) close the panel first, then open
externally**: the panel issues one `download`, the daemon returns the original
path, the panel `close()`s and only then `xdg-open`s. The order cannot flip.
The panel is a fullscreen `WlrLayer.Overlay` and a normal viewer window would
hide underneath, looking like the click did nothing. Files open through
`Quickshell.execDetached` (argv, no shell), so a second file still opens while
the first viewer lives. Switching chats mid-download is fine. The file opens
anyway.

`App window` mode (see [usage.md](usage.md#settings)) does not close: it is a normal window, not an
overlay, so viewers stack on top. Opening videos, files, or the lightbox `o`
there leaves LINE where it was.

Two ways to send files: `/file <path>` in the input, or `📎` for a system file
picker. The picker uses **zenity**, which Omarchy does not preinstall.
Without it `📎` answers "zenity not found — sudo pacman -S zenity". Installing
makes it work immediately, with no shell restart needed. Picking a file then
cancelling shows no message, by design.

Multi-person rooms (mids starting `r…`) cannot send files. The daemon refuses before
sending, with a message.

**An image goes out as an image, a video as a video**, not everything as an
attachment. The daemon reads magic bytes first, falls back to the extension,
then picks linejs's ObjType: `image`/`gif` is IMAGE, `video` is VIDEO, the
rest `file`. So a `.jpg` that is really an mp4 still goes out as video (LINE
only reads the contentType we send, never the name), `.gif` keeps `gif` (with
`cat=original`, or the receiver gets a frozen frame), and HEIC vs mp4 are both
ISO containers split by the `ftyp` brand. **Audio is always `file`**: a LINE
voice message needs a duration and the daemon has no demuxer. Sending as one
yields a 0:00 waveform.

**Oversized files are refused before being read**: images (incl. gif) **20
MB**, videos and files **1 GB**, refusing with "Image too large (over 20 MB)",
"Video too large (over 1 GB)", or "File too large (over 1 GB)". The daemon
sends its refusals in Traditional Chinese, and the English panel translates
them. This page quotes the English panel. The cap is spelled out
because the user picked the file and only they can pick a smaller one. The
caps are ours: LINE refuses only after the whole upload, which on home
upstream means minutes wasted for an error nobody can act on. The image cap
matches the clipboard's because that path is the memory-heaviest (read fully
into memory, encrypt a copy, and linejs uploads the original again as
`__ud-preview` when no thumbnail is given). Video and files upload once, so
the cap sits where LINE itself wouldn't accept. Type detection needs the
header, so the daemon `Deno.stat`s for size, reads only the first 16 bytes
for ObjType, and only reads the whole file after the checks pass.
**Sent videos carry a preview image and a duration.** Without a preview,
linejs uploads the encrypted original again as `__ud-preview`
(`base/obs/mod.ts:389`). That is fine for an image (it is one), but for video the
receiver gets a blank square: the client draws an mp4 as a JPEG. So videos
get two extra steps:

- **Duration** is read straight from the container header: ISO base media's
  `moov/mvhd` (version 0 is 32-bit, version 1 is 64-bit), Matroska's
  `Segment/Info/Duration` (times `TimestampScale`). Only the headers of the
  boxes on the path are read. Phones routinely write `moov` **after** a
  multi-GB `mdat`, so it seeks by declared box size rather than scanning.
  Unreadable (AVI, say) means no duration, and sending is unaffected.
- **Preview** needs `ffmpegthumbnailer` or `ffmpeg` (first found on PATH, in
  that order; Omarchy ships neither): grab the frame at second 1, save as a
  640-wide JPEG. Clips under two seconds grab the middle instead, because seeking
  past the length produces no frame in either tool. **With neither installed
  the send goes out as before, just without a preview**.
  `journalctl --user -u enil | grep 'preview skipped'` says which case it was
  (not installed, run failed, or output wasn't a complete JPEG). The whole
  thumbnail step is capped at 10 s and can never fail the send.

The duration rides in the message's contentMetadata `DURATION` (ms): that
metadata is assembled by `uploadMediaByE2EE` itself, so the fork gained a
`durationMs` parameter (pin `4d6aa18`). The daemon hands a measured duration
down and omits the field otherwise. Over E2EE, obs only sees the encrypted
blob and cannot read a container duration itself (plain `uploadObjTalk` does
it on its own), so the caller has to provide it.

**Clipboard images send directly**: on `probeClipboardImage {chat}` the daemon
runs `wl-paste --list-types` looking for `image/png` / `image/jpeg` /
`image/webp` / `image/gif` (picking the first in that order when several
exist), then `wl-paste --no-newline --type <mime>` to read the bytes.
`--no-newline` is mandatory because wl-paste appends a newline by default, and one
extra byte after a PNG is a corrupt file. Cap **20 MB** (read into memory,
encrypted once, uploaded twice by linejs). On success the snapshot is staged
in `media/` and a restricted `stage` name returned. The panel then sends
`sendClipboardImage {chat, stage, requestId}` and the daemon runs the same
function as `sendFile`, deleting the stage on success or failure. Pasted
screenshots and picked-file images share one type check, naming, and refusal.

Failures all say why, never a bare "send failed". Without wl-clipboard the
panel shows "wl-paste not found — sudo pacman -S wl-clipboard". Text in the
clipboard gives "No image on the clipboard". An unsendable format is named
("Unsupported clipboard image type: image/tiff"). An oversized image gives
"Clipboard image too large (over 20 MB)". The daemon is a
systemd user unit. **If it starts before the compositor it has no
`WAYLAND_DISPLAY`**, wl-paste can't reach the display, and the answer is
"Can't reach Wayland — systemctl --user restart enil", which differs from an empty
clipboard, hence different words. A stuck wl-paste gets 5 s at most, then
"Couldn't read the clipboard" with the reason journaled.

**On the panel side this is `Ctrl+V` in the input box.** The clipboard lives
on the daemon's side (`wl-paste` runs there) and the panel cannot read it, so
the key sends a non-message `probeClipboardImage` first. The daemon reads and
pins a staged snapshot in one shot. When the reply happens to be "No image on the
clipboard", the panel knows it's text and lets the input paste normally. Only after
a successful probe does it send `sendClipboardImage` carrying a `requestId`,
so a failed probe or a drop never leaves a token with no history message to
reconcile, and the clipboard can't change between the two phases. So Ctrl+V on
text still pastes text, one socket round-trip slower. Ctrl+V on an image sends
it outright, leaving half-typed input untouched. The banner reads "Sending…"
during the upload, same as `📎`. No bubble is drawn first. At keypress time
nobody knows whether the clipboard holds an image, and drawing a bubble then
withdrawing it for a text paste would flash one per paste. The real message
arrives back via LINE's push (same path as `📎`). Every other refusal stays
on the banner verbatim and is never downgraded to a text paste. That covers no wl-clipboard,
no Wayland, too big, unsendable format, rooms can't take files. If you switch
chats before the probe answers, the image still goes to the chat captured at
keypress. Text won't paste into the other chat's input, and errors don't jump
over either. If the second-phase request can't be queued on the socket, the
panel sends `discardClipboardImage` to release the stage. **A second press
while waiting does nothing** (holding Ctrl+V auto-repeats and uploads take
seconds): the press is swallowed, like pressing `📎` again while the picker
is open. Sending twice means two identical images, or the same text pasted
twice. The moment the answer lands (sent or refused), Ctrl+V works again.

**Unopenable attachments say why instead of a bare "download failed".**
Unsent messages still arrive from LINE with contentType `FILE`/`IMAGE` but no
content. The daemon marks them `mediaState: "unsent"`, `hasMedia: false`,
rewrites `text` to "Message unsent" (the list preview too), and clicking
answers "Message already unsent" without touching the network. Chat files expire after **7 days**
(the metadata's `FILE_EXPIRE_TIMESTAMP`, stored in `expiresAt`) as
`mediaState: "expired"`, answering "File expired (LINE keeps files for 7 days)", again with no
network. Failures after an actual fetch split three ways: the object being gone
(HTTP 404/410 `ObsError`, or an empty body that decrypts as
`encrypted data too short (0 bytes)`) answers "File expired or deleted" and is
remembered as expired. `HMAC verification failed` means the bytes arrived but
do not match their key; it answers "Could not decrypt this file" and is not
remembered. Everything else is "Download failed". The panel draws from
the two fields: an unsent message is one grey italic "Message unsent" line with
sticker/FLEX/thumbnail/📎 all hidden. An expired file's 📎 row appends
"(expired)". Neither is clickable and lightbox ←/→ skips them.

Every command answered `{ok:false}` also leaves one journal line
`[cmd] <cmd> failed: <class>: <message>` (message truncated to 120 chars, mids
replaced by `<mid>`, request bodies never written).
`journalctl --user -u enil | grep '\[cmd\]'` is the failure log. Refusals
carrying a path **go only to the panel, never the journal**: a missing
`sendFile` shows the panel `File not found: <path>` (the user picked that path),
while the journal line leaves the path out.
