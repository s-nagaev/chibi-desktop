# Report: chibi-client-extract

## Model
glm-5.3 (Melious), executor sub-agent

## Actions Taken

Moved and adapted the chibi-client transport/engine modules from chibi-tui
(read-only source, commit 421fc90) into `crates/chibi-client` per design-doc
§2.2 and plan task 3. All frame/message types now come from the
already-extracted `chibi-protocol` crate (commit 8831803).

### Files moved

| File | Treatment |
|---|---|
| `backend_client.rs` (968 L) | Moved + adapted: `DiagSink` injection (below), `chibi_protocol` imports, `CLIENT_NAME = "chibi-desktop"`, handshake construction extracted into `initialize_message()` (used by `handshake_inner`; pinned by two new identity tests) |
| `request_pipeline.rs` (1314 L) | Moved + adapted: `chibi_protocol` imports, sink plumbing through `ActorConfig`, global-error broadcast (§9.4, below) |
| `backend_store.rs` (133 L) | Moved + adapted root: `<data>/chibi-desktop/backend.json` with `CHIBI_DESKTOP_HOME` override; read-only probe of the TUI's `<data>/chibi-tui/backend.json` (honoring `CHIBI_TUI_HOME`) on first run; writes always go to the desktop root; pure `load_with_tui_probe(desktop, tui)` seam + 2 new unit tests |
| `backend_install.rs` (1270 L) | Moved + adapted: `TargetOs` defined inside the crate (was `setup_screen::TargetOs`); `futures_util::future::BoxFuture` replaced with a std-built `pub type ProbeFuture = Pin<Box<dyn Future<Output = Option<ProbeOutput>> + Send>>` (design §2.2 keeps futures-util out of the tree); TUI wording de-branded |
| `backend_settings.rs` (1814 L) + `backend_settings/tests.rs` (850 L) | Pure move; engine, 79-key `REGISTRY`, redacted Debug, atomic-save pipeline untouched |
| `backend_settings_vendored_template` | Verbatim copy (byte-identical, verified with `cmp`) |
| `diag.rs` (583 L) | Moved with client-side renames: `append_tui`→`append_client_event`, `format_tui_event`→`format_client_event`, `TUI_EVENT_PREFIX`→`CLIENT_EVENT_PREFIX = "[client]"`, `FILE_SINK_ENV`: `CHIBI_TUI_LOG`→`CHIBI_DESKTOP_LOG`; ring engine/levels/parsing untouched |
| `backend.rs` (186 L) | Moved reshaped: `request_id` u64→String (wire UUID), `QueueDrain` dropped, `MockBackend` kept with its own static replies (`MOCK_REPLIES` strings copied into `backend.rs`; `src/mock.rs` TUI demo data NOT moved), mock mints UUID request ids (new test) |
| `RequestSpec` | Extracted from `app.rs` `Submitted` (line 610) into `request_spec.rs`: three owned strings, free of `app.rs`/`model.rs` types |
| `fake_backend.py` | Vendored from chibi-tui `tests/` into workspace `tests/` (shared with future src-tauri integration tests) |
| `live.rs` | NOT moved (not in task scope; `RequestSpec` now provides the seam a later move needs) |
| New: `diag_sink.rs` | `trait DiagSink: Send + Sync` (`append_line`/`append_event`) + `DiagLogSink` default impl forwarding to the crate's `diag` ring buffer |

### Design-committed adaptations

- **DiagSink injection**: `BackendClient` holds an `Arc<dyn DiagSink>`
  (`spawn` / new `spawn_with_sink`), the stderr pump writes through it, and
  the pipeline carries the sink in `ActorConfig` (spawn, handshake
  ok/failed, pipe closed, reconnect ok/failed, unknown frame types all go
  through the sink). `spawn_argv` and the new public
  `RequestPipeline::connect_with_sink` expose the seam. Zero
  `diag::append_tui` calls remain (grep-verified over `crates/`).
- **Client identity**: `CLIENT_NAME = "chibi-desktop"`, version from
  `env!("CARGO_PKG_VERSION")`, all five capability flags `true` — all in one
  place (`initialize_message()`), proven by a unit test on the constructed
  frame plus an end-to-end wire test (mock echoes the JSONL line back; the
  test parses it and asserts name/version/flags).
- **Global error frames (§9.4)**: `ServerMessage::Error { request_id: None }`
  is no longer dropped — it fans out as `GlobalErrorUpdate { code, message,
  server_protocol_version }` on a new broadcast channel with
  `RequestPipeline::subscribe_global_errors()`. Unit test proves broadcast
  delivery AND that the pending entry / final-outcome receiver stay
  untouched.

### Tests

- Ported all unit tests from the moved modules (updated only for the sink
  param, `global_tx` dispatch param, `[client]` prefixes, and the
  backend_store/TargetOs re-homes).
