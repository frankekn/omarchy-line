---
name: omarchy-line
description: Read and send LINE messages across one or more omarchy-line (enil) daemon profiles via the `enil-ctl` CLI or the `enil-mcp` stdio MCP server.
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

Common commands (all output JSON):

```bash
# List available profiles (name, mid, displayName, loginStatus, unread, paths)
enil-ctl profiles

# List chats locally (filter to save context tokens)
enil-ctl --profile stella chats --unread
enil-ctl --profile stella chats --query "keyword" --limit 20

# Read recent history without marking read
enil-ctl --profile stella history <chatMid> --limit 30

# Send text, reply, or file
enil-ctl --profile stella send <chatMid> "Hello"
enil-ctl --profile stella reply <chatMid> <messageId> "Got it"
enil-ctl --profile stella send-file <chatMid> /abs/path/to/image.jpg

# Download & decrypt an attachment to local cache
enil-ctl --profile stella download <chatMid> <messageId>
```

## Guardrails (Environment Variables)

- `ENIL_PROFILE=<name>`: default profile when `--profile` is omitted.
- `ENIL_LOCK_PROFILE=<name>`: hard-lock to one profile; refuses overrides to any other profile.
- `ENIL_READONLY=1`: block all mutating actions (`send`, `reply`, `send-file`, `login`, profile edits).

## MCP Server (`daemon/enil-mcp.ts`)

For agents without shell access or requiring strict profile isolation:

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
        "ENIL_READONLY": "0"
      }
    }
  }
}
```
