# Safety: your account and your data

[繁體中文](SAFETY.zh-TW.md)

This page lists what omarchy-line does with your LINE account and with the
data it keeps on your computer. For the risk of using an unofficial client at
all, read the [Disclaimer](README.md#disclaimer) first. To report a security
problem, follow [SECURITY.md](SECURITY.md).

## What the current code does not do

These statements describe the code on `main` today. A change that breaks one
of them must update this page in the same commit.

- **It does not transfer your account.** The daemon logs in by QR code as a
  secondary device. It never starts LINE's account-transfer flow, because
  that flow can log your phone out. Your phone stays the main device.
- **It does not send on its own.** A message, a file, a sticker, a reaction,
  or an unsend reaches LINE only when you do it in the panel, on the
  [web page](docs/web.md), or through an explicit CLI/MCP action without
  `ENIL_READONLY=1` / `ENIL_AGENT_DRAFT_ONLY=1`. When you confirm forwarding a
  picture, video or file on the web page, or an agent forwards one, the daemon
  downloads the original from LINE if it has no copy, then sends it, even if
  you close the page meanwhile. A logout or an account restriction before the
  upload starts cancels it. Read receipts go to LINE only for the chat you
  are viewing, for one you mark as read from the web page's chat list, or for
  one an agent marks as read with the MCP tool `mark_read`. They can be
  switched to `manual` or `off` across all clients via
  `ENIL_READ_RECEIPT_MODE`. In the
  `Center of screen` and `App window` placements, a chat stays in the right
  pane after you press Esc to go back to the list, but it gets no read
  receipts until you view it again. Clicking the reply box resumes the chat.
  The panel defers receipts while you are reading above the bottom or viewing
  a picture. In **App window** mode the window must also have focus. The panel
  rechecks the active chat and sends a single deferred receipt when you return
  to the latest messages. When the web page
  batches live updates, it rechecks the active chat, read policy and scroll
  position after updating the message list before acknowledging the batch.
- **It does not change your LINE account settings on its own.** The one setting
  it can change is whether LINE notifies your phone while a secondary device
  is connected. That happens only when you run `enil-ctl phone-notifications
  on` or `off`, or send the same command to the daemon's socket yourself. The
  web page and the MCP server have no such command, and `ENIL_READONLY=1`,
  `ENIL_AGENT_DRAFT_ONLY=1` and `ENIL_ALLOW_CHATS` make `enil-ctl` refuse the
  change. To read the setting, the daemon fetches your LINE account settings
  and returns only this one value. It neither stores nor logs them.
- A visible web page can retry a lost connection to the daemon immediately,
  at most once every four seconds. Subsequent failures use exponential backoff.
  A visible tab measures each new connection with one numbered ping to the
  web bridge. The bridge answers locally without contacting LINE. Reconnection
  timings stay in the tab's Performance timeline and contain no account
  identifiers or message contents.
- **Each signed-in session uses one push loop.** It cancels the previous
  request before retrying. Only incoming push data confirms that the link
  is live. Every five minutes the daemon writes process memory usage in
  bytes and counts of tracked push connections, connection attempts and
  pending push requests to the local journal. These samples contain no
  account identifiers or message content.
- **It does not retry around a restriction.** When LINE answers any request
  with `ABUSE_BLOCK`, `BANNED`, or `EXCESSIVE_ACCESS`, the daemon makes no
  LINE request on its own until you act. It ends the push loop and blocks
  further frames on open push uploads and key lookups from queued push
  events. It cancels pending refresh retries, push reconnect waits, background
  name confirmations and automatic media downloads. A shared transfer continues
  if another caller still needs it. Lifting the pause does not restart cancelled
  work. A saved name whose lookup was interrupted can be checked again when it
  is next displayed. A refusal
  during profile setup keeps the saved credentials behind the same pause and
  skips automatic logout. The panel shows `LINE restricted this account
  (<code>); connection paused` with a **Retry** button. Automatic traffic starts
  again only when you run a manual sync, as that button does, or log in. The
  MCP tools `sync`, `log_in` and `log_out` are refused during the pause, so an
  agent cannot lift it. A restart
  does not lift it: the daemon keeps the pause in `restriction.json`, and at
  the next start it does not log in on its own. The login screen then shows
  `LINE restricted this account — log in later`, and a login that succeeds or
  a logout lifts it. A login or resume that LINE refuses with one of these codes
  is kept the same way, and a failed login does not lift a pause. While
  restricted, locally cached history and media remain readable, while uncached
  history fetches, uncached media downloads/previews, and read receipts pause
  until you manually sync or log in. After a restart that keeps the pause,
  the daemon has no LINE session, so until you log in the panel and web page
  cannot list history, search it, or open media through it, cached or not.
  Copies made earlier stay. Cached media files stay on disk, and the web
  server still sends one to a page that asks for it by its address. The
  browser's own cache may also keep a file it fetched; the server lets it
  reuse one for up to a week. The web page's offline copies in the browser
  (recent chats, history, and pictures), which it may still show, stay until
  the web page is open after you log out of LINE, or until the web page on
  that device finds that its web sign-in
  has ended (you sign out of it there, or it connects after the sign-in
  expired or was revoked). A device that stays offline or is not opened
  again keeps them. A login to another LINE account clears the old account's
  copies too, once the web page on that device is open and sees the new
  account. Clear the site's data and browser cache on that device to remove
  all of the browser's copies. A message
  you send yourself still goes to LINE, and the panel shows LINE's error if
  LINE refuses it. Any non-restricted, non-permanent Talk sync refusal
  (such as `MAINTENANCE_ERROR` or `MUST_REFRESH_V3_TOKEN`) closes that
  push connection. On `MUST_REFRESH_V3_TOKEN`, the push loop runs one
  V3 token refresh before reconnecting. On permanent authentication failures
  (`NOT_AUTHORIZED_DEVICE`, `AUTHENTICATION_FAILED`,
  `V3_TOKEN_CLIENT_LOGGED_OUT`), missing refresh credentials
  (`RefreshError`), or a rejected refresh token (`INVALID_REQUEST`), the
  loop clears the expired token and stops retrying until you sign in again;
  transient refresh failures (such as `RETRY_REQUIRED`) keep the token and
  back off before retrying.
  For retrying refusals while signed in and unrestricted, the loop waits
  four seconds before retrying and doubles the delay up to 60 seconds; a
  successful Talk sync resets it.
  [When LINE restricts the
  account](docs/architecture.md#when-line-restricts-the-account) has the
  details.
- **Group sends require a compatible current key.** The daemon checks the
  current generation with LINE for text, replies, approved drafts, stickers
  and attachments. It refuses missing or incompatible keys without registering
  a key or retrying in plaintext. A sticker retains its native metadata format.
  Attachments are checked before upload and again before sending. A rotation
  may leave an encrypted object on LINE without a corresponding chat message.
  History reads still accept both older encryption conventions. The daemon
  reports a warning on the chat row without exposing keys or key identifiers.
- **Groups you verified as never sealed.** A group listed in
  `plain-groups.json` is checked with LINE again on every send until sealing evidence is seen. Only
  when LINE answers that the group has no key (`NOT_FOUND`) and no local
  sealing evidence exists does the daemon send in plaintext, without registering
  a key. A key on LINE or locally, an encrypted message, a decrypted key or a
  key-generation signal switches the group back to the strict policy, and the
  encrypted-message signal is kept in `storage.json` across restarts. Any other
  answer cancels the send. Text, replies, drafts and stickers then go out
  unencrypted; attachments to a listed group are still refused. There is no
  file by default, so the list is empty; the file is read at login.
- **Contacts and older multi-person rooms.** The daemon remembers a contact's
  Letter Sealing capability and public key. It negotiates unknown contacts and
  can retry an explicit E2EE refusal in the mode LINE requests, up to three
  attempts. Rooms with known sealing use the group policy. A room with no
  known key or encryption record can start in plaintext.
- **Media outside guarded chats follows LINE's encryption negotiation.** Photos, videos and files
  use end-to-end encryption when supported. If LINE explicitly answers
  `E2EE_RETRY_PLAIN`, or reports that the recipient does not support E2EE,
  the daemon uses LINE's normal HTTPS upload, without end-to-end encryption.
  Network, key and authentication failures do not trigger this fallback. For
  encrypted video uploads, OBS upload metadata carries the video filename,
  container MIME type, and a chunk-digest sidecar so official LINE clients can
  stream and verify playback, while the video content remains end-to-end
  encrypted.
- **The daemon does not send your LINE token with public image requests.** It
  uses the token for LINE and sends messages and files to LINE. A web browser
  sends your actions and uploads to the daemon first. On your own computer,
  desktop notifications pass the chat name, the sender, and a message preview
  to your notification daemon, which may keep them in its history.
- **It does not serve your messages to the network unless you turn the web
  page on.** The web page is off until you set `ENIL_WEB_ADDR`. When it is
  on, anyone who can reach that address and has the web key or a valid
  browser cookie can read and send your messages. When the address is a
  Tailscale address, all untagged devices owned by the Tailscale account that
  owns this machine can also enter without a key; set
  `ENIL_WEB_TAILSCALE_LOGIN=off` to require the key everywhere. Bind it to a Tailscale
  address, not `0.0.0.0`, and do not run another HTTP service on the same IP:
  browsers share cookies across its ports. A sign-in link can also remain in
  browser history, and the cross-site sign-in check is not reliable on plain
  HTTP. Setting `ENIL_WEB_PUBLIC_ORIGIN` lets a tunnel serve the page on a
  public https address: the web key is then the only gate for anyone who
  finds that address, keyless Tailscale sign-in is off, and wrong keys from
  strangers can lock sign-in for a while. Whoever ends TLS for that tunnel
  can read your messages, the web key and the sign-in cookie, and the tunnel
  must refuse plain HTTP, which the daemon cannot tell from https. Setting
  `ENIL_WEB_ACCESS_TEAM` and `ENIL_WEB_ACCESS_AUD` as well lets everyone your
  Cloudflare Access policy allows in without the web key, so that policy is
  then the only gate.
  Whoever may use the page may also use `/mcp` on the same address, which
  gives an AI agent the same reach. Without asking you, it can read your
  messages, pictures, files and group member lists, send text, stickers and
  files, mention people, forward pictures, videos and files between chats,
  react, mark chats as read, unsend your messages for everyone, and delete
  messages and chats from the daemon. It can also pin, mute, hide and sort
  chats, edit and send drafts, sync, add and remove profiles, and log LINE in
  or out. A login still
  needs you to scan the QR code.
  What it reads goes to the company that runs it. It sends and receives files
  as content inside its requests, and cannot name a file on the daemon's
  machine.
  [docs/web.md](docs/web.md) has the details.
- **It does not put credentials in the repository.** The LINE session token
  and keys live in `~/.local/state/enil/storage.json` (or under
  `$XDG_STATE_HOME/enil/`). The browser also holds a separate web cookie.

## What the daemon is allowed to do

Deno runs the daemon with a fixed permission list from
`daemon/enil-flags.sh`, and refuses anything outside it. The same list
applies to `deno run` and to a compiled binary.

| Permission | Allowed | Why |
|---|---|---|
| Network | Any host | FLEX messages and link previews name images on any HTTPS host, so the set of hosts is not known in advance. |
| Read files | Any path | You can send any file you pick, and the thumbnailer reads it where it is. |
| Write files | Only the state directory | Everything the daemon writes, temporary files included, lives in `~/.local/state/enil/`. |
| Run programs | `dbus-monitor`, `wl-paste`, `ffmpegthumbnailer`, `ffmpeg`, `vips`, `omarchy-shell`, `notify-send`, `tailscale` (plus `/Applications/Tailscale.app/Contents/MacOS/Tailscale` on macOS), `deno`, `enil`, and (when set by `enil-build.sh` / `enil-run.sh`) the resolved daemon executable path (`ENIL_RUN_SELF`) | Wake detection, clipboard images, video thumbnails, converting HEIC photos, pictures over 150 KB that the web page shows as thumbnails, and pictures over 1 MB that an agent asks for, to JPEG, notifications, Tailscale owner checks and HTTPS certificate issuance/renewal, source-mode bundling, and multi-profile daemon spawning (even when `enil` or `deno` is outside `PATH`). |
| Environment variables | `HOME`, `PATH`, `XDG_STATE_HOME`, the `ENIL_*` variables (`ENIL_LOG_LEVEL`, etc.), `Q_DEBUG`, and `NODE_DEBUG` | The daemon's settings, subprocess lookup, plus two names that dependencies read at startup. |
| System information | None | |

A child started with `deno run` can write only in its own profile directory.
A compiled child has the same permissions as the primary binary, including
write access to the base state directory. Profiles share that security boundary.

`enil-ctl history <chat> --before <id> --refresh` requests one older page from
LINE and updates the local archive even if that page is cached. It sends no
read receipt and cannot lift an account restriction.

## Other network requests

- Stickers, profile pictures, and media come from LINE's hosts or from
  addresses that LINE gives the daemon.
- Group member lists use a shared in-memory cache. Cached lists bypass network
  queues; simultaneous lookups for the same group and session share one fetch.
  Cache misses use a separate lane of at most two lookups with up to 16 queued,
  without taking a media slot. Session checks and restriction handling still apply.
- With Cloudflare Access sign-in on, the daemon fetches your team's public
  signing keys from `<team>.cloudflareaccess.com`, at most hourly unless a
  token names an unknown key or a fetch fails. It sends no account data.
- A FLEX message can name images on any public HTTPS host, and the daemon
  downloads them so the panel can show them. That host sees your IP address
  and roughly when the image was fetched. The request is a plain `GET` with
  no cookies and no LINE token. The daemon refuses `http:` addresses and
  hosts that resolve to private addresses.
- The list of LINE emoji for reactions comes from LINE's sticker shop, and each
  pack's contents from LINE's public CDN, without your LINE token. The daemon
  asks when you open that list, or react with an emoji from a pack you own, and
  keeps the answer for an hour. If the shop fails, reactions leave it alone for a
  minute. A reaction uses an older list at once and renews it in the background,
  never while the account is restricted.
- The web page loads stickers and the pictures of their packs, LINE emoji in
  messages, reactions and the reaction picker, FLEX images, and the pictures
  official accounts send as rich
  messages directly from their HTTPS URLs. Their hosts can see the browser's
  IP address and the requested URL; the browser's own third-party cookie
  settings also apply. Playing a sticker's sound fetches it from LINE's sticker
  CDN in the same way, only when you tap the sticker.
- Opening a person from a group whose messages are not stored here asks LINE
  once per login for the newest messages with them, also when they are not in
  the chat list, even if the answer was empty. It is the same kind of read as
  opening a chat, follows the read receipt setting, and is not sent while the
  account is restricted. Links and Agents do not cause it. A reconnect asks
  again only when that person is still open and LINE has not answered yet.
- Group events (invitations, removals) name people. The daemon asks LINE for
  the names it does not have in batches of up to 100, in a stored page
  together with the senders of its messages. The members invited or
  removed are never asked for one at a time; a sender, or whoever caused the
  event, still is when the batch gives no name for them. At most five members
  per event are looked up; the others, and those LINE gives no name for, are
  only counted. Nothing is asked while the account is restricted.
- When Web Push is enabled in the web page's Settings, the daemon sends
  encrypted HTTP `POST` payloads (`aes128gcm` per RFC 8291 with VAPID
  authentication) to your browser's push relay (FCM, APNs, Mozilla, WNS, or
  Samsung). Payloads include the chat name, sender, and message preview unless
  "Hide preview" is enabled.
- When the web page serves on a Tailscale IP with HTTPS enabled, the daemon
  invokes `tailscale cert`, which contacts Let's Encrypt to issue and renew TLS
  certificates for your machine's tailnet domain.
- `daemon/install.sh` downloads the linejs fork from GitHub as a git
  submodule.
- The first time the daemon starts from source, Deno downloads the JSR and
  npm dependencies that `daemon/deno.json` names, at the versions that
  `daemon/deno.lock` pins, into its cache (`~/.cache/deno` by default).
  `install.sh` starts the daemon, so this happens at the end of the install.
  Later starts use the cache. After a plugin update, Deno downloads only the
  versions that the cache does not have yet. `deno task build` downloads them
  at build time, and the compiled `enil` binary includes them, so the binary
  downloads nothing when it starts.
- When running from source (`enil-run.sh`) or running `deno task build`,
  `daemon/enil-bundle.sh` bundles local frontend scripts into gitignored
  `daemon/web/public/js/app-bundle.js` and `daemon/web/public/js/app-bundle.js.map`
  inside the plugin directory. On a cold Deno cache, the first `deno bundle` run
  downloads the platform `@esbuild` binary from npm (`registry.npmjs.org`) into
  Deno's cache (`--no-config` does not pin esbuild in `daemon/deno.lock`; its
  version follows the installed Deno release). Later runs reuse the cache, and
  offline source startups with a cold cache fall back to unbundled modules.
  Compiled `enil` binaries bundle at build time and download nothing at runtime.

