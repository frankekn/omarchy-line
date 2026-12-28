# Development

[繁體中文](development.zh-TW.md)

This page is for people who change the code. Read
[architecture.md](architecture.md) for how the two halves fit together and
[protocol.md](protocol.md) for the contract between them.
[CONTRIBUTING.md](../CONTRIBUTING.md) has the rules for pull requests.

## Set up a checkout

```bash
git clone https://github.com/frankekn/omarchy-line.git
cd omarchy-line
git submodule sync -- daemon/vendor/linejs
git submodule update --init
```

The daemon needs [Deno](https://deno.com) 2. The panel tests need Node.js.
The key tests need `qmltestrunner` from `qt6-declarative` and skip when it is
missing. If the Qt tools are in `/usr/lib/qt6/bin`, add that directory to
`PATH` for the key tests and `qmllint`.

## Run the checks

Run these from the repository root before you open a pull request. Each one
must exit 0.

```bash
(cd daemon && deno task check && deno task no-any && deno task lint && deno task lint:architecture && deno task lint:docs && deno task fmt && deno task test)
node tests/qml/run.js
python3 tests/qml/supervisor_test.py
tests/qml/keytest/run.sh
python3 daemon/stub_test.py
omarchy plugin validate .
qml_imports="$(mktemp -d)"
ln -s /usr/share/omarchy/shell "$qml_imports/qs"
qmllint -I "$qml_imports" Panel.qml LinePanel.qml LineWindow.qml qml/*.qml
rm -rf -- "$qml_imports"
```

- `deno task check` type-checks the daemon. `deno task no-any` and
  `deno task lint` refuse `any`. `deno task fmt` checks formatting.
  `deno task test` runs the daemon tests. It imports `panelserver.ts` for
  socket dispatch. Pure functions that still live inside daemon code are
  sliced out between `// enil:*` markers and tested on their own.
- `deno task lint:architecture` checks production imports, privileged calls
  and test isolation. Run it in `daemon/` before running the full suite.
  It uses Deno's built-in lint API and module graph. The same tests run in
  `deno task test`. `architecture_test.ts` checks dependency edges.
  `ownership_test.ts` checks common call forms, literal RPC names and SQL
  writes. `test_isolation_test.ts` checks known state-writing imports and
  commands in `deno.json` and workflow files. These checks cannot verify
  arbitrary runtime indirection or intercept commands typed into a shell.
- `deno task lint:docs` compares the working tree with `HEAD`, including
  untracked Markdown. It also checks the staged snapshot separately so an
  unstaged translation cannot mask a one-sided commit. To include commits on a branch, use
  `deno task lint:docs "$(git merge-base HEAD origin/main)"` in `daemon/`.
  CI compares the PR merge result with the base commit, or a push with its
  previous tip. An unavailable base fails the comparison. Manual runs and
  initial pushes check the current file pairs.
  See [CONTRIBUTING.md](../CONTRIBUTING.md) for the scope.
- `node tests/qml/run.js` slices function bodies out of `Panel.qml` and runs
  them. It also checks the bindings in `qml/`. It needs no daemon, socket,
  or state directory.
- `python3 tests/qml/supervisor_test.py` exercises recovery under an offscreen
  Quickshell with fake systemctl, sockets and state. It skips without
  Quickshell and never operates the real service or LINE account.
- `tests/qml/keytest/run.sh` runs the panel's QML tests under an offscreen
  `qmltestrunner`: logout key paths, the link notice's binding loop, the
  toolbar row fitting its pane, category sections, the row model, the focus
  rule, lightbox pointer handling, image registration and wheel forwarding.
  The last three checks load the plugin's QML components directly.
- `python3 daemon/stub_test.py` checks the stub against the protocol. It runs
  inside its own temporary `XDG_STATE_HOME`.
- `omarchy plugin validate .` and `qmllint` need the local Omarchy shell. The
  temporary `qs` link gives `qmllint` the correct root for its QML imports.

None of these proves the screen looks right. After a change, check it on
real hardware:

```bash
omarchy restart shell                 # after QML changes
systemctl --user restart enil         # after daemon changes
```

`omarchy plugin validate` refuses any symlink inside the plugin folder. Two
choices keep it passing with the submodule in place. `daemon/deno.json` sets
`nodeModulesDir` to `"none"`, so no `daemon/node_modules/` symlinks appear.
The fork's root `README.md` is a real file, not a symlink. Keep both in mind
before you change either.

## Test isolation and failure cases

Keep tests that write daemon state in a disposable directory. Import
`statehome_helper.ts` before runtime modules so configuration sees the
isolated `XDG_STATE_HOME`. An isolated child process may instead set its own
state home before import and restrict write permissions to that directory.
Never use `deno test --parallel` for the daemon suite. Workers share process
environment variables, so one worker restoring the old value can redirect
another worker's writes to the real profile. Run fault tests with synthetic
data and restore patched APIs in `finally`.

| Area changed | Cases to exercise | Starting points |
|---|---|---|
| Session and background work | Logout during a request, account switch, restriction followed by manual lift | `stoplogin_test.ts`, `modules/session_lifecycle_test.ts`, `refreshsession_test.ts` |
| Archive and index | Partial reads, failed writes, lock or rollback, restart, recalls and local deletes after rebuild | `store_test.ts`, `index_test.ts`, `modules/deletecleanup_test.ts` |
| Event replay | Gaps, malformed rows, interrupted logout, profile isolation | `eventlog_test.ts`, `modules/eventlog_clear_test.ts`, `web/bridge_replay_test.ts` |
| Media | Last subscriber cancellation, stale completion, retry after reconnect | `mediacache_test.ts`, `media_archive_test.ts`, `web/controller_recovery_test.ts` |
| Browser | Delayed replies, quiet reconnect, slow link, IME, multiple tabs and scroll retention | `web/sync_engine_test.ts`, `web/ui_test.ts`, `tests/web/run.js` in both browsers |
| QML | Offscreen keyboard navigation, supervisor recovery, stub interaction | Panel commands above |

Tests in the table are relative to `daemon/` except `tests/web/`. Prefer
importing a module directly. If you edit a sliced function, check all harnesses
that copy its source and supply its dependencies. Keep a behavioral regression
test for the actual failure.

## Run the panel against the stub

Anything that writes this contract's files and serves this socket can drive
the plugin. It doesn't have to be this daemon. `daemon/stub.py` is exactly
that, a fake daemon in pure stdlib feeding fake data to the panel, so UI work
needs no real LINE session.

```bash
XDG_STATE_HOME=/tmp/enil-stub daemon/stub.py              # logged in
# logged out, QR flow testable
XDG_STATE_HOME=/tmp/enil-stub daemon/stub.py --logged-out
XDG_STATE_HOME=/tmp/enil-stub daemon/stub.py --fixture busy
```

Eight `--fixture`s: `default` (one each of `u`/`c`/`r` chats; messages cover
plain text, multiline, failed E2EE, image, video, file, sticker, FLEX, system
events, your own sends, unsent and expired), `empty` (an empty list), `busy`
(200 chats, for list scrolling and search), `notify` (same as `default`
but opens with one `wanted` already set, so you can see the notification-click flow at
once), `official` (same as `default` plus two official-account 1:1 chats,
`ustub-oa-shop` and `ustub-oa-bank`, whose rows carry `official: true`, so the
「官方帳號」 / "Official accounts" section shows; kept out of `default` because
an official chat that is neither pinned nor categorized gets that section, and
suites like `tests/web/categories.js` pin a `default` list with no section; the
stub stamps `official` only on those mids, and they are `u…` mids), `media`
(same as `default` plus `cstub-photos`, a group with 150 pictures and videos
over about 75 days, for the photos and videos page), and `demo-en` and `demo-zh` (the README screenshots, see
[Take screenshots](#take-screenshots)). `history` pages by `before`, `markRead` (the flag and the command) clears unread, `send` echoes a
message back (`mentions` validated like the daemon then re-attached),
`sendFile` answers `r…` with the same refusal as the daemon, `download` does
the same for unsent/expired. `members` returns a fake list for groups and the
same refusal for 1:1 and rooms. `default` includes a message with @All and
@someone, preceded by an emoji so the offsets really exercise UTF-16 units.

The two-phase clipboard commands are in too: the stub has no clipboard, so
`probeClipboardImage` always returns a `stage` for a drawn fake PNG, which
`sendClipboardImage` then sends (IMAGE, thumbnail via `preview`). Adding
`empty: true` to the probe (something the real daemon **doesn't** have)
returns "剪貼簿裡沒有圖片". Otherwise the panel's "nothing to paste" path is
only reachable by emptying a real clipboard. `sendFile`'s `contentType` is
judged by extension like the daemon (IMAGE/VIDEO/FILE), videos carry no
`mediaPath`, and the three oversized refusals match word for word. The stub is the only
place you can see that message without preparing a real 1 GB file (tests use
sparse files).

`reply`/`react`/`unsend` are in too and write `events` like the real thing:
`send` and `reply` append a `message` event (the real daemon gets LINE's echo
of your own send), then a `read` event two seconds later with `readBy`
attached. Without this "fake peer" the panel's read receipts have nothing to
test against. `react` swaps the whole `reactions` list (not a delta), and
`unsend` only accepts messages `ME` sent. The fixture already includes
messages with `replyTo` (one only carrying `id`, unquotable), `reactions` and
`readBy`.

Stickers too: `stickers` returns two fake packs (one static, one animated,
`url`s on the real CDN paths), `sendSticker`'s two refusals match the daemon
verbatim, and a send produces a `contentType: "STICKER"` message event with a
`stickerUrl`.

`image` is in, necessarily: the panel only reads local files, so without it
the sticker grid, picker, FLEX previews and lightbox are all broken images
under the stub. The stub has no network so images are drawn, one file per
URL (sha256-named, same `media/public-images/` location as the daemon, no
extension), the same path every ask, with the `#` tail dropped like the
daemon. Non-`https://`, credentialed, or unparseable URLs get the daemon's
verbatim `圖片下載失敗`.

Avatars too: some chats and senders carry `avatarPath`/`fromAvatar` (drawn
fake images under `media/avatars/`), some deliberately don't. A row without
an avatar must still render.

`hide`/`unhide` are in (login-blind like the daemon), stamping `hidden: true`
at state-write time: without it the right-click menu, search-finds-it-back
and hidden-doesn't-count-unread paths can't run without a LINE session. The
stub keeps it in memory (dropped with the temp state dir) and never writes
`hidden.json`.

The stub has one command the real daemon lacks, `poke`.
`{"cmd":"poke","chat":"<mid>"}` writes a `state.wanted`, equivalent to "the
user clicked that chat's notification". The real daemon reaches the same
point via `notify-send`'s action, which needs a notification server, a
notification, and a person to click it, none of which development can drive.

`python3 daemon/stub_test.py` pins these shapes against [protocol.md](protocol.md)
(pure stdlib, runs inside its own temp `XDG_STATE_HOME`).

**Never point the stub at the real state dir.** It will overwrite
`state.json`.

## Work on the web page

The web page lives in `daemon/web/`:

| Path | What it is |
|---|---|
| `server.ts` | Routes, and `startWeb`, which `daemon.ts` calls. |
| `auth.ts` | The web key, the cookie, and the same-origin rule. |
| `bridge.ts` | One browser WebSocket bridged to one daemon socket connection, plus `state.json` changes. |
| `files.ts` | `/api/file` (media cache and login QR) and `/api/upload`. |
| `http.ts` | Security headers and small responses. |
| `public/` | The page: `index.html`, `app.css`, and plain ES modules in `public/js/`, with no build step. |

In `public/js/`, `ui_test.ts` imports and tests helpers such as `protocol.js`,
`text.js`, `drafts.js`, `connection.js` and `i18n.js` under Deno without a
browser. `controller-*.js` change the
shared model, and `view-*.js` draw it. `app.js` puts them together. The server
serves `public/js/<name>.js` from that one directory only, with no
subdirectories.

The server snapshots the page's assets and their content-based ETags at
startup. Restart the web server after editing HTML, CSS or JavaScript; a
browser reload then revalidates the cached assets. API responses use
`Cache-Control: no-store`, except signed-in `/api/file` responses (media and
the login QR), which the browser may keep privately for one day.
The HTML response preloads `/api/session` while modules load, including on
304 responses. The session stays `no-store`; at startup the page opens the
WebSocket only after the session confirms the cookie. A failed session check
shows a connection error on the sign-in screen. If a socket closes before its
first frame, the page checks the session again while reconnecting. If the
session has expired, reconnecting stops and the page stays open with a sign-in
link. The user can copy the composer draft before following it; drafts saved
in browser storage remain available after sign-in. Network errors keep the
existing reconnect backoff.

To run the page against the stub, without a LINE account:

```bash
cd daemon
stub_state="$(mktemp -d)"
set -m
XDG_STATE_HOME="$stub_state" ./stub.py &
stub_pid=$!
XDG_STATE_HOME="$stub_state" ENIL_WEB_ADDR=127.0.0.1:18470 \
  ENIL_WEB_KEY=devkey-0123456789abcdef deno run --frozen -A web/server.ts &
web_pid=$!
```

Then open `http://127.0.0.1:18470/?key=devkey-0123456789abcdef`.
When finished, stop both process groups and remove their temporary state:

```bash
kill -- "-$web_pid" "-$stub_pid"
wait "$web_pid" "$stub_pid" 2>/dev/null || true
rm -rf -- "$stub_state"
```

`deno task test` runs `web/server_test.ts` and `web/ui_test.ts` with the rest.

The stub also accepts `{"cmd":"poke","chat":"cstub-family","text":"hello"}`
on its socket to add an incoming text message. Without `text`, `poke` keeps
its notification hand-off behavior described above.

The browser suites start their own stub and web server, each with a temporary
state directory. The stub's external sticker and FLEX image URLs are served
from local fixtures. From the repository root, install Playwright's Chromium
and run all suites, or name only the suites you need:

```bash
npx --yes playwright@1.64.1 install --with-deps chromium
deno run -A tests/web/run.js
deno run -A tests/web/run.js media mentions
```

Set `CHROMIUM=/usr/bin/chromium` to use a local Chromium instead. By default
the harness chooses a free port; set `ENIL_WEB_TEST_PORT` to request one.
Set `ENIL_WEB_TEST_TMPDIR` to an existing directory to put the temporary state
there instead of the system temporary directory. Use a short path so the
Unix socket paths inside its test directories fit the platform limit.
It removes temporary state after success and keeps it with screenshots and
logs on failure. Unexpected console errors and all page errors fail the suite;
narrowly matched expected browser diagnostics are allowed.
The separate boot authentication suite uses the same settings:

```bash
deno run --frozen -A tests/web/boot-rtt.js
```

With no arguments `run.js` runs all registered suites. To match CI, install
Playwright's WebKit and run the browser suites and startup test together.

```bash
npx --yes playwright@1.64.1 install webkit
ENIL_WEB_BROWSER=webkit deno run --frozen -A tests/web/run.js
ENIL_WEB_BROWSER=webkit deno run --frozen -A tests/web/boot-rtt.js
```

Chromium is the default; `CHROMIUM` only changes its executable. WebKit mobile
contexts use iPhone 13 settings with the suite's viewport. Both browsers
connect to the IPv4 listener through an IPv4-mapped IPv6 loopback address, so
the machine must support that address. On a supported Linux distribution,
Playwright's `install --with-deps webkit` can install its system dependencies.

The real daemon smoke test also uses an empty temporary state directory, with
no LINE account. It starts `enil-run.sh` from source and builds and starts a
binary in a temporary copy. It removes the copy's web assets after building,
then checks the embedded page, session, socket and uploads without starting a
LINE login:

```bash
deno run -A tests/web/realboot.js
```

The same `CHROMIUM`, `ENIL_WEB_TEST_PORT` and `ENIL_WEB_TEST_TMPDIR` settings
apply. The source run requires that `enil-run.sh` would select Deno instead of
an existing up-to-date `daemon/enil` binary. Failed runs keep their logs and
temporary state; successful runs remove them.

To check immediate state delivery from the running daemon to a browser, run
the separate test. It uses an empty state directory and does not log in to LINE:

```bash
deno run --frozen -A tests/web/state-notify.js
```

To check that the daemon and its listeners recover from descriptor exhaustion:

```bash
ENIL_WEB_TEST_PORT=18475 deno run --frozen -A tests/web/fd-exhaustion.js
```

The test starts a separate daemon with a 256-descriptor limit and empty
temporary state. It opens idle connections until the limit is reached, then
closes them and checks the web and daemon sockets. It does not log in to LINE.
The installed launchd and systemd configurations request a limit of 8192.

To measure page loading against the stub on a phone-sized viewport:

```bash
CHROMIUM=/usr/bin/chromium ENIL_WEB_TEST_PORT=18470 \
  deno run --frozen -A tests/web/loadperf.js
```

The script uses Chromium network emulation at 150 and 300 ms latency and
5 Mbps. It measures cold and warm loads, opens a stub chat, reports response
counts and transferred bytes, and calculates the runtime import graph depth.
It measures the first signed-out load and signs in before the other timings;
response bytes exclude WebSocket traffic. It also checks sign-out and sign-in
with cached HTML. The results are a local simulation, not a measurement of a
Tailscale relay.
`ENIL_WEB_TEST_TMPDIR` sets the parent for its isolated temporary state.

To check content ETags and 304 responses from a compiled daemon, with the
source web assets removed from its temporary copy:

```bash
ENIL_WEB_TEST_PORT=18474 deno run --frozen -A tests/web/compiled-assets.js
```

This test uses an empty temporary state and does not start LINE login. CI runs
the compiled-assets test; the load measurement is not part of CI.

## Take screenshots

Take screenshots for the docs against the stub, never against a real
account. Real screenshots show names, avatars, and messages of people who did
not agree to be published.

The README screenshots come from the `demo-en` and `demo-zh` fixtures. Each
one is six chats that read like a real account and cover what the panel
draws: unread badges, mentions, reactions, read counts, a quote reply, a
sticker, a FLEX card, a photo, a file, an unsent message, and an expired
file. One function in `daemon/stub.py` builds both from two tables, so one
language cannot drop a feature that the other shows. To look at one by hand:

```bash
XDG_STATE_HOME=/tmp/enil-stub daemon/stub.py --fixture demo-en
```

`tools/demo_assets.py` draws the pictures that these fixtures serve into
`docs/images/demo/`. It makes an initials avatar for every person and chat in
`DEMO_PEOPLE`, three photo-like scenes, a two-card FLEX carousel, and one
sticker. It draws them from shapes and gradients with ImageMagick (`magick`)
and the Noto Sans CJK TC font, so there is nothing to license. The output is
the same on every run. Run it again after you change `DEMO_PEOPLE`.

`tools/demo-screenshots.sh` writes `docs/images/panel-en.png`,
`docs/images/panel-zh.png`, and `docs/images/bar-badge.png`:

```bash
tools/demo-screenshots.sh       # both languages
tools/demo-screenshots.sh zh    # one language
```

The script needs a running Hyprland session, version 0.56 or later, because
it uses the Lua dispatchers. It also needs `omarchy-shell`, `quickshell`,
`grim`, `hyprctl`, `jq`, `magick`, and `python3`. For each language, it does
these steps:

1. It starts the stub with `--fixture demo-<language>` in a temporary state
   directory.
2. It starts a second, temporary shell next to yours, in a scratch `HOME`.
   That shell's bar holds only this plugin, linked from your checkout and set
   to `App window`. The shell gets its own `OMARCHY_PATH` without the global
   shortcuts file, so it does not take your shell's IPC socket or your key
   bindings. A `systemctl` that does nothing keeps it from restarting your
   real daemon.
3. For the first language only, it captures the bar icon with its unread
   count.
4. It opens the panel as a floating window (1040×860 for en, 1040×884 for zh), opens the demo chat,
   waits 4 seconds for the images to load, and captures the window.
5. It stops the stub and the second shell, and deletes the temporary
   directory. If a step failed, it keeps the directory for its logs.

The second shell's bar shows up under yours for the few seconds it runs. Your
config, your state, and your daemon are not touched. A capture larger than
400 KB is saved with 256 colors. `DEMO_OUT`, `DEMO_WIDTH`, `DEMO_HEIGHT`, and
`DEMO_SETTLE` override the output directory, the window size, and the wait.

## CI

`.github/workflows/ci.yml` runs for pushes to `main` and for every pull request.
GitHub-hosted runners run each job on a fresh machine. Keep the workflow free
of secrets and limit repository access to read-only. A new PR revision cancels
the superseded run. Each push to `main` runs independently.

`guardrails` checks each shell script separately, validates the manifest,
then runs the architecture, documentation, type, lint and formatting checks.
Five jobs run in parallel after it succeeds.

| Job | Coverage |
|---|---|
| `daemon` | Serial daemon tests, including storage and session fault cases |
| `panel` | Node harness, Quickshell supervisor, Qt keyboard tests and Python stub in an Arch Linux container. Missing test tools fail the job. |
| `chromium` | Browser suites, real daemon smoke, startup, compiled assets, state notifications and descriptor exhaustion |
| `webkit` | Browser suites and startup |
| `tui` | Reusable `tui.yml` workflow running locked Clippy and Cargo tests on the minimum Rust version |

The panel job uses a dated Arch Linux Archive snapshot. When updating the
container digest, pick a snapshot at least as recent as the image and verify
that package signatures, Quickshell and Qt tests pass together.

The required `checks` job inspects all six results, including `guardrails`.
A failed, cancelled, skipped, missing or unexpected result blocks the gate. Keep its
`needs` and required names in sync. `omarchy plugin validate` and `qmllint`
still need a local Omarchy shell.

## Tuning variables

The daemon reads these environment variables. To set one for the systemd
unit, run `systemctl --user edit enil` and add an `Environment=` line. An
invalid number is ignored with an `[env] <name> ignored` journal line.

| Variable | Default | Effect |
|---|---|---|
| `ENIL_REQUEST_TIMEOUT_MS` | `30000` | Time to wait for a LINE response's headers. Uploads use 180 seconds. A login poll uses its `x-lst` plus 15 seconds. |
| `ENIL_LINE_IPV4` | off | Set to `1` to connect to LINE over IPv4 only, for a host whose IPv6 address changes when its network drops. This covers messages, media, avatars and sticker lists. Sticker images, emoji and Flex pictures still follow the system order. |
| `ENIL_PUSH_STALE_MS` | `180000` | How long the push connection may stay silent before the watchdog rebuilds it. |
| `ENIL_CHAT_LIMIT` | `500` | How many chats one chat-list request asks for. |
| `ENIL_INCREMENTAL` | on | Set to `0` to make every refresh a full chat-list fetch. |

`ENIL_DEVICE` overrides the device type the daemon registers as. The default
is `ANDROIDSECONDARY`. It is a development knob and is not supported: other
device types change what LINE allows, and some lose features such as contact
name lookup.

`ENIL_LEGY` picks how talk calls reach LINE. The default, `false`, sends them
to the plain endpoints, because LINE answers the LEGY-encrypted gateway
(`legy.line-apps.com/enc`) with 404. `auto` restores linejs's own routing, for
the case where LINE turns that gateway back on or stops accepting the plain
path. Any other value is ignored. The connection is HTTPS and messages stay
end-to-end encrypted either way.

`ENIL_WEB_ADDR` and `ENIL_WEB_KEY` turn on the web page. See [web.md](web.md).

## Build a binary

A compiled daemon is optional:

```bash
cd daemon
deno task web:bundle   # writes gitignored web/public/js/app-bundle.js{,.map}
deno task build        # bundles web UI, then writes ./enil and ./enil.rev
```

`enil-bundle.sh` builds the minified frontend ESM bundle and linked sourcemap
into same-directory sibling staging files and renames each file atomically
(`.map` before `.js`) before `enil-build.sh` hashes and compiles. `deno bundle`
is experimental: `enil-build.sh` fails closed and revokes `enil.rev` if bundling
fails, whereas `enil-run.sh` refreshes the bundle with `--if-stale` when
starting from source and falls back to unbundled modules on error. Because
`--if-stale` checks `mtime` timestamps, run `deno task web:bundle` (or remove
`web/public/js/app-bundle.js`) after copying files with preserved older mtimes
(`cp -p`, `rsync -a`, or tar extracts). Pass `--deno <path>` if calling
`enil-bundle.sh` with a `deno` binary outside `PATH` or `~/.deno/bin`.

`enil-build.sh` removes any old stamp before compiling and publishes a new
`enil.rev` only after a successful build with matching before/after source
fingerprints. The stamp also includes the binary's hash. `enil-run.sh`
recomputes both before using `./enil`; changed modules, vendored sources,
configuration, lockfiles, added or removed source files, and modified binaries
all invalidate it. An old HEAD-only stamp is not accepted. Fingerprint failure
falls back to Deno source instead of trusting an old binary. Test files are
conservatively included too. Do not edit sources during a build: the checks
are not a filesystem snapshot.

## Benchmarks

```bash
cd daemon
deno task bench:startup
deno task bench:thrift
```

For the state and history benchmark, run from `daemon/` with the dependencies
already cached. Use the same Deno version and filesystem for both revisions.

```bash
export TMPDIR="$HOME/.local/state/enil-bench"
mkdir -p "$TMPDIR"
deno run --cached-only --frozen --v8-flags=--expose-gc --allow-env=TMPDIR \
  --allow-read="$TMPDIR" --allow-write="$TMPDIR" bench/state_store_bench.ts
```

Pass `--sqlite` after the script name to build `index.db` from the same fixture
and time page reads separately from the initial build. The reported database
size covers the main database file only. Peak RSS includes the initial build.
For the JSONL path an optional numeric argument sets the index budget in MiB. The JSON
output covers 65,536 synthetic messages, 50-row pages, CPU and wall times,
logical JSONL reads, post-GC heap and process peak RSS. A cold store starts with
an empty index and a warm OS file cache. Peak RSS includes fixture generation.
The heartbeat estimate models one 156-chat snapshot and excludes other writes.
Compare the median of several fresh processes and check reverse traversal for
extra file reads when lowering the budget.
