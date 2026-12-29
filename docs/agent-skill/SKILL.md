---
name: omarchy-line
description: Read, search, watch events, collaborate via drafts, and send LINE messages across one or more omarchy-line (enil) daemon profiles via the `enil-ctl` CLI or the `enil-mcp` stdio MCP server.
---

# omarchy-line Agent Interface

Each LINE account runs as an isolated `enil` daemon profile:

- `default`: `~/.local/state/enil/`
- Named profile `<name>` (e.g. `stella`, `work`): `~/.local/state/enil/profiles/<name>/`

Reading chats uses local `state.json` (zero network cost). Reading history always sends `markRead: false` so agents never steal read receipts from desktop or mobile LINE.

## CLI (`daemon/enil-ctl.sh`)

Optional symlink for shorter commands:

```bash
ln -sf /path/to/omarchy-line/daemon/enil-ctl.sh ~/.local/bin/enil-ctl
```

Common commands (output JSON or NDJSON for `watch`):

```bash
# List available profiles (name, mid, displayName, loginStatus, unread, paths)
enil-ctl profiles

# List chats locally (filter to save context tokens)
enil-ctl --profile stella chats --unread
enil-ctl --profile stella chats --query "keyword" --limit 20

# Each chat row is passed through from state.json. `official: true` marks a 1:1 chat
# with an official account (shop, bank, bot); the field is absent otherwise, never false.
# `category` is the chat's local category name when set.

# Read recent history without marking read
enil-ctl --profile stella history <chatMid> --limit 30

# Search archived messages locally via SQLite/FTS5 (zero network cost, markRead=false)
enil-ctl --profile stella search "invoice" --type FILE --limit 20
enil-ctl --profile stella search --chat <chatMid> --media --since 1700000000000

# Catch up durable daemon events by seq, or stream real-time NDJSON events
enil-ctl --profile stella events --since 120 --kinds message,draft
enil-ctl --profile stella watch --since 120 --mention-only --webhook http://127.0.0.1:8787/hook

# Human-agent shared drafts & suggested-draft queue
enil-ctl --profile stella drafts list --chat <chatMid>
enil-ctl --profile stella drafts suggest <chatMid> "Here is a proposed reply" --note "awaiting confirmation"
enil-ctl --profile stella drafts approve <chatMid> <draftId>

# Opt-in inspection of locally archived recalled messages
enil-ctl --profile stella recalled --chat <chatMid> --limit 20

# Send text, reply, or file
enil-ctl --profile stella send <chatMid> "Hello"
enil-ctl --profile stella reply <chatMid> <messageId> "Got it"
enil-ctl --profile stella send-file <chatMid> /abs/path/to/image.jpg

# Download & decrypt an attachment to local cache
enil-ctl --profile stella download <chatMid> <messageId>

# List chat albums, list items in an album, or cache an album photo/video
enil-ctl --profile stella albums <chatMid> [--refresh] [--cursor <c>]
enil-ctl --profile stella album-photos <chatMid> <albumId> [--cursor <c>] [--limit 50]
enil-ctl --profile stella album-photo <chatMid> <albumId> <oid> [--video]

# Delete locally (daemon storage/index/cache only; never unsends or deletes on LINE)
enil-ctl --profile stella delete-message <chatMid> <messageId>
enil-ctl --profile stella delete-chat <chatMid>
# DELETE_MEDIA_LEFT / DELETE_FILES_LEFT: deleted, but some local files remain. Do not retry.

# Local chat categories (daemon preference, not synced with LINE)
enil-ctl --profile stella categories
enil-ctl --profile stella set-category <chatMid> "Work"   # creates the category if missing
enil-ctl --profile stella set-category <chatMid>          # no name: clear the chat's category

# Whether LINE notifies the phone while enil is connected (account-wide; change it only when the user asks)
enil-ctl --profile stella phone-notifications             # silencedWhileConnected: true = phone silenced
enil-ctl --profile stella phone-notifications on|off
```

## Guardrails (Environment Variables)