## What is stored on disk

The daemon's files below live in `~/.local/state/enil/` (or
`$XDG_STATE_HOME/enil/`). The daemon creates this directory with mode `0700`.
Each time it starts, it sets the directory back to `0700` and `storage.json`
back to `0600`. These modes
keep other users on the computer out. They do not protect the files from
programs that run as you.

A QR login stages credential and key changes in memory until authentication
and the initial profile request succeed. It then atomically publishes the
complete new session, including its access token. A failed pre-commit login
leaves the stored session unchanged. Later token rotations use the same live
store. Each session write that sets or deletes a login key (the access token
`.auth`, `refreshToken`, or `expire`, the access token's expiry time) or
empties the session file, each publish of a QR login, and each write or
removal of `restriction.json` also syncs the state directory, so a power loss
cannot bring back a token that a logout deleted. Once a QR login has
published, a client from an earlier session (one whose token was kept, for
example after a resume failed on the network) can no longer set or delete
login keys, empty the file, or write its request counter there, so a late
token refresh cannot put the old account's refresh token next to the new
login.

| Path | What it holds |
|---|---|
| `storage.json` | Your login token, refresh token, E2EE keys, login certificate, your contacts' E2EE public keys, and which chats use Letter Sealing. **This file is your LINE account.** |
| `storage.json.corrupt-<time>` | A session file that was not valid JSON, or did not hold a JSON object, moved aside. It may still hold your keys. The daemon sets it to `0600` before the move; when it cannot (for example, another user owns the file), it logs that and moves the file anyway. The daemon does not delete it, and sets it back to `0600` each time it starts, logging the file name when it cannot. When the move itself fails, the daemon logs that and leaves `storage.json` as it was: resume and login then report an error, and each later attempt tries the move again. |
| `storage.json.<pid>.<n>.tmp` (`storage.json.<pid>.tmp` from older versions) | A session write that a crash interrupted before its rename. It holds a whole copy of the session, tokens included. The daemon removes these each time it starts; one it cannot remove is logged by file name and left for the next start. |
| `messages/<your-mid>/<chat-mid>.jsonl` | Every message the daemon has seen, one file per chat. Evicting the in-memory index leaves the archive on disk. Compaction preserves live history and deletion markers. Deleting a chat retires its pending archive work so a failed older write cannot restore markers in a new file. |
| `index.db` (`index.db-wal`, `index.db-shm`) | Rebuildable SQLite history pages and FTS5 search index built from `messages/`. The database also holds full message records, reactions, recall and deletion markers, binary message fields and cached decrypted Letter Sealing text. It uses `0600` permissions and no additional encryption. JSONL remains the recovery source. |
| `eventlog.db` (`eventlog.db-wal`, `eventlog.db-shm`) | Durable monotonic event stream (`seq` watermark and recent events) for incremental client catch-up across daemon restarts, mode `0600`. |
| `eventlog.db.clear-pending` | Empty `0600` marker used while clearing an account’s events. Replay and new event writes wait for cleanup. A new QR login must clear the previous event history before saving credentials. |
| `media/` | Archived images, files, audio, and videos (by default, all incoming images, files, and audio plus videos with a reported size above zero and at most 50 MiB. Videos with missing or invalid sizes remain available for manual download. `ENIL_MEDIA_AUTO_DOWNLOAD=all` or a video limit of `ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB=0` removes the size limit. `ENIL_MEDIA_MAX_AGE_DAYS` and `ENIL_MEDIA_MAX_MB` govern retention), thumbnails, `albums/` photos fetched on demand, and `clipboard-*` images waiting to be sent. |
| `media/albums/` | Album photos/videos downloaded on demand via LINE's Moa service (`channelId: 1375220249`), saved atomically under `media/albums/<chatMid>/<albumId>/<oid>` with mode `0600` and governed by `ENIL_MEDIA_MAX_AGE_DAYS` / `ENIL_MEDIA_MAX_MB`. |
| `media/avatars/` | Profile pictures. |
| `media/web-uploads/` | Files uploaded from the web page or sent through `/mcp`. The bridge tries to remove each after the daemon answers the send. The page asks to remove an upload it can no longer send; leftovers over 24 hours old are swept at startup and hourly. They can remain longer if the daemon is stopped or deletion fails. |
| `media/public-images/` | Stickers and FLEX images. |
| `state.json` | The chat list and the last message preview of each chat. Idle snapshots are replaced atomically every 90 seconds. |
| `events.json` | The newest 200 live events, including full recent messages. |
| `drafts.json` | Daemon-shared chat drafts and Agent suggested-draft queue scoped to the logged-in account (`ownerMid`), cleared on logout or account switch, mode `0600`. |
| `agent-rate-limit.json` | Timestamps of Agent outbound sends used to enforce `ENIL_AGENT_RATE_LIMIT` across CLI (`enil-ctl`) and MCP (`enil-mcp`) invocations, mode `0600`. |
| `sent-requests.json` | Which LINE message answers which of your sends: message ids and the panel's or web page's send tokens only, no text and no chat ids, mode `0600`. Entries are dropped after 30 days, and at most 2000 are kept. The tokens stay on this machine; they are not sent to LINE. |
| `panel-drafts.json` | Text you typed but did not send. |
| `panel-stickers.json` | Your recently used stickers. |
| `avatars.json` | Which profile picture versions are already downloaded. |
| `restriction.json` | Only while LINE has restricted the account: the restriction code and when it started, so a restart does not log in on its own. Removed when you sync, log in, or log out; a login that fails, or a logout that could not delete the token, keeps it. Mode `0600`. |
| `names.json` | The display names of people and chats the daemon looked up, including the nicknames you gave people, so chats open with names after a restart, and whether each person is an official account. Only the account that saved it reads it. After each daemon start, a saved name is confirmed with LINE in the background the first time it is shown, and names that no chat has shown for 90 days are dropped. |
| `hidden.json` | The chats you hid. |
| `plain-groups.json` | Optional, written only by you: a JSON array of group mids you verified as never using Letter Sealing. Read at login; a missing or malformed file means empty (an unreadable or malformed file is logged once, without its content), and entries that are not group mids are ignored. Deleting it and logging in again restores strict group sends. |
| `categories.json` | Your chat categories (names you typed and the chats in each), mode `0600`. They stay on this machine: nothing is sent to LINE, and LINE's own chat categories on your phone or LINE desktop are not read or changed. |
| `deleted.json` | Local-only deletion markers (deleted chat cutoffs and deleted message ids scoped by account, mode `0600`). Deleting locally removes local JSONL, `index.db`, drafts, and cached media without changing LINE servers or other devices (unlike `unsend`). A session change stops further cleanup and event publication. Work already started for the old account can finish. A marker that cannot be written fails the deletion and nothing is erased. An interrupted deletion can hide a chat before cleanup finishes: JSONL and SQLite plaintext and media may remain on disk, and the marker records that. The next daemon start removes them, before clients can connect, and keeps messages newer than the deletion; if the message file still cannot be read or removed, each later start tries again. A message file that cannot be read is kept, together with the cached media that only it lists. Deletions interrupted under versions without this record are not retried. A cached media file that cannot be removed is reported and then left to the media cache limits. A draft, pin, category or similar local setting of an interrupted deletion can remain. Indexed search, the JSONL fallback and the recalled query exclude records covered by persisted deletion markers. |
| `sock` | The socket the panel talks to. |
| `lock` | An empty file that stops a second daemon from starting. |
| `qr-<time>.png` | The login QR code, while it is on screen. Removed when the login ends, and at the next start if the daemon stopped first. |
| `web-push.json` | Web Push VAPID key pair and browser push subscription credentials, mode `0600`. |
| `tls/cert.pem`, `tls/key.pem` | Tailscale HTTPS certificate and private key (`key.pem` mode `0600`). |
| `profiles/<name>/notices.json` | Notification titles and previews written by child profiles and watched by the primary web server for multi-profile Web Push. Emptied when that profile logs out of LINE (also when the daemon stops right after) and when it starts with no saved session. |
| `logs/debug.jsonl` (`logs/debug.1.jsonl`, `logs/debug.2.jsonl`) | Privacy-redacted structured local debug logs (mode `0600` inside `0700` dir, 4 MiB × 3 = 12 MiB rotation cap), combining daemon events and authenticated Web/PWA diagnostics (`ENIL_LOG_LEVEL`, default `info`). Redacts LINE mids, tokens, cookies, web keys, PINs, QR URLs, home paths, and message bodies; zero outbound telemetry. |

Each browser also stores its web sign-in cookie and local drafts, reply
targets, mentions and unconfirmed sends, keeps the ids of the last 16
stickers sent from it, and of the last 16 LINE emoji used as reactions, for
each account, keeps offline copies of recent
chats and history in IndexedDB, and may keep thumbnails and profile pictures
in its media cache. When a durable replay gap is confirmed, the browser clears
cached histories for that account in the current profile, including closed chats.
If clearing fails, the page blocks stale history reads and retries on the
next cache access. A `localStorage` key identifies the profile and account and
holds a pending marker until the IndexedDB transaction succeeds. It includes
a random value and, when known, the boot ID, event stream ID and sequence so
concurrent tabs can identify the same gap. It contains no messages. A successful cache clear also removes matching markers.
IndexedDB keeps the last sweep version with the account's history metadata so
older tabs cannot replace new history with stale rows. Those tabs can still
apply recalls and deletions directly to the stored records. The same transaction
updates the cache version and keeps up to 1,000 recent recall and deletion
positions with their previous and resulting versions per account and profile.
These entries contain no message bodies. A new history row can also record
the event position of a committed deletion for that chat or an account sweep.
These positions distinguish a reopened chat from an older offline copy. A tab that missed an event cannot
skip it by processing a later event. Before the first history write, a separate
transaction reserves a version even for an empty cache. Failed recalls and
local deletions in IndexedDB are retried once. A second failure marks the
account's offline history for clearing. If the browser also blocks the marker,
the retry guard lasts only for the current page. Drafts and pending sends are preserved. Each chat draft and each unconfirmed send has a separate local
storage record so other tabs can update their own records independently. While connected, the web page
syncs committed draft text with daemon `drafts.json` after IME composition
finishes. It can
review, edit, dismiss, or approve Agent suggested drafts. Leaving the web
page clears its cookie but does not clear those drafts or sticker ids, or
revoke copied cookies. A LINE logout clears that account's drafts and sticker
ids in the browser when the page receives the logged-out state. Clear the site's data and browser cache on each device to remove its
browser data. Change the web key and restart the daemon to revoke copied
cookies.

The optional terminal client (`tui/`) talks to the daemon through `sock` and
never writes into the daemon's state directory. It keeps its own files in
`~/.local/state/enil-tui/` (or `$XDG_STATE_HOME/enil-tui/`, mode `0700`,
files `0600`): collapsed list sections and recently used stickers. Chat
categories live in the daemon's `categories.json`, shared with the panel and
the web page; on its first start after that change the TUI moves any older
`enil-tui/categories` into the daemon and deletes it. It makes no LINE
requests of its own; everything goes through the daemon. Delete that
directory to remove its files.

How messages are stored:

- Messages that arrive while the daemon is running, including messages from
  chats with Letter Sealing (end-to-end encryption) on, are stored
  decrypted.
- Older messages that the daemon fetches from LINE, when you open a chat or
  scroll back, are stored as LINE sent them. For a chat with Letter Sealing,
  that is ciphertext. Once the daemon has decrypted such a message, it also
  stores the decrypted text next to it, so the chat opens without decrypting
  it again. The keys that decrypt it are in `storage.json` in the same
  directory either way.
- The message files only grow at the end. When a message is edited, the
  daemon reads the new version from then on, but the old version and its
  decrypted text stay in the file until the daemon next rewrites it (it does
  this once a file holds about twice as many lines as it uses).
- When someone unsends a message, the daemon marks it as unsent. The original
  content stays on disk (`index.db` keeps `recalled_text` out of normal search
  and history, accessible only through the explicit opt-in `recalled` query).
  This also applies when decryption finishes after the recall. For existing v2 and v3
  indexes, the daemon flags chats with recalls for a one-time check against
  local JSONL, including entries with stale text. Before accepting new writes,
  the repair stages existing recall text in `index.db` (`unverified_recalls`)
  and sets the `index_repairs` marker in the same transaction. Search, history
  and recall queries cannot read these copies. Reconciliation removes each
  copy once JSONL supplies the body or matching ciphertext verifies the indexed
  text. A late decryption retires the copy only after the matching plaintext
  reaches JSONL. Unresolved copies survive reindexing until the message or
  chat is deleted.
  If repair fails after schema validation, SQLite rolls back the transaction
  and the daemon retries on the next open. A confirmed SQLite corruption or
  invalid database error still triggers an index rebuild. Before a speculative
  ciphertext replacement, the index preserves the previous verified body and
  version so a failed append can recover it. Repair uses local data only.
- Agent interfaces (`enil-ctl`, `enil-mcp`) support fail-closed guardrails:
  `ENIL_LOCK_PROFILE`, `ENIL_READONLY=1`, `ENIL_AGENT_DRAFT_ONLY=1`,
  `ENIL_ALLOW_CHATS`, `ENIL_AGENT_RATE_LIMIT`, and loopback-only `--webhook`
  targets (`127.0.0.1`, `localhost`, `[::1]`). `ENIL_ALLOW_CHATS` limits where an
  agent writes, not what it reads: it can still forward or quote into an allowed
  chat what it read in any other chat. The guardrails do not limit `/mcp` on the
  web address.

The daemon keeps files in `media/` (including `media/albums/`) permanently by default
(`ENIL_MEDIA_MAX_AGE_DAYS=0`, `ENIL_MEDIA_MAX_MB=0`), and files already saved on
disk remain openable even after LINE's 7-day server expiry. Setting positive
limits re-enables oldest-first cleanup. In addition to auto-downloading incoming
media and opened chats, the daemon gently backfills unexpired (<7-day)
attachments already stored in `messages/` in the background (one session round,
throttled, stopping immediately on rate-limit/restriction signals).
`media/public-images/` still drops
entries older than 14 days or past 500 MB. `media/avatars/` has no age limit
and a 20 MB cap. The daemon deletes a `clipboard-*` image after the send,
whether the send succeeds or fails.

The plugin does not encrypt any of these files. Anyone who can read this
directory as you can read your messages. Exclude it from backups and from
file sync.

The local history is a deliberate trade. The panel behaves like a desktop
client: history survives restarts, and media does not ask LINE again. In
exchange, message content sits on the same disk that already holds the
session keys able to fetch it.

## Remove your data

- **Log out of LINE** in the panel or web page to end the session. The daemon
  asks LINE to end the session and deletes the login token fields (`.auth`,
  `refreshToken`, and `expire`) from `storage.json`. It keeps the E2EE keys,
  the login certificate, the message history, the saved names, and the media
  on disk. If a field cannot be deleted (for example, the file is not
  writable), the logout reports an error and the token stays in
  `storage.json`. The panel or web page that sent the logout shows that error
  on the login screen, with buttons to log out again or dismiss it. Only that
  panel or page keeps it, in memory: a web page loses it when it is closed or
  reloaded, and the panel when it restarts. A later successful logout from
  that panel or page, or a login, also clears it. Fix the cause and log out
  again, or stop the
  daemon and delete `storage.json` from the state directory by hand. That
  also removes the E2EE keys and the login certificate; the next login creates
  new ones. A daemon that is
  stopping waits up to 2 seconds for its logouts to finish, including one
  sent while it stops, and refuses new logins; a logout cut short leaves the
  token in `storage.json`. From the moment a logout starts, the session sends
  LINE nothing but the logout itself, and nothing at all once the logout is
  done; that includes the open push connection, which stops sending. A
  stopping daemon likewise lets a logged-in session send only that logout.
  This covers every request made with the session's token. Profile pictures
  and sticker details are downloaded from LINE's public CDN without it, and
  so are the stickers and FLEX images the panel shows, from their own URLs.
  Such downloads may still go out after a logout or stop begins, and after
  the logout has ended. These include downloads that were already queued;
  downloads for work that was already under way when the logout or stop
  began, such as a chat-list refresh, a page of history, or a login that the
  logout cancelled; and, during a stop, downloads for a chat or the sticker
  picker that you open.
- **To remove one extra profile and its data**, run
  `enil-ctl profiles remove <name> --purge`. The daemon stops that profile's
  daemon (SIGTERM, then SIGKILL after 5 seconds) and deletes
  `profiles/<name>/` only after it has exited, because it writes its state and
  messages while it shuts down. If it does not exit or the directory cannot be
  deleted, the profile is still removed from the list, the command reports an
  error, and the directory, session keys included, stays on disk; delete it by
  hand once the process has ended. Until it is deleted, adding a profile with
  the same name first deletes the directory and is refused while that fails.
  The daemon remembers this only until it restarts; after that, a new profile
  with the same name reuses the directory and its session keys. If the
  profile list itself cannot be saved, the removal and the purge still go
  ahead and the command reports that error, together with the purge error if
  the purge fails too. A save queued before it may already have recorded the
  removal; if not, the list on disk still names the profile until the next
  change that saves the list succeeds. If the daemon restarts before that,
  the profile can be back in the list, and its daemon then starts again
  unless the list on disk already had it stopped. It then uses its old
  session keys if they are still on disk. Log the profile out first
  to end its LINE session.
- **Stopping a profile** (`enil-ctl profiles stop <name>`) and removing it
  without `--purge` stop its daemon the same way: SIGTERM, then SIGKILL after
  5 seconds. A stop answers without waiting for that; a remove without
  `--purge` waits for it and keeps `profiles/<name>/` on disk. If the profile
  list cannot be saved after a stop, the profile still stops and the command
  reports an error, and unless a save queued before it already recorded the
  stop, the list on disk still has the profile enabled until the next change
  that saves the list succeeds. If the main daemon restarts before that, the
  profile can start again. A start whose list save fails still starts the
  profile and reports an error. The profile does not start, and the error
  says so, when its daemon cannot be launched or when a stop, a removal or
  the main daemon's shutdown comes before the start finishes. A restart
  before the next successful save can leave a started profile stopped. A
  profile whose daemon could not be launched stays enabled: the next change
  that saves the list records it as enabled, and a restart after that starts
  it. An
  add whose list save fails adds nothing and starts no daemon, unless a
  save queued before it already recorded the add; a restart before the next
  successful save can then list the profile and start its daemon.
  `profiles/<name>/` stays on disk. When the main daemon itself
  shuts down, the shutdown sends the profile daemons only SIGTERM; a profile
  stopped a few seconds before can still get the SIGKILL its stop sends.
  Under `enil.service`, on a `systemctl stop` and also each time the main
  daemon exits by itself (a crash or a clean exit), systemd sends SIGTERM to
  every process the service still has, and SIGKILL to any still running
  after its stop timeout (`KillMode=control-group`, the default). systemd's
  default timeout is 90 seconds; Omarchy sets it to 2 seconds for user
  services, the same as the daemon's own limit for its shutdown. After the
  main daemon exits by itself, `Restart=always` starts it again, and it
  starts every profile that the list on disk has enabled.
- **To remove everything**, log out, then follow
  [Uninstall](README.md#uninstall) on Omarchy. On a Mac, stop the launchd
  agent as described in [docs/web.md](docs/web.md#run-it-on-a-mac), then
  remove `~/Library/LaunchAgents/io.github.frankekn.enil.plist`,
  `~/Library/Logs/enil/`, and the agent's state directory. Clear the site's
  data and browser cache on each device, turn off Web Push in browser Settings
  (or clear site permissions) to revoke browser push subscriptions, and remove
  this device from the list of logged-in devices in LINE on your phone. Deleting
  the state directory also removes `web-push.json` and `tls/` keys.
- **To drop only the message history**, stop the daemon first. The daemon
  keeps recent chats in memory and may write them back. On Omarchy with the
  default state directory (include `deleted.json` too if you previously deleted
  chats or messages locally and want LINE history re-fetched cleanly):

  ```bash
  systemctl --user stop enil
  rm -rf ~/.local/state/enil/messages ~/.local/state/enil/index.db* ~/.local/state/enil/eventlog.db* ~/.local/state/enil/deleted.json
  systemctl --user start enil
  ```

  On a Mac, stop the launchd agent as described in
  [docs/web.md](docs/web.md#run-it-on-a-mac), remove `messages/`,
  `index.db*`, `eventlog.db*`, and `deleted.json` from its state directory, then bootstrap and
  kickstart the agent again. The daemon fetches history from LINE again and
  starts a new local copy.
