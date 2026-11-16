# Review: chibi-client-extract

## Model
Reviewer sub-agent (delegated by PM; live verification, model not exposed to the agent).
Independent diff reviews of the moved modules were executed by two delegated readers
(glm-5.3-flash and deepseek-v4.1-flash, Melious); every claim below was re-verified
directly against the repository and by running the gates.

## Verdict
APPROVED

## Summary
The extraction is a faithful move + adapt: every listed module is present, the authorized
adaptations (DiagSink injection, desktop identity, global-error broadcast, request_id
String, TargetOs/ProbeFuture re-home, desktop store root with a read-only TUI probe,
vendored `fake_backend.py`) are implemented as the design doc specifies, no test was dropped,
and no unauthorized rewrite was found. All DoD gates were reproduced green
(build / clippy `-D warnings` / fmt --check / `cargo test -p chibi-client`: 132 passed,
1 ignored, 7 integration passed). The two flagged items (crate-level clippy allows,
`#[ignore]`d drift guard) hold up under live scrutiny.

## Live verification performed

Repository state
- `git rev-parse HEAD` = `e50458e3df2829effbc700ef4a5f4515a9788b8c`, branch `main`,
  no remotes configured (`git remote -v` empty) → not pushed, exactly one commit on top of
  `8831803`. `git log -1 --format=%G?` = `N` → unsigned (`--no-gpg-sign` honoured).
  Commit touches exactly the expected 17 files; `design/` nowhere in the diff.
  Subject byte-exact `Feat: Extract chibi-client crate from chibi-tui`.
  Working tree clean apart from the PM's own `?? implementation/`.
- `chibi-tui` (HEAD `421fc90`, as the report states) and `chibi` (HEAD `26db23f`): no
  tracked file modified in either repo (`git status --porcelain` → pre-existing untracked
  entries only). `chibi-tui/src/backend_settings.rs` mtime unchanged (Nov 9);
  `chibi-tui/target/` timestamps refreshed 00:54–00:57 during the work window, i.e. the
  executor did run cargo/clippy inside chibi-tui to support Note 1, without touching
  tracked content.

Gates (reproduced live, not read from the report)
- `cargo build --workspace` → rc=0.
- `cargo clippy --workspace --all-targets -- -D warnings` → rc=0, no warnings.
- `cargo fmt --all --check` → rc=0.
- `cargo test -p chibi-client` → 132 unit passed / 1 ignored (2.21s) + 7 integration
  passed (`valid_session_status_then_result_correlated`, `valid_cancel_resolves_only_target`,
  `valid_shutdown_graceful_exit`, `garbage_server_output_does_not_kill_pipeline`,
  `broken_pipe_fails_pending_and_reconnect_restores`, `status_channel_is_broadcast_not_oneshot`,
  `result_without_model_fields_parses_with_none`) + 0 doc-tests. Matches the report exactly.

DoD item by item
- Crate builds against `chibi-protocol`; `crates/chibi-client/Cargo.toml` deps =
  chibi-protocol, serde, serde_json, thiserror, tokio, uuid, dirs — no ratatui/crossterm/
  futures-util. `grep -rn "chibi_tui\|ratatui\|crossterm\|crate::app\|crate::model"` over the
  crate returns only two non-code hits: a `crossterm`/`run()` mention inside a `MOCK_REPLIES`
  demo string (`backend.rs:124`) and the temp-dir prefix `chibi_tui_diag_{}` (`diag.rs:336`).
- All listed files moved/adapted; `MockBackend` present (`backend.rs:130`, `MOCK_REPLIES`
  copied in, UUID request ids); no `mock.rs` anywhere in the crate.
- `grep -rn "append_tui\|format_tui_event\|TUI_EVENT_PREFIX\|CHIBI_TUI_LOG"` in the crate →
  none. `grep "diag::"` in `backend_client.rs`/`request_pipeline.rs` → only inside
  `#[cfg(test)]` assertions. Injected seam: `diag_sink::DiagSink`
  (`append_line`/`append_event`), `DiagLogSink` default, `BackendClient::spawn_with_sink`,
  `RequestPipeline::connect_with_sink`, sink carried in `ActorConfig`, used by the stderr
  pump, `parse_frame`, and all lifecycle events.
- Identity in one place, `backend_client.rs:372-383`: `CLIENT_NAME = "chibi-desktop"`,
  `env!("CARGO_PKG_VERSION")`, five flags true (`thoughts`, `subagents`,
  `background_messages`, `cwd_updates`, `streaming`); `handshake_inner` serializes
  `initialize_message()`. Pinned by a unit test (`initialize_frame_carries_desktop_identity_and_all_capabilities`,
  asserts all five flags) and an on-the-wire test (`handshake_wire_frame_names_chibi_desktop`,
  byte-compares the echoed JSONL frame).
- Global errors: `ServerMessage::Error { request_id: None }` → `GlobalErrorUpdate` fan-out on
  a dedicated broadcast (`request_pipeline.rs:988-999`, `subscribe_global_errors()` at :580);
  the unit test `global_error_dispatch_broadcasts_and_never_resolves_pending` asserts
  broadcast delivery AND that the pending entry / oneshot receiver stay untouched
  (never resolves a request lifecycle).
- `tests/fake_backend.py` at the workspace root, byte-identical to `chibi-tui/tests/fake_backend.py`
  (`cmp` clean); the integration suite points `CHIBI_FAKE_BACKEND` at
  `CARGO_MANIFEST_DIR/../../tests/fake_backend.py` behind a `Once` (edition-2024
  `unsafe env::set_var`, SAFETY-commented) and the 7 tests genuinely drive that script —
  functional, not a skipped slot.
