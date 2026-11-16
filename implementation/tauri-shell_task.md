# Task: Tauri Shell (Task 4)

## Status
IN_PROGRESS

## Description
Implement the Tauri shell (`src-tauri`) over the extracted `chibi-client` crate: the full v1 command surface, the event bridge, the thread persistence store, and backend lifecycle (spawn/shutdown/reconnect). This is the bridge layer of design-doc.md §3; the frontend (task 5+) consumes ONLY Tauri events — it never touches processes directly.

Work in the existing workspace at `/Users/sergio/Develop/personal/chibi-desktop` (branch `main`). Do NOT modify `design/` or any other repo. Commit(s) on `main`, `--no-gpg-sign`, never push.

### Deliverables

1. **Event bridge** (design-doc §3):
   - Subscribe to `RequestPipeline`/`BackendClient` channels; map every frame type to a Tauri event per the mapping in design-doc §3: `backend://status`, `backend://delta`, `backend://result`, `backend://error`, `backend://backend_error`, `backend://message`, `backend://agent_event`, `backend://cwd_update`, `backend://ready`, `backend://connection`. `thread_renamed` is undeclared in v1 — no event.
   - Annotate broadcasts with `request_id → thread UUID` mapping (explicit table per §3.1): the bridge keeps the association from command entry to event emission.
   - Emit `backend://backend_error` for global errors (`request_id: null`) already available via `subscribe_global_errors()`, and `backend://connection` events including `Disconnected` (design §9.4 — previously never emitted in TUI).

2. **Command surface** (design §3, full v1 set — lanes 6/7/8 must NOT need to edit this file):
   - `send_request(spec, thread_id)`, `cancel_request(request_id)`, `get_cwd()`, `shutdown_backend()`, `reconnect()` (basic `connect_with_bin_dir` reconnect path incl. the PATH-prepend-on-reconnect fix from design §5.2), app-settings `get_app_settings`/`set_app_settings` (theme persistence path, font size, etc. — design §6.1/§7; app-level store separate from the backend dotenv file).
   - Backend-settings commands (task 7 consumes): read/save/conflict-check over the lossless dotenv engine in `chibi-client` (`backend_settings.rs`).
   - Install commands + progress events (task 8 consumes): start install, subscribe to progress (bridged from `chibi-client` installer probes).
   - Thread persistence commands (task 6 consumes): `thread_list` / `thread_load` / `thread_save` / `thread_delete` implemented over a new desktop thread-store module (next item).

3. **Desktop thread-store** (design §2.4): new module in `src-tauri` (alongside app-settings), per-thread JSON snapshots, additive format, atomic temp+rename writes following `backend_store.rs` conventions. `history.rs`/`model.rs` from chibi-tui are deliberately NOT moved — define a minimal desktop-side thread/message serialization here (aligned with the mockup's data shape and §2.4 format).

4. **Bridge mode selection** (§3.5): `LiveBackend` vs `MockBackend` behind a `--mock` dev flag, so UI development works with no backend installed.

5. **Stall detection** (§9.1, bridge-side): detect stalled in-flight requests (no deltas for N seconds, configurable, sensible default) and emit a `backend://connection` stalled event; UI (task 6) offers cancel/retry.

6. **Lifecycle**: spawn `chibi stdio --tui` (binary resolution: `CHIBI_BACKEND_BIN` env → persisted backend.json → PATH, bin-dir PATH prepend), 5s shutdown budget, kill_on_drop behavior, stderr drain feeding `diag` (which in this crate is the client-side sink `append_client_event` with `[client]` prefix, env `CHIBI_DESKTOP_LOG` — see task 3 report Notes). Basic reconnect (not auto-retry/backoff — that is task 9).

7. **Integration tests**: driven through the vendored `fake_backend.py` via the `CHIBI_FAKE_BACKEND` seam (already at workspace `tests/`), covering: spawn+handshake, a full request lifecycle (delta stream → result), cancel, shutdown, reconnect, bridge event mapping (assert each `backend://*` event fires with the right payload shape), thread-store round-trip (save/load/list/delete + atomic-write behavior).

## Dependencies
- `crates/chibi-client` (commit `e50458e`) — request pipeline, `BackendEvent`, `MockBackend`, installer, backend_settings, diag sink.
- Design doc: `/Users/sergio/Develop/personal/chibi-desktop/design/design-doc.md` (§3, §3.1, §3.5, §5.2, §6.1, §9.1, §9.4, §2.4).
- Mockup event mapping reference: `design/ui-mockup/README.md`.
- Task 3 report notes (diag rename, lint allows context): `implementation/chibi-client-extract_report.md`.

## Definition of Done
- [ ] `src-tauri` implements the full v1 command surface (items 2) with NO placeholders/stubs left.
- [ ] Bridge maps every declared frame to its `backend://*` event; `Disconnected` and global `backend://backend_error` are emitted (grep-verified).
- [ ] `--mock` flag switches bridge between LiveBackend and MockBackend (§3.5).
- [ ] Thread-store module with atomic temp+rename writes; commands list/load/save/delete work; integration test proves round-trip.
- [ ] Stall detector emits `backend://connection` stalled event on a configurable timeout (tested with a slow/frozen mock).
- [ ] Integration tests against vendored `fake_backend.py` cover spawn+handshake, request lifecycle, cancel, shutdown, reconnect, event mapping.
- [ ] App-settings store persists theme/app prefs through `get_app_settings`/`set_app_settings` (test included).
- [ ] Gates green: `cargo build --workspace`, `cargo clippy --workspace --all-targets -- -D warnings` (any new allows must be justified inline, scoped, and documented in the report), `cargo fmt --all --check`, `cargo test --workspace`, `cargo check -p chibi-desktop`.
- [ ] Report at `implementation/tauri-shell_report.md` per template; commit(s) on `main`, conventional title `Feat: ...`, `--no-gpg-sign`, never push; `design/` byte-identical; chibi-tui and chibi untouched.