- Ported the pipeline integration suite (7 tests) to
  `crates/chibi-client/tests/pipeline_integration.rs`; the
  `CHIBI_FAKE_BACKEND` seam is pointed at the workspace-level
  `tests/fake_backend.py` via an absolute path from `CARGO_MANIFEST_DIR`
  (env mutation done once behind `std::sync::Once`; edition 2024 requires
  `unsafe { std::env::set_var }`, annotated).
- New tests: client identity (unit + wire), global-error broadcast,
  backend_store TUI probe (2), MockBackend UUID ids, RequestSpec shape,
  DiagSink forwarding.
- Totals: `cargo test -p chibi-client` → 132 unit + 7 integration passed,
  1 ignored (the backend-checkout drift guard, see Notes).

## Files Created / Modified

- `crates/chibi-client/src/{lib,backend,backend_client,backend_install,backend_settings,backend_store,diag,diag_sink,request_pipeline,request_spec}.rs`
- `crates/chibi-client/src/backend_settings/tests.rs`
- `crates/chibi-client/src/backend_settings_vendored_template`
- `crates/chibi-client/tests/pipeline_integration.rs`
- `crates/chibi-client/Cargo.toml`
- `tests/fake_backend.py` (workspace root)
- `Cargo.toml` (workspace deps: uuid, dirs, chibi-protocol/chibi-client path entries)
- `Cargo.lock`

## DoD Compliance

- [x] `crates/chibi-client` builds; moved modules compile against `chibi-protocol`; no imports from TUI crates (grep for `chibi_tui`/`ratatui`/`crossterm`/`crate::app`/`crate::model`/etc. → only a demo string inside `MOCK_REPLIES` and a temp-dir prefix)
- [x] All listed files moved/adapted; `MockBackend` present; `src/mock.rs` not moved
- [x] DiagSink trait injected; no hard `diag::append_tui` call remains (grep-clean)
- [x] `CLIENT_NAME="chibi-desktop"`, version from CARGO_PKG_VERSION, 5 caps true — in `initialize_message()`, pinned by tests
- [x] `request_id: null` error frames broadcast (`GlobalErrorUpdate` + `subscribe_global_errors`)
- [x] `fake_backend.py` vendored under workspace `tests/`; integration suite drives it through the `CHIBI_FAKE_BACKEND` seam
- [x] RequestSpec extracted, free of app.rs/model.rs types
- [x] Unit tests: correlation + cancellation (integration `valid_cancel_resolves_only_target`) + global-error broadcast; `cargo test -p chibi-client` green
- [x] Gates green: `cargo build --workspace`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo fmt --all --check`
- [x] chibi-tui and chibi repos unmodified (content untouched; only pre-existing untracked files present); `design/` untouched
- [x] Exactly one commit on `main`: `e50458e` "Feat: Extract chibi-client crate from chibi-tui", `--no-gpg-sign`, not pushed
- [x] Report file `chibi-client-extract_report.md` in the same directory

## Notes

1. **Clippy lints allowed at crate level (justified, per clippy.toml
   policy)**: compiling the moved (edition-2021) modules under this
   workspace's edition 2024 makes `collapsible_if` fire on 16 proven
   nested-if/if-let shapes (stable let-chains make the "collapsed" form
   suggestible) and `let_and_return` on one moved test helper. chibi-tui
   passes the identical `-D warnings` gate on the same code under edition
   2021. Collapsing them would rewrite moved code, violating "move + adapt,
   not rewrite" and hurting the future chibi-tui swap (§2.5). Both lints are
   allowed in `crates/chibi-client/Cargo.toml [lints.clippy]` with this
   justification inline. Verified experimentally that the moved code is
   byte-equivalent and that chibi-tui's clippy on the same bytes reports
   zero errors.
2. **Vendored-template drift is pre-existing upstream drift**: the
   `#[ignore]`d drift guard (run explicitly) reports the vendored template
   has drifted from current chibi `main` (StepFun provider, MAX_HISTORY_TOKENS
   100k→200k landed after the 2026-10-25 snapshot). chibi-tui's own drift
   guard fails identically against the same checkout, and our copy is
   byte-identical to chibi-tui's (`cmp`-verified). Re-syncing the template
   belongs to a chibi-tui/chibi-side task, not this extraction. The guard
   follows the chibi-protocol fixture-drift convention: `#[ignore]` by
   default, `CHIBI_REPO` env override, explicit run documented.
3. **rustfmt canonicalization**: `cargo fmt` added `;` in 4 spots of moved
   `backend_install.rs` code (`}`→`};` after match-statement tails) —
   canonical formatting for this workspace's edition 2024; no semantic
   change.
4. **Diag naming**: the event prefix is now `[client]` and the file-mirror
   env var is `CHIBI_DESKTOP_LOG` (the `[tui]`/`CHIBI_TUI_LOG` spellings
   would be wrong in the desktop product; the ring engine itself is
   untouched). The desktop diagnostics viewer (v1.1) consumes
   `diag::snapshot()`.
5. **`live.rs` intentionally not moved**: not in this task's scope list.
   `RequestSpec` (the only coupling the design called out) now lives in
   chibi-client, so a later `live.rs` move has its seam in place.
