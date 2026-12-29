# Using the panel

[繁體中文](usage.zh-TW.md)

This page covers day-to-day use: the keyboard, sending files, notifications,
hidden chats, and the settings. Install and login are in the
[README](../README.md).

## Open a chat and mark it read

Click the bar icon to open the panel. The chat list shows
unread chats first. Type to search chat names and message previews.

The daemon sends read receipts only for the chat you are viewing. The
`Center of screen` and `App window` placements show the list and the chat
side by side. When you press Esc to go back to the list, the chat stays in
the right pane, but new messages in it are not marked read. To view the chat
again, click its row in the list or click into its reply box. Clicking the
reply box sends one read receipt for the messages that arrived in the
meantime.

In the list, a filled row is the chat open in the right pane, and an outlined
row is the one Enter opens. Pointing at a row does not change what Enter
opens. Going back to the list keeps its scroll position.

A chat with unread messages opens at the **Unread** divider, above the first
unread message. If there are more unread messages than the first page holds,
it opens at the latest message instead. In the `App window` placement, the
read receipt is sent when you reach the latest message. Scrolling to the top
loads older messages.

The top of a chat shows its picture, name and, for a group, the number of
members. The `⋯` button there opens the same menu as right-clicking the chat
in the list.

## Notifications

The daemon sends a desktop notification only while the panel is closed. An
open panel already shows the message. Your own messages, hidden chats and
chats muted on the web page (see [web.md](web.md#pinned-and-muted-chats))
never notify. A chat gets at most one notification every two seconds, because an
album or a long text split into parts arrives as a burst of messages.

A notification has these parts:

- The title is the chat name. In a one-to-one chat, it is the other person's
  name.
- In a group, the body is the sender's name and the message, as
  `name: message`. In a one-to-one chat, the body is the message only.
- The icon is the chat's profile picture. If the daemon has not downloaded
  the picture yet, it waits up to three seconds and then sends the
  notification without an icon.

The daemon writes notification text in Traditional Chinese, whatever the panel
language is. A message without text shows as `[貼圖]` (sticker), `[圖片]`
(image), `[影片]` (video), `[語音]` (voice message), or `[檔案]` (file). Any
other message without text, such as a message that could not be decrypted,
shows as `[新訊息]` (new message).

Click a notification to open the panel at that chat. The daemon passes
`--action=default=開啟` to `notify-send`. Omarchy's notification service runs
the action named `default` when you click a notification. Without that
action, it tries to focus a window of the sending app, and the panel has no
window to focus. When you click, the daemon writes the chat to `wanted` in
`state.json` (see
[protocol.md](protocol.md#wanted-the-chat-opened-from-a-notification)) and
runs `omarchy-shell io.github.frankekn.line open`.

A notification action works only while the `notify-send` process that sent it
is running. So each `notify-send` process stays until you dismiss its
notification, or for at most ten minutes. After ten minutes the daemon ends
the process, and clicking that notification does nothing.

`notify-send` comes from the `libnotify` package, which Omarchy installs. If
it is missing, the daemon writes
`[notify] notify-send not found; notifications disabled` to the journal once
and sends no more notifications. Everything else keeps working. The daemon
never writes notification content to the journal.

### Your phone gets no LINE notifications

LINE has an account setting that stops notifications on your phone while a
secondary device is connected. The daemon is a secondary device and stays
connected, so with that setting on your phone can stay silent all day. Read it
with `enil-ctl`:

```bash
enil-ctl phone-notifications       # "silencedWhileConnected": true means the phone is silenced
enil-ctl phone-notifications on    # notify the phone while enil is connected
enil-ctl phone-notifications off   # silence the phone while enil is connected
```

LINE stores the setting for the whole account, so a change also applies to
your other LINE devices. Run the command on the computer that runs the daemon;
with `ENIL_REMOTE_URL` set it is refused. If the value is already `false`, look at the
notification settings of the phone and of LINE on the phone.

## Keyboard

These keys work everywhere in the panel, also inside a text box:

| Key | Action |
|---|---|
| Ctrl+F | Go to the search box. Its text is selected, so typing replaces it. |
| Ctrl+K | Switch chats: go to the search box and clear it. Type a name or press ↑ ↓, then Enter. |
| Tab, Shift+Tab | In the `App window` placement, move between buttons and text boxes. Reaching the reply box counts as clicking it. |

Some keys work only after you leave the text box. To leave it, press Esc.
Inside the text box, `/`, `L`, and `r` are ordinary characters.

In the chat list:

| Key | Action |
|---|---|
| Type | Search chat names, senders, and message previews. |
| ↑ ↓ | Select a chat. |
| Enter | Open the selected chat. |
| Esc | Clear the search. With an empty search, leave the text box. Press Esc again to close the panel. |
| `L` | Outside the text box: ask to log out. Press ↓ and Enter to confirm, or Esc to cancel. |
| `r` | Outside the text box: sync now, the same as the sync button. |

In a chat, with the reply box focused:

| Key | Action |
|---|---|
| Enter | Send the message. |
| Shift+Enter | Start a new line. |
| `/file <path>` | Send a file. |
| Ctrl+V | Send the clipboard image. If the clipboard holds text, paste the text. |
| Esc | Close one layer at a time: the sticker menu, then the @ menu, then the reply quote (the draft stays), then leave the reply box. |

In a chat, outside the reply box:

| Key | Action |
|---|---|
| Enter | Go to the reply box. |
| `/` | Go back to the list and focus the search box. |
| Esc | Go back to the list. |
| `r` | Sync now. |
| ↑ ↓, `j` `k` | Scroll the messages. |

In a right-click menu or the settings menu, ↑ ↓ select a row, Enter or Space
chooses it, and Esc closes the menu.

The @ menu opens when you type `@` in a group. Keep typing to filter the
members by display name. The filter ignores case. Press ↑ or ↓ to pick a
member, and press Enter or Tab to insert the name. Esc closes the menu and
keeps what you typed.

The sticker menu opens and closes with the 😊 button. Click a sticker to send
it. Esc or a click outside the menu closes it. The mouse wheel scrolls the
row of sticker packs sideways, and ‹ › buttons appear when the row does not
fit. The ⟳ button downloads the sticker list again. Outside the reply box,
← → (or `h` `l`) switch packs, and ↑ ↓ still scroll the messages. In the reply
box, ← → move the cursor.

While the sticker menu is open, Esc closes only the menu. The chat stays
open. Switching chats, leaving the chat, or logging out also closes the menu,
so a sticker you pick cannot go to a different chat than the one you opened
the menu in.

To copy text, drag across a message with the left mouse button and press
Ctrl+C. Ctrl+Shift+C copies the whole message. Esc clears the selection and
returns focus to the reply box.

In the image viewer:

| Key or action | Result |
|---|---|
| ← → (or `h` `l`) | Show the previous or next image. |
| Mouse wheel | Zoom. |
| Drag | Pan. |
| Double-click | Switch between 1× and 2×. |
| `o` | Open the image in an external program. In the two overlay placements, the panel closes first. |
| Esc, or a click on the backdrop | Close the viewer. |

While the image viewer is open, only `o` and the keys above work. Even `r`
does nothing, so close the viewer before you sync. Closing the viewer
returns focus to where it was: the reply box in a chat, or the search box in
the list.

`r` syncs at once, without the confirm step that `L` has. A sync cannot lose
anything. An extra press costs one extra refresh.

## Use the mouse

- Click a link to open it in your default browser with `xdg-open`. Only
  `http://` and `https://` links open. Other links show
  `Can't open this link`.
- Your own messages are on the right and everyone else's on the left. The time
  and read count are beside each message. In a group, the sender's picture and
  name appear on the first of several messages in a row, and again after five
  minutes.
- Right-click a message, or point at it and press `⋯`, to open its menu. The
  top row has six reactions.
  Below it are **Copy message**, **Copy link**, **Open link**, **Reply**,
  **Unsend**, and **Delete locally**. **Copy link** and **Open link** appear
  only when you right-click a link. **Reply** appears only when the panel can
  identify the message, and **Unsend** only on your own messages. Images,
  stickers, and files have the same menu.
- **Unsend** and **Delete locally** ask for confirmation. **Delete locally**
  removes the message from this computer only and does not unsend it.
- Click a reaction under a message to add the same reaction. Click your own
  reaction to remove it.
- Click the quote above a reply to jump to the original message. If it is not
  loaded yet, the panel loads older messages until it finds it, up to 2,000.
- Click empty space to clear the selection and return focus to the reply
  box.

In the `Below the bar` and `Center of screen` placements, the panel closes
before it opens a link or a file, so the browser or viewer is not hidden
under the panel. In the `App window` placement, the panel stays open.

Copying uses `wl-copy` from the `wl-clipboard` package. The text goes to
`wl-copy` on standard input, never on a command line. Omarchy does not list
`wl-clipboard` as a dependency, but its clipboard plugin and network panel
use it, so most systems have it. If it is missing, copying shows
`Copy failed: wl-copy not found`. Install it with
`sudo pacman -S wl-clipboard`, and copying works at once.

## Send files and images

- Press the paperclip button to pick a file, or type `/file <path>` in the
  reply box. The picker needs `zenity`. Without it, the button tells you to
  install it.
- Press `Ctrl+V` in the reply box to send an image from the clipboard. This
  needs `wl-clipboard`. If the clipboard holds text, `Ctrl+V` pastes the text
  as usual.
- Images (GIF included) up to 20 MB, and videos and other files up to 1 GB.
  The panel refuses a bigger file before it uploads anything.
- An image goes out as an image and a video as a video. Audio goes out as a
  file.
- A sent video gets a preview image only when `ffmpegthumbnailer` or `ffmpeg`
  is installed. Without either, the video still sends, with no preview.
- Multi-person rooms (chat ids that start with `r`) cannot receive files.
- LINE keeps chat files on its servers for 7 days. Files already archived
  locally by the daemon remain openable past 7 days; uncached expired files show
  "(expired)" and do not open. An unsent message shows as "Message unsent".

Videos and files open in an external program. In the two overlay placements
the panel closes first, so the viewer is not hidden behind it.
[architecture.md](architecture.md#media-pipeline) describes how sending and
downloading work.

## Hide a chat

Right-click a chat in the list and choose **Hide chat**. The chat leaves the
list, does not notify, and does not count toward the bar badge, even when new
messages arrive. To find it again, type in the search box. It appears at the
end of the results with a "Hidden" tag, and the same menu offers **Unhide**.

Hiding is a preference on this computer only. LINE has no field for it, so
your phone does not hide the chat. The daemon records hidden chats in
`~/.local/state/enil/hidden.json`. Hiding is not "leave chat": you stay in
the group on every device.

## Pin or mute a chat

Right-click a chat and choose **Pin** or **Mute**. Pinned chats lead the list
under a **Pinned** header, most recent first, whatever category they are in. A
muted chat stays in the list with a dim unread count. It does not move up when
a message arrives, does not notify, and does not count toward the bar badge.
The web page shares both settings, and LINE does not know about them.

## Delete a chat on this computer

Right-click a chat, choose **Delete chat (local)**, then confirm. This removes
the local history and takes the chat off the list until a new message arrives.
It does not change anything on LINE or your other devices.

## Sort chats into categories

Right-click a chat and open **Category**. Pick an existing category, choose
**New category…** and type a name, or choose **No category** to take the chat
out. The list then shows one section per category, in order, each with a
header, and the chats without a category follow under an **Uncategorized**
header. With no categories in use, the list looks as it always did. Search
works as before, across all sections.

Official accounts (LINE's shops, banks, bots) get a section of their own
automatically. A chat with an official account that is in no category is listed
under an **Official accounts** header, after **Uncategorized**. While it has
unread messages and is not muted, it is listed with the other unread chats
instead, so you do not have to look for it at the end of the list. It goes back
once you have read it and opened another chat. One you put in a category stays
in that category. The header cannot be renamed, moved or deleted, and it
appears and disappears by itself as the daemon learns which accounts are
official. A pinned chat is under **Pinned** instead. The other chats need a
header only when a category or **Pinned** comes before them. It reads **Chats**
until you create a category.

Right-click a section header to **Rename**, **Move up**, **Move down**, or
**Delete category**. Deleting a category does not delete its chats. They
return to the uncategorized part of the list. The panel shows only categories
that have at least one chat, so a category you emptied disappears from the
list until you put a chat in it again. There are at most 10 categories, and a
name has at most 20 characters. If the daemon refuses a change, the reason
shows as a notice in the panel.

Categories are a preference on this computer only, kept by the daemon in
`categories.json`. The web page, the terminal client and the panel share
them. LINE does not know about them.

## Settings

The panel saves each setting in Omarchy's `shell.json`, so settings survive a
restart. You can change most settings in the menu behind the gear button next
to the search box, or any of them with `omarchy bar set`. The menu also holds
the remote host and **Log out**, which asks before it logs out. The button
beside the gear syncs now.

### Language

`language` is `System`, `繁體中文`, or `English`. `System` follows your
system locale. A locale that starts with `zh` gets Traditional Chinese, and
any other locale gets English. To use Traditional Chinese on an English
system, set it explicitly:

```bash
omarchy bar set io.github.frankekn.line language "繁體中文"
```

The setting also translates error messages and message placeholders from the
daemon when the panel shows them. The daemon itself always sends them in
Traditional Chinese. Notifications come from the daemon, so they stay in
Traditional Chinese (see [Notifications](#notifications)).

### Text size

**Larger text** and **Smaller text** change `textScale` by 10, from 80 to 160 percent.
The default is 100.

```bash
omarchy bar set io.github.frankekn.line textScale 130
```

### Scroll speed

**Scroll speed** shows the mouse wheel speed (`scrollSpeed`, in
percent). Each click moves to the next step: 0.5×, 0.75×, 1×, 1.5×, 2×, 3×,
and back to 0.5×. The speed applies to the chat list, the messages, and the
sticker menu. The default is 1×, about 60 pixels for one notch of a normal
mouse wheel.

```bash
omarchy bar set io.github.frankekn.line scrollSpeed 150
```

You can set any value from 50 to 300, not only the steps. The menu then
shows your value, and the next click moves to the next step above it.

Qt's `Flickable` has no setting for the distance of one wheel notch, so the
panel measures the wheel itself. One notch of a normal mouse moves 60 pixels,
scaled to the theme's spacing, times the speed. A touchpad moves the distance
it reports, times the speed, so a fast setting does not turn one swipe into a
full screen. The sideways rows in the sticker menu (the pack row and the
recent stickers) use the same speed with their own step of about two packs or
one sticker. Dragging, touch, the scroll bar, and the `j` and `k` keys do not
change with this setting.

### Messages per page

**Messages per page** shows how many messages the panel asks the daemon for at
a time (`historyPage`). The first page of a chat and every older page use
this number. Each click moves to the next step: 30, 60, 100, 150, and back to
30. The default is 60.

```bash
omarchy bar set io.github.frankekn.line historyPage 100
```

You can set any value from 20 to 200. The next click finds the step above
your value, so a hand-set 37 moves to 60. The daemon also accepts at most 200.
It limits a `count` from the socket to 1 through 200, and it uses 30 when
`count` is not a number.

A bigger page can take longer to load, but needs fewer requests when you
scroll back. At 30, one page barely fills the screen, so scrolling up needs
more requests. The daemon can serve a page from its local cache; a cache miss
may require a network request. The default is 60.

The panel asks for the next older page when you are one screen away from the
top, so the page is usually there before you reach the top. The panel sends
one request at a time. When the daemon returns an empty page or a page with
no previously unseen messages, the panel stops asking. A short non-empty cache
page does not mean there are no older messages. Gaps in the daemon's local
cache can cause paging to skip messages. Opening the chat again or a sync
starts over.

### Panel position

`placement` has four values. **Panel position** in the gear menu shows the
current value; each click moves to the next. It skips `Web page`, which you
set in the plugin settings or with the command below. The table shows the
setting value and the menu label in the English panel.

| Setting value | Menu label | Layout | Use it for |
|---|---|---|---|
| `Below the bar` (default) | Below the bar | Opens under the bar icon in one column. The list and the chat replace each other. | A quick look at unread messages. |
| `Center of screen` | Centered | Opens in the middle of the screen with the list on the left and the chat on the right. | Answering a few messages. |
| `App window` | Window | A normal Hyprland window with two columns. | Keeping LINE open as a chat app. |
| `Web page` | Web page | The LINE [web page](web.md) in its own browser window. The bar keeps the icon and the unread count. | Using the web page as your chat app. |

```bash
omarchy bar set io.github.frankekn.line placement "App window"
```

`Below the bar` and `Center of screen` are `WlrLayer.Overlay` layers. They
stay above every window, and Hyprland's window rules do not apply to them.
`App window` is a normal window. It tiles or floats according to your rules,
appears in Alt+Tab, and moves to other workspaces. An external image or video
viewer opens above it, so the panel does not need to close first. Its window
class is `org.quickshell`, and its title is `LINE`. Omarchy's own developer
gallery uses the same class, so match the title too. To make it float:

```bash
# ~/.config/hypr/windows.conf (or wherever your windowrules live)
windowrule = float, class:^(org\.quickshell)$, title:^(LINE)$
windowrule = size 1040 720, class:^(org\.quickshell)$, title:^(LINE)$
```

The window remembers its size. When you stop resizing a floating window, the
panel waits 0.8 seconds and saves the size to `windowWidth` and
`windowHeight`. A tiled window gets its size from the layout, so the panel
does not save it. You can also set the size directly:

```bash
omarchy bar set io.github.frankekn.line windowWidth 1280
omarchy bar set io.github.frankekn.line windowHeight 860
```

With `Web page`, a click on the icon opens the page, or brings its window to
the front. Right-click the icon to open the panel, for example to change
settings or go back to another position. The panel also opens when the daemon
is offline or no address is set. The address is `webUrl`; when it is blank,
the panel uses the remote host's address:

```bash
omarchy bar set io.github.frankekn.line placement "Web page"
omarchy bar set io.github.frankekn.line webUrl http://100.64.0.1:3440
```

The page must already be on; see [web.md](web.md). It opens with
`omarchy-launch-webapp`, which needs a Chromium-based browser. A sign-in key
in the address is not passed on, so sign in once in that browser. An address
with a user name and password, or with characters outside plain host names and
paths, is refused; write an international host name in its `xn--` form. The
window name holds neither the profile nor the port. After you change `profile`,
close the old window first; otherwise the icon brings that one to the front.
The same happens with another web app at the same host and path but on another
port. Clicking a
desktop notification opens the chat in a new window, because a window that is
already open cannot be told to switch chats. While the page is open, the
daemon on this computer still sends desktop notifications. With a remote host,
this computer gets none from the daemon; turn on notifications in the page
instead.

The keys work the same in the panel's three placements, with one exception. Tab
switches to the next bar panel. `App window` is not a bar panel, so there Tab
moves between its buttons and text boxes.

## Debug logs

By default the daemon logs at `info` level (`ENIL_LOG_LEVEL=debug|info|warn|error` overrides it). Redacted structured logs are written to rotating `debug.jsonl` files under `~/.local/state/enil/logs/` (mode `0600`, 12 MiB cap) in addition to `journalctl`. You can also inspect or export them with `enil-ctl`:

```bash
enil-ctl logs --plain --limit 100
enil-ctl logs level debug --ttl 30   # temporary verbose mode for 30 minutes
enil-ctl logs export > enil-debug.json
```

## Known limits

- This is an unofficial client, and using it puts your account at risk. See
  the [Disclaimer](../README.md#disclaimer).
- The panel is in Traditional Chinese or English. Message content is not
  translated.
- Multi-person rooms (chat ids that start with `r`) cannot receive files.
  linejs' `uploadMediaByE2EE` accepts only `u` and `c` chats.
- An E2EE video shows 📎 instead of a preview. Its preview image is encrypted
  too, and getting it means downloading the whole video.
- A sent video gets a preview only when `ffmpegthumbnailer` or `ffmpeg` is
  installed (see [Send files and images](#send-files-and-images)). The panel
  does not require a video decoder.
- A sent video carries no resolution (`WIDTH` and `HEIGHT`). Finding the
  resolution means decoding a frame, and the preview step may be missing.
- An AVI file has no duration. The `RIFF` format does not put the duration at
  a fixed place in the header, and LINE does not compute it.