- `ENIL_PROFILE=<name>`: default profile when `--profile` is omitted.
- `ENIL_LOCK_PROFILE=<name>`: hard-lock to one profile; refuses overrides to any other profile.
- `ENIL_READONLY=1`: block all mutating actions (`send`, `reply`, `send-file`, `delete-message`, `delete-chat`, `set-category`, `phone-notifications on/off`, `drafts set/suggest/approve`, `login`, profile edits).
- `ENIL_AGENT_DRAFT_ONLY=1`: refuse direct `send` / `reply` / `send-file` / `delete-message` / `delete-chat` / `set-category` / `phone-notifications on/off` / `drafts approve` while still allowing `suggest_draft` / `drafts suggest`.
- `ENIL_ALLOW_CHATS=<mid1,mid2>`: restrict writes and draft actions to listed chat mids (fail-closed on unlisted chats); `phone-notifications on/off` is refused because it is account-wide; `categories` output only lists allowed chat mids.
- `ENIL_AGENT_RATE_LIMIT=<N>`: maximum outbound sends per 60-second rolling window (`0` disables client-side throttling). MCP reactions and unsends count too.

Daemon-wide read-receipt policy (configured on `enil` itself):
- `ENIL_READ_RECEIPT_MODE=default|manual|off`: controls whether automatic `history(markRead)` / `markRead` calls send read receipts to LINE (`manual` requires explicit `force: true`; `off` suppresses all read receipts).

## MCP Server (`daemon/enil-mcp.ts`)

Read tools: `list_profiles`, `list_chats`, `read_history`, `search_messages`, `get_events`, `list_drafts`, `get_recalled`, `download_media`, `list_albums`, `list_album_photos`, `download_album_photo`, `list_stickers`, `list_emoji`, `list_media`, `list_members`, `list_reactions`, `list_categories` (with `ENIL_ALLOW_CHATS` set, member chat ids are filtered to allowed chats).
Write/collaboration tools (gated by `ENIL_READONLY`, `ENIL_AGENT_DRAFT_ONLY` and `ENIL_ALLOW_CHATS`): `suggest_draft`, `send_message`, `send_file`, `send_sticker`, `forward_media`, `react`, `unsend_message`, `mark_read`, `delete_message`, `delete_chat`, `set_chat_category`, `rename_category`, `delete_category`, `move_category`, `update_chat` (pin, mute, hide), `set_draft`, `approve_draft`, `dismiss_draft`, `sync`, `log_in`, `log_out`, `add_profile`, `remove_profile`. `ENIL_ALLOW_CHATS` refuses the account-wide ones: `rename_category`, `delete_category`, `move_category`, `sync`, `log_in`, `log_out`, `add_profile` and `remove_profile`. `ENIL_LOCK_PROFILE` refuses the last two.

`unsend_message` takes the message back for everyone in the LINE chat; `delete_message` removes it only from the daemon. Use `mark_read` only when the user asks: the other people in the chat can see it. It counts as `force: true`, so only `ENIL_READ_RECEIPT_MODE=off` stops it; the answer then has `suppressed: true`.

```json
{
  "mcpServers": {
    "line-stella": {
      "command": "deno",
      "args": [
        "run",
        "--quiet",
        "--no-prompt",
        "--allow-read",
        "--allow-write",
        "--allow-net",
        "--allow-env",
        "/path/to/omarchy-line/daemon/enil-mcp.ts"
      ],
      "env": {
        "ENIL_LOCK_PROFILE": "stella",
        "ENIL_AGENT_DRAFT_ONLY": "1"
      }
    }
  }
}
```

An agent on another machine can use `https://<host>/mcp` (Streamable HTTP) on the daemon's web address instead. It has the same tools, and the `ENIL_*` limits above do not apply. File tools carry content instead of host paths there: `send_file` takes `name` with `text` or `data` (base64), and `download_media` and `download_album_photo` return the picture or file itself (`thumbnail: true` for the preview). See [docs/web.md](../web.md#let-an-ai-agent-in).
