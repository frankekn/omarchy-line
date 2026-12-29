# Daemon and panel protocol

[繁體中文](protocol.zh-TW.md)

This page is the reference for the contract between the daemon (`enil`) and
the panel: the files in the state directory, the socket commands, the push
frames, and the message shape. For how the two halves fit together, read
[architecture.md](architecture.md) first.

Any program that writes these files and serves this socket can drive the
panel. [`daemon/stub.py`](development.md#run-the-panel-against-the-stub) is
one such program.

## State directory

Both sides live in `~/.local/state/enil/` (or `$XDG_STATE_HOME/enil`):

| Path | Role |
|---|---|
| `state.json` | login state, chat list, unread counts (atomic write, watched by the plugin's `FileView`) |
| `events.json` | live event ring (atomic write, `FileView`-watched), see below |
| `sock` | unix socket, one JSON request/reply per line; connected panels also receive push frames here |
| `storage.json` | LINE credentials and E2EE keys (`chmod 600`, daemon-only) |
| `lock` | single-instance gate: the running daemon holds an `flock` on it, and a second daemon exits instead of sharing the session (empty, daemon-only) |
| `media/` | downloaded image/video thumbnail cache (swept at 14 days or 500 MB) |
| `media/avatars/` | avatar cache (**age-insensitive**, 20 MB cap, sweeps oldest first) |
| `media/public-images/` | sticker and FLEX image cache (public CDN URLs, same sweep as `media/`) |
| `avatars.json` | which mid's which avatar version was already handled, so a restart doesn't refetch (daemon-only) |
| `names.json` | display names this account resolved, `{"v":1,"owner":"<my mid>","names":{"<mid>":["<name>",<savedAt ms>,"<picture token>"?,"official"?]}}` (the token comes with the name lookup, so a restart that serves the name from here still has the avatar; `"official"` marks an official account and then the token slot is `""` when there is none); read only by the same account; a kept name is served at once and confirmed with LINE in the background (one getContactsV2 / getChats batch) the first time a session shows it, and entries not shown for 90 days are dropped (atomic write, `chmod 600`, daemon-only, cap 5000) |
| `hidden.json` | hidden-chat mids, `{"mids":[…]}` (atomic write, daemon-only, cap 1000) |
| `pinned.json` | pinned-chat mids, same shape and rules as `hidden.json` |
| `muted.json` | muted-chat mids, same shape and rules as `hidden.json` |
| `categories.json` | chat categories, `{"v":1,"categories":[{"name":"…","chats":["<mid>",…]}]}` in display order (atomic write, `chmod 600`, daemon-only; at most 10 categories of 100 chats, a chat in at most one) |
| `panel-stickers.json` | recent stickers, per account (written by the **plugin**, atomic; the daemon doesn't read it) |
| `qr-<ts>.png` | login QR; a fresh filename each time (QML `Image` won't reload a same-named file) |

`state.json` (rewritten in full every time, no partial updates):

```jsonc
{
  // idle heartbeat every 90 s, offline after 180 s
  "updatedAt": 1735000000000,
  // optional per-boot heartbeat counter, independent of chatsRevision
  "heartbeatSeq": 1,
  // this daemon boot's id, changes on restart
  "bootId": "…",
  "me": { "mid": "u…", "displayName": "…" },   // {} while logged out
  "login": {
    "status": "idle",                  // idle|starting|qr|pin|ok|error
    "qrPng": "…/qr-<ts>.png",          // only when status=qr
    "pin": "…",                        // only when status=pin
    "error": "…",                      // only when status=error, human-readable
    "reason": "…",                     // optional, the error's class:
    // network|token_expired|restricted|qr_expired|unknown
    // optional; logout|resume|manual — which attempt this state belongs to
    "attempt": "logout",
    // optional; true once login/logout teardown completed
    "settled": true
  },
  "chats": [                           // unread first, then by lastTime
    { "mid": "u…", "name": "…", "unread": 0,
      // lastFrom: the last sender's display name, "我" for your own message
      "lastText": "…", "lastTime": 1735000000000, "lastFrom": "…",
      // optional, absent means no avatar set
      "avatarPath": "…/media/avatars/<sha1>.jpg",
      // optional, only on hidden chats
      "hidden": true,
      // optional, only on pinned / muted chats
      "pinned": true, "muted": true,
      // optional, only on chats in a category
      "category": "工作",
      // optional, only on 1:1 chats with an official account
      "official": true }
  ],
  // optional; category names in display order, absent when there are none
  "categories": ["工作", "家人"],
  // bumps only when chats/chatList change; heartbeats don't
  "chatsRevision": 12,
  // optional; false means the server has a next page
  "chatList": { "complete": true, "loaded": 80 },
  // optional; rolling daemon latency stats, last 64
  "timings": {
    "chats.refresh": { "samples": 18, "lastMs": 241.3,
                       "p50Ms": 205.1, "p95Ms": 390.8, "maxMs": 411.2 },
    "cmd.history": { "samples": 6, "lastMs": 92.4,
                     "p50Ms": 88.0, "p95Ms": 131.7, "maxMs": 131.7 }
  },
  // optional; rolling state.json write-size stats, last 64
  "stateBytes": {
    "samples": 64, "last": 253412,
    "p50": 251190, "p95": 258871, "max": 260112,
    // chats count when this file was serialized
    "chats": 80
  },
  // optional, push link state; reason and code appear during a restriction
  "link": { "push": "up", "since": 1735000000000 },
  // optional, chat-list freshness
  "refresh": { "at": 1735000000000, "failures": 0,
               // reason only exists when failures > 0
               "reason": "network" },
  // optional, see below
  "wanted": { "chat": "u…", "at": 1735000000000, "seq": 1 },
  // optional, see below
  "call": { "chat": "u…", "at": 1735000000000 }
}
```

`lastText` is a one-line preview: the daemon cuts it to 200 code points and
adds `…`. The whole text stays in `history`.

`login.reason`, `login.attempt`, `login.settled`, `link`, `refresh`,
`wanted` and `call` are all optional: older daemons don't write them and the panel must
still render without them (`link.push` is `"up"` or `"down"`; `since` is the
ms timestamp this state began). While the daemon has stopped automatic
traffic because LINE refused the account, `link` is
`{ "push": "down", "since": <halt time>, "reason": "restricted", "code": "BANNED" }`.
`code` is the LINE code that caused the halt (`ABUSE_BLOCK`, `BANNED`, or
`EXCESSIVE_ACCESS`, or `RESTRICTED` when the error carried no code name).
The panel renders this as its restriction notice and shows `?` when `code` is
missing. See [architecture.md](architecture.md#when-line-restricts-the-account). `login.settled: true` only appears once a
login or logout teardown finished. Transient states mid-startup/resume don't
carry it and consumers must not read them as a settled session.
`login.attempt` is `logout` (teardown after the user pressed logout),
`resume` (boot-time storage resume failed) or `manual` (a QR attempt via
**Log in to LINE** failed). Any `settled: true` terminal teardown (logout, any
resume that ran to its end whether the cause is `token_expired` or storage
holding no token at boot, or an established-then-failed manual)
makes the panel drop the previous account's durable drafts. Retryable
transient failures (`network`/unclassified, or a manual that failed before
establishing) keep drafts for the next login to continue.

`refresh` describes **the chat-list path** (talk requests), a different thing
from `link` (the push connection). One can be fine while the other fails, so
it isn't merged into `link`. `at` is the ms timestamp of the last successful
`getMessageBoxes` that wrote `chats`. `failures` counts consecutive failures
since, reset by a success. `reason` exists only when `failures > 0` and shares
`login.reason`'s classes (`network`/`token_expired`/`restricted`/`unknown`). A failure only
lands in the file at the moment the streak begins (same edge-write shape as
`link`). The daemon checks for changed counts every 30 seconds. At `failures >= 2` the panel
prints "Chat list may be stale" under the list title line (a single 30 s timeout happens
on phone hotspots and doesn't trip this). The unread badge is unaffected. The
field is absent before login and removed on logout. The stub counts every
write as a success, plus a `fail-refresh` command the real daemon lacks (same
nature as `poke`) that pushes `failures` up so the message is testable without
a real outage.

`chatsRevision` only bumps when `chats` content or list completeness changes.
The 90 s heartbeat never moves it. `chatList.complete === false` means LINE
answered `hasNext`, but the safe pagination semantics of
`minChatId`/`maxChatId` aren't confirmed in this version. The panel clearly
states it only shows and searches the `loaded` chats. For a partial list,
`loaded` tracks the current row count after local deletions and incoming chats.
Only a full refresh can confirm that the list is complete.

`timings` is the daemon's in-memory rolling diagnostics, at most the last 64
per entry, all in milliseconds. `chats.refresh` is a full chat-list refresh,
`state.write` a state.json atomic write, `cmd.<name>` the total socket time
for that command from reading its full line, through waiting on prior normal
commands or the shared media queue, to writing the reply. Sampling happens
when a state write actually reaches disk, riding the next write that would
have happened anyway. The panel is never woken for measurement. Stats
restart on daemon restart.

`stateBytes` is the same rolling window measured on **serialized bytes**:
UTF-8 bytes, not milliseconds, so the field names carry no `Ms`. Sampling
fires when a state write reaches disk and the full JSON text exists, once
per write (heartbeats, refreshes and push summaries all go through the same
`writeState`; nothing is serialized extra for measurement). Same beat as
`timings`: a write's own size lands on the next write. Stats restart on
daemon restart, and the whole block is absent right after boot while the
window is empty. `chats` is the chats count **of this very file** when it was
serialized (hidden chats included, since they stay in the file), a different beat
from the rolling stats: read it as "this file's current state". Before any
write-reduction work (field diffs, file splitting), a deployment reads this
block for real numbers.

`timings` and `stateBytes` are **optional fields**: older daemons don't write
them, and the panel's state.json contract has always been "read the keys you
know, ignore the rest", so older panels are unaffected.

The chat row's `hidden` key works the same way: **only hidden chats carry
it**. Unhidden ones omit it entirely (not `false`), and older panels still
render fine. Hidden chats **stay inside `chats`**. The panel needs them for
search, but doesn't draw them normally. The daemon stamps the key at
state-write time from `hidden.json`. The chat-summary cache itself doesn't
carry it, otherwise a stale cached answer would keep hiding state wrong.

`pinned` and `muted` follow the same rules, from `pinned.json` and
`muted.json`: present only when true, stamped at state-write time and on
single-row pushes. They are row keys, not a list of ids at the top level,
because a web `state-delta` frame repeats every top-level field on each
update but carries only the rows that changed. A muted chat gets no desktop
notification; its row and `unread` are unchanged.

`category` follows the same rules, from `categories.json`: present only on
chats in a category, stamped at state-write time and on single-row pushes.
The top-level `categories` lists every category name in display order,
including empty ones; it is small (at most 10 names), so it rides each
`state-delta`. Categories are a daemon preference, not LINE's own chat
categories: the protocol has no call for those, so nothing is synced with
the phone or the LINE desktop app. Names are 1–20 characters after trimming;
`全部`, `好友`, `群組`, `社群`, `AI`, `官方帳號`, `一對一`, `釘選` and `★ 釘選` are
reserved for clients' automatic sections.

`official` follows the same rules too: present only on a 1:1 chat with an
official account (a LINE bot: shops, banks, LINE's own AI), stamped at
state-write time and on single-row pushes. The daemon learns it from the
contact lookups it already makes for names (getContactV3 `userType` BOT,
getContactsV2 `capableBuddy`), so it makes no request of its own for it, and
keeps it in `names.json` with the name. It can appear or go away while the
daemon runs; each change bumps `chatsRevision`. Clients put uncategorized
official accounts in an automatic `官方帳號` section after the other chats. The
panel and the web page list one with unread messages, unless it is muted, with
the other unread chats until it is read.

## `wanted`: the chat opened from a notification

On a desktop-notification click, the daemon writes one `wanted` entry before
asking the shell to open the panel. Shell IPC only knows open/close/toggle
with no arguments, so "which chat" travels through the `state.json` the panel
already watches.

- `chat` is the chat mid. `at` is the click's ms timestamp.
- `seq` is like the `events` one, **strictly increasing inside one daemon
  process**: the panel remembers the last it handled and only honors newer
  ones. Two clicks on the same chat are two entries (different `seq`), never
  deduplicated. A changed `bootId` means the count restarted.
- Logout removes the whole field: pointing at a chat that can't open would
  just drop the panel on an empty conversation.
- The field never disappears on its own, so "exists?" isn't enough. The
  panel must compare `seq`.

## `call`: a call ringing now

LINE's op 50 (`NOTIFIED_RECEIVED_CALL`) puts a 1:1 call here, unless the op
is over 60 s old (a restarted daemon can be handed missed ops). `chat` is the
caller's chat mid, and `at` is when the daemon heard the op. The web page
shows the caller as ringing until the field goes. LINE sends no cancel op
when the caller hangs up, so the field is dropped when that chat's call
record arrives (a `CALL` message), when 60 s pass, or on logout. A group call
never sets it.

The phone stream gets one `notice` for the same call, with `msg:
"call-<op createdTime>"`. That value is not a message id, so the read cursor
never drops it. The phone keeps one notification per chat: the call record
that follows (an ordinary notice for the same chat) replaces it, and a clear
for that chat cancels it. See `docs/web.md`.

A call record's wire text is `Call History : 0 millisecs, Result: 77` in 1:1
and empty in a group. `history`, `lastText` and notices therefore draw it
from its metadata instead:

- 未接來電 / 未接視訊來電: someone else called and nobody answered.
- 語音通話 3:25 / 視訊通話 3:25: the call was answered.
- 語音通話已取消 / 對方未接聽: our own call that nobody answered.
- 語音通話 / 視訊通話: any other result; it is not named.
- 群組語音通話開始 / 群組語音通話結束 12:34: a group call.

## `events.json`: live events

`events.json` is a ring buffer keeping **only the newest 200 entries**, written
separately from `state.json`. Bursts rewrite this small file instead of
growing or re-reading the big one. The panel remembers the last `seq` it
applied and only consumes newer ones, so one new message never triggers a
full-page history refetch.

```jsonc
{
  "updatedAt": 1735000000000,
  // same as state.json's, changes on restart
  "bootId": "…",
  "events": [                          // ascending seq
    { "seq": 1, "at": 1735000000000, "kind": "message", "chat": "u…",
      "message": { /* same shape as a history entry */ } }
  ]
}
```

- `seq` is strictly increasing **inside one daemon process**, never reused
  and never rewound. A restart renumbers from 1, so a changed `bootId` means
  "a new round" and the panel zeroes its watermark.
- `at` is a ms timestamp. `chat` is the chat mid (every `kind` has it, so the
  panel can pre-filter to the open chat without reading payloads).
- Event writes **coalesce**: at most one per 250 ms (≤ 4/s), so a burst (an
  album, a split long text) doesn't make the panel re-read events.json twenty
  times.
- Logout clears `events` (without resetting `seq`, because a rewinding seq inside
  one `bootId` is the only case the panel can't explain).
- The file is only the slow catch-up path: while a panel holds the socket,
  each event first arrives as a `{"event":…,"boot":…}` push frame (below) and
  the file lands after. What was missed while disconnected is caught up by
  reading the file.

| `kind` | Fields | Fired when |
|---|---|---|
| `message` | `message` (exactly the `history` message shape, decrypted, with mentions/mediaState) | a new message arrives, or one of yours echoes back (LINE pushes your own sends, including from other devices) |
| `read` | `by` (reader's mid), `upTo` (newest message id they read) | the other side read, or you read on another device |
| `reaction` | `messageId`, `reactions` (**the whole new list**, not a delta) | someone adds, swaps or undoes a reaction |
| `unsend` | `messageId` | someone unsends (you or them) |
| `deleteChat` | `chat` | a chat's local history and list entry are deleted locally |
| `deleteMessage` | `chat`, `messageId` | a single message is deleted locally |
| `edit` | `message` (the full post-edit message) | a message is edited |
| `history` | `messages` (the rows of a revalidated page that are new or changed) | the local store answered a stale page first and the reconcile found differences. Merge by id and keep rows it does not mention. Each one is its own ring entry on its own seq |

`reaction` carries the whole list rather than a delta because a LINE op only
states one person's new choice at a time. The daemon keeps a per-message
"who picked what" map, seeded from `raw.reactions` at history-load and moved
by each op. A never-loaded message can only start from empty (the next
history load corrects it).

## Socket commands

Socket commands (one JSON line per request, replies
`{ok, data?, error?, code?, params?}`; catalogued refusals carry a stable
machine-readable `code` plus optional interpolation `params` alongside `error`
for client localization):

| cmd | Args | `data` on success |
|---|---|---|
| `history` | `chat`, `count` (1–200, clamped, non-numbers count as 30), `before?` (message id to page back from), `refresh?`, `markRead?`, `recent?` | message array, oldest first |
| `search` | `q` (1–100 characters), `chat?` (one chat id), `limit?` (1–100, default 30), `before?` (ms time; only older hits) | `{results, partial, more, scanned}`; see [Search](#search) |
| `chatMedia` | `chat`, `before?` (the previous page's `nextCursor`), `limit?` (1–100, default 60) | `{ items, nextCursor }`; see [Photos and videos](#photos-and-videos) |
| `markRead` | `chat`, `upTo` (newest message id read, as a decimal string), `force?` | `{ "marked": bool }`. It is `false` when nothing went to LINE: our own read cursor already covers `upTo`, the row already shows 0 unread with nothing uncounted, or LINE refused the check. `force: true` marks a person's or an agent's explicit request. It is refused when the daemon does not know the message or the message is in another chat |
| `send` | `chat`, `text`, `mentions?`, `requestId?` | none |
| `reply` | `chat`, `text`, `replyTo` (message id), `mentions?`, `requestId?` | none |
| `react` | `chat`, `messageId`, `type` | none |
| `reactions` | `chat`, `messageId` | `[{ "mid": "u…", "name": "…", "type": "LOVE", "url"?: "…", "mine": bool, "avatarPath"?: "…" }]`, in the order of the message's `reactions` |
| `unsend` | `chat`, `messageId` | none |
| `deleteChat` | `chat` | none (local-only: wipes local JSONL/`index.db`/drafts/cached media & removes from list until a new message arrives). `DELETE_NOT_SAVED`: nothing was deleted. `DELETE_FILES_LEFT`: the chat is deleted and the `deleteChat` event was sent, but some local files remain; a leftover message file is retried at the next start |
| `deleteMessage` | `chat`, `messageId` | none (local-only: removes message from local JSONL/`index.db`/media cache without unsending on LINE). `DELETE_NOT_SAVED`: nothing was deleted. `DELETE_MEDIA_LEFT`: the message is deleted and the `deleteMessage` event was sent, but some of its cached media remains and is left to the media cache limits |
| `members` | `chat` | `[{ "mid": "u…", "name": "…" }]`, name-sorted |
| `sendFile` | `chat`, `path`, `requestId?`, `original?` | none (oversized files and unsupported chats get a written refusal, see [usage.md](usage.md#send-files-and-images)) |
| `probeClipboardImage` | `chat` | `{ "stage": "clipboard-….png" }` (refusal when nothing sendable is on the clipboard) |
| `forwardMedia` | `chat`, `messageId`, `to`, `requestId?` | none (sends an `IMAGE`, `VIDEO` or `FILE` of `chat` on to the chat `to`; same refusals as `download` and `sendFile`) |
| `sendClipboardImage` | `chat`, `stage`, `requestId?` | none |
| `discardClipboardImage` | `stage` | none (releases the stage when the probe succeeded but phase two can't be queued) |
| `download` | `chat`, `messageId`, `original?` | `{ "path": "…" }` (original file; for an `IMAGE` with only its thumbnail cached, that thumbnail, unless `original` is `true`) |
| `preview` | `chat`, `messageId` | `{ "path": "…" }` (local thumbnail for on-screen images) |
| `albumsList` | `chat`, `refresh?`, `cursor?` | `{ "albums": [ … ], "hasMore"?: true, "nextCursor"?: "…" }` (chat albums from MoaService, cached 30 s) |
| `albumPhotos` | `chat`, `albumId`, `cursor?`, `limit?` | `{ albumId, photos, nextCursor }` |
| `albumPhoto` | `chat`, `albumId`, `oid`, `sid?` (`"a"` \| `"v"`) | `{ "path": "…" }` (local cached file under `media/albums/`) |
| `image` | `url` (a public `https://` image) | `{ "path": "…" }` (local cache file) |
| `stickers` | `refresh?` | `{ "packages": [ … ] }`, see below |
| `sticons` | `refresh?` | `{ "packages": [ … ] }`, the LINE emoji `react` takes, see [LINE emoji](#line-emoji) |
| `sendSticker` | `chat`, `packageId`, `stickerId`, `version?`, `replyTo?` (message id), `requestId?` | none |
| `hide` | `chat` | none (removes the row from the list, recorded in `hidden.json`) |
| `unhide` | `chat` | none |
| `pin` | `chat` | none (sorts the row first on the web page, recorded in `pinned.json`) |
| `unpin` | `chat` | none |
| `mute` | `chat` | none (no desktop notification, recorded in `muted.json`) |
| `unmute` | `chat` | none |
| `categories` | none | `{ "categories": [{ "name": "…", "chats": ["<mid>", …] }] }` in display order |
| `setCategory` | `chat`, `category?` | none (moves the chat into `category`, creating it; no or blank `category` takes the chat out of its category) |
| `renameCategory` | `name`, `to` | none |
| `deleteCategory` | `name` | none (its chats become uncategorized) |
| `moveCategory` | `name`, `index` (integer, clamped to the list) | none |
| `phoneNotifications` | none | `{ "silencedWhileConnected": bool }`, read from LINE. `true` means LINE sends no notifications to the phone while a secondary device is connected. Socket only; the web bridge refuses it |
| `setPhoneNotifications` | `silencedWhileConnected` (boolean) | `{ "silencedWhileConnected": bool }`, read again from LINE after the change. Nothing is written when the value already matches. It fails when LINE did not keep the change. When the change was sent but its result could not be read, the error says so: read the value again before another change. Socket only; the web bridge refuses it |
| `ping` | none | none (local event-loop health; no LINE request) |
| `login` | `keepRestriction?` | none |
| `logout` | `keepRestriction?` | none |
| `sync` | `keepRestriction?` | `{ chats, link, at }` |
| `events` | `sinceSeq?` (default 0), `limit?` (1–1000, default 200), `chat?`, `kinds?` (event kind names) | `{ streamId, lastSeq, oldestSeq, truncated, events, bootId }`: ring entries after `sinceSeq` |
| `subscribe` | same as `events`, plus `includeChats?` | same as `events`. The connection then stays open and receives [push frames](#push-frames) filtered by `chat`/`kinds`; chat-row frames arrive only with `includeChats: true` |
| `logsQuery` | `level?`, `source?` (`"all"` \| `"daemon"` \| `"web"`), `scope?`, `query?`, `sinceSeq?`, `sinceTs?`, `limit?` (1–500, default 200) | `{ config, headSeq, truncated, entries }`: redacted local debug log records (available before LINE sign-in) |
| `logsConfig` | `level?`, `ttlMs?`, `reset?` | `{ level, baseLevel, debugUntil, maxBytes, maxFiles, headSeq, droppedWebEvents }` |
| `logsIngest` | `entries` (array of up to 30 sanitized entries), optional `source` (`"web"` default, or `"daemon"` for trusted local diagnostics) | `{ accepted, dropped, level }` (`"web"` source rate-limited at 120 accepted entries / 60 s) |

`ping` answers `{ok:true}` without a LINE session or network call. Recovery
accepts a matching reply from older daemons too, even if they refuse this
unknown command. It tests local responsiveness, not LINE connectivity.
`login.reason: "qr_expired"` means the QR/PIN polling budget was exhausted;
a general request timeout, including profile loading after a scan, remains
`network` instead.

The web server checks the request `Host` against `ENIL_WEB_ADDR`, and against
`ENIL_WEB_PUBLIC_ORIGIN` when that is set, and returns 421 for a mismatch. It
also returns 421 when the request URL's scheme is not the listener's. It normalizes URL host forms, including IPv4-mapped IPv6
addresses, before comparing them. It returns 403 for sign-ins with
`Sec-Fetch-Site` set to `cross-site` or `same-site`, before counting a wrong
key. POST and WebSocket requests with an `Origin` must also match the page
origin. Signing in needs the web key. Even without these headers, protected API
routes need a valid cookie or a [keyless sign-in](web.md): a device of the
Tailscale owner, or a verified Cloudflare Access token on the public origin.

`POST /mcp` needs the same sign-in and takes one JSON-RPC message as
`application/json`, up to 256 KiB. With a larger `Content-Length`, a message can
be up to 8 MiB, so that it can carry a file, and at most 4 of these run at the
same time; more get 503. At most 4 replies that return a file are built at the
same time; more wait. A request gets a JSON reply; a notification
or a response gets 202. Other methods get 405, because the server opens no
event stream and keeps no MCP session. Batches and an unsupported
`MCP-Protocol-Version` get 400. More than 32 requests at the same time get 503.

When the `version` frame advertises `probeIds: true`, the bridge echoes a
positive safe integer `probe` from a `ping` in its `pong`. Use the compact
form `{"web":"ping","probe":23}` or `{"web":"ping"}` to bypass the command
queue. Other JSON layouts go through the regular queue. The optional
`current: true` on the `stream` frame confirms the same boot, durable stream
and event sequence as the offered cursor. Missing confirmation requires
normal reconciliation. If the live event sequence differs from SQLite's
watermark, `events` and `subscribe` report `truncated: true`. A cursor ahead
of the durable head also requires reconciliation. Only a committed SQLite
insert grants a durable `(streamId, seq)` identity. A failed write may still
be delivered live with a boot-scoped sequence and no stream ID. That number
can be reused after restart. Existing durable rows cannot be replaced, and
only gaps within the retained range may be filled. The same flag
covers missing sequences after the cursor, even across a restart or with
filters, and malformed or mismatched payloads in the returned page. Replay
checks the sequence, timestamp, event kind and chat against the SQLite row.
It skips events missing their operation data and flags the page for recovery.
A zero cursor starts at the earliest retained event. Filtering or reaching the page
limit alone does not signal a gap.

The web bridge carries one command per WebSocket text frame and forwards
daemon replies and pushes. After an atomic `state.json` write, the daemon
notifies the shared feed of its built-in web server. While pages are connected,
the feed checks the file every 500 ms as a fallback for standalone servers and
external changes; intermediate writes can be skipped. A browser offers the
`enil-state-delta-v1` WebSocket subprotocol to receive versioned state frames:

- `{ "web": "state", "generation": "…", "version": N, "state": … }`
  is a complete snapshot. On connection the feed checks the file before
  sending one, and waits if the file is missing or invalid.
- `{ "web": "state-delta", "generation": "…", "base": N,
  "version": N+1, "state": …, "remove": [ … ], "put": [ … ] }` updates a
  large snapshot. `state` replaces all top-level fields except `chats`;
  removed fields stay removed. `remove` lists deleted chat mids. Each `put`
  is `{ "index": I, "chat": … }`: remove its mid from the old list, then
  insert the rows in ascending index order into the remaining list. Indices
  refer to the resulting list. The bridge sends a complete snapshot when its
  frame is below 20 KiB, on an account or boot change, for an incompatible
  list, or when the patch is not smaller. Timestamps, including the heartbeat,
  remain in `state`.

The bridge sends each new `heartbeatSeq` immediately. The counter remains in
subsequent snapshots so coalesced file notifications preserve the heartbeat.
A write that changes only `timings`, `stateBytes`, `updatedAt` or
`refresh.at` is not sent until its `updatedAt` is 90 s past the last one sent.
The page does not show those fields, and this still keeps its 180 s offline
check fed. The next sent frame carries the latest values; any other change is
sent at once.

Every `state` and `state-delta` frame also has `ageMs`: how long before sending
the daemon wrote that state, by the server's clock. The page counts on from it
instead of comparing `updatedAt` with its own clock, which may be wrong. A
missing `ageMs` counts as 0.

Without that subprotocol, the bridge sends only complete
`{ "web": "state", "ageMs": N, "state": … }` snapshots for older open pages.

`generation` identifies the shared feed and `version` advances with each
observed change. A page keeps its own snapshot separately from live chat
pushes, ignores old frames, and reconnects immediately for a fresh snapshot if
a delta's base or generation is missing or incompatible. If that connection
fails, ordinary reconnect backoff applies. The daemon's `bootId` and
`chatsRevision` still decide whether a snapshot can replace a newer live
chat push. The bridge also sends `{ "web": "events", "events": … }` on
connection when present. A command's `id` must be a safe integer or a string
of at most 128 UTF-16 code units. Duplicate outstanding ids or more than 256
outstanding commands close the connection. This reply-matching `id` is
separate from the send's `requestId` below. The bridge refuses clipboard
commands and accepts `sendFile` only for an upload owned by the web server.

### Incremental event catch-up

A client with a durable cursor offers `enil-events-v2.<streamId>.<seq>`.
This takes precedence over v1. The bridge sends the current stream ID before
the initial state and replays up to 1,000 consecutive events after `seq`,
including across restarts of the same stream. If the stream changed, the log
has a gap or the page stops before the log head, the bridge sets `truncated`
and sends an empty list so the client reloads history. A socket replay query
has a two-second deadline. On timeout the client reloads instead of replaying
an unverified file. A session change during the query closes the connection.

The embedded bridge buffers live events until it sends the initial snapshot
and replay. When a live event lacks its durable stream ID, the browser asks
for replay from before that uncommitted tail so a new boot can deliver events
that already reused those sequence numbers. If the new boot reports a lower
head in an empty truncated replay for the same durable stream, the Web client
adopts that head and refreshes history. A complete empty reply confirming the
offered durable cursor also retires the old live tail after restart.

Both bridges include `events.reason` on truncated durable replay. `query-failed`
means there is no trusted head. The browser reloads without adopting any boot,
stream or sequence from that reply. `head-regressed` identifies a new boot
on the same stream whose head is below the offered cursor. `gap` covers an
incomplete page or a stream change. A same-boot reply cannot lower the cursor.
The Web client accepts only positive safe integer event sequences. It matches
replayed recalls and deletions by stream and sequence, falling back to boot
and sequence for live-only events or timestamp and sequence for older frames.
Without a usable position a deletion still applies, but cannot prove that a
second tab processed the same event.

Older bridges omit `reason`, so an empty truncated reply without a stream ID
still indicates a failed query. Unknown reasons trigger reconciliation without
advancing the cursor.

Clients without a durable cursor can still use the following v1 positions.
The bridge reads these offered subprotocols without selecting them.

- `enil-events-v1.tail`: the page has seen no events yet (first connection).
  The events frame has an empty `events` list. A page loads history when it
  opens a chat, so it needs only the watermark, not the 200-entry ring.
- `enil-events-v1.<bootId>.<seq>`: the page's last applied event. If
  `bootId` matches `events.json`, the frame has only the entries with a
  larger `seq`. A gap that the ring dropped shows as a first `seq` above
  `seq + 1`, and the page reloads the open chat as before. A page ahead of the
  file (a pushed event that the coalesced write has not flushed) gets no
  entries and keeps its watermark; `seq` never goes back inside one boot.
  A different `bootId` means the daemon restarted and its `seq` began again
  at 1: the frame has the whole ring.

With a v1 position, the frame is
`{ "web": "events", "events": { "bootId": …, "updatedAt": …, "events": [ … ],
"seq": N } }`. `seq` is the largest `seq` in the file (0 when the ring is
empty). The page raises its watermark to it and never lowers it. A page that
offers no position, or a malformed one, gets the file verbatim as before.

## Push frames

While a panel holds the socket, the daemon also writes two kinds of **push
frames**. They have no `id`, match no request, and share the same serialized write
channel as replies so a line always arrives whole:

- `{"event": <event>, "boot": "<bootId>"}` is a new event-ring entry
  (`history` events included). The client dedupes by `seq` against its
  watermark. A `boot` different from the known `bootId` means the daemon
  restarted. Zero the watermark and catch up from `events.json`.
- `{"chat": <row>, "chatsRevision": N, "boot": "<bootId>"}` is a single chat
  row whose fields moved (a new-message preview, an unsend, an avatar
  landing) pushed whole. Replace the old row: an omitted optional field, such
  as `hidden`, is cleared. `chatsRevision` is its watermark. When it skips a
  number, a whole-list rebuild is still waiting in `state.json`. Show the
  row, but do not treat that file's revision as already seen. A file write
  carrying an older revision is dropped and can never clobber the pushed
  newer value. Whole-list rebuilds (refresh rounds, logout) are not pushed
  and still converge through `state.json`. These frames don't enter the
  event ring and carry no `seq`.

Older clients that don't know push frames just read replies by `id`. Extra
lines are ignored and behavior is unchanged. If a push can't be written or
the peer reads too slowly, the daemon closes that connection. The panel
reconnects and catches up via `events.json` and `state.json`.

While logged out, everything except `ping`, `login`, `logout`, `hide`, `unhide` and
`discardClipboardImage` answers `{ok:false, error:"尚未登入"}`. An unknown cmd
answers `unknown cmd: <cmd>`. `hide`/`unhide` sit before the login gate: they
only touch our own file and never LINE, so a missing session is no reason to
refuse. Both are **idempotent** (hiding an already-hidden chat still returns
`{ok:true}`, just without a write), and an empty `chat` answers
`{ok:false, error:"沒有指定是哪一間聊天室"}`.

`pin`, `unpin`, `mute` and `unmute` follow the same rules as `hide`/`unhide`:
they also work while logged out, are idempotent, refuse an empty `chat` with
the same error, and refuse an id that is not a chat id with
`{ok:false, error:"不支援的聊天室"}`.

The category commands follow the same rules too: they work while logged out
and repeating a change answers `{ok:true}` without a write (deleting a
category that does not exist is such a repeat). `setCategory` refuses an empty
or non-chat `chat` with the same errors. A refusal names the broken rule in
Chinese (reserved or overlong name, `最多 10 個分類`, a full category, a name
already taken, `沒有這個分類`); show it as-is. `deleteChat` also takes the chat
out of its category.

To fill a gap in a cached page, use `enil-ctl history <chat> --before <id> --refresh`.
`refresh: true` requires a `before` cursor from the same chat in this session.
It requests one page from LINE even when older rows are cached, respects local
removals and account restrictions, and never marks messages read. LINE can
return fewer messages than requested.

`history` may answer from a non-empty local cache page, including one shorter
than `count`; that length does not prove that older messages do not exist.
For a head page, the daemon revalidates the cache in the background.

A chat with neither a cursor nor stored messages, such as a group member
outside the chat list, answers an empty page without a request. With
`recent: true` and no `before`, which the web page sends when a person is
opened, the daemon asks LINE with `getRecentMessagesV2` until LINE has answered
once for that chat and login. Requests that arrive while one is on its way share
it. `NOT_FOUND` from LINE means there is no conversation yet, and the answer is
an empty page; any other error is reported as a failure, and the next request
asks again. While the account is restricted the page is empty without a request.

`history` answers text and message fields without waiting for image
downloads. The `preview` request only goes out when a ListView delegate nears
the screen. `image`, `preview`, original `download`, and `albumPhoto`
share one background lane of at most four across the daemon, with replies
still matched by `id`.
They may come back after interactive commands sent later. State-changing
commands (send, reply, unsend, …) still run in receive order.
`react` starts in receive order too, but only the next `react` waits for it: a
change or an `UNDO` never passes the reaction it follows, and a pack that has to
be looked up does not hold back a message.
`forwardMedia` also starts in receive order, but later commands do not wait for
it, because it may have to download the original first. A message sent right
after it can therefore arrive earlier. The daemon refuses an unsupported `to`
before it fetches anything. A logout, an account restriction (even one lifted
since), or a recall or local deletion of the original stops it until the upload
starts. Closing the connection does not. It never sends a thumbnail in place of
an original it cannot get. When the upload breaks off without an answer from
LINE, the reply is `傳送失敗` (`SEND_FAILED`): the message may have gone out, so
do not send it again automatically.
A `history` with `overtakeSends: true` does not wait for earlier sends, draft
updates, `markRead` or `reactions` on its connection, so its page can lack a
message still being sent. It waits for every other earlier command except
`react`. Without the field it waits for all of them except `react`.
The lane and each connection have bounded queues; when full, these commands
may answer `媒體請求過多，請稍後再試` instead of waiting.

`chatMedia` and `sticons` reply independently of ordinary commands too, and
share the per-connection limit of `members` below.

`members` also replies independently of ordinary commands. Its in-memory cache
is shared across clients for ten minutes; cache hits bypass network queues.
Concurrent lookups for the same group and session share one fetch. Cache misses
use a separate lane with at most two active and 16 queued lookups, leaving all
media slots available. Each connection admits up to 16 outstanding `members`
requests separately from media; members overload answers `請求過多，請稍後再試`.
Disconnecting one client leaves a shared lookup available to the others. With no
remaining clients, queued work is cancelled; active work retains its slot until
it settles. Logout and account restrictions still stop further LINE requests.

The six send commands take an optional non-empty `requestId` string. The
panel and web page create one per send. Use a new value for every send: an
opaque id of up to 128 printable ASCII characters without spaces, such as a
UUID. The daemon sends any other value's message normally but does not
return the value. The token stays on this machine: the daemon does not put
it in the LINE message. It records which LINE message
answers the send in `$XDG_STATE_HOME/enil/sent-requests.json`, and later
history or message events for that message return the token under the same
name, also after a daemon restart. When the socket drops after LINE accepted
the message, a matching value confirms the outcome.

The binding comes from the message id that LINE returns for the send. A
plain (not end-to-end encrypted) media upload gets no message id back, and
the message's own push can arrive before the reply or the reply can be lost.
In those cases the daemon binds the first own message pushed to the same
chat with the same content (text, sticker id, or media type) while the send
is in flight, or up to 2 minutes after LINE accepted it without an id or it
failed without an answer from LINE. A send LINE accepted is matched first,
then one in flight, then one that failed, oldest first in each group. A send
that LINE refused, or that failed before it reached LINE, is not matched
after it fails. A match made while it was still in flight is taken back:
later history no longer returns the token on that message, but an event
already sent is not corrected. If the reply names a different message, the
reply wins: later history returns the token on that message, and again an
event already sent is not corrected. Content matching only considers
sends from this daemon; the client never guesses by text or time. Messages
stored before this change can still carry the token in their metadata
(`ENIL_REQUEST_ID`), and the daemon still reads it there. The field is absent
if the client omitted it, if the daemon restarted while the send was in
flight and the reply never arrived, or if no matching push arrived within
those 2 minutes for a send without a message id. A logout ends content
matching for sends still in flight, and the field is returned only on
messages that the logged-in account sent.

## Drafts and unconfirmed sends

Unsent text, mentions, reply targets and cursor position live in
`$XDG_STATE_HOME/enil/panel-drafts.json`, per account and chat. Every edit
queues an atomic write, and while a write runs only the newest follow-up
snapshot is kept. Switching chats, closing the panel or restarting the shell
all restore. Unconfirmed `requestId`s with their optimistic messages live in
the same file, still displayed and still precisely reconciled after a
disconnect, chat switch or panel restart. A draft's send is dropped only when
its reply succeeds or an identical `requestId` shows up in history/message
events after a disconnect. Failures and unconfirmed sends keep it.
`starting` during a daemon restart and retryable network `error`s don't count
as logout. Only a definite `idle` or a settled non-retryable session error
clears that account's drafts and unconfirmed sends.

The web page stores its drafts and pending sends separately in the browser's
local storage, per account and chat. It does not automatically retry an
unconfirmed send. A successful reply clears the persisted pending row; the
page caches up to 500 acknowledged sends in memory until their own matching
echo or history arrives. Reloading the page clears that in-memory cache.
While the command is in flight, an early content match is provisional. A
terminal refusal keeps the local failure visible even if the earlier match
is replayed. `LINE_UNREACHABLE`, `SEND_FAILED` and a lost reply leave the
outcome uncertain. Event-stream claims alone (live or replayed) cannot settle an
uncertain send; a fresh history query confirms delivery by request ID.

## Command details

A reply is **always written whole**: the daemon `writeAll`s to the last byte
rather than one `conn.write`. A unix socket only takes what fits its buffer
(219264 bytes measured), and a `stickers` reply in the hundred-KB range would
truncate silently, leaving the panel waiting for a newline that never comes.
Should a reply itself fail to encode (a BigInt or a cycle snuck in), the
daemon answers `{ok:false, error:"回覆無法編碼"}` and journals
`[cmd] <cmd> reply unserializable: <class>`. The value never reaches the
journal.

`sync` is the manual sync: rebuilds the push connection (without waiting for
it) and refetches the chat list. It always reports the round that
finished **after** this request arrived, waiting out a round already in
flight. `chats` is the fetched chat count, `link` is the push state **at the
moment the sync began** (`"up"`/`"down"`; a rebuild first sets it to down),
`at` is the completion's ms timestamp. A failed fetch answers
`{ok:false, error:"同步失敗：…"}` with a human-readable reason. A manual sync
ends the pause after a LINE restriction, and so does a login or logout. With
`keepRestriction: true`, which the MCP tools send, all three are refused during
that pause instead.

After a successful `sync`, the web page reloads the active chat, if there is
one, using its visibility to decide `markRead`. A replacement history request
keeps buffered events and ignores a late reply from the superseded request.
The page's history and members generation counters are local bookkeeping, not
fields in the socket protocol.

`members` is the group member list for `@`, answerable only for groups
(`c…`) and rooms (`r…`). 1:1 (`u…`) answers
`{ok:false, error:"這不是群組，沒有成員名單"}`. The list excludes yourself.
The daemon caches ten minutes, so re-entering the same chat only fetches
once. Rooms usually can't produce a list. Then the reply is
`{ok:false, error:"多人聊天室（room）拿不到成員名單"}` and the panel shows no
banner, explaining only when the user actually types `@`. The web page also
shows the error in the mention picker.

`image` fetches a **public** image into a local file: the daemon caches it in
`media/public-images/` (merging, caps and sweeping as described in [architecture.md](architecture.md#public-images))
and returns `{ "path": "…" }`. The panel only ever reads `file://`. Only
`https://`, no embedded credentials, the response's content type must be
`image/`, and at most five redirects each still `https://`. Any violation or
a failed fetch answers `{ok:false, error:"圖片下載失敗"}`. The panel does
not fall back to fetching HTTPS itself, which is exactly the path this
command exists to avoid.

`send` and `reply` use the group key policy in SAFETY.md. For groups and
known sealed rooms, the daemon checks the current key on each send and
refuses incompatible keys without automatic plaintext retry. The same check
covers approved drafts, stickers and media. `GROUP_KEY_UNSAFE` indicates
that the message did not reach the chat. Direct contacts and older unsealed
rooms retain their negotiation and retry rules.

A chat may carry `groupKeyWarning` with `legacy` for a key with incompatible
implementations, `mixed` for two authenticated conventions under one generation,
or `missing` after a failed lookup with `NOT_FOUND`. This is a session-local
observation. Its absence does not certify compatibility. The send path checks
independently, even when a client has cached an older snapshot.

`reply` is a `send` with a quote: same `mentions` validation, same cipher,
same refusals, one extra `replyTo`. Missing it answers
`{ok:false, error:"沒有指定要回覆哪一則訊息"}`. Unguarded, the message would
still go out as a plain message, silently eating the quote the user picked.

`react`'s `type` is one of LINE's six defaults
`NICE`/`LOVE`/`FUN`/`AMAZING`/`SAD`/`OMG`, a LINE emoji as
`sticon:<productId>:<emojiId>`, or `UNDO` to take yours back.
Anything else answers `{ok:false, error:"不支援的表情"}`. The message must be in
`chat`: one of another chat answers "訊息不在這個聊天室", and one the daemon
neither has in cache nor finds in that chat's archive "訊息不在快取裡". One person holds one
reaction per message. Resending swaps it instead of stacking. A pack the
account does not have is refused with `STICON_PACK_NOT_OWNED`, by the daemon or
by LINE. `STICON_REFUSED` means LINE did not accept the emoji, and
`STICONS_LOAD_FAILED` that the owned packs could not be read. The daemon never
sends a failed reaction again.

`reactions` lists who reacted to one message, one row per person, yourself
included (`mine`). It answers from the reactions the daemon holds in memory, so
a message it has not read since it started, or does not know, answers an empty
list. Only names it does not have yet are looked up on LINE, and none while the
account is restricted. `name` is empty when no name is known. `avatarPath` is
absent until the picture is on disk.

## Search

`search` reads the local message store,
`STATE_DIR/messages/<myMid>/<chatMid>.jsonl`. It does not ask LINE, so it
finds only messages this daemon has stored: what arrived while it ran and
the history pages the panel opened. There is no index. Each request streams
the files again.

Matching is a case-insensitive substring match on the text of plain text
messages (`contentType` `NONE`), so Chinese, Japanese and other text without
spaces works. Stickers, images, files, FLEX `altText` and quoted text do not
match. A message that was later unsent (`_unsent` or `UNSENT`) is never
returned, and an edited or re-fetched message counts once, as its last line.
Torn or invalid lines are skipped.

Letter Sealing (E2EE) text is only searchable when the store holds it
decrypted. Messages that arrived by push are stored after decryption, so
their text is searchable. History pages are stored as they came from LINE, so
an E2EE message seen only through history keeps only its `chunks` and does
not match.

Hidden chats are skipped unless `chat` names one. Chats are read in chat-list
order. Hits come back newest first (by `time`, then id), each as
`{chat, id, time, from, fromName?, snippet, match}`. `snippet` is about 120
UTF-16 units of the text around the hit, with newlines flattened and `…`
where it was cut. `match` is the `[start, end)` of the hit inside `snippet`,
in UTF-16 units. `more` is `true` when older hits exist; ask again with
`before` set to the `time` of the last hit (messages from the same
millisecond can be skipped at that edge).

One scan runs at a time. It yields to the event loop every 2000 lines and
stops after 2 s with `partial: true` and the hits found so far. `scanned` is
the number of chat files read. Refusals: `沒有搜尋文字` (empty `q`),
`搜尋文字太長` (over 100 characters), `不支援的聊天室` (`chat` is not a chat
id) and `before 不對`. Only plain `.jsonl` files directly in the account's
directory are read; symlinks are skipped.

On synthetic data (121 chats, 100,000 messages, 98.5 MB, half of them E2EE
chunks) a search takes about 360–460 ms and never blocks the event loop for
more than about 6 ms. `deno task bench:search` repeats the measurement. The
scan costs about 4–5 ms per MB, so the 2 s budget covers about 400 MB of
store. A larger store needs an index.

## Photos and videos

`chatMedia` lists a chat's `IMAGE` and `VIDEO` messages from the local index and
archive, newest first (by `time`, then id). It does not ask LINE, so it has only
the messages this daemon has stored. Recalled and locally deleted messages are
left out. Each item is `{id, time, fromName?, contentType, mediaState,
previewable?, mediaPath?, mediaCached?, fileName?, fileSize?}`, with the meaning
these fields have in `history`. `fromName` is absent when the name is not known
yet. An expired item stays in the list with `mediaState: "expired"`, unless its
file is on disk.

`nextCursor` is an opaque string, or `null` after the last page. Send it back as
`before`; messages with the same time are neither skipped nor repeated. A page
can hold fewer items than `limit`, or none, and still have a `nextCursor`.
Refusals: `不支援的聊天室` and `before 不對`.

`preview` and `download` accept any listed message, also one that no `history`
page has loaded.
## Stickers

`stickers` lists the packs **this account owns**, in the order the sticker
shop returns, at most 100:

```jsonc
{ "packages": [
  { "id": "1",                      // pack id (decimal)
    "name": "饅頭人&詹姆士",
    "version": 3,                   // STKVER; 0 when the shop omits it
    "stickers": [
      { "id": "4",
        "url": "https://stickershop.line-scdn.net/stickershop/v1/sticker/4/android/sticker.png",
        "animated": false }
    ],
    "iconUrl": "https://stickershop.line-scdn.net/stickershop/v1/product/1/android/tab_on.png" }
] }
```

`iconUrl` is the small picture LINE shows on the pack's tab. The daemon does
not check that the file exists, so fall back to the pack's first sticker.
Every sticker of a pack with sounds also has `soundUrl`, its m4a on the same
CDN. That file is not checked either.

The daemon caches an hour. `{"cmd":"stickers","refresh":true}` refetches
(only one round runs at a time, so two open panels don't double the requests),
unless the list is less than 30 seconds old.
The list comes from the sticker shop's `getOwnedProductSummaries`, but **that
API doesn't return sticker ids**, so each pack's stickers come from the
public `productInfo.meta` (no login needed). A pack whose fetch fails gets an
**empty `stickers` array**. The account does own it. It just couldn't be
read this time, and dropping it from the list would be harder to explain.
`animated` is a **whole-pack** property, not per-sticker: LINE's JSON has no
per-sticker flag and received stickers only carry `STKOPT`. The `url` shares
the CDN path used by received stickers, so one drawing routine serves both.
Logout clears the cache, because a new account means a new set of packs.

Shop trouble splits into two sentences: the request itself failing
(unreachable, a Thrift exception) is
`{ok:false, error:"貼圖清單讀不到：<原因>"}`. The reply **not being a list at
all** (a should-be-list field isn't an array, or a pack is neither object nor
array) is `{ok:false, error:"貼圖清單格式不對"}`, and `sendSticker` uses the
same pair. Two sentences because "can't read" sends people to check their
Wi-Fi while the packets actually came back fine. **A missing field isn't an
error**: Thrift omits empty fields entirely, so an account owning no packs
and the page after a full one both come back as objects without that field.
That is an empty page, not a broken shop. Both used to count as an empty list: the
menu opened blank, got cached an hour, and nobody said a word.

`sendSticker` sends one sticker. `packageId`/`stickerId` are decimal ids.
`version` is optional (defaults to that pack's `version` from the list).
`replyTo` is optional and makes the sticker a reply to that message.
Misshapen ids answer `{ok:false, error:"貼圖編號不對"}`. A pack not in your
list answers `{ok:false, error:"這個貼圖包不在你的貼圖清單裡"}`. LINE takes
any metadata at face value, and without the check the receiver gets an empty
bubble that can't render, unsendably. Whether the sticker is actually **in**
that pack goes **unchecked**: packs with empty `stickers` can't be checked
anyway, and refusing would bill the user for the daemon's failed read.
Stickers **skip E2EE** (their content is metadata, and metadata is never
encrypted). After sending, LINE echoes it back like a `send` and the panel
gets a `message` event. An animated pack (`animated`) sends one extra
`STKOPT: "A"`, a pack with sounds `"S"`, one with both `"AS"`, and other packs
omit the field. linejs's `getStickerURL()` only
returns `sticker_animation.png` when it sees the `A`, and without it even
your own echo is the frozen frame. The panel swaps back to the static URL
when drawing: Qt only renders an APNG's first frame, which still costs
hundreds of KB.

## LINE emoji

`sticons` lists the packs of LINE emoji a reaction can come from:

```jsonc
{ "packages": [
  { "id": "670e0cce840a8236ddd4ee4c",
    "name": "LINE Basic Emoji",
    "version": 3,
    "animated": false,
    "iconUrl": "https://stickershop.line-scdn.net/sticonshop/v1/product/670e0cce840a8236ddd4ee4c/android/tab_on.png",
    "sticons": [
      { "id": "001",
        "url": "https://stickershop.line-scdn.net/sticonshop/v1/sticon/670e0cce840a8236ddd4ee4c/android/001.png",
        "alt": "heart eyes Moon" }    // LINE's English words; can be empty
    ] }
] }
```

LINE's own two packs come first, then up to 100 the account owns, kept for an
hour and until logout. `refresh` refetches a list at least 30 seconds old. When
the shop cannot be read, the reply has the packs it last listed, or only LINE's
two, and says why in `error` (with `code` and `params` like a refusal). The next
request then asks the shop again. A pack
whose `meta.json` cannot be read keeps its last list. Without one `sticons` is
empty, `animated` says nothing, and the next request reads it again. The daemon
does not check that the pictures exist.

`react` does not wait for this list. LINE's two packs need no lookup. For an
owned pack it uses a list older than an hour and renews it in the background,
except while the account is restricted. It asks the shop only when it never
answered in this session, and not within a minute of a failure. A pack whose
own list was never read is read then, and refused with `STICON_PACK_UNREADABLE`
when that fails.

`unsend` only takes back **your own** messages. Other people's answer
`{ok:false, error:"只能收回自己傳的訊息"}`. The sender check runs off the
daemon's own cursor table, or the archive, with no LINE round trip for a
refusal. The message must be in `chat`, with the same two refusals as `react`.
After a successful unsend LINE pushes
`DESTROY_MESSAGE` back and the panel gets an `unsend` event. The daemon
doesn't fake one.

`send`'s `mentions` is optional, `[{ start, end, mid }]` or
`[{ start, end, all: true }]`:

- **`start`/`end` are UTF-16 code-unit offsets into `text`, half-open
  `[start, end)`.** A CJK char counts 1, an astral emoji (surrogate pair)
  counts 2. These are the units JavaScript's `String` `length` and `substring` use.
  Both sides are JS, so nobody converts. These are LINE's own units: linejs
  `parseInt`s `MENTIONEES`'s `S`/`E` and hands them to
  `String.prototype.substring`.
- `mid` is `u` + 32 lowercase hex chars. `all: true` is @All, no mid.
- The daemon validates: non-integer, out of `text`'s range, inverted, a
  misshapen mid, or overlapping a previous span gets **that entry dropped**.
  The rest still send. A broken mention only costs its own marker, not the
  whole message.
- The daemon assembles it into LINE's `contentMetadata.MENTION`. That
  metadata is **not encrypted** (E2EE only covers the body), so the offsets
  describe the string the receiver sees after decryption.

## Message shape

Messages returned by `history` (absent fields are omitted, never `null`):

| Field | Type | Present when |
|---|---|---|
| `id` | string | always |
| `chat` | string | always, the request's `chat` |
| `from` | string | always, sender mid (empty when the source omits it) |
| `fromName` | string | always, falls back to mid when unresolvable |
| `text` | string | always; undecryptable E2EE is "" |
| `time` | number | always, ms |
| `contentType` | string | always; `NONE`/`IMAGE`/`VIDEO`/`STICKER`/`FLEX`… |
| `chatEvent` | object | a decoded `CHATEVENT`; see [Group events](#group-events). `text` holds a Chinese fallback line |
| `postEvent` | object | optional decoded `POSTNOTIFICATION`: `{kind: "album", album: string, count: number, albumId?: string}` (count 0 when LINE gave none: the album was updated) or `{kind: "note", text: string}` (`text` may be empty). Decoded from `contentMetadata` `serviceType` AB / GB / NT. `text` holds a Chinese fallback line. Optional `url`: a `https://line.me/R/…` link that opens the post in the LINE app (`line://` links are rewritten to that form; anything else is dropped). A note post whose first picture lives in `privnote/post` or `scrap/s` is `previewable`; its `preview` is the 480-wide rendition from OBS. Album notifications with a valid `albumId` and `album/a` preview item are also `previewable` via MoaService. |
| `decryptFailed` | boolean | always; `true` when E2EE couldn't be decrypted |
| `hasMedia` | boolean | always; unsent messages are always `false` |
| `unsent` | boolean | always; `true` on messages the other side unsent, `text` is "已收回訊息" |
| `mediaState` | string | always; `ok`/`unsent`/`expired`, saying why an attachment won't open |
| `expiresAt` | number | a `FILE` whose metadata has `FILE_EXPIRE_TIMESTAMP`; ms |
| `previewable` | boolean | the attachment can be thumbnailed cheaply; currently `IMAGE` and `VIDEO` with a separate thumbnail. Thumbnails don't ride history: the panel sends `preview` for previewable rows to get a local path |
| `altText` | string | `FLEX` and the layout parsed; also `RICH`, empty when LINE sent no words |
| `flexImages` | string[] | `FLEX` and the layout parsed; absolute `https://` images only |
| `flexText` | string | `FLEX` whose card has words; one block per line |
| `flexLinks` | object[] | `FLEX` whose card opens pages; `{ label, url }`, `https://` only, at most 20 different pages. Buttons for one page are listed once per label, at most 40 such extra labels; a button past a limit keeps its label in `flexText` |
| `richImage` | object | `RICH` with a readable `https://` picture; `{ image, width, height, areas }`. An area is `{ label, url, x, y, width, height }` in the units of `width` × `height`, `https://` pages only, at most 50. Clients load `image` directly; the daemon does not cache it |
| `stickerUrl` | string | `STICKER` and metadata has `STKID` |
| `stickerSoundUrl` | string | `STICKER` with a decimal `STKID` whose `STKOPT` contains `S`; the m4a on `stickershop.line-scdn.net`. The daemon does not check that it exists. Absent once recalled |
| `stickerPackageId` | string | `STICKER` whose metadata has a decimal `STKPKGID`; the pack's page is `https://store.line.me/stickershop/product/<id>/en` |
| `photoGroup` | object | `IMAGE`/`VIDEO` that LINE marks as sent in one go; `{ id, index, total }`, `index` from 1. Messages with the same `id` belong together. Not every sender marks them |
| `fileName` | string | metadata has `FILE_NAME` |
| `fileSize` | number | metadata has `FILE_SIZE` |
| `audioMs` | number | `AUDIO` whose metadata has a positive `AUDLEN` or `DURATION`; ms |
| `location` | object | `LOCATION` with a valid position, E2EE included; `{ title, address, latitude, longitude }`, empty strings when absent |
| `mentions` | object[] | message metadata has `MENTION`; `{ start, end, name, mid? , all? }`, same offset units, `all`'s `name` is "全部" |
| `sticons` | object[] | a readable `NONE` message whose metadata has LINE emoji in `REPLACE`; `{ start, end, url }`, same offset units, sorted and non-overlapping. `text` keeps each emoji's stand-in such as `(brown)`, so a client can ignore this field; `url` is the static PNG on `stickershop.line-scdn.net` |
| `replyTo` | object | this message is a reply (`messageRelationType` is `REPLY`); `{ id, fromName?, text?, contentType?, stickerUrl? }` |
| `reactions` | object[] | the message has reactions; `[{ type, url?, count, mine }]`. The six names come in LINE's enum order, then LINE emoji (`sticon:<productId>:<emojiId>`) by count, the earliest first when equal. `url` is the picture of a LINE emoji |
| `readBy` | object | **own messages only**; `{ count, all }` |
| `fromAvatar` | string | the sender has an avatar already cached; local file path |
| `requestId` | string | the message answers a send from this daemon that carried a non-empty `requestId` (see the send contract above) |

### Group events

`chatEvent` says what happened in a group. LINE sends no text for these, only
`LOC_KEY` and `LOC_ARGS`; anything the daemon does not recognize has no
`chatEvent`, and a client shows it as unsupported.

| `kind` | Other fields | `LOC_KEY` |
|---|---|---|
| `announcement` | `actor` | `C_MA` |
| `join` | `actor` | `C_MJ`, `A_MJ`, `A_MC` |
| `leave` | `actor` | `C_ML`, `A_ML` |
| `invite` | `actor`, `members`, `count` | `C_MI`, `C_GI`, `A_MI` |
| `cancelInvite` | `actor`, `members`, `count` | `C_IC` |
| `remove` | `actor`, `members`, `count` | `C_MR`, `A_MR` |
| `rename` | `actor`, `name` | `C_PN` |

Names are display names, and empty when they are unavailable. A mid never
appears in them. `count` is how many people the event happened to; `members`
names at most the first five.

`replyTo`'s other fields are **best effort**: LINE doesn't send the quoted
message along, and fetching per message means a round trip per bubble, so the
daemon only looks inside the messages it rendered this session (last 500,
`text` truncated at 200 chars). An unresolved one carries only `id` and the
panel must still render. The panel then shows "message" as the quote text.
`contentType` is the quoted message's own, so a client can name a photo or a
sticker, whose `text` is empty; `stickerUrl` is there when it was a sticker.
Neither is sent for a recalled message. On `unsend` and `deleteMessage`, a
client drops everything but `id` from the quotes of that message.

`reactions`' `mine` is "did I pick this one". One person counts once per
message, so `count` sums to how many reacted.

`readBy`'s `count` is "people other than me who read up to this message" and
`all` is "everyone the daemon knows about has read it". Only a 1:1 uses
`all`: there it means the other person read it (drawn "Read"). A group or
room always draws "Read N", even once everyone has read, as LINE does. The
denominator is members with a range in `getMessageReadRange`
(minus self). When nothing is known **the whole field is absent**, not
`count: 0`. "Unknown" must never draw as "nobody read". Fetched once on
opening a chat, then kept by `read` events.

