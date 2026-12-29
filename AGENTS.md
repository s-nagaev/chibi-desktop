# AGENTS.md

## What this is

`chibi-desktop` is a Tauri 2 desktop client for [Chibi](https://github.com/s-nagaev/chibi)
— an AI assistant. It is a pure client: the Rust shell spawns the Python
backend as `chibi stdio --tui` and talks IDE protocol v1 (JSONL over stdio);
the workspace root travels inside each request frame
(`ClientMessage::Request.workspace_root`), never on the backend command
line. The webview frontend is Svelte 5 (runes) + TypeScript + Vite; it talks
to the shell only through Tauri commands (`invoke`) and `backend://…`
events. Stack: Tauri 2 + tokio (Rust workspace), Svelte 5 + Vite + Vitest,
MIT.

## Commands

```bash
# Rust (from the workspace root)
cargo test                                     # unit + fixture + integration tests, all 3 members
cargo fmt --check                              # formatting gate (rustfmt defaults, edition 2024)
cargo clippy --workspace                       # lint gate: clippy defaults, must be warning-free

# Frontend (from the workspace root or app/)
pnpm install                                   # pnpm workspace (app/ is the only package)
pnpm -C app check                              # svelte-check with strict tsconfig — must be clean
pnpm -C app test                               # vitest run — must be green
pnpm -C app build                              # Svelte/Vite bundle to app/dist

# Desktop
pnpm tauri dev                                 # dev loop: Vite on :1420 + Tauri window
pnpm tauri build                               # packaged app (bundle targets per tauri.conf.json)
```

- CI runs these gates in GitHub Actions on every pull request and every
  push to `main`; `.github/workflows/ci.yml` has three jobs: `frontend`
  (vitest, `svelte-check`, `tsc --noEmit -p tsconfig.ci.json`), `linters`
  (`cargo fmt --all --check`, `cargo clippy --workspace --all-targets
  -- -D warnings`) and `tests` (`cargo test --workspace`). All of them
  must be green before any commit, locally as well. `Cargo.lock` is
  committed and kept in sync with `Cargo.toml` changes via a normal
  build/update commit.
- Dev loop is `pnpm tauri dev` (it runs `pnpm -C app dev` and opens the
  window against Vite on :1420). A packaged app serves the prebuilt bundle
  from `app/dist` (`frontendDist` in `src-tauri/tauri.conf.json`): after
  frontend changes, either use `tauri dev` or rebuild the bundle — a stale
  `app/dist` does not pick up source edits.
- Frontend-only testing in a plain browser: `pnpm -C app dev` without Tauri
  falls back to the in-memory `MockTransport` (`app/src/transport/index.ts`
  detects Tauri via `__TAURI_INTERNALS__`) — every screen runs with no
  backend installed.
- Live run with a real backend: `pnpm tauri dev` (or the packaged app).
  Launch flags parsed by the shell (`src-tauri/src/lib.rs`): `--mock`
  (in-memory `MockBackend`, no backend process), `--workspace <dir>`
  (workspace root sent inside request frames), `--stall-timeout <seconds>`
  (stall-advisory threshold, default 30 s).
- Integration tests spawn `tests/fake_backend.py` (repo root, stdlib-only
  Python 3) and need `python3` on `PATH`. The crates point the
  `CHIBI_FAKE_BACKEND` seam at the script via an absolute path resolved
  from `CARGO_MANIFEST_DIR`, so `cargo test` works from the workspace root.

## Architecture

Three Cargo workspace members plus the frontend:

- `crates/chibi-protocol` — the serde types of IDE protocol v1, moved
  verbatim from chibi-tui (internally tagged; `ProtocolVersion` parses only
  the literal `1`). This is the frozen wire contract: extend, don't reshape.
- `crates/chibi-client` — transport-agnostic client core, shared with (and
  extracted from) chibi-tui: child-process lifecycle (`backend_client.rs`),
  the request pipeline (correlation, targeted cancel, statuses,
  per-request stall detection and timeout, reconnect, global-error
  broadcast — `request_pipeline.rs`), the lossless dotenv settings engine
  (`backend_settings.rs` + vendored template), the persisted backend path
  store (`backend_store.rs`), the pipx/venv install ladder
  (`backend_install.rs`), diagnostics (`diag.rs`), and the `Backend` trait
  with `MockBackend` (`backend.rs`) — the seam the bridge consumes.
- `src-tauri` — the Tauri 2 shell: `bridge.rs` (one `RequestPipeline`
  against `chibi stdio --tui`, or the `MockBackend` under `--mock`; maps
  every server→client frame onto a `backend://…` Tauri event), `commands.rs`
  (the `#[tauri::command]` surface + `AppState`), `app_settings.rs`
  (app-level JSON settings, atomic save), `thread_store.rs` (one JSON per
  thread snapshot), `install.rs` (onboarding wizard backend). `lib.rs`
  routes the window-close hook through graceful shutdown; `main.rs` is a
  thin bin entry.
- `app/` — the Svelte 5 frontend: `transport/` (the only place that knows
  about `invoke` and `listen`; `tauri.ts` ↔ `mock.ts` behind the
  `ChibiTransport` interface), `stores/` (runes stores: connection,
  threads, settings, errors), `screens/` (Chat, Onboarding, Settings, each
  with colocated logic modules), `components/`, `lib/router.svelte.ts`.

UI code never talks to processes, pipes, sockets or files: it consumes
`backend://…` events and issues commands, so the backend source (mock ↔
live) is swappable without UI changes — same rule as the TUI, different
mechanism (Tauri events instead of tokio channels).

Frame → event mapping lives in `src-tauri/src/bridge.rs` and the typed
mirror in `app/src/transport/types.ts`: `ready` → `backend://ready`,
`status` → `backend://status`, `delta` → `backend://delta`, `result` →
`backend://result`, request-scoped `error` → `backend://error`, global
`error` (`request_id: null`) → `backend://backend_error`, `message` →
`backend://message`, `agent_event` → `backend://agent_event`, `cwd_update`
→ `backend://cwd_update`, `thread_renamed` → `backend://thread_renamed`,
`show_file` → `backend://show_file` (the `show_file` tool asked the client
to display an existing file, opt-in via the desktop-declared
`capabilities.file_viewer`; the pump drops unknown wire ids and never
touches the view allowlist, approval happens in the frontend),
`attachment` → `backend://attachment` (live media push, opt-in via the
backend's `capabilities.media`; request-scoped for interactive turns,
thread-scoped for scheduled/background ones). The bridge annotates every
event with the local thread uuid and resolves wire thread ids; unknown ids
drop with a diagnostics event, never forward.

`README.md` is user-facing and intentionally brief. Do not learn behavior
from it — this file, the design doc (`design/design-doc.md`) and the code
are the source of truth. Fix the README when touching those areas if the
summary drifts.

## Behavioral contracts — do not break

- **The bridge is the only seam.** Everything the webview can do is a
  command or an event; it never sees a process or a pipe. File contents
  reach it through the `read_text_file` command and the `viewfile://`
  custom protocol (the file pane's image, video and pdf viewers). New
  backend functionality flows: `chibi-protocol` frame → pipeline →
  `bridge.rs` event → `types.ts` payload type → store → component.
- **Terminal frames are `result` and `error` only.** `delta`, `status`,
  `agent_event`, `message`, `cwd_update` and `thread_renamed` are
  non-terminal and must never resolve a request's lifecycle. A global
  error frame (`request_id: null`) becomes `backend://backend_error` (the
  UI error banner) and never touches pending requests. Post-handshake
  duplicate `ready` frames are no-ops.
- **Streaming deltas are in-memory only.** A delta appends to the live
  pending placeholder and never persists; the terminal `result` stays
  authoritative and overwrites the accumulated partial. The desktop adds a
  per-request stall advisory and timeout on top (design-doc §9.1) — they
  advise, they do not resolve the lifecycle.
- **`thread_renames` is a desktop-declared capability.** Unlike chibi-tui,
  the desktop declares it and delivers `thread_renamed` end to end; this is
  why the protocol crate carries the 19-fixture set (the TUI carries 12).
  `file_viewer` is the same kind of desktop-declared capability: the
  desktop opts in and receives `show_file` frames.
- **Backend spawn & shutdown.** argv is `<resolved> stdio --tui`;
  `kill_on_drop(true)` backstops app exit. Shutdown sends the `shutdown`
  frame, waits the 5 s budget for EOF, then SIGKILL. The window-close and
  app-quit hooks route through this same graceful path — a closing window
  must never orphan a backend. On reconnect, the child's `PATH` is
  re-prepended with the persisted binary's directory (a deliberate fix over
  the TUI's reconnect path).
- **Binary resolution order** (`backend_store` + env): `CHIBI_BACKEND_BIN`
  (empty counts as unset) → persisted path from `<data>/chibi-desktop/
  backend.json` → plain `chibi` from `$PATH`. Do not confuse the seam:
  `CHIBI_FAKE_BACKEND` (test-only spawn override) is a different variable.
- **Two settings stores with a hard boundary.** App-level settings (theme,
  font, backend override, window prefs) live in the desktop's own JSON file
  (`app-settings.json`, `app_settings.rs`, atomic writes) and are read/written
  via `get_app_settings` / `set_app_settings` — never into the backend
  dotenv. The backend dotenv file `~/chibi-bot/settings` (path hardcoded by
  the backend) is edited only through the lossless engine
  (`settings_read` / `settings_save` / `settings_check_conflict`); after a
  save the UI offers restart-now/later and restarts go through graceful
  shutdown. The engine's mtime+length guard raises the "settings changed on
  disk" conflict instead of clobbering external edits.
- **Theme ids exist in two places and must stay in sync:**
  `THEMES` in `src-tauri/src/app_settings.rs` and `THEMES` in
  `app/src/transport/types.ts` (six ids, `tokyo-night` default). Unknown
  themes normalize to the default on load, but a new theme means editing
  both lists plus `app/src/themes.css`.
- **Thread persistence.** One JSON file per thread under
  `<root>/threads/<thread-id>.json`, keyed by the thread's stable uuid —
  never by title. Root: platform data dir + `chibi-desktop`
  (`$XDG_DATA_HOME/chibi-desktop` / `~/Library/Application Support/chibi-desktop`
  / `%APPDATA%\chibi-desktop`), `CHIBI_DESKTOP_HOME` override, fallback
  `.chibi-desktop` when `data_dir()` is `None`. The desktop v1 writes its
  own snapshot format and does not read chibi-tui's history files.
- **The desktop's own history is the persistence path** (via
  `thread_list` / `thread_load` / `thread_save` / `thread_delete`
  commands); turn-scoped state (streaming partials, thoughts view state)
  is session-only and must not leak into snapshots.
- **Model output is untrusted input.** Message text is rendered by the
  markdown-it pipeline (`app/src/screens/chat/markdown.ts`) and always
  passes through DOMPurify as the last stage before `{@html}` — keep the
  sanitizer last if the pipeline changes.
- **Failure mode.** Connect failures and broken pipes surface through
  `backend://connection`
  (`connecting` / `connected` / `disconnected` / `reconnecting`) and the
  error surfaces — never a panic, never a silent swallow.

## Wire frames (protocol v1)

Client → server: `initialize` (client info + capabilities),
`request` (plus optional per-request `attachments` upload registrations),
`cancel`, `get_cwd`, `models`, `get_attachments`, `shutdown`. Server →
client: `ready`, `status`, `agent_event`, `delta` (streaming partial text),
`result` (optional `model` / `provider` / `usage` / `thoughts`), `message`
(out-of-band background continuation, routed by `thread_id`), `cwd_update`,
`thread_renamed`, `show_file` (the `show_file` tool asked the client to
display an existing file; `request_id: null` outside a request context),
`attachment` (media live push; `request_id: null` for
scheduled/background turns), `models_result`, `attachments_result`
(answer to `get_attachments`; the single history-recovery path for media:
the frontend calls it on `thread_load` and after every reconnect),
`error` (`request_id: null` = global). Wire
`request_id`s are client-chosen UUID strings; the wire `thread_id` is a
deterministic i64 hash of the thread's stable uuid, resolved by the bridge
to the local uuid before any event reaches the webview. `crates/
chibi-protocol/src/protocol.rs` types are the frozen contract: extend,
don't reshape.

## Tests

- Rust unit tests live inline (`#[cfg(test)] mod tests` at the bottom of
  each module) or in sibling `tests/` directories; integration tests live
  in `crates/chibi-client/tests/` and `src-tauri/tests/`.
- `crates/chibi-protocol/tests/protocol_fixtures.rs` runs against
  `tests/fixtures/ide_protocol/` — the 19-file canonical set copied from
  the backend repo (includes the `thread_renamed` and `show_file` pairs).
  Never edit them here: fix upstream and re-copy (`fixture_drift.rs` guards
  the bytes).
- `pipeline_integration.rs` (chibi-client) and the `src-tauri` integration
  tests drive the deterministic `tests/fake_backend.py` through the real
  pipeline/bridge glue. The tests serialize the process-global
  `CHIBI_FAKE_BACKEND` env seam — don't break that serialization.
- Frontend tests are Vitest, colocated with their modules
  (`*.test.ts`), driven through `MockTransport` / the mock backend — UI
  tests never spawn a backend.
- Test names state the behavior they verify, descriptive snake_case /
  camelCase matching the surrounding suite.

## Rust practices observed in this repo

- **Errors:** `thiserror` enums with precise variants; command handlers
  map failures to the typed command error (`commands.rs::CmdError`) that
  the webview receives. Degrade instead of die wherever a lost snapshot,
  sink, or message must not take down the app.
- **Concurrency:** tokio throughout; the request pipeline is a
  single-owner actor task — no locks around the pending map; statuses,
  agent events and global errors fan out over broadcast channels and can
  never consume a request's final outcome. A dead pipe fails all pending
  requests as `BackendError::Broken`; reconnect respawns and re-handshakes
  the backend.
- **Style:** rustfmt defaults pinned to edition 2024 (`rustfmt.toml`);
  clippy defaults only (`clippy.toml`) but the workspace must be
  warning-free — individual lints may be allowed at the crate level where
  justified, not silenced globally. `rust-toolchain.toml` pins stable.
  Release profile: `lto = true`, `strip = true` (mind when debugging
  release binaries). `Cargo.lock` is committed and updated deliberately.
- **Docs:** `//!` module-rationale docs, `///` on public items; keep them
  truthful and compilable (design-doc section references are welcome —
  they are how this codebase links intent to structure).
- **Comments:** plain `//` comments for non-obvious invariants, matching
  the surrounding density. No provenance anywhere: never mention AI
  authorship, generation workflow, or tooling in code, comments, docs, or
  commit messages.

## Frontend practices observed in this repo

- **Svelte 5 runes only** (`$state`, `$derived`, `$effect`); reactive
  stores live in `*.svelte.ts` files (class instances, exported singletons)
  — no legacy `writable()` stores, no Svelte 4 idioms.
- **TypeScript is strict** and enforced by `svelte-check` (also
  `noUnusedLocals` / `noUnusedParameters`): the check gate must be clean,
  no `@ts-ignore` to make it pass.
- **All backend access goes through `transport`** (`app/src/transport`),
  never a raw `invoke`/`listen` call from a component; event payload types
  in `transport/types.ts` are the single typed mirror of the bridge.
- **Routing** is the tiny hash-based router in `app/src/lib/
  router.svelte.ts` (top-level routes only); settings deep links use it
  rather than ad-hoc state flips.

## Commits & releases

- One-line commits, `Type: summary`, imperative mood — `Feat:`, `Fix:`,
  `Docs:`, `Refactor:`, `Chore:`, `Revert:` (see `git log --oneline`).
  Commit with `--no-gpg-sign`.
- The app version lives in three fields that move together:
  `Cargo.toml` (`workspace.package.version`, inherited by all members,
  `src-tauri` included), `src-tauri/tauri.conf.json` and
  `app/package.json`. All three stay at a plain `1.0.0`: the WiX/msi
  bundler rejects non-numeric prerelease identifiers in the app version
  ("optional pre-release identifier in app version must be numeric-only"),
  so `rc1`, `rc2`, ... live only in the git tag and the release title. The
  root `package.json` version is unrelated to releases and stays `0.1.0`.
  `Cargo.lock` follows the workspace version on build.
- `.github/workflows/release.yml` fires on `release: published` (and
  `workflow_dispatch` as a smoke run) and builds four matrix legs through
  `pnpm tauri build`: linux-x86_64 (`deb`, `appimage`), macos-arm and
  macos-intel (`app`, `dmg`), windows-x86_64 (`msi`, `nsis`). A `finalize`
  job flattens the per-leg artifacts, writes `SHA256SUMS.txt` and attaches
  the archives, the native installers and `SHA256SUMS.txt` to the release.
- Cutting a prerelease: commit, push, create an annotated tag
  `vX.Y.Z-rcN`, push the tag, then create the GitHub release, for example
  `gh release create v1.0.0-rc2 --prerelease --title "chibi-desktop 1.0.0-rc2" --notes ...`.
  The release event runs `release.yml` at the tagged commit, so a workflow
  fix needs a new commit plus a moved tag: delete the remote tag, recreate
  it on the fix commit, then `gh release edit --draft=false --prerelease`
  to republish (deleting a release's tag turns the release into a draft).
  Archive names strip the leading `v` from the tag (tag `v1.0.0-rc2`
  becomes `chibi-desktop-1.0.0-rc2-*`); the binary version comes from
  `Cargo.toml` at build time. The final `1.0.0` is the same flow without
  the `-rcN` suffix and without `--prerelease`.
