# Task: chibi-client-extract

## Status
IN_PROGRESS

## Description
Extract the `chibi-client` crate (`crates/chibi-client`) from chibi-tui (`/Users/sergio/Develop/personal/chibi-tui`), per design-doc §2.2 and plan task 3. This is move + adapt, not rewrite: transport logic must stay recognizable. It depends on the already-extracted `chibi-protocol` crate.

Scope of moves (from chibi-tui `src/`):
- `backend_client.rs`, `request_pipeline.rs`, `backend_store.rs`, `backend_install.rs`, `backend_settings.rs` (with its vendored template directory `backend_settings_vendored_template/`), `diag.rs` — moved and adapted (fix imports, crate boundaries).
- `backend.rs` — moved **reshaped**: keep `MockBackend` (struct at backend.rs:111) with its own static replies; **`src/mock.rs` is TUI demo data and is NOT moved** (at most the `MOCK_REPLIES` string constants may be copied into backend.rs).
- `RequestSpec`: extract the request-spec type from `app.rs` (`Submitted` struct, ~line 610: thread UUID + text) into a client-owned type, decoupled from TUI's app state.
- `fake_backend.py`: vendor from chibi-tui `tests/` into the new workspace `tests/` (shared integration-test backend for chibi-client and later src-tauri).

Design-committed adaptations (mandatory, they will be reviewed):
- Replace the hard `diag::append_tui` dependency in `backend_client.rs` with an injected sink trait (e.g. `trait DiagSink: Send + Sync`), so chibi-client compiles without TUI-side diag.
- Client identity: `CLIENT_NAME = "chibi-desktop"`, version from `env!("CARGO_PKG_VERSION")`, all five capability flags `true` in the `initialize` handshake.
- Global error frames: `request_id: null` errors must be forwarded on the broadcast channel (not dropped), per design §9.4.

## Dependencies
- `crates/chibi-protocol` (already extracted, commit 8831803) — use it for all frame/message types.
- Design doc: `/Users/sergio/Develop/personal/chibi-desktop/design/design-doc.md` (§2.2 is the binding source).
- Source repo (read-only): `/Users/sergio/Develop/personal/chibi-tui`.

## Definition of Done
- [ ] `crates/chibi-client` builds and all moved modules compile against `chibi-protocol` (no imports from TUI crates).
- [ ] All listed files moved/adapted; `MockBackend` present (moved from backend.rs), `src/mock.rs` NOT moved.
- [ ] DiagSink trait injected; no hard `diag::append_tui` call remains in chibi-client.
- [ ] `CLIENT_NAME="chibi-desktop"`, version from CARGO_PKG_VERSION, 5 capabilities true — visible in the handshake construction.
- [ ] `request_id: null` error frames broadcast to subscribers.
- [ ] `fake_backend.py` vendored under workspace `tests/` and functional (chibi-client integration test spawns it via `CHIBI_FAKE_BACKEND` seam where applicable).
- [ ] RequestSpec extracted, free of `app.rs`/`model.rs` types.
- [ ] Unit tests: pipeline correlation + cancellation + global-error broadcast; `cargo test -p chibi-client` green.
- [ ] Gates: `cargo build --workspace`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo fmt --all --check` — all green.
- [ ] Chibi-tui and chibi repos unmodified; `design/` untouched.
- [ ] Exactly one commit on `main`: `Feat: Extract chibi-client crate from chibi-tui`, `--no-gpg-sign`, not pushed.
- [ ] Report file `chibi-client-extract_report.md` in the same directory.