- `RequestSpec` (`request_spec.rs`): three owned strings, doc-comments moved verbatim from
  `app.rs::Submitted` (chibi-tui `app.rs:609-617`), no app/model type; no other `Submitted`
  reference survives. The UUID→`i64` conversion correctly stays behind with `live.rs`
  (`wire_thread_id`), which the task deliberately did not move.
- Unit/integration coverage for correlation, cancellation, global-error broadcast: present
  and green (correlation and cancellation in the ported integration suite — the same place
  they live in chibi-tui — global-error broadcast as a unit test).
- No test was lost: `backend_client.rs` 19→21, `request_pipeline.rs` 9→10, `backend_store.rs`
  3→5, `backend_install.rs` 19→19, `diag.rs` 14→14, `backend_settings/tests.rs` 62→62 fns
  (only the drift guard reworked), integration 7→7 with identical names.
- Vendored template directory byte-identical to chibi-tui's (`diff -r` clean, 541 lines).

Both review readers independently concluded "no semantic deviations found"; I re-checked the
high-risk surfaces myself (handshake identity, global-error dispatch, sink wiring,
store root/probe, `ProbeFuture`/no futures-util, integration suite names and count) and
confirmed the diffs contain only the authorized adaptations plus rustfmt canonicalization.

## Issues
None blocking.

The two items the executor flagged, judged against the DoD:

1. Crate-level clippy allows (`collapsible_if`, `let_and_return`) — ACCEPTABLE.
   - Reproduced exactly: `cargo clippy -p chibi-client --all-targets --
     --force-warn clippy::collapsible_if --force-warn clippy::let_and_return` reports
     16 + 1 findings, i.e. the allow list is scoped to exactly the stated set.
   - The premise holds: every inspected site is of the form
     `if let Some(x) = … { if <plain cond> { … } }` (e.g. `backend_store.rs:41/55`,
     `diag.rs:240`, `backend_install.rs:296/471`, `backend_settings.rs:1765-1766`);
     the collapsed form `if let … && cond` needs edition-2024 let-chains, so the lint does
     not fire under chibi-tui's edition 2021. chibi-tui is `edition = "2021"`, declares no
     such allows, and its CI runs the identical `cargo clippy --all-targets -- -D warnings`,
     which makes "clean upstream on the same bytes" credible.
   - The DoD gate ("all green") is met as specified, and the allows are not a gate dodge:
     the workspace's own `clippy.toml` states "Individual lints may be allowed at the crate
     level where justified", the justification is written inline in
     `crates/chibi-client/Cargo.toml`, and collapsing the sites would rewrite moved transport
     code, contradicting the design-doc §2.2 "move + adapt, not rewrite" mandate.
     No other lint is suppressed anywhere in the crate.

2. `#[ignore]`d vendored-template drift guard (the 1 ignored test) — ACCEPTABLE.
   - The drift is genuine upstream drift, reproduced live:
     `cargo test -p chibi-client --lib -- --ignored` fails with
     `MAX_HISTORY_TOKENS=100000` (vendored snapshot) vs `MAX_HISTORY_TOKENS=200000` plus the
     new `STEPFUN_API_KEY` / refreshed comments in `chibi/chibi/config_generator.py`
     (chibi `main`, file dated Nov 8). Nothing in this extraction caused it.
   - The guard logic is identical to chibi-tui's (same `DEFAULT_CONFIG` extraction, same
     `strip_provenance_header(VENDORED_TEMPLATE)` comparison, same assertion message) over a
     byte-identical vendored file, so chibi-tui's own guard fails identically against the same
     checkout — the report's claim is sound.
   - The DoD never required this guard to pass, and the crate's convention (`#[ignore]` by
     default, `CHIBI_REPO` override, `CARGO_MANIFEST_DIR`-relative default path, documented
     explicit run) is the one already established and approved in the chibi-protocol
     extraction (`crates/chibi-protocol/tests/fixture_drift.rs`), with task 10 (PR gate)
     named as the place that wires the explicit run. Re-syncing the template is a chibi-side
     matter outside this task's scope. Green `cargo test -p chibi-client` is therefore both
     literal and honest.

## Recommendations
None required for approval. For the PM's tracking, three non-blocking observations:

- Applicability note: clippy allows are justified for the moved code, but they now apply to
  the whole crate including future hand-written modules. If a later task adds new code here,
  a targeted `#[expect]`/`#[allow]` at the call site would be preferable.
- Report wording is slightly narrower than reality in two cosmetic spots (not worth a
  re-run): rustfmt canonicalization also touched `backend_settings.rs` (one `if/else`
  one-liner and two `description:` wraps — semantics unchanged, so "pure move" still reads
  correctly), and the `live.rs` `wire_thread_id` coupling note would make the `RequestSpec`
  String-thread_id rationale self-evident.
- Worth recording in `plan.md` for tasks 7/8/9: the diagnostics surface was renamed
  (`append_tui`→`append_client_event`, prefix `[client]`, env `CHIBI_TUI_LOG`→`CHIBI_DESKTOP_LOG`)
  although design-doc §2.2 lists `diag.rs` as a plain move; the design doc pins neither name
  and the report discloses the rename (Note 4), so no consumer should look for the TUI
  spellings. Likewise the design-sanctioned first-run TUI probe means a stale TUI
  `backend.json` can shadow the PATH lookup in `request_pipeline.rs:790` — intended per
  design-doc line 110, but a candidate for the task-9 hardening pass.
