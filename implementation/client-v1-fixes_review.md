# Review: client-v1-fixes

## Model

Melious-hosted delegated reviewer (the sub-agent runtime does not expose its own
model name). No Claude/Anthropic model was used.

## Verdict

APPROVED

## Summary

All six Definition-of-Done items are met by the actual working-tree state in
`/Users/sergio/Develop/personal/chibi-desktop-t9` (branch `client-v1-fixes`, base
`8f43287`, uncommitted): the opt-in deadline is genuinely opt-in (default
`None`), the bounded auto-retry has an exponential curve with a hard attempt
budget and string-detail `backend://connection` progress events, reconnect
re-establishes the session pumps (proved, not asserted, by a session-scoped
global-error frame that only the new pipeline's subscriptions can deliver),
the thread-store temp name is now unique per writer, and the atomicity proof was
replaced by directed (inode) plus concurrency (torn-snapshot) tests. I re-ran
the gates myself in the worktree, they are green, and for the three new
integration tests the run is reproducible in isolation with no leaked
`fake_backend.py` child.

## Verification performed (live, in the worktree)

Artifacts and scope:

- `git status --porcelain` in the worktree: exactly the eight paths the report
  names (plus the untracked task and report files). HEAD still `8f43287`, i.e.
  nothing was committed. `src-tauri/src/commands.rs`, `app/`, `design/` and the
  other `implementation/` artifacts are untouched, as the Forbidden section
  requires.

Gates re-run by the reviewer (not taken from the report):

- `cargo build --workspace` → rc 0.
- `cargo clippy --workspace --all-targets -- -D warnings` → rc 0.
- `cargo fmt --all --check` → rc 0.
- `cargo test --workspace` → rc 0, `254 passed, 0 failed, 2 ignored`
  (chibi-client lib 136, `pipeline_integration` 8, chibi-desktop lib 48,
  `shell_integration` 15, chibi-protocol 23 + 19 + 5). The two ignored tests are
  the pre-existing T2/T3 fixture-drift guards; no new `#[ignore]`.
- `git diff -U0 | grep` for added `#[allow(...)]` / `#[ignore]` / `allow(` →
  no hits, so no lint was silenced to obtain the clean clippy run.
- Targeted re-run: `cargo test -p chibi-desktop --test shell_integration --
  --test-threads=1 live_auto_retry live_opt_in_deadline` → 3 passed, and
  `pgrep -fl fake_backend.py` empty afterwards.

DoD item by item:

1. **Opt-in deadline, default none.** `BackendError::DeadlineExceeded` is only
   constructed inside `await_terminal_with_deadline`
   (`crates/chibi-client/src/request_pipeline.rs`), which with `None` is a plain
   `resolve_or_broken(result_rx.await)` — the pre-9.1 path. `send_request` in
   `src-tauri/src/bridge.rs` now delegates to `send_request_with_deadline(spec,
   None)`, so the production path carries no implicit deadline. The deadline
   glue clones the pipeline only when a deadline is armed
   (`deadline.map(|_| session.pipeline.clone())`), so `RequestPipeline`
   (a `mpsc::Sender` handle, `#[derive(Clone)]`) is not kept alive for
   deadline-free requests. Four unit tests cover default-late-arrival,
   opt-in-expiry, in-time transparency and dropped-sender-as-broken; the expiry
   is additionally proved against a real child (`--result-delay 1`, 100 ms
   deadline) both in `pipeline_integration.rs` and at bridge level with a
   control request that keeps its full second. Verified: `deadline_exceeded`
   errors only its own request (`requestId`/`threadId` correct, message names
   the limit) and leaves `connection_state() == connected`.
2. **Bounded auto-retry with exponential backoff.** `auto_retry_delay(attempt,
   base) = base * 2^(attempt-1)` with the exponent clamped at 16 and saturating
   multiplication; defaults `DEFAULT_MAX_AUTO_RETRIES = 3`,
   `DEFAULT_RETRY_BACKOFF = 500 ms`; `max_auto_retries == 0` disables retry (all
   asserted in `bridge.rs` unit tests). Progress is emitted as
   `backend://connection { state: "reconnecting", detail: "<string>" }` — I
   checked the payload is a string in the integration test and that
   `connection::RECONNECTING` is the pre-existing §3.4 state, not a new value.
   The end-to-end budget proof uses the new fake-backend seams: exactly two
   `reconnecting` announcements (`1/2`, `2/2`) and then
   `disconnected` with `auto-retry exhausted after 2 attempt(s)`, after which
   `send_request` is refused with "backend not connected". I independently
   confirmed the `--fail-start-once-marker` seam behaves as documented (first
   start rc 0, second start rc 69 before `ready`).
3. **Fresh reconnect + session-pump re-establishment.** `connect_live` always
   re-handshakes (`connect_with_bin_dir`), re-publishes `ready` with the fresh
   command list and calls `spawn_live_pumps` for the new pipeline, so
   `global_error_pump` / `disconnect_pump` broadcasts are re-subscribed.
   `live_auto_retry_recovers_the_session_after_an_unexpected_death` proves this
   the hard way: session 1 dies before its global-error frame (asserted empty),
   and after the retry a *session-scoped* `backend://backend_error` (no
   `requestId`) is delivered, which only the new pipeline's broadcast can
   produce, alongside fresh `ready`, status/delta/result for the new request.
   The `session_seq` / `link_lost_applies` guard is a real correctness fix for
   this path (a stale death notice from a replaced session can no longer tear
   down its successor), and it has a truth-table unit test; the pre-existing
   manual-reconnect test still passes.
4. **Thread-store temp-name uniqueness.** `write_atomic` now goes through
   `temp_path(dir, file_name)` producing
   `.<file>.<pid>.<AtomicU64 counter>.<nanos>.tmp` in the destination directory,
   so concurrent saves of the same thread id cannot share a temp path; the
   counter makes it structural (no `O_EXCL` race). Unit test covers 10 000
   distinct names that all live beside the target and look like temp files.
5. **Strengthened atomicity test.** The old test's atomicity claim was removed
   from its doc comment and replaced by two real proofs: an inode-change test
   (a plain in-place `fs::write` would fail it) and a 4-writer × 25-save
   concurrent rewrite against a continuously parsing reader that asserts each
   observed document is complete JSON whose title and payload come from the same
   writer, that every save succeeds, that no `.tmp` residue survives, and that
   the reader actually observed the snapshot (non-vacuous). The reader panics
   are joined, so a torn read fails the test.
6. **Gates + report.** Gates green (re-run above); report present at the
   required path and truthful about scope, counts and files.

Constraint audit:

- Unit tests for every behaviour live in `chibi-client` (inline `mod tests` in
  `request_pipeline.rs`, which is the existing convention for that file), bridge
  behaviour has both unit tests and `src-tauri/tests/shell_integration.rs`
  integration tests, diag uses `chibi_client::diag::append_client_event`. No UI
  work, no `commands.rs` edit, no commit.
- The un-plumbable command-level deadline is correctly *reported* rather than
  smuggled in: `Bridge::send_request_with_deadline` exists and is tested, and
  the report's Notes item 1 states the one-optional-argument follow-up for
  `commands.rs` — exactly what the task asked for.

## Issues

None blocking.

Non-blocking observations for the PM (no action required for this task):

- An *initial* connect failure still does not arm the bounded auto-retry
  (`run_actor`, `bridge.rs:1114-1122` only logs a diag line); retry is armed on
  unexpected death of a live session, which is what design-doc §9.3 describes.
  Worth a conscious decision later if a wedged adapter at launch should also
  self-heal.
- The zero-deadline rejection (`deadline must be greater than zero`) is extra
  behaviour beyond the DoD; it is harmless, tested, and does not touch the
  default path.
- `app_settings.rs` keeps its fixed `.tmp` name and `Tables.threads` keeps its
  per-request growth; both are pre-existing and out of this task's scope, and
  the report discloses them instead of silently changing them.

## Recommendations

None. The work is complete against the task; proceed to the PM's commit step
(no source changes are needed from an iteration).
