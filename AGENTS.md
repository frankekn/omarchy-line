# AGENTS.md — omarchy-line

Project-scope rules and architectural invariants for agents working in this repository.

## Project Direction

- **`enil` (`daemon/`) is the core product**: a headless, local-first LINE sync and storage hub.
- **Equal first-class clients**: the Omarchy QML panel, the Web UI, the mobile PWA, and AI Agents (`daemon/enil-ctl.ts`, `daemon/enil-mcp.ts`) are clients of the same daemon state and event bus.
- **Prioritize shared backend primitives** (local data completeness, SQLite/FTS5 indexing, incremental sync, media persistence, and safe Agent interfaces) over GUI-only features.
- Track the product roadmap and Architecture Reset separately in [docs/roadmap.md](docs/roadmap.md) and [繁體中文](docs/roadmap.zh-TW.md). Update both when a phase completes.

## Safety Rules (Non-Negotiable)

Aligned with [CONTRIBUTING.md](CONTRIBUTING.md) and [SAFETY.md](SAFETY.md):

- **Secondary device only**: never research, implement, or invoke LINE's account-transfer flow.
- **Never forge identity**: do not spoof device identity, push registration, or integrity signals.
- **Stop when LINE says stop**: on `ABUSE_BLOCK`, `BANNED`, or `EXCESSIVE_ACCESS`, stop all automatic LINE traffic immediately (`haltForRestriction`) and never retry around it. Any background worker/queue must check `restriction` and halt on restricted errors.
- **Keep secrets and user data out of the repo and logs**: never commit or log `storage.json`, tokens, mids, message text, display names, QR codes, or PINs.
- **Keep `SAFETY.md` and `SAFETY.zh-TW.md` accurate** in the same change whenever account, network, disk storage, or permission behavior changes.

## Where changes belong

Paths below are relative to `daemon/`. Browser modules live in `web/public/js/`.

| Responsibility | Owner |
|---|---|
| Client identity, generation, automatic work cancellation | `modules/session.ts` |
| Login, logout, manual sync and restriction handling | `modules/login.ts`, `modules/restriction.ts` |
| Push repair and chat refresh | `modules/watchdog.ts`, `modules/refresh.ts` |
| JSONL archive, SQLite pages and search, pending writes and repair | `modules/store.ts`, `modules/index.ts`, `modules/index-lifecycle.ts` |
| Event persistence and logout recovery | `modules/eventlog.ts`, `modules/eventlog-clear.ts` |
| Web command admission, state delivery and replay | `web/bridge.ts`, `web/state-feed.ts`, `web/event-replay.ts` |
| Browser transport and reconciliation | `connection.js`, `sync-engine.js` |
| Shared draft writes and preview requests | `draft-sync.js`, `preview-loader.js` |

## Session and storage safety

- Capture the client and generation before starting asynchronous work. Check ownership before publishing a result. Background work must also honor cancellation across a restriction and a manual lift on the same client. Use `automaticWorkSignal` for cancellable work and `listenForPush` for the LINE reader.
- Cancel only the departing subscriber of a shared download. Never automatically resend a message with an uncertain outcome.
- JSONL is the recovery archive. Advance index stamps only after the matching transaction commits. Preserve recalls and local deletes through write failure, re-fetch and rebuild. A failed append must not suppress a later identical fetch.
- Treat incomplete replay as a reason to reconcile. Clear prior events before committing a new account's credentials. See [architecture](docs/architecture.md) and [protocol](docs/protocol.md).

## Web client

- Share one Sync Engine per page. Keep socket operations in `connection.js`. During quiet recovery `model.connected` can remain true. Use `isTransportReady()` before immediate dispatch and keep the command admission check.
- Keep UI actions in controllers. Guard late responses by account and request identity. Preserve local edits, IME composition and scroll position across refreshes.
- Register exported `create*` factories in `app.js`. Use `make*` for private helpers such as `makeHistoryStore`. Expose named bindings from controller return objects and defer `ctx` lookups until their providers are registered. Keep `index.html` module preloads aligned with the runtime graph.

## Codebase Invariants

- **Strict TypeScript without `any`**: enforced by `deno task check`, `deno task no-any`, and `deno task lint`.
- Keep runtime `ENIL_*` reads, including `modules/config.ts`, aligned with `daemon/enil-flags.sh` and the applicable child profile permissions and forwarding in `daemon/profiles.ts`. Check `daemon/permissions_test.ts`.
- **Slice-test markers**: keep remaining `// enil:<name>-begin` / `// enil:<name>-end` blocks self-contained unless updating their corresponding slice tests; do not alter `envInt` in `daemon/modules/config.ts` to accept `0` (pinned by `daemon/envint_test.ts`).
- **Import boundaries**: import direction is described as `importer → dependency`.
  `daemon.ts` is the composition root and may assemble modules, Web adapters,
  proxy, profiles, and root leaves. `daemon/modules/` may import other modules,
  root leaves, and vendored LINE code, but never `daemon/web/`, `daemon.ts`, or
  `proxy.ts`. Web production code may depend on its own adapter files and the
  dependency-free `daemon/bridge-contract.ts` and `daemon/wire-errors.ts`.
  Keep daemon modules and LINE vendor code out of Web and Agent clients.
  Agent clients connect over the socket. Use static runtime imports and avoid
  value-level cycles. The type-only cycle among `modules/types.ts`,
  `protocol.ts`, and `text.ts` is intentional for slice tests.
- **Web UI design**: changes to `daemon/web/public/` follow [DESIGN.md](DESIGN.md) (palette, type, 4px spacing, radius, icons, hover-reveal) and are checked with real browser screenshots.
- Update both languages of paired root and `docs/` Markdown files, including additions, moves and deletions. See [CONTRIBUTING.md](CONTRIBUTING.md) for the standalone files.
- **No symlinks inside the plugin directory**: required by `omarchy plugin validate .` (`nodeModulesDir` stays `"none"` in `daemon/deno.json`).

## Refactoring and tests

- Reproduce the behavior first. Preserve public APIs and protocol compatibility unless the task changes them. Prefer directly testable modules, one owner for each mutable value, and behavioral assertions. If a test depends on source layout, verify the behavior before updating the fixture. Keep safety checks intact.
- Use synthetic data. Tests writing daemon state must isolate it before importing runtime modules. Import `statehome_helper.ts` first or use an isolated child process. Never run the daemon suite with `deno test --parallel` because workers share `XDG_STATE_HOME`.
- Match tests to the risk using the [development guide](docs/development.md). Exercise logout, account replacement and restriction lift for background work. Exercise locks, failed writes, restart and replay for storage. For Web changes cover both browsers, including delayed replies and reconnects. For QML changes include offscreen keyboard and supervisor tests.

## Required Verification Gates

Run all relevant checks before reporting completion (see [docs/development.md](docs/development.md)):

- **Daemon**: `(cd daemon && deno task check && deno task no-any && deno task lint && deno task lint:architecture && deno task lint:docs && deno task fmt && deno task test)`
- **Panel & stub**: `node tests/qml/run.js`, `python3 daemon/stub_test.py`, `python3 tests/qml/supervisor_test.py`, `tests/qml/keytest/run.sh`
- **Plugin lint (when available)**: `omarchy plugin validate .`
