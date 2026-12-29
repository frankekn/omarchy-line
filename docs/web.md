# Web page

[繁體中文](web.zh-TW.md)

The daemon can also serve LINE as a web page. One machine runs the daemon and
holds the LINE session, and any browser on your tailnet uses it. The browsers
share the daemon's one LINE login, so they add no devices to your LINE
account.

![The web page with a group chat open](images/web-en.png)

The page is off by default. It starts when `ENIL_WEB_ADDR` is set.

| Variable | Effect |
|---|---|
| `ENIL_WEB_ADDR` | `host:port` to listen on. Use the machine's Tailscale IP, for example `100.64.0.1:3440`. Do not use `0.0.0.0`: requests to the machine's actual IP will be refused. |
| `ENIL_WEB_KEY` | The sign-in key: 16 or more of `A-Z a-z 0-9 - . _ ~`. If missing or invalid, each start makes a new key. |
| `ENIL_WEB_TAILSCALE_LOGIN` | Which Tailscale account's devices can use the page without a key. Unset: the account that owns this machine. An exact `LoginName`, such as `owner@example.com` or `owner@github`: that account. `off`: nobody; every device needs the key. |
| `ENIL_WEB_HTTPS` | Controls the automatic companion Tailscale HTTPS listener (default enabled on tailnet IPs, listening on `port + 1`). Set to `0` to disable, or a port number (e.g. `8443`) to override the port. |
| `ENIL_WEB_PUBLIC_ORIGIN` | The `https://host[:port]` a tunnel serves the page under. See [Behind your own tunnel](#behind-your-own-tunnel). Unset: only `ENIL_WEB_ADDR` is accepted. |
| `ENIL_WEB_ACCESS_TEAM` | Your Cloudflare Access team name: `example` for `example.cloudflareaccess.com`. See [Sign in with Cloudflare Access](#sign-in-with-cloudflare-access). Unset: every browser on the public origin needs the key. |
| `ENIL_WEB_ACCESS_AUD` | The 64-digit Application Audience (AUD) tag of the Access application in front of the page. Separate several with commas, for example to add [agents](#let-an-ai-agent-in). Needed with `ENIL_WEB_ACCESS_TEAM`. |
| `ENIL_WEB_MCP_CLIENT_ID` | The OAuth client ID agents use to sign in to `/mcp`. Shows **Connect an AI** in Settings. See [Let an AI agent in](#let-an-ai-agent-in). Unset: the button is hidden. |

With a valid `ENIL_WEB_KEY`, the daemon logs
`[web] sign in: http://100.64.0.1:3440/` at start, without showing the key.
If the daemon made a new key, the line includes a link containing that key.
In each browser, open the address and type the key. The browser then keeps a
cookie for up to 400 days. Anyone with the key or a valid
cookie and access to the address can read and send messages. Change the key
and restart the daemon to sign out every browser. Leaving the web page clears
that browser's cookie, but does not revoke a copy of it or log out of LINE.
Change the key if a cookie or the key may have been exposed. The page uses
HTTP, so its cookie does not have the `Secure` attribute. Use a trusted
Tailscale network and keep the sign-in link private.

Link sign-ins and form sign-ins have separate locks for the whole web server.
Ten wrong keys within ten minutes block that method, even with the correct
key, until one of those failures is more than ten minutes old. If links are
locked and the form is not, enter the key on the sign-in page; if only the
form is locked, a sign-in link can still work. Together the two methods allow
up to 20 wrong keys in ten minutes. Requests with a `Host` that does not match
`ENIL_WEB_ADDR` receive 421, unless it is the name in
`ENIL_WEB_PUBLIC_ORIGIN` ([Behind your own tunnel](#behind-your-own-tunnel)). Sign-ins with `Sec-Fetch-Site: cross-site` or
`same-site` receive 403 and do not count toward the lock. POST and WebSocket
requests with an `Origin` must match the page's origin. Requests without it
are also allowed, for non-browser clients; this check does not replace
authentication.
The server allows up to 32 WebSocket connections at once.

The browser stores drafts, reply targets, mentions, unconfirmed sends and the
ids of recently sent stickers in its local storage, and may cache media.
Leaving the web page does not clear those files. Clear the site's data and the
browser cache to remove them; this also clears its cookie. A LINE logout clears
that account's drafts and recent stickers when the page receives the logged-out
state.

If the address does not exist yet (Tailscale is still starting), the daemon
tries again every 10 seconds. LINE keeps working in the meantime.

## Sign in automatically from your Tailscale devices

This is on by default when `ENIL_WEB_ADDR` is a Tailscale address. The server
asks its local Tailscale daemon which account owns this machine's own address
(`tailscale whois --json <ENIL_WEB_ADDR IP>`), and lets that account's devices
in without a key. It asks again every five minutes, and right away on the next
request if Tailscale did not answer or does not list this machine yet (it is
stopped or still starting), so a daemon that starts before Tailscale picks the
owner up later. If this machine is tagged or shared, it has no owner
and every device needs the key. To name a different account, set
`ENIL_WEB_TAILSCALE_LOGIN` to its exact `UserProfile.LoginName`; to turn the
feature off, set it to `off`. On macOS, the App Store CLI is
`/Applications/Tailscale.app/Contents/MacOS/Tailscale`. On Linux, `tailscale`
must be on the daemon's `PATH`. No extra service or proxy is needed; keep
opening the same `http://<Tailscale-IP>:3440/` address.

The server asks its local Tailscale daemon who owns the actual TCP peer IP.
It never accepts an account name from HTTP headers. Only native tailnet IPs
and the owner's untagged devices qualify. Other accounts and tagged devices
still need the web key. When Tailscale does not answer, the server replies
503 rather than 401: the page then shows "Connecting to your LINE" and keeps
retrying instead of asking for the key or dropping its cached chats. That
screen also offers "Sign in with a web key instead". A lasting "cannot tell"
is not a wait: when the CLI is missing or cannot be run, or Tailscale does not
know the peer address, the server answers `signedIn:false` and the page asks
for the key. The daemon logs the effective setting once, as
`[web] tailscale keyless sign-in: owner <login>` or `off (<reason>)`. Keep a
fixed `ENIL_WEB_KEY` as a fallback if the CLI is unavailable. Access is granted to
all devices owned by that account, so only name your own account.
Connect directly: reverse proxies and subnet routers can hide the browser's
identity, and proxy-marked requests are not automatically authenticated.

Identity decisions are cached for up to 15 seconds. Tailscale access does not
mint a persistent browser cookie. Existing WebSockets remain authorized until
they disconnect; a new HTTP request or WebSocket handshake checks identity
again using the cache. Changing the web key only revokes key-based cookies.
To disable automatic access, set `ENIL_WEB_TAILSCALE_LOGIN=off` and restart
the daemon; the restart also closes existing WebSockets. “Leave web page” clears
the key-based cookie, but an allowed Tailscale device can immediately enter
again without a key.

## HTTPS and installable PWA

When `ENIL_WEB_ADDR` binds a tailnet IP and HTTPS certificates are enabled for
your tailnet (with `tailscale cert` permitted for the daemon's user), the daemon
automatically provisions and renews a certificate in `<stateDir>/tls/` and opens
a companion HTTPS listener on `port + 1` (for example
`https://<machine>.<tailnet>.ts.net:3441/`). The original HTTP listener stays up
on `ENIL_WEB_ADDR`.

- Connect using the full `*.ts.net` MagicDNS hostname; requests to an IP or
  short hostname on the HTTPS port receive `421`.
- Because TLS terminates directly on the daemon, `ENIL_WEB_TAILSCALE_LOGIN`
  continues verifying the real Tailscale TCP peer IP without proxy headers, and
  key-based cookies carry the `Secure` attribute.
- On HTTPS, browsers can install the page as a standalone PWA (with an app-shell
  Service Worker at `/sw.js` that never caches `/api/*`, `/p/*`, or sign-in
  links) and display unread counts on the app icon via the Badging API.
- Set `ENIL_WEB_HTTPS=0` to disable the companion HTTPS listener, or set it to a
  port number to choose a different port.

### Background push notifications

Over HTTPS, open **Settings → Background push notifications** to enable Web Push
for the active profile (each profile on the same device can enable push and
toggle **Hide message preview** independently):

- On first startup the daemon generates a P-256 VAPID keypair and stores it
  alongside browser subscriptions in `<stateDir>/web-push.json` (mode `0600`).
  Automatic Tailscale HTTPS sets the VAPID subject to
  `https://<machine>.<tailnet>.ts.net`; standalone or custom-TLS deployments
  fall back to `mailto:enil@example.com`. `ENIL_WEB_PUBLIC_ORIGIN`, when
  set, is the subject instead of either.
- Every notification payload is end-to-end encrypted with RFC 8291
  (`aes128gcm`) before leaving the daemon; only official browser push relays
  (FCM, Apple APNs, Mozilla Autopush, Microsoft WNS, Samsung Push) are accepted,
  and relays cannot read chat names, message contents, or LINE chat IDs.
- Child profiles persist their notice ring to `<profileDir>/notices.json` so all
  profiles apply the exact same `notify()` / `notifyCall()` gating policy
  (own-message filtering, hidden/muted chats, calls, and read suppression).
- Foreground duplicate suppression is handled server-side per device: while a
  subscribed browser tab is viewing a chat over HTTPS WebSocket, the server
  skips sending Web Push to that device for that chat. The tab must be visible,
  its window focused, and used within the last 30 seconds
  (keeping the Service Worker 100% `userVisibleOnly` compliant for Apple APNs
  while other devices and other chats still notify normally).
- Enable **Hide message preview** (per profile) to send a generic alert text
  while still opening the matching chat when tapped.
- On iPhone and iPad, Safari requires adding the HTTPS page to the Home Screen
  first and opening the installed PWA before push permissions become available.
- Browser endpoint rotations (`pushsubscriptionchange`) automatically re-register
  via `/api/push/rotate` while preserving subscribed profiles.
- Clicking **Leave web page** revokes that browser's push subscription across
  all profiles without affecting other devices; expired subscriptions (`404`/`410`)
  are also pruned automatically.

## What the page can and cannot do

The page sends the same commands as the panel, over a WebSocket that the
daemon connects to its own socket. These are different from the panel:

- Files are uploaded from the browser, then sent. Uploads are kept under
  `media/web-uploads/`; the bridge tries to remove each after the daemon
  answers the send, whether it succeeds or fails. Leftover uploads, including
  ones never sent or whose reply was lost, are swept when they are over 24
  hours old: at startup and then hourly. They can remain longer while the
  daemon is stopped or a deletion fails. Uploads share a 1 GiB storage limit;
  up to four can run at once. An upload stops after 30 seconds without data
  or one hour in total. A file that cannot be uploaded stays in the
  conversation as a failed message with **Retry**. If the upload finished but
  the connection was lost before the send, Retry uses the uploaded copy. The
  page asks the server to delete that copy when it is no longer needed or the
  page closes. After a reload, Retry asks for the file again. The page normally
  reloads itself after a daemon update. While it holds unsent files it shows a
  notice with **Reload** instead.
- The clipboard commands are refused. They read the daemon machine's
  clipboard, not the browser's. Paste an image into the page instead; a dialog
  asks before it is sent. When the clipboard also holds formatted text, such as
  copied spreadsheet cells, the text is pasted and no image is sent.
- The WebSocket forwards only the commands the page itself sends. It refuses
  other daemon commands.
- The page can read only the media cache and the login QR. This boundary
  assumes the state directory is not being changed by an untrusted local
  process. A program running as the daemon's user can already read
  `storage.json` directly.
- The server can serve JPEG, PNG, GIF, WebP and files with an ISO-BMFF `ftyp`
  signature inline via `/api/file`; other files download unless opened
  through `/api/open` (`?open=1`), which verifies magic bytes against a safe
  whitelist (images, MP4/WebM/QuickTime/audio, PDF, Office `.docx`/`.xlsx`/`.pptx`/`.doc`/`.xls`/`.ppt`,
  and NUL-free plain text `.txt`/`.md`/`.csv`/`.json`/`.log` — never HTML, SVG,
  or active content) and rejects cross-site `Sec-Fetch-Site` requests. For
  magic-byte-verified PDFs opened with `open=1`, the response intentionally omits
  CSP `sandbox` so built-in browser PDF viewers can render; this same-origin
  PDF document tradeoff is mitigated by `%PDF-` magic-byte checks, `nosniff`,
  `default-src 'none'; object-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
  and viewer isolation. Playback and Quick Look support depend on the browser.
- Image and GIF uploads stop at 20 MiB; videos and files stop at 1 GiB. The
  page checks the file's contents and name before uploading it.
- The browser loads stickers and FLEX images directly from their HTTPS URLs.
  Those hosts can see the browser's IP address and the requested URL.
- A FLEX card shows its pictures, words and `https://` links, not its original
  layout. Buttons that do anything else appear as plain text.
- An official account's rich message shows its picture, and its areas open
  their `https://` pages. If the picture does not load, its words and links
  take its place.

### In a conversation

- Tap a sender's picture in a group to open your 1:1 chat with them, also when
  they are not in the chat list. **Back** returns to the same place in the
  group. Tap the sender's name to mention them.
- Long-press a message on a touch screen, or right-click it, for its actions:
  a row of reactions, reply, copy, forward and so on. With a mouse, links,
  pictures and selected text keep the browser's own menu; hold Shift to get it
  anywhere. By touch, text is copied from this menu instead of selected.
- Swipe a message left to reply to it. You can answer with text or a sticker.
  Files and photos cannot carry a quote; sending one ends the reply unless you
  have begun to type.
- A reaction shows at once. If LINE refuses it, it goes away again and the
  page shows the error. Tap a reaction to see who reacted; add, change or
  remove your own from the message menu. The daemon keeps this list for recent
  messages only.
- **More reactions**, after the six faces in the message menu, lists the LINE
  emoji you can react with: the last 16 used from this browser, LINE's own
  packs, and the packs you have. Tap the one you chose before to take it back.
- Tap a sticker to open its pack in LINE STORE. One to three LINE emoji on
  their own appear large.
- A sticker with a small speaker has a sound. Tap it to hear it and to start
  its animation over; it never plays by itself. Its pack is under **Open in
  LINE STORE** in the message menu. On a touch screen the picker's preview
  plays the sound too.
- **Photos and videos** in the chat options lists the pictures and videos that
  your host has stored for the chat, by month. Open a picture to step through
  all of them. The image viewer shows who sent a picture and when; choose the
  date to go to its message. Choosing a video goes to its message.
- Pasting an image or dropping files opens a dialog with the chat's name and
  the files. Remove some, or add more by pasting or dropping, then press Send
  or Enter. Cancel or Esc uploads nothing, and changing the chat or account
  closes the dialog without sending.
- Videos play in the conversation. Nothing is downloaded until you press play,
  and one video or voice message plays at a time. If a video fails, press play
  again; one that still does not play becomes a file card with Open and
  Download.
- A chat with more unread messages than fit on the screen opens at the first
  unread one. A chat you return to from a person's 1:1 chat opens where you
  left it.
- Photos sent together appear as one block.
- The sticker picker has a tab for each pack, and **Recent** for the last 16
  stickers sent from this browser. Swipe to go to the next pack, or use the
  arrow keys, Home and End while a tab has the focus. With a mouse, one click
  sends a sticker and closes the picker.
- On a touch screen the picker opens where the keyboard was. The first tap on a
  sticker shows it, moving if it is animated, and the second one sends it. The
  picker stays open for the next one. Tap the sticker button or the message
  field to go back to the keyboard, or the messages to close the picker.
- On a phone the keyboard stays open while you hold, answer or react to a
  message. When it opens or closes, the last message you could see stays in
  view.
- On an Android phone, the back button closes an open panel, menu or search
  before it leaves the chat or the list.

Long-press or right-click a chat in the list to pin, mute, mark as read,
categorize, hide or delete it without opening it. **Mark as read** sends a
read receipt in the `manual` mode too, but not when receipts are `off`.

While a dialog or the picture viewer covers the chat, automatic read receipts
wait until it closes.

The sidebar heading shows the number of visible chats and contains **Sync**.
Use it to refresh the chat list and the open conversation. The LINE disconnected
and restricted notices also offer retry. Search matches chat names, senders and
message previews. To unhide a chat, search for it, open the **Hidden** result
and choose **Unhide**. A divider marks the first unread message when it can be
identified in the loaded history. A quoted reply shows the original sender
when available and up to two lines of text. Tap the quote to jump to the
original. If it is not loaded yet, the page loads older messages until it
finds it, up to 20 pages. Recalling or deleting the original
also removes its sender and text from the quote.
In the image viewer, use the arrows to switch images and the wheel,
double-click, pinch or zoom buttons to change the zoom.

While you follow new messages at the bottom, the page can remove older loaded
messages to keep about 500 confirmed rows. Scroll up to try to load them again;
see the sparse-cache limitation below. The page keeps the loaded history while
you read above the bottom, and defers removal when it would disturb a
selection, focus or media. The unread marker is removed with its message.
After scrolling away from the bottom,
**Jump to latest** returns to the newest loaded messages and resumes following.
Older messages are requested about two screens before the top. They are added
when you reach the top or stop scrolling, so your position does not move.
When you pause while scrolling through history, the header shows the date of
the first visible message. The date clears when you return to the latest messages.
When a new incoming message arrives while you are reading older content,
the button shows **New messages** without moving your reading position.
This cue is local to the open conversation and clears when you return to the
bottom.

Adjacent messages from the same author within five minutes form a visual run.
Dates, unread dividers, replies, system events, unsent messages, sends that
are queued, uploading, failed or unconfirmed, and decryption errors break runs. Every message retains its time and read status. Day headings show Today
or Yesterday when applicable, with the full date in their accessible name and
hover text.

A sent message appears at once, and its chat moves up the list without waiting
for LINE. A clock appears beside the time only when LINE takes longer than a
second. Opening another chat does not wait for the send. A text that waits for
the connection has a Cancel button until it starts sending; the text returns
to the message field if that is empty.

Unconfirmed sends remain visible for review and manual retry. If the outcome
is unknown, retrying can send the same message twice. Recent acknowledged
sends remain visible while the page waits for their matching echo; this
temporary cache is cleared on reload.

With the image viewer closed and focus in the chat list or message area, `/`
returns to the list and focuses search, `r` syncs, and `j`/`k` select a chat
or scroll messages. These character shortcuts do not run on other controls.
On the first workspace render, the list gets focus if the viewport is wider
than 700 px, the primary pointer is not coarse, and nothing else is focused.
Its focus ring shows only when you move the focus there with the keyboard.
With no chat open, the conversation pane offers a "Switch chat" button and,
when there are unmuted unread chats, a button to open the next one. Each
button shows its keyboard shortcut.
Clicking a blank area can move focus to the page body; the character shortcuts
then stop until you focus the list or messages again.

Outside inputs, up/down also navigate. When navigating the list, Enter opens
the selected chat if focus is on the list, a chat row or the page body. Esc
closes an open message or chat menu first, even from the message input.
Outside inputs it then closes the sticker or mention picker, cancels a reply,
returns to the list, or clears search.
Esc also closes the mention picker from the message input. These shortcuts
require the chat workspace and ignore Ctrl, Alt, Command and text composition.
Use up/down, `j`/`k`, `/` and `r` without Shift.

Ctrl+K (Command+K on a Mac) opens the chat switcher from anywhere in the
workspace, including the message input. The "Switch chat" button above the
list opens it too. With a mouse, the buttons above the list ("Switch chat",
"Next unread" and "Search messages") show while the pointer is over the list
or focus is in it. Type part of a chat name: exact matches come first, then
prefix, substring and in-order letter matches. Chats with unread messages and
recent activity lead each group. Hidden chats are listed with a "Hidden" tag.
Up/down select, Enter opens and Esc closes and returns focus.

"Search messages" above the list, or Enter in the chat search box, opens
message search. It searches only messages synced to your host, not all of
your LINE history. If a search fails, the reason and a Retry button appear; if
it times out, a notice says that the results are incomplete. Type text and
press Enter. Results list the chat, the time and a snippet with the match
marked, newest first. Up/down select, Enter on
an unchanged query opens the selected message, and Esc closes and returns
focus. The chat opens like a click, so it is marked read the same way, and
older pages load until the message is in view. "Search" in the chat header
searches only the open chat; "Search all chats" widens it. Hidden chats are
left out unless searched from their own header. See
[Search](protocol.md#search) for what can be matched.

"Next unread" above the list appears when a visible chat has unread messages.
It opens the next unread chat below the current one in list order and wraps
to the top. Alt+Down does the same outside text fields, and `]` does it when
focus is on the chat list or the messages. Opening a chat this way marks it
read like a click. On a phone's list, the chat you last opened counts too. If
no other chat is unread, a notice says so.

The tab title shows the unread total of visible chats, for example
`(3) Line Web`, capped at `99+`. The favicon gets a dot while there is unread
mail. The title adds "Offline" after the connection drops and "Sign-in
required" when the web session needs a key.

In the message input, Enter selects an open mention choice. Otherwise, Enter
sends when the viewport is at least 701px wide and the primary pointer is
fine; in other cases it adds a line. Shift+Enter adds a line. In the image
viewer, left/right switch images, `+`/`=` and `-` zoom, Shift plus the arrow
keys pan, and Esc closes the viewer. A zoomed image can also be dragged.

If a reconnect detects that the web cookie has expired, reconnecting stops
and a notice offers a sign-in link. The page and composer stay in place so you
can copy a draft before signing in. Drafts already saved in browser storage
remain available after sign-in.

When a visible tab loses a working connection, it retries immediately once,
then waits 0.5, 1, 2 and at most 4 seconds between attempts. The immediate
retry is limited to once every 4 seconds. Initial connection failures and
hidden tabs start at 1 second. Hidden tabs back off to 15 seconds. Returning
to the tab or regaining network can skip the wait. A visible tab probes a
suspect live connection for 300 ms to 2 seconds based on the last measured
round trip. After receiving the first snapshot, the page sends one numbered
ping to the web bridge to measure the new connection. A pong alone cannot
keep the page waiting indefinitely for the first chat snapshot.

On a brief reconnect, the page can reuse recently loaded history and drafts
for up to 30 seconds if the daemon confirms the same event position and the
account and chat list still match. Pending edits, unread messages and missing
members still trigger the relevant refresh. A shared draft update also forces
a fresh list on reconnect because the daemon may have evicted another chat's
draft. The list supersedes remote draft events received while the page was
flushing pending writes. Local edits and events received after the list request
keep priority over its reply. If the list confirms a draft was cleared while
offline, cancelling input composition will not restore the old text.

If replay reports a gap, the page discards earlier history even when an account
restriction prevents an immediate reload. Pending sends and new events remain.
If clearing IndexedDB fails, the page retries before using that account's
history cache again. A pending marker in `localStorage` carries this retry
across page reloads when browser storage is available. A tab that loaded
history before another tab cleared it can still read new data. Its history
snapshot writes are suspended until it reloads or processes its own gap.
Recalls and deletions still apply directly to the latest cached history.
A failed initial write can retry against the same version. If another tab
advanced the version, an old snapshot cannot overwrite it. Tabs processing a
batch at different times follow the same version changes in order. A repeated
chat deletion within the retained batch leaves messages received after the
chat reopened intact. The browser tracks the last 1,000 recall and deletion
positions. Beyond that window, a matching deletion or sweep position on a new
history row can still prove that the chat reopened after the old deletion.
Without that evidence the browser removes the offline copy. If a restriction
delayed a history reload after a gap, lifting it from another client resumes
the reload on the existing connection. An older tab that falls outside this window may need to reload to
resume saving history.
Tabs that cleared the exact same boot, stream and head sequence can both
save fresh history even if they reconnected at different times. Different
head sequences remain isolated. Other profiles and accounts are unaffected.

The browser's Performance timeline keeps only the latest `enil.ws.*` duration
for each stage (wait, handshake, first frame, probe and total reconnect).
These measurements stay in the tab and contain no chat or account data.

The page's HTML, CSS and JavaScript
are sent with Brotli or gzip when the browser accepts it. Media from
`/api/file` is already compressed and is sent as is. Signed-in initial page
loads also preload `GET /api/bootstrap` and use read-only `GET /api/history`
over HTTP while the WebSocket handshake completes, compressing JSON payloads of
512 bytes or more.

### Group encryption warnings

A warning below the chat header means enil saw an older group key, two
incompatible encryption methods, or a missing key. Check the conversation in
the official LINE app. You can still read history and edit drafts. A manual
send checks the current key again and can succeed after a rotation. enil
cannot change how another device reads messages already sent.

### Settings

The page has no top bar. The gear button at the bottom left, next to your
name and the connection status, opens a dialog with four options. The status
is a dot and a word, in the warning color while the page is disconnected. On
a phone the button is at the bottom of the chat list; an open chat shows only
its own header. On the LINE sign-in screen the button and the status sit in
the bottom-left corner. Each browser keeps its own settings in local storage;
the server does not store them.

- **Interface text** scales controls, menus, settings, sender names, times and
  status. Choose 85%, 100%, 115%, 130% or 150%, where 100% is 14 px.
- **Reading text** independently scales chat names, message bubbles and the
  message input, with the same five sizes and a 14 px default. Sidebar previews
  and quotes scale with it while staying smaller than chat names. On phones,
  the input stays at least 16 px to prevent zoom when you focus it. Previously
  saved **Message text** sizes continue to apply.
- **Theme** is **Match system** by default, which uses the neutral light or
  dark colors from the system setting (see [DESIGN.md](../DESIGN.md)). The other themes take their colors from
  Omarchy themes: Catppuccin, Catppuccin Latte, Everforest, Flexoki Light,
  Gruvbox, Kanagawa, Matte Black, Nord, Rosé Pine and Tokyo Night. Some text
  colors are adjusted so that all text meets WCAG AA contrast.
- **New message sound** is off by default. When it is on, the page plays a
  short tone for a new message from someone else. It does not play for your
  own messages, hidden chats, or the chat that you are viewing while the
  window has focus. One chat plays at most one tone every 2 seconds.

Changes apply immediately. Both text sizes are saved in this browser and
apply before the first frame on reload. If you previously saved one text size,
that size becomes the starting value for both controls. Esc or the close
button closes the dialog and returns focus to **Settings**.

### Pinned and muted chats

Open **Chat options** (the three-dot button) in the chat header to reach
**Pin**, **Mute** and **Hide**. Press Escape to close it and return focus to
the button. Pin and Mute turn each preference on or off for the open chat.
The daemon keeps them in `pinned.json` and `muted.json` in its
state directory, so every device that opens the page sees the same pinned and
muted chats.

- Pinned chats stay at the top of the list, sorted among themselves by recent
  activity, with a small pin mark. The quick switcher puts them first in each
  match group, and "Next unread" follows the same order.
- A muted chat stays in the list. Its unread count shows in a dimmer badge
  next to a muted-bell mark, and the chat does not move to the unread group.
  It plays no new message sound, does not count in the tab title, and "Next
  unread" skips it. The daemon also sends no desktop notification for it.
- An official account with unread messages that is not pinned, muted or in a
  category is listed with the other unread chats. It goes back under **Official
  accounts** once you have read it and opened another chat.
- Screen readers hear "Pinned" or "Muted" as part of the chat row name.

The panel (QML plugin) shows and changes the same settings. See
[usage.md](usage.md#pin-or-mute-a-chat).

### Daemon status

Below the settings, a read-only **Status** block shows what the daemon
reports in `state.json` when the dialog opens. It does not update while the
dialog stays open:

- **LINE sign-in**: signed in (with your LINE name), signed out, signing in,
  or failed.
- **Push connection**: connected or disconnected since a time, or paused by a
  LINE restriction with its code.
- **Last sync**: the last time the chat list was fresh.
- **Sync failures in a row**, with the reason when there is one.
- **State updated**: the last time the daemon wrote its state.

Times from today show only the clock. Older times add the date, and the year
when it is not the current year.

A row whose field the daemon does not write is left out. `state.json` has no
daemon version or commit, so the block does not show one. It has no restart
or other actions.

### Debug logs

Below **Status**, **Debug logs** controls local diagnostics for both the
daemon and the browser:

- **Enable verbose debug logs (30 min)** temporarily switches the profile's
  log level to `debug` via `POST /api/logs/config` and automatically reverts
  after 30 minutes (or reverts immediately when turned off).
- **View logs** opens a live-filterable modal (`GET /api/logs`) by source
  (`All`, `Daemon`, `Web`), minimum level (`Debug+`..`Error`), keyword, and
  optional 2.5 s live polling. Browser-side errors, WebSocket reconnects, send
  failures, and media/upload errors batch to `POST /api/logs` while signed in,
  or show from the browser's local ring buffer when the daemon is offline. Esc
  or the close button returns focus to Settings without closing Settings.
- **Download diagnostics** saves a sanitized `enil-debug-v1` JSON report from
  `GET /api/logs/export` (falling back to the browser's local buffer offline).
  Nothing is ever sent off your tailnet/host, except through a tunnel of
  your own (`ENIL_WEB_PUBLIC_ORIGIN`) when you open the page that way.

### Account

The **Account** section at the bottom of the dialog has two buttons, each
with a short explanation:

- **Leave web page** signs this browser out. LINE stays signed in.
- **Sign out of LINE** asks for confirmation, then signs the daemon out of
  LINE. The panel and every browser need a new QR code sign-in. It shows
  only while LINE is signed in.

### Data use

On the first connection the page gets no old events, only the latest event
number. On a reconnect it gets only the events after the last one it
applied, or the whole recent list after a daemon restart. See
[protocol.md](protocol.md#incremental-event-catch-up). The chat list preview
is at most 200 characters, so list search matches only that part of a long
last message.

### Note previews

The web page shows the excerpt and first preview image supplied by LINE.
When the preview is unavailable, **Open in LINE** still opens the original
post if LINE supplied a supported link. The preview keeps its space so that
surrounding messages stay in place. After a failed request the page waits
five minutes before retrying that note on a subsequent chat open.

### Message actions, voice and location

Messages with available commands show one **Message actions** button beside
the bubble. With a mouse,
hover over the message to reveal it; keyboard focus also reveals it. On touch
screens it stays visible with a 44px target. The menu uses text labels, supports
arrow keys, Home, End and Escape, and stays inside the viewport. Moving the
message by scrolling closes the menu without jumping the reading position.

Choose **Reply** or **React** in the menu. React focuses the first choice and
keeps the choices above the composer; selecting or cancelling returns focus to
Message actions. When an update removes those actions, focus returns to the
message area. The menu can also offer:

- **Copy** copies the text of a text, FLEX or other message with text. On a
  secure origin (HTTPS or `localhost`), the page uses the browser clipboard
  API. A plain HTTP address, such as a Tailscale IP, has no clipboard API, so
  the page selects the text in a hidden field and copies it with the browser's
  copy command. If the browser refuses both, a dialog shows the text already
  selected so that you can copy it by hand. "Copied" appears briefly on
  success.
- **Save** downloads an image, video, file or voice message through
  WS `download` → `/api/file?download=1` (matching the image viewer's **Download
  original**), with the same session cookie and host checks as other media.
  The file gets its LINE file name; without one it gets a name such as
  `line-image-<id>.png`, where the extension comes from the file's contents.
  File bubbles open via `/api/open` (`Open`, triggering iOS Quick Look or a
  browser preview tab for supported formats, plus a secondary `/api/open?download=1`
  icon link) and display `Ready` once cached locally. When Web Share Files is
  supported, cached attachments up to 25 MB also expose a message-menu
  **Share** action that prefetches on menu open so `navigator.share` can run
  synchronously inside the tap gesture (falling back to download on
  `NotAllowedError`).
- **Forward** is on text messages, pictures, videos and files. It opens a chat
  picker with the same ranking as the chat switcher, asks for confirmation, and
  sends the same content to the chosen chat as a new message. The daemon sends
  the original of a picture, video or file itself; it does not pass through the
  browser, and closing the page does not cancel it. If it is unclear whether
  LINE took it, the page says so and does not send it again. Hidden chats are
  not listed, nor are multi-person rooms for anything but text. Each row shows
  the chat's picture, and groups have a "Group" tag.

A voice message shows its length from LINE's `AUDLEN` metadata and a **Play
voice message** button. The button downloads the clip through the normal
download and E2EE decryption path and replaces itself with the browser's audio
player. When LINE did not send a length, it appears after the player reads the
clip. The page plays the clip from a `blob:` URL, so the player does not need
range requests.

A location message shows the place's title, its address and an **Open in
Maps** link to `https://www.google.com/maps?q=<lat>,<lng>`. The link opens in
a new tab without a referrer. The page does not embed a map or load map
images.

## Notification stream for an app

`GET /api/notices` is a server-sent event stream for a notification app on
the phone (frankekn/omarchy-line-android, a private repo). It takes the same
sign-in as the page. It sends a `notice` event, with the LINE message ID, for every message
that would be considered for a desktop notification, including ones the
desktop skips because the panel is open or the 2-second window is still
running. It sends a `clear` event when you read a chat on any device, and
drops a notice for a message a clear already covered. Event IDs are
`<bootId>.<seq>`. A reconnect with `Last-Event-ID` gets what it missed; an ID
from before a daemon restart gets everything since the restart, so clients
dedupe on the message ID. An incoming 1:1 call also sends one `notice`, with
`call-<ms>` in place of a message ID. A client keeps one notification per
chat, so the chat's next notice replaces it and a clear cancels it. A client
must not compare a non-numeric ID with `upTo`. A client further behind than
the last 500 events
first gets an `event: reset`. A LINE logout empties the ring, so the next
account never gets the last one's notices or reads; IDs go on counting, and a
client that missed events before the logout gets an `event: reset`. `?kind=notice` or `?kind=clear` sends only that
kind; the page uses `?kind=clear` to close the push notifications of chats
read elsewhere. `?hb=` sets
the heartbeat to 15-600 seconds, and the default is 120. The journal gets one
`[notices]` line per event, with message IDs and no chat IDs.

Opening the page with `?chat=<chat ID>` opens that chat after sign-in. The
notification app uses this to open a chat from a tap.

The app lives in another repo with its own CI, so nothing here fails when one
of these changes. Change them together with the app:

- The `/api/notices` frames: event names, the data fields, the id shape, the
  `reset` event and `Last-Event-ID`.
- `?hb=` and its 15-600 second range.
- The `?chat=` id rule, `^[A-Za-z0-9_-]{1,128}$` (`web/public/js/app.js`).
  The app's `Links.kt` checks the same rule before it builds the address.
- The `[notices]` journal line, which the app's reconciliation script reads.
- `Content-Disposition` on `/api/file?download=1`. The app saves under the
  `filename*=` name.
- Signing in by Tailscale with no `Origin` header (the app's own requests).
  `ENIL_WEB_PUBLIC_ORIGIN` turns Tailscale sign-in off, so these requests
  then need the web key.

## Known limitations

- The page reaches the daemon only through the exact address in
  `ENIL_WEB_ADDR`. Open it by that IP address, not by a MagicDNS or other
  host name; requests for any other host name are refused. The one exception
  is the name in `ENIL_WEB_PUBLIC_ORIGIN`.
- Do not run any other HTTP service on the same IP address. Browsers do not
  separate cookies by port, so a page served from another port on that address
  can read and send the enil sign-in cookie. Here, "read" means that the other
  service receives it in HTTP requests. The cookie is `HttpOnly`, so page
  scripts cannot read it through `document.cookie`.
- A sign-in link with `?key=` stays in the browser history. Prefer typing the
  key on the sign-in page. Open a sign-in link directly, from the address bar
  or a terminal. Links opened from another site are refused when the browser
  sends `Sec-Fetch-Site: cross-site` or `same-site`. Browsers may omit this
  header on plain HTTP, including Tailscale IP addresses; in that case the
  sign-in can succeed and wrong keys count toward the link lock. Do not rely on
  this check to block links from other sites. The form has a separate lock.
- The HTTP cookie has no `Secure` attribute. Browser notifications normally
  require HTTPS or another secure context, and this page does not implement
  browser notifications. The daemon's desktop notifications are separate.
- Each ten-failure sign-in lock applies to all browsers of that web server.
  A correct key cannot use the locked method until its failures age out.
- Cookies cannot be revoked one at a time. Change the key and restart the
  daemon to invalidate all of them.
- Media from `/api/file` may stay in the browser cache for up to 24 hours.
  Changing the web key signs every browser out, but it does not remove media
  a browser has already cached. Login QR responses have the same cache
  lifetime. An expired copy can remain in browser storage until it is
  evicted or the cache is cleared.
- A cached first history page can show an older version of an edited message
  while the LINE history response is delayed. Revalidation can also fail.
- Files cannot be sent to multi-person rooms whose chat ID starts with `r`.
- Browser find, including Ctrl+F, searches only currently loaded messages.
- If the daemon's local message cache has gaps, messages removed from the
  page's window may not load again when you scroll up. This can happen if the
  daemon stops before pending cache writes are flushed.
- A signed-in browser can send WebSocket frames of up to about 64 MiB, which
  the server buffers in memory before its 1 MiB check refuses them.
- Web Push does not send reads to the device. A push notification for a chat
  you read elsewhere, such as in the LINE app or the panel, closes when the
  page hears the daemon's `clear` for it: at once while the page is open, or
  when the page next opens or comes back to the front. Until then it stays, and
  on Android the app icon shows a dot while any notification stays. The page
  follows the default profile only. The daemon keeps clears in memory, so a
  read from before a daemon restart, or older than the last 500 events, does
  not close it. A call notification stays until the chat's next notification
  replaces it or you open the chat.

## Run it on a Mac

Only one daemon may hold the same LINE session. Stop the daemon on the other
machine first (`systemctl --user disable --now enil`). The official LINE app
on another device can stay signed in.

Install Deno and FFmpeg and clone the repository, including linejs:

```sh
brew install deno ffmpeg
git clone --recurse-submodules \
  https://github.com/frankekn/omarchy-line.git "$HOME/omarchy-line"
```

If the checkout already exists, update it and skip the clone. If an older
agent is loaded, stop it with the `launchctl bootout` command below before
replacing its plist. The commands below generate a new key, so existing web
browsers must sign in again.

Replace `100.64.0.1` below with this Mac's Tailscale IPv4 address, then run the
commands in a terminal on the Mac. They create a new random web key and fill
all four placeholders in the plist. The log directory and plist are private
because both can contain the web key. The plist requests a soft and hard
`NumberOfFiles` limit of 8192.

```sh
checkout="$HOME/omarchy-line"
plist="$HOME/Library/LaunchAgents/io.github.frankekn.enil.plist"
tailscale_ip=100.64.0.1
web_key="$(openssl rand -hex 32)"
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/enil"
chmod 700 "$HOME/Library/Logs/enil"
cp "$checkout/daemon/enil.plist" "$plist"
chmod 600 "$plist"
plutil -remove ProgramArguments.1 "$plist"
plutil -insert ProgramArguments.1 \
  -string "$checkout/daemon/enil-run.sh" "$plist"
plutil -replace WorkingDirectory -string "$checkout/daemon" "$plist"
plutil -replace EnvironmentVariables.HOME -string "$HOME" "$plist"
plutil -replace EnvironmentVariables.ENIL_WEB_ADDR \
  -string "${tailscale_ip}:3440" "$plist"
plutil -replace EnvironmentVariables.ENIL_WEB_KEY -string "$web_key" "$plist"
plutil -replace StandardOutPath \
  -string "$HOME/Library/Logs/enil/enil.log" "$plist"
plutil -replace StandardErrorPath \
  -string "$HOME/Library/Logs/enil/enil.log" "$plist"
plutil -lint "$plist"
launchctl bootstrap "gui/$(id -u)" "$plist"
launchctl kickstart "gui/$(id -u)/io.github.frankekn.enil"
```

The log does not show this key. Print it in the same terminal with
`echo "$web_key"`, or read it from the plist with
`plutil -extract EnvironmentVariables.ENIL_WEB_KEY raw "$plist"`. On a device
in the tailnet, open `http://<Tailscale-IP>:3440/` and type the key, then use
the QR to log in to LINE:

```sh
tail -f "$HOME/Library/Logs/enil/enil.log"
```

To stop the agent for this login session:

```sh
launchctl bootout "gui/$(id -u)" \
  "$HOME/Library/LaunchAgents/io.github.frankekn.enil.plist"
```

The plist loads again at the next login. To start it sooner, run the bootstrap
and kickstart commands above.

The Linux systemd unit sets `LimitNOFILE=8192`. After updating the installed
plugin, run its `daemon/install.sh` to install the updated unit and restart
the service. If descriptors run out, the daemon stays up and its listeners
retry; they can accept connections again once descriptors are available.

The launchd setup has no native macOS notification or suspend integration.
The daemon listens for suspend through logind only on Linux, and
notifications need `notify-send`. On macOS, the watchdog still rebuilds a
stale push connection.

## Behind your own tunnel

To use the page from outside your tailnet, put a tunnel that ends TLS in
front of the daemon and set `ENIL_WEB_PUBLIC_ORIGIN` to the tunnel's address,
written as `https://host[:port]` with nothing after it. An `http` address, a
path, or any other form is ignored and logged once; keyless Tailscale sign-in
is still turned off, because a tunnel was intended.

```sh
ENIL_WEB_ADDR=127.0.0.1:3440
ENIL_WEB_KEY=<output of: openssl rand -hex 32>
ENIL_WEB_PUBLIC_ORIGIN=https://line.example.com
```

- Bind `ENIL_WEB_ADDR` to `127.0.0.1` and point the tunnel at it. The daemon
  opens no public port of its own.
- The tunnel must pass the browser's `Host` (the public name) to the daemon
  unchanged. The daemon takes the scheme from this setting, never from
  `X-Forwarded-*` headers. If the tunnel rewrites `Host` to the daemon's own
  address, the daemon answers 421 and logs the reason once. It knows such a
  request by the `Forwarded` or `X-Forwarded-*` header a proxy adds, so while
  this is set, nothing that adds those headers can reach the page by
  `ENIL_WEB_ADDR`. A tunnel that rewrites `Host` and adds none of them looks
  like a local client: the page loads, the sign-in form and the live
  connection get 403, and a `?key=` link signs in with a cookie that is not
  `Secure`. Fix the tunnel instead of using the link.
- The tunnel must speak plain HTTP/1.1 to the daemon, or HTTP/2 that states
  the `http` scheme. A request that states `https` on the plain listener
  gets 421.
- The tunnel must refuse or redirect plain `http://` requests for the public
  name. The daemon cannot tell them from https ones, and a key typed or
  linked over plain HTTP crosses the network unencrypted. When the public
  origin has no port, the page also sends `Strict-Transport-Security` (one
  year, this host only), so a browser that has opened the page once uses
  HTTPS for that host afterwards, on every port. That does not cover a first
  visit, so the tunnel's own rule is still needed.
- Requests for the public name are accepted beside those for
  `ENIL_WEB_ADDR`. Every other name still gets 421. A POST or WebSocket whose
  `Origin` is not exactly the public origin still gets 403.
- Cookies set through the public name carry `Secure`.
- Keyless Tailscale sign-in is off while this is set, whatever
  `ENIL_WEB_TAILSCALE_LOGIN` says. Behind a tunnel the source address is the
  tunnel's, not the browser's, so every browser needs the web key, unless
  [Cloudflare Access](#sign-in-with-cloudflare-access) signs it in. So does
  a remote panel (`ENIL_REMOTE_KEY`), and so do the phone app's own requests,
  which get 401 without it.

Whoever ends TLS for the tunnel can read everything that passes: messages,
uploads, the web key and the sign-in cookie. Use a tunnel you trust, and type
the key into the sign-in page instead of opening a `?key=` link, which can
stay in the provider's logs.

Without Cloudflare Access sign-in, on a public address the web key is the
only gate, so use a long random one.
Ten wrong keys in ten minutes block sign-in for everyone, the correct key
included, so anyone who finds the address can lock you out for a while. Put
the tunnel provider's own access control in front if that matters to you.

### Sign in with Cloudflare Access

When the tunnel is a Cloudflare Tunnel with a Cloudflare Access application in
front, the daemon can accept the people Access lets in without asking for the
web key as well. Set both values beside `ENIL_WEB_PUBLIC_ORIGIN`:

```sh
ENIL_WEB_ACCESS_TEAM=example
ENIL_WEB_ACCESS_AUD=<the application's AUD tag>
```

**Access is then the only gate.** Everyone its policy allows can read and send
your messages. Allow named email addresses, never everyone.

- The daemon verifies the signature of the `Cf-Access-Jwt-Assertion` header
  against the team's public keys, which it fetches from
  `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`. It also checks
  the team, the application, the expiry and that the token names a user's
  email. A missing or invalid token, or a service token, still needs the web
  key.
- This applies only to requests for the public origin.
- If a new key cannot be fetched, the daemon answers 503 and the page retries.
  Keys it already has keep working until the next successful fetch.
- With either value missing or malformed, or no usable
  `ENIL_WEB_PUBLIC_ORIGIN`, this stays off and the key is required. The daemon
  logs `[web] cloudflare access sign-in: on` or `off` at start.
- The web key still works and stays the fallback.
- "Leave web page" does not end the Access session, so the page opens again
  without a key. To end it, open `/cdn-cgi/access/logout` on the public origin.
- Bind `ENIL_WEB_ADDR` to `127.0.0.1`, or to an address only `cloudflared` can
  reach. Someone who can reach the daemon directly can use an Access token
  until it expires, even after you revoke their session in Cloudflare. A
  shorter session duration limits that time. A duration set on the Access
  policy overrides the application's, so shorten both.
- When the Access session ends, a page that is already open keeps its
  connection. After that connection drops, the page asks you to sign in again.
  Select **Sign in again**, or reload the page, to open the Access sign-in.
  Cloudflare skips that sign-in while your team-wide Cloudflare session is still
  valid.
- Protect the whole hostname with Access, not only `/api`. Otherwise a reload
  never reaches the Access sign-in, and the page stays on "Sign-in needed".
- After you remove someone from the Access policy:
  1. Revoke their session in Cloudflare.
  2. Stop the daemon. An open WebSocket stays authorized until it disconnects.
  3. Delete `<stateDir>/web-push.json`. Their browser otherwise keeps getting
     background notifications, which can contain message text.
  4. If they ever had the web key, change it.
  5. Start the daemon. Everyone who stays turns background notifications on
     again in Settings.
- Create the Access application and set `originRequest.access` (`required`,
  `teamName`, `audTag`) in the `cloudflared` configuration before you add the
  DNS record. Requests can pass Cloudflare's edge in the first seconds after
  the record appears; `cloudflared` then refuses them.
- Recreating the Access application gives it a new AUD tag. Update both
  places.

### Let an AI agent in

`/mcp` on the same address is an MCP server (Streamable HTTP). It accepts the
same sign-in as the page, so an agent on another machine can use LINE as you
do, without the page.

**An agent you let in can do what you can do on the page, without asking you.**
It can read your messages, pictures, files and group member lists, send text,
stickers and files, mention people, forward, react, mark chats as read, unsend
your messages for everyone, and delete messages and chats from the daemon. It
can also pin, mute, hide and sort chats, edit and send drafts, sync, add
and remove profiles, and log LINE in or out. A login still needs you to scan the QR code. Only you can end
the pause after LINE restricts the account. What it deletes cannot be recovered
if LINE no longer has it. What it reads goes to the company that
runs it. A message from anyone can also contain text that tries to give the
agent orders. `ENIL_READONLY` and the other `enil-mcp` limits do not apply
here.

A hosted agent signs in with OAuth, which Cloudflare Access can provide:

1. Add a second Access application for `<your host>/mcp`, with the same policy
   as the page. Turn on **Managed OAuth** in it, and allow the agent's redirect
   URL.
2. Add its AUD tag to `ENIL_WEB_ACCESS_AUD`, after a comma, and to `audTag` in
   the `cloudflared` configuration. Restart both.
3. Give the agent `https://<your host>/mcp`. It opens the Access sign-in, and
   you sign in with an email address the policy allows.

Some agents ask for a client ID instead of registering themselves. Register one
public client for them, and the page can hand out its details:

1. Allow each agent's redirect URL in the `/mcp` application, then register
   the client with the same URLs. Use the team name and URLs of your setup:

   ```bash
   curl https://example.cloudflareaccess.com/cdn-cgi/access/oauth/registration \
     -H 'content-type: application/json' \
     -d '{"client_name":"LINE agents","redirect_uris":["https://agent.example.com/callback"],"grant_types":["authorization_code","refresh_token"],"response_types":["code"],"token_endpoint_auth_method":"none"}'
   ```

2. Put the `client_id` from the answer in `ENIL_WEB_MCP_CLIENT_ID` and restart
   the daemon. The ID is not a secret; whoever uses it still has to pass the
   Access sign-in.
3. In Settings, select **Connect an AI** and paste the copied text to the
   agent. You then sign in on the page Access shows. On a profile other than
   the default, the text also tells the agent which profile to use.
   If the agent's form requires a client secret, enter `none`. In a test
   with a made-up code, the token endpoint answered `invalid_grant` with and
   without a placeholder secret, not `invalid_client`. A full sign-in with a
   placeholder was not tested.

Access answers the standard metadata paths of the page with its sign-in page
when another application covers `/`, so an agent that looks there finds
nothing. To answer them, add a Transform Rule (**Rewrite URL**) for this host
that rewrites `/.well-known/oauth-protected-resource` and
`/.well-known/oauth-protected-resource/mcp` to
`/.well-known/cloudflare-access-protected-resource/mcp`. That document holds
only the address and the sign-in server.

Do not turn on Managed OAuth in the page's own application. Access then answers
the page's background requests with 401 instead of its sign-in, so an expired
session shows the web key form and clears the page's cached chats.

To stop an agent, revoke the existing tokens of the `/mcp` application in
Cloudflare. Delete the application, or remove yourself from its policy, to stop
new sign-ins as well.

The tools are those of `enil-mcp`. The three that use a file path there carry
the content of the file here, so an agent elsewhere cannot name a file on the
daemon's machine:

- `send_file` takes a file name and either `text` or `data` (base64). A
  request can be up to 8 MB, which is a file of about 6 MB in base64. A
  request over 256 KiB needs a `Content-Length` header; without one it gets
  413. An AI model has to write `data` out itself, so it can only send small
  files this way. Text files such as `.csv` do not have this problem.
- `download_media` and `download_album_photo` return the picture or the file.
  A picture over 1 MB comes as a JPEG of up to 2048 pixels. Other files can be
  up to 5 MB; open larger ones on the page. `thumbnail` returns the preview of
  a picture or video. Whether an agent can show a picture to its model depends
  on the agent.

## Remote proxy mode (pure client for QML Panel / CLI)

To keep a single LINE session on one host machine (for example, a Mac mini)
while running the QML desktop panel or `enil-ctl` / `enil-mcp` on another
machine without starting a second LINE daemon or configuring environment
variables:

### Option 1: Configure directly in the QML UI (recommended)
1. Make sure both machines are on Tailscale and the host daemon has
   `ENIL_WEB_TAILSCALE_LOGIN` enabled.
2. Open the QML LINE panel:
   - **Before logging in locally**: paste your host URL (for example
     `http://100.64.0.1:3440` or `http://100.64.0.1:3440/?profile=stella`) into
     the remote host field on the login screen and press **Connect**.
   - **While already open**: click **Remote** in the top tools strip (or set
     **Remote host URL** in the Omarchy plugin settings) to enter a URL or
     click **Local** to switch back to a local daemon.
3. The panel writes `~/.local/state/enil/remote.json` and restarts
   `enil.service` into thin-proxy mode automatically. If the file exists but
   cannot be read or parsed, the panel refuses to overwrite it. Correct the
   file or permissions and retry. If a second change fails to save, the last
   successfully saved configuration still takes effect.

### Option 2: Environment variable override (optional / headless)

| Variable | Role |
|---|---|
| `ENIL_REMOTE_URL` | Base URL of the remote host daemon's web gateway, e.g. `http://100.64.0.1:3440` (overrides `remote.json`). |
| `ENIL_REMOTE_KEY` | Optional `ENIL_WEB_KEY` of the remote host (works alongside either `ENIL_REMOTE_URL` or `remote.json`). Omit when Tailscale owner auto-auth (`ENIL_WEB_TAILSCALE_LOGIN`) covers the client device; it never does while the host sets `ENIL_WEB_PUBLIC_ORIGIN`. |
| `ENIL_PROFILE` | Optional remote profile name to mirror (defaults to `default`). |

On Linux without the QML UI, configure a systemd drop-in (`systemctl --user edit enil.service`):

```ini
[Service]
Environment=ENIL_REMOTE_URL=http://100.64.0.1:3440
# Optional if not using Tailscale owner auto-auth:
# Environment=ENIL_REMOTE_KEY=your-web-key
```

Then run `systemctl --user restart enil.service`.

The proxy exposes the exact local `state.json`, `events.json`, and `sock`
interface, mirrors remote media into `media/remote/`, handles Wayland clipboard
staging and external image previews locally, and streams local file uploads to
`/api/upload`, so `Panel.qml`, `DaemonSupervisor.qml`, `enil-ctl`, and
`enil-mcp` work without modification. `enil-ctl phone-notifications` is the
exception: run it on the daemon host.
