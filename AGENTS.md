# AGENTS.md — omarchy-line

Project-scope rules and architectural invariants for agents working in this repository.

## Project Direction

- **`enil` (`daemon/`) is the core product**: a headless, local-first LINE sync and storage hub.
- **Equal first-class clients**: the Omarchy QML panel, the Web UI, the mobile PWA, and AI Agents (`daemon/enil-ctl.ts`, `daemon/enil-mcp.ts`) are clients of the same daemon state and event bus.
- **Prioritize shared backend primitives** (local data completeness, SQLite/FTS5 indexing, incremental sync, media persistence, and safe Agent interfaces) over GUI-only features.
- **Active multi-phase plan**: see [docs/roadmap.md](docs/roadmap.md) ([繁體中文](docs/roadmap.zh-TW.md)). Update phase status there when a phase completes.

## Safety Rules (Non-Negotiable)

Aligned with [CONTRIBUTING.md](CONTRIBUTING.md) and [SAFETY.md](SAFETY.md):

- **Secondary device only**: never research, implement, or invoke LINE's account-transfer flow.
- **Never forge identity**: do not spoof device identity, push registration, or integrity signals.
- **Stop when LINE says stop**: on `ABUSE_BLOCK`, `BANNED`, or `EXCESSIVE_ACCESS`, stop all automatic LINE traffic immediately (`haltForRestriction`) and never retry around it. Any background worker/queue must check `restriction` and halt on restricted errors.
- **Keep secrets and user data out of the repo and logs**: never commit or log `storage.json`, tokens, mids, message text, display names, QR codes, or PINs.
- **Keep `SAFETY.md` and `SAFETY.zh-TW.md` accurate** in the same change whenever account, network, disk storage, or permission behavior changes.

## Codebase Invariants

- **Strict TypeScript without `any`**: enforced by `deno task check`, `deno task no-any`, and `deno task lint`.
- **Env & Deno permissions parity**: every `ENIL_*` environment variable read in `daemon/modules/env.ts`, `daemon/daemon.ts`, `daemon/profiles.ts`, or `daemon/web/server.ts` must stay in sync with `daemon/enil-flags.sh` (`--allow-env`) and `daemon/profiles.ts` (`allowEnv` + env forwarding). `daemon/permissions_test.ts` enforces this strictly.
- **Slice-test markers**: keep remaining `// enil:<name>-begin` / `// enil:<name>-end` blocks self-contained unless updating their corresponding slice tests; do not alter `envInt` in `daemon/modules/config.ts` to accept `0` (pinned by `daemon/envint_test.ts`).
- **Import boundaries**: import direction is described as `importer → dependency`.
  `daemon.ts` is the composition root and may assemble modules, Web adapters,
  proxy, profiles, and root leaves. `daemon/modules/` may import other modules,
  root leaves, and vendored LINE code, but never `daemon/web/`, `daemon.ts`, or
  `proxy.ts`. `daemon/web/` may import its own adapter files and the
  dependency-free `daemon/bridge-contract.ts`, but not daemon modules or LINE
  vendor code. Agent clients reach the daemon through its socket and do not
  import daemon modules. Value-level import cycles are forbidden; the
  type-only cycle among `modules/types.ts`, `protocol.ts`, and `text.ts` is
  intentional for slice tests.
- **Web UI design**: changes to `daemon/web/public/` follow [DESIGN.md](DESIGN.md) (palette, type, 4px spacing, radius, icons, hover-reveal) and are checked with real browser screenshots.
- **Bilingual docs**: every `.md` doc update requires updating its `.zh-TW.md` twin (see [CONTRIBUTING.md](CONTRIBUTING.md)).
- **No symlinks inside the plugin directory**: required by `omarchy plugin validate .` (`nodeModulesDir` stays `"none"` in `daemon/deno.json`).

## Required Verification Gates

Run all relevant checks before reporting completion (see [docs/development.md](docs/development.md)):

- **Daemon**: `(cd daemon && deno task check && deno task no-any && deno task lint && deno task fmt && deno task test)`
- **Panel & stub**: `node tests/qml/run.js`, `python3 daemon/stub_test.py`, `python3 tests/qml/supervisor_test.py`, `tests/qml/keytest/run.sh`
- **Plugin lint (when available)**: `omarchy plugin validate .`
