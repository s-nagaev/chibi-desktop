# Plan: chibi-desktop Implementation Phase (v1)

## Goal
Working desktop app per design-doc.md: Tauri 2 shell + Svelte 5 frontend, Rust crates
`chibi-protocol` + `chibi-client` extracted from chibi-tui, spawning the `chibi` backend
child process over JSONL protocol v1. Targets mac/win/lin. One PR closes the block.

## Tasks (in execution order)

### Lane A (serial backbone)
1. **workspace-scaffold** — Cargo workspace (`crates/chibi-protocol`, `crates/chibi-client`,
   `src-tauri`) + Svelte 5/TS/Vite frontend scaffold; `tauri.conf.json` bundling config for
   mac/win/lin; `cargo build` + `pnpm build` green. Dependencies: none.
2. **chibi-protocol-extract** — verbatim move of chibi-tui `protocol.rs` + 14-file fixture
   union + fixture tests; CI fixture-drift check (byte-compare vs chibi repo, design §12).
   Dependencies: 1.
3. **chibi-client-extract** — move pipeline/client/store/install/settings/diag +
   `backend.rs` (reshaped, keeping `MockBackend` from backend.rs:111; at most the
   `MOCK_REPLIES` strings may be copied — `src/mock.rs` is TUI demo data and is NOT
   moved) + vendored settings template dir; `RequestSpec` move; `BackendEvent`
   reshape; adapt `live.rs` spawn; pipeline forwards global error frames
   (`request_id: null`) on broadcast (§9.4); design-committed seams: replace the hard
   `diag::append_tui` dependency in `backend_client.rs` with an injected sink trait, and
   set client identity (`CLIENT_NAME = "chibi-desktop"`, version from `CARGO_PKG_VERSION`,
   all five capabilities `true`); vendor `fake_backend.py` + `CHIBI_FAKE_BACKEND` seam
   into workspace `tests/`; diag ships as the stderr sink only (viewer UI arrives in
   v1.1); ported unit tests green. Dependencies: 2.
4. **tauri-shell-backend-lifecycle** — spawn `chibi stdio` child (kill_on_drop, 5s shutdown,
   CHIBI_BACKEND_BIN resolution, persisted backend.json, PATH-prepend on reconnect fix §5.2);
   bridge broadcast → Tauri `backend://*` events incl. `backend://backend_error` and
   `backend://connection` Disconnected emission (§9.4) and the `request_id → thread UUID`
   annotation table (§3.1); stall detector §9.1 lives in the bridge; **complete v1 command
   surface** so parallel lanes need no bridge edits: `send_request`, `cancel_request`,
   `get_cwd`, `shutdown_backend`, `reconnect` (basic `connect_with_bin_dir` path), settings
   read/save/conflict-check over the lossless engine, install start + progress events,
   thread list/load/save backed by a **new desktop thread-store module** in `src-tauri`
   (alongside `app_settings.rs`; §2.4 format, `backend_store.rs`-style atomic
   temp+rename — `history.rs`/`model.rs` are NOT moved from chibi-tui); bridge mode
   selection: `LiveBackend` vs `MockBackend` behind a `--mock` dev flag (§3.5, so UI
   development works with no backend installed); minimal
   app-settings Rust store (`get/set_app_settings`, theme persistence path §6.1);
   integration test with vendored `fake_backend.py`. Dependencies: 3.
5. **frontend-infra** — app shell/routing, `ChibiTransport` + `TauriTransport` impl over
   backend:// events, Svelte stores, theme tokens + pre-paint application via app-settings
   store, global error handling UI; **pre-registers stub routes/screens for all three
   lanes** (chat, settings, onboarding); owns the shared model-selector component (used
   by chat §4 and the onboarding final step §5.4); provides a `MockTransport` test impl
   of the `ChibiTransport` interface (§4.2) for UI-level tests. Forbidden shared files
   for later lanes: `App.svelte`, router, `stores/`, `commands.rs` (Rust command surface
   belongs to task 4; lanes request changes through the PM). Dependencies: 4.
6. **frontend-chat** — chat screen per mockup: streaming deltas, slash commands, subagent
   panel, master-activity v1 slot, thread persistence via the task-4 commands (§2.4
   format), pending-requests-lost marking display + re-submit offer UI (renders from
   `backend://connection` + request terminal state already provided by the bridge);
   screen tests driven through the transport interface with mock events (§12.4).
   Dependencies: 5.
   (Diagnostics viewer is deferred to v1.1 by owner decision, 2026-11-15.)
7. **frontend-settings** — settings screen per mockup (mockup is the spec: save-blocking
   validation, per-section set/default counts, live filter, unsaved-changes bar,
   disk-conflict banner, restart modal): 10 sections / 100 dotenv keys via lossless
   backend_settings engine exposed as commands; typed editors, conditional reveal
   (ChromaDB/Storage), configured-first grouping. Owner defaults per design-doc;
   screen tests driven through the transport interface with mock events (§12.4).
   Dependencies: 5.
8. **frontend-onboarding-install** — onboarding wizard (pipx install ladder, verify
   checklist, model picker reusing the shared component from task 5); first-run
   provider-key screen + `CHIBI_ENV=dev` suppression (§5.4); generator uses vendored
   template (moved in task 3); screen tests driven through the transport interface with
   mock events (§12.4). Dependencies: 5.
9. **client-v1-fixes** — chibi-client/bridge-level: opt-in per-request deadline wrapper
   (default none, `tokio::time::timeout` around the oneshot await, §9.1), bounded
   auto-retry with backoff, and fresh reconnect with session-pump re-establishment
   (§9.3) (the lost-marking display and re-submit UI live in task 6; the basic
   reconnect path and bridge events live in task 4). Dependencies: 4
   (runs parallel to 5-8).
10. **pr-open** — worktree merges (`--no-ff`, sequential), full gate suite on union, push
    branch, open PR against main. Dependencies: 6, 7, 8, 9.

## Parallel execution rules
- Tasks 6/7/8 (and 9) run in separate git worktrees (parallel-executor skill);
  sequential `--no-ff` merges in main workdir; ≤2 subagents per model at a time.
- Lane forbidden-file map: infra (task 5) owns `App.svelte`, router, `stores/`, and the
  shared model-selector component; task 4 owns the Rust `commands.rs` (complete v1
  command surface delivered up front, so lanes never edit it). Feature lanes must not
  edit these files; requests for changes go through the PM.

## Out of scope (separate block, chibi repo)
- Backend cleanup PR: remove GOOGLE_SEARCH_*, MAX_CONVERSATION_AGE_MINUTES, DynamoDB, HIDE_*.

## Open Questions
- None. Diagnostics viewer deferred to v1.1 by owner decision (2026-11-15).

## Notes
- Max 2 subagents per model in parallel (owner rule, 2026-11-15 evening).
- UI never touches processes directly; consumes BackendEvent stream only.
- UI-level tests run through the transport interface using task 5's `MockTransport`;
  `MockBackend` stays in chibi-client for bridge mock mode (§3.5); `fake_backend.py`
  backs the Rust integration tests (tasks 3–4). No real backend needed in CI.
- Commit format per owner convention; never push except PR task.
