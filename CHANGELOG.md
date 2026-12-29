# Changelog

This file follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Version numbers continue from the original omarchy-line plugin by Unayung
Chen, so this project starts at 2.x.

## [Unreleased]

### Added

- An optional web page served by the daemon, for using LINE from other
  devices on your tailnet without another LINE login. Set `ENIL_WEB_ADDR` to
  the machine's Tailscale address and `ENIL_WEB_KEY` to a sign-in key. It
  lists and searches chats, shows history and media, and sends text, replies,
  reactions, stickers, and uploaded files. It supports drafts, mentions,
  unread markers, manual sync, image zoom, keyboard navigation, and mobile
  layouts. Unconfirmed sends remain visible for review and manual retry.
  Recent acknowledged sends stay visible while waiting for a matching echo.
  The page keeps about 500 confirmed messages while following the latest
  messages, and preserves the composer when a reconnect detects an expired
  web sign-in. Login and chat-list changes reach connected browsers sooner.
  Uploads share a 1 GiB storage limit. The page cannot read `storage.json`
  or use the daemon machine's clipboard. See [docs/web.md](docs/web.md).
- A launchd agent, `daemon/enil.plist`, for running the daemon and web page
  on macOS. See [docs/web.md](docs/web.md#run-it-on-a-mac).
- Chat categories shared by the panel, the web page, the terminal client and
  Agents. Sort chats into up to 10 named categories ("Work", "Family"), each
  shown as its own section of the chat list; rename, reorder or delete them
  from a section header. The daemon keeps them in `categories.json` and
  answers the new `categories`, `setCategory`, `renameCategory`,
  `deleteCategory` and `moveCategory` commands, also while logged out.
  `enil-ctl` and `enil-mcp` can list them and, unless read-only, assign a
  chat. They are not LINE's own chat categories: nothing is synced with the
  phone or LINE desktop.
- `enil-ctl phone-notifications [on|off]` reads and changes the LINE account
  setting that stops notifications on the phone while a secondary device,
  such as enil, is connected. See
  [docs/usage.md](docs/usage.md#your-phone-gets-no-line-notifications).
- Official accounts (shops, banks, LINE's AI) get their own `官方帳號`
  section at the end of the chat list in the panel, the web page and the
  terminal client, unless you put them in a category. Chat rows carry
  `official: true`; the daemon learns it from the contact lookups it already
  makes for names and keeps it in `names.json`.
- `ENIL_WEB_PUBLIC_ORIGIN` lets a TLS-ending tunnel serve the web page on a
  public `https://host[:port]`. That Host and Origin are accepted beside
  `ENIL_WEB_ADDR`, cookies set through it are `Secure`, Web Push uses it as
  the VAPID subject, and keyless Tailscale sign-in is off while it is set.
  The page sends `Strict-Transport-Security` when that origin has no port,
  and a proxied request that names `ENIL_WEB_ADDR` itself (a tunnel that
  rewrote `Host`) gets 421. Unset, nothing changes.
- `ENIL_WEB_ACCESS_TEAM` and `ENIL_WEB_ACCESS_AUD` let people whom a
  Cloudflare Access application already signed in use the page on
  `ENIL_WEB_PUBLIC_ORIGIN` without the web key. The daemon verifies the signed
  token itself. Unset, the key is still required.
- `/mcp` on the web address is an MCP server for AI agents on other machines,
  behind the same sign-in as the page. A second Cloudflare Access application
  with Managed OAuth lets a hosted agent sign in; `ENIL_WEB_ACCESS_AUD` takes
  several AUD tags for it. See
  [docs/web.md](docs/web.md#let-an-ai-agent-in).
- **Connect an AI** in the web settings copies the address and sign-in details
  of `/mcp`, ready to paste to an agent. `ENIL_WEB_MCP_CLIENT_ID` turns it on.
- `enil-mcp` and `/mcp` can react to a message, unsend your own, mark a chat as
  read, send stickers, and forward pictures, videos and files.
- `/mcp` can send files and return pictures and files. Their content travels in
  the messages, so an agent never names a path on the daemon's machine.
- A fourth panel position, `Web page`: the bar keeps the icon and unread count,
  and a click opens the LINE web page in its own window. Right-click still
  opens the panel. `webUrl` sets the address; blank uses the remote host.

- The panel can pin and mute chats from the right-click menu. Pinned chats lead
  the list, and muted chats no longer count toward the bar badge or move up
  when a message arrives.
- The panel has a **Jump to latest** button while you read older messages. It
  names the newest message that arrived meanwhile.
- A message that failed to send from the panel has a **Retry** button. When it
  is not known whether LINE got the message, the first click only warns that a
  retry may send a duplicate.
- The web page behaves more like the LINE app. In a group, tap a sender's
  picture to open your 1:1 chat with them, also when they are not in the chat
  list, and their name to mention them. Long-press or right-click a message
  for its actions with the reactions in one row, and swipe it left to reply.
  Long-press or right-click a chat to pin, mute, mark as read, categorize,
  hide or delete it without opening it. Reactions show before LINE answers.
  Pictures beside group messages are 36px instead of 28px.
- The web page's sticker picker has a tab for each pack and one for the
  stickers you sent last. On a touch screen it opens where the keyboard was,
  shows a sticker before sending it, stays open for the next one, and changes
  packs with a swipe. Sticker packs carry `iconUrl`, the picture on their tab.
- Photos sent together appear as one block on the web page, and photos and
  stickers no longer have a bubble around them. Messages carry `photoGroup`
  when LINE marks such a set.
- On the web page you can reply with a sticker, and a quote says whether it is
  of a photo, video, sticker, voice message or file, with a small picture when
  there is one. Tap a sticker to open its pack in LINE STORE. One to three
  LINE emoji on their own appear large. `sendSticker` takes `replyTo`,
  messages carry `stickerPackageId`, and `replyTo` carries `contentType` and
  `stickerUrl`.
- Videos play inside the conversation on the web page. Nothing is downloaded
  until you press play.
- A text that waits for the connection has a **Cancel** button on the web page.
- Forward pictures, videos and files to another chat from the web page's
  message menu. The daemon sends the original with the new `forwardMedia`
  command, so nothing passes through the browser.
- **Photos and videos** in the web page's chat options lists a chat's stored
  pictures and videos by month, with the new `chatMedia` command. The image
  viewer shows who sent a picture and when, and the date leads to its message.
- LINE emoji as reactions. Every client shows them, and **More reactions** in
  the web page's message menu lets you pick one. `react` takes
  `sticon:<productId>:<emojiId>`, reactions carry the picture's `url`, and the
  new `sticons` command lists the packs.
- Sound stickers play on the web page when you tap them, and show a small
  speaker. Messages and `stickers` carry the sound's address, and
  `sendSticker` sends the sound along.
- Rich messages from official accounts show their picture and its links
  instead of an empty bubble. Messages carry `richImage`, and `altText` holds
  the words.
- Group events say what happened, in every client: joins, departures,
  invitations, cancelled invitations, removals and new group names, besides
  announcements.

### Changed

- The panel shows your own messages in bubbles on the right and everyone else's
  on the left, like the LINE app. The time and read count sit beside the
  bubble, and a group shows a sender's picture and name once per run of
  messages.
- The panel's settings moved from the row of text above the chat list into a
  gear menu, and logging out asks first. Menus work with the arrow keys and
  Enter.
- The panel's chat list has bold names, the time at the top right and an unread
  badge. The open chat, the row under the pointer and the row Enter opens look
  different, and pointing at a row no longer changes what Enter opens. The
  list is wider in a narrow window and keeps its scroll position when you
  leave a chat.
- The panel opens a chat at its first unread message instead of the latest one.
- The panel names the sender again when the same person writes more than five
  minutes later, and keeps messages of one run closer together.
- The top of a chat in the panel shows its picture, member count and a `⋯`
  menu. Pointing at a message shows a `⋯` button for its menu.
- The panel's reply box has a send button, and its file and sticker buttons
  use the same icon style.
- The panel's chat list says whether it is loading, empty or has no match for
  the search.
- When the panel's link to LINE is down, the full message is shown with a
  **Retry** button beside it. With a remote host, the panel says that the host
  is offline instead of asking you to start the local daemon, and Retry
  reconnects at once.
- In the panel, Ctrl+F goes to the search box, Ctrl+K switches chats and Enter
  returns from reading to the reply box. In the `App window` placement, Tab
  moves between buttons and text boxes.
- Pictures beside group messages in the panel are larger. With large text or a
  narrow window, the time and read count move below the bubble when they do not
  fit beside it.
- With no chat open, the panel shows one line of help instead of an unusable
  reply box. Progress and success messages are no longer in the warning color.
- The panel's reply box is empty and one line tall until you type. The keys it
  used to list are in [docs/usage.md](docs/usage.md).
- Deleting a chat, deleting a message locally and unsending a message from the
  panel's right-click menus ask for confirmation.
- The web page opens a chat at its first unread message when the unread ones
  do not fit on one screen. The chat header shows the size of a group, and the
  chat list says "Yesterday" where it applies.
- Tapping a reaction on the web page shows who reacted, like the LINE app, and
  no longer adds or removes your own. Use the message menu for that. The new
  `reactions` command lists them.
- Pasted images and dropped files on the web page wait in a dialog until you
  press Send.
- Messages that arrive while a dialog or the picture viewer covers the chat on
  the web page are marked read only after you close it.
- The web page's forward list shows pictures and marks groups, "Next unread"
  on a phone can reopen the chat you just left, sender names are easier to
  tap, and the send button is gray while there is nothing to send.
- On a touch screen the web page no longer selects message text. **Copy** in
  the message menu copies it.
- On a phone, the web page keeps the keyboard open while you hold, answer or
  react to a message, and a tap beside an open menu only closes it. The back
  button of an Android phone closes an open panel, menu or search first.
- The web page's chat list starts higher: less empty space under the search
  shortcuts and around the section headers.
- The web page lets your own Tailscale devices in without a key by default:
  the account that owns the daemon's machine is the owner unless
  `ENIL_WEB_TAILSCALE_LOGIN` names another, and `off` turns it off. When the
  daemon cannot be reached, or Tailscale does not answer, the page shows
  "Connecting to your LINE" and retries on its own instead of asking for the
  web key; it asks for the key only when the server says this device is not
  signed in.
- The web page has a new neutral look: black, white and gray with one blue
  accent, the Geist font, line icons from Reicon, larger spacing, and fewer
  borders and hint texts. The named Omarchy themes are still available. See
  [DESIGN.md](DESIGN.md).

### Fixed

- Clicking a quote in the panel or on the web page now finds the original when
  it is older than the loaded messages, instead of asking you to scroll up.
- An official account with unread messages is listed with the other unread
  chats in the panel and the web page. It used to stay in the `官方帳號` section
  at the end of the list, so a notification could arrive with no visible change.
- In Chrome, the web page's chat list no longer jumps to the top, or shows
  blank rows, when the chat row that has the focus gets a new message.
- The panel keeps your place in older messages when it reloads a chat, for
  example after a manual sync, a reopened panel or a restarted daemon. It used
  to drop every page but the newest. After a gap in events it reads the kept
  pages again, so a message recalled in the meantime does not stay visible.
- Pictures in the panel have their space reserved while they load, and a row
  that changes height no longer moves the messages you are reading.
- A mouse wheel notch in the panel glides instead of jumping. Touchpads still
  follow the finger directly, and turning desktop animations off turns this
  off too.
- Reactions with a LINE emoji were left out of every client.
- Animated stickers with a sound appeared as still pictures.
- The web page's list of who reacted updates while it is open, and a video that
  keeps failing at the same place becomes a file card.
- When it is unclear whether a forward reached LINE, the web page says so.
- A failed message search on the web page says so and offers Retry, instead of
  claiming that nothing matched. An incomplete one says that too.
- The web page's new-message sound stays quiet for the chat you are reading
  when automatic reading is off.
- Sending a file while replying on the web page ends the reply, so it no
  longer attaches to your next text. An answer you have begun to type keeps it.
- The web page no longer reconnects repeatedly, marks sends as unconfirmed or
  reports the daemon offline because the device's clock is ahead.
- A chat left open in an unfocused or idle browser window no longer holds back
  that device's Web Push notifications for the chat.
- The web page no longer reloads after a daemon update while it holds unsent
  files. It shows a notice with **Reload** instead.
- Retry in the web page no longer uploads a file again when only the send was
  interrupted. Uploads that can no longer be sent stop filling the 1 GiB limit
  when the page closes or uploads another file.
- The web page no longer keeps the text of a recalled or deleted message in
  replies that quote it.
- A file that the web page cannot upload stays in the conversation as a failed
  message with Retry, instead of disappearing. Several batches at once no
  longer exceed the server's upload limit.
- Pasting copied spreadsheet cells or document text into the web page pastes
  the text and no longer sends a picture of it. A file dropped outside the
  conversation no longer replaces the page.
- The web page keeps a mention when an undo or an input method leaves the
  caret away from the edit, filters the mention list while an Android keyboard
  is composing, and no longer treats an input method's Enter as a choice in
  the switcher, search and forward dialogs in WebKit.
- The web page's forward dialog closes when the LINE account changes.
- In the web page's albums, loading more photos no longer strands thumbnails
  that were still loading, and going back from a photo returns to its place.
- A web chat left open with an unread marker trims old messages again.
  Previews skipped during a restriction load after it lifts, and a preview
  whose file is gone no longer leaves a broken picture.
- The web page works over HTTPS on Deno releases before 2.7, which cannot
  compress with brotli, and the HTTPS listener restarts after it fails.
- On phones, the web page no longer zooms when a search or name field is
  focused, and keeps clear of a side notch. Screen readers hear messages shown
  over dialogs, new log entries once, and what an unread count means.
- The panel shows chat names, sender names, previews, quotes and file names as
  plain text. Markup in them, such as an `<img>` tag, could make the shell
  fetch a remote address.
- The panel's chat list no longer skips a full refresh when a newer single-chat
  update arrives first, and a cleared flag such as hidden no longer sticks.
- The panel waits for each draft save to finish before starting the next, so a
  failed save is reported and retried.
- The panel recovers when a state or event file read never answers, keeps its
  place when older pictures load behind the image viewer, says when copying or
  saving a setting fails, and follows Omarchy's animation setting.
- Deleting a chat or message no longer reports success when it failed. If the
  deletion record cannot be saved, nothing is deleted and the client says so.
  If some local files cannot be removed, the client says that too. A message
  file that cannot be read is kept, with the pictures and videos that only it
  lists, and they go the next time the daemon starts. A chat
  deletion that was interrupted is finished the next time the daemon starts,
  keeping messages that arrived after it.
- FLEX cards showed only their one-line fallback: the card arrives as a JSON
  string that was never parsed, so its pictures were always missing. Clients
  now get the pictures, and the web page also shows the card's words and links.
  Every button keeps its label, also when two open the same page.
- The web page shows a sent message in the chat list at once, keeps the same
  bubble when LINE confirms it, shows a sending clock only after a second, and
  opens another chat without waiting for the send.
- Opening a chat on the web page flickers less. A picture keeps its box while
  it loads instead of shrinking to nothing and springing open, stickers no
  longer push the conversation, and the loading text appears only when a load
  is slow. A chat this browser has saved opens straight to its messages.
- Scrolling up on the web page no longer stops at the top to wait for older
  messages. They are requested about two screens earlier.
- In Safari on an iPhone or a Mac, messages on the web page no longer jump back
  while you scroll up.
- On an iPhone, the header of a chat on the web page stays on the screen while
  you type, and the message field sits right above the keyboard. The keyboard
  used to push the header off the top. The page no longer zooms in when you tap
  a search field.
- On a phone, opening or closing the keyboard keeps your place in the
  conversation on the web page. The keyboard used to cover the last messages
  on the screen when you were not at the newest one.
- The web page no longer joins saved messages to newer ones across a gap when
  the connection drops while a chat first loads. The unread divider uses the
  live count when a chat opens from a notification or before the page has
  connected, a search jump stops at the first failed page, and messages
  replayed after a reconnect no longer play the sound.
- The web page takes its scheme from the listener a request arrived on, not
  from the request URL. A request line written as `GET https://host/…` no
  longer makes the plain listener set `Secure` cookies or tie the connection
  to the Tailscale HTTPS listener; a request URL whose scheme is not the
  listener's gets 421.
- In proxy mode the panel no longer shows initials and logs `Cannot open`
  for a group sender's avatar. The proxy now fetches each message's
  `fromAvatar` from the host into its local cache, as it already did for
  media, instead of passing the host's path through.
- A HEIC/HEIF photo is sent as a JPEG, as the official LINE apps do, and the
  web page decodes HEIC with libvips (`vips`) before FFmpeg. FFmpeg before
  8.1 showed only one 512px tile of a tiled HEIC (common on Galaxy and iPhone
  photos) as the picture. The JPEG's long edge stops at 4096; with "Send
  original photos" on it keeps the full resolution, unless that JPEG would
  pass the 20 MB image limit.
- Keyless sign-in from your Tailscale devices no longer turns off for a minute
  when the daemon asks while Tailscale is stopped or has not loaded its
  network map; it keeps waiting and picks the owner up as soon as Tailscale
  lists this machine. A node shared into your tailnet by another user is never
  treated as the owner's.
- The web page keeps reaction controls, text selection and focus stable during
  updates, settles at the bottom after deferred layout, rejects misdirected
  chat clicks, and respects reduced motion for quote jumps. Sync is now in the
  sidebar heading.
- Wrong sign-in links no longer lock out the web key form; link and form
  sign-ins have separate limits.
- An edit or unsend arriving while the daemon opens a chat's local message
  cache is no longer overwritten by older cached history.
- Unrecognized file types with unusual filename extensions now fall back to
  sending a file; unusual message types use a readable placeholder.
- The web server refuses requests for a different host and sign-ins marked
  cross-site or same-site by the browser. Open the page using the configured
  address; see [docs/web.md](docs/web.md#known-limitations) for the limits.
- The daemon stays running if file descriptors run out, and its listeners
  retry and recover when descriptors become available. The supplied service
  definitions request a limit of 8192 descriptors.

## [2.16.0] - 2026-10-07

### Added

- `daemon/install.sh` installs or refreshes the daemon in one command. It
  syncs and updates the linejs submodule, checks for Deno 2, copies the
  systemd user unit only when it changed, and enables and restarts
  `enil.service`. It never touches the state directory. Running it again is
  safe.
- When LINE refuses the account with `ABUSE_BLOCK`, `BANNED`, or
  `EXCESSIVE_ACCESS`, the daemon makes no LINE request on its own and keeps
  the session. It ends linejs' push loop instead of only ignoring its
  events. A message you send yourself still goes to LINE and shows LINE's
  error. The panel shows `LINE restricted this account (<code>);
  connection paused — tap to retry`. Tapping that line or logging in resumes
  traffic. `MAINTENANCE_ERROR` keeps retrying, and per-request errors such as
  `NOT_AVAILABLE_USER` do not stop the daemon.
  `state.json`'s `link` gains `reason` and `code` for this state.
- `demo-en` and `demo-zh` fixtures for the stub daemon, and
  `tools/demo-screenshots.sh`, which captures the README screenshots from
  them.
- A `markRead` socket command that sends only the read receipt, without
  fetching a history page.
- A disclaimer, [SAFETY.md](SAFETY.md), [SECURITY.md](SECURITY.md),
  [CONTRIBUTING.md](CONTRIBUTING.md), issue templates, and a pull request
  template. The README now covers install and use, and the internal material
  moved to [docs/](docs/).

### Changed

- Read receipts go to LINE only for the chat you are viewing. In the
  `Center of screen` and `App window` placements, the chat that stays in the
  right pane after you press Esc no longer gets marked read. Clicking into
  its reply box counts as viewing it again and marks the waiting messages
  read.
- The display controls next to the search box (placement, `A−` `A+`, and
  scroll speed) move below the search box when the chat list is narrow, and
  wrap onto a second line instead of clipping.
- Deno runs the daemon with the explicit permission list in
  `daemon/enil-flags.sh` instead of `-A`, for both `deno run` and the
  compiled binary. Writes are limited to the state directory, and
  subprocesses to six named programs.
- `enil-run.sh` looks for `deno` on `PATH`, then at `~/.deno/bin/deno`. It
  prints the fix and exits with code 78 when the linejs submodule is missing
  or out of date, and exits with code 127 when it finds no `deno`.
- The systemd unit restarts the daemon after any exit (`Restart=always`), and
  the panel starts the daemon again when it finds it stopped or hung.
- Reading an open chat costs one request instead of two full chat-list
  refreshes. The panel sends a read receipt only when the chat has unread
  messages.
- The daemon skips the `state.json` write when a full refresh changed
  nothing, and settles one row after a read instead of refreshing the whole
  list.
- The panel does no idle work while it is closed.
- The daemon stops asking again for thumbnails that LINE answered with 404.
- CI runs on GitHub-hosted `ubuntu-24.04` runners for pushes to `main` and
  for every pull request, including pull requests from forks, with no
  secrets. It runs the QML key tests, a shell syntax check of `enil-run.sh`,
  and a `manifest.json` check, in addition to the daemon and panel tests.

### Fixed

- A second daemon on the same state directory refuses to start instead of
  sharing the session.
- The session store, avatars, the event ring, `state.json`, and preference
  files are written atomically and completely, and the session store stays
  private.
- The daemon caps the length of a socket request line, and `sendFile`
  refuses anything that is not a regular file.
- Chat ids can no longer escape the message store's directory.
- The daemon times out a push to a panel that stopped reading, and shutdown
  works when the socket is already gone.
- The panel starts a new daemon boot from event `seq` 0.
- Recovering after a reconnect no longer marks the right pane's chat read.
- Chats you open are marked read during recovery.
- The app window remembers its size only while it floats.
- The self-reply and picture labels are translated, and `textScale` is
  clamped to its range.
- The panel cancels stale file-size checks and keeps the read policy during
  recovery.
- The panel queues `shell.json` writes and encodes `file://` URLs.
- Opening a chat swaps the list once and does not request a stray older
  page.
- Thumbnail paths stay out of the message model.
- The stub daemon exits on `SIGTERM` without waiting.

## Earlier versions

Releases 2.13.0 through 2.15.0 are tagged in git. See the
[tags](https://github.com/frankekn/omarchy-line/tags) and the commit history
for what changed before 2.16.0.

[2.16.0]: https://github.com/frankekn/omarchy-line/compare/v2.15.0...v2.16.0
