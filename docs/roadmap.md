# Roadmap

[繁體中文](roadmap.zh-TW.md)

## Architecture Positioning

`enil` (`daemon/`) is the single local-first LINE session, sync, and storage hub.
The Omarchy Quickshell panel, the Web UI, the mobile PWA, and AI Agents
(`daemon/enil-ctl.ts`, `daemon/enil-mcp.ts`) are equal first-class clients
connecting to that hub.

Because LINE rotates refresh tokens on every login and limits personal accounts
to a single secondary-device session per installation, keeping all protocol,
decryption, media persistence, and indexing inside `enil` gives every human UI
and Agent fast local reads without duplicating sessions or stealing read
receipts.

## Design Principles

- **Local-first speed**: Chats, search, media, and incremental state deltas must
  answer from local disk/index whenever possible.
- **Account safety first**: Never use account transfer, never forge device
  identity, bound background concurrency, and halt all automatic LINE traffic
  immediately on `ABUSE_BLOCK`, `BANNED`, or `EXCESSIVE_ACCESS`.
- **Shared primitives over GUI-only features**: Put retention, indexing,
  synchronization, and collaboration primitives in `enil` so QML, Web, PWA,
  and Agents benefit together.
- **Agent-safe by default**: Read operations stay side-effect free
  (`markRead: false`), and mutating capabilities require explicit guardrails.

---

## Architecture Reset

This engineering track has its own numbering. Status describes the code in
this tree. Deployment is tracked separately.

| Phase | Scope | Status |
|---|---|---|
| 0 | Adaptive Web reconnect probes and recovery measurements | Implemented |
| 1 | Web Sync Engine and reconciliation policy | Implemented |
| 2 | Session ownership and background cancellation | Implemented |
| 3 | JSONL, SQLite, cache and event replay consistency | Implemented |
| 4 | Web controllers, state feed and bridge replay | Implemented |
| 4.5 | Architecture checks, test isolation and paired documentation | Implemented |
| 5 | Extract login, message, sticker, lightbox and shared components from `Panel.qml` while preserving keyboard and window behavior | Implemented |

## Architecture Reset 2.0

This work keeps the existing per-account processes, JSONL archive, SQLite
indexes and client protocols. Deployment is tracked separately.

| Phase | Scope | Status |
|---|---|---|
| 0 | Account replacement during deletion and race regressions | Implemented |
| 1 | Captured session ownership for command publication | Implemented |
| 2 | Outgoing message confirmation and refusal handling | Implemented |
| 3 | Durable event publication and replay gaps | Implemented |
| 4 | Web history cache version ownership | Implemented |
| 5 | Systematic race and fault testing | Implemented |

[Interrupted deletion](https://github.com/frankekn/omarchy-line/pull/211) needs
account-scoped cleanup. Search and recalled queries now respect persisted
markers. Physical removal still needs to distinguish pre-deletion data from
new arrivals before it can resume safely.

## Phases

The following phases track product capabilities.

### Phase 1: Media & File Permanent Local Persistence — Completed

Eliminate LINE's 7-day server expiry as a failure mode for messages already seen
by the daemon, and serve archived attachments immediately across all clients.

- **Local-first hydration & expiry bypass**: Check local `media/` files before
  treating `FILE_EXPIRE_TIMESTAMP` as expired in message hydration, `download`,
  and `preview` commands (recalls still remain `unsent`).
- **Background archival** automatically saves incoming `IMAGE` originals,
  `FILE`, `AUDIO`, and `VIDEO` with bounded concurrency. By default, only videos
  with a known positive size up to 50 MiB qualify. Set
  `ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB=0` or `ENIL_MEDIA_AUTO_DOWNLOAD=all`
  to remove the size limit. The queue stops immediately on LINE restrictions.
- **Configurable permanent retention**: Replace hardcoded 14-day / 500 MB chat
  media eviction with `ENIL_MEDIA_MAX_AGE_DAYS` (default `0`, permanent) and
  `ENIL_MEDIA_MAX_MB` (default `0`, unlimited), while preserving caps on
  `media/public-images/` and `media/avatars/`.

### Phase 2: SQLite + FTS5 Indexing & Fast Query Layer — Completed

Keep JSONL (`messages/<myMid>/<chatMid>.jsonl`) as the append-only durable
archive, and add a rebuildable WAL-mode SQLite + FTS5 index (using Deno's
built-in `node:sqlite`) as the fast query engine.

- Index chats, decrypted message plaintext, senders, timestamps, content types,
  media local paths/states, reactions, and preserved pre-recall contents.
- Persist decrypted Letter Sealing plaintext on history fetches so encrypted
  chats are immediately searchable.
- Expose fast filtered queries (`chat`, `from`, `contentType`, `since`, `until`,
  `unread`, full-text query) for Web, PWA, QML, and Agents with minimal context
  overhead.

### Phase 3: Durable Event Log & Unified Multi-Client Sync — Completed

Replace full `state.json` rewrites + 200-entry `events.json` ring + per-tab
unix sockets with a persistent monotonic `seq` cursor and unified in-process
event bus.

- Persist monotonic `seq` events in SQLite so daemon restarts and bursts beyond
  200 events no longer force full state reloads.
- Sync all clients (QML, Web, mobile PWA, long-lived Agents) via `sinceSeq`
  incremental catch-up frames covering messages, reads, reactions, unsends,
  edits, media readiness, chat preferences, and drafts.
- Route the embedded Web bridge directly through the in-process daemon bus.

### Phase 4: First-Class Agent Client & Human-Agent Collaboration — Completed

Promote Agents from one-shot request/response tools to reactive, safe
collaborators sharing the same state hub as human clients.

- **Reactive Agent interface**: Add `events`, `watch` NDJSON streaming (with
  `--mention-only` and loopback `--webhook` triggers), `get_events`, and
  `get_recalled` to `enil-ctl` and `enil-mcp`.
- **Shared human-agent drafts**: Unify daemon-owned drafts and an Agent
  suggested-draft queue (`drafts.json`, mode `0600`) with `draftsList`,
  `draftSet`, `draftClear`, `draftSuggest`, `draftDismiss`, and `draftApprove`
  commands plus `list_drafts` / `suggest_draft` MCP tools.
- **Fine-grained Agent guardrails**: Add `ENIL_ALLOW_CHATS`,
  `ENIL_AGENT_DRAFT_ONLY=1`, and `ENIL_AGENT_RATE_LIMIT` alongside
  `ENIL_LOCK_PROFILE` and `ENIL_READONLY=1`.
- **Daemon-level controls**: Expose configurable read-receipt timing
  (`ENIL_READ_RECEIPT_MODE=default|manual|off`) and opt-in archive inspection
  of recalled messages (`recalled` / `get_recalled`) consistently across
  clients.
