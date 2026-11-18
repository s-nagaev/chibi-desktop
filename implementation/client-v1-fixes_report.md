# Report: client-v1-fixes

## Model

Melious-hosted delegated executor (the sub-agent runtime does not expose its own
model name to the agent). No Claude/Anthropic model was used.

## Worktree

`/Users/sergio/Develop/personal/chibi-desktop-t9`, branch `client-v1-fixes`,
base `8f43287` (T4 on `main`). All edits, cargo runs, gates and tests were done
inside that worktree; `/Users/sergio/Develop/personal/chibi-desktop` was never
touched. No commit was made (the PM commits after review).

## Actions Taken

### 1. Opt-in per-request hard deadline (§9.1)

* `crates/chibi-client/src/backend_client.rs`: new terminal variant
  `BackendError::DeadlineExceeded { request_id, timeout }`. It can only ever be
  produced by the deadline helper, so the default path is unchanged.
* `crates/chibi-client/src/request_pipeline.rs`:
  * `pub async fn await_terminal_with_deadline(pipeline: Option<&RequestPipeline>,
    request_id: &str, result_rx: oneshot::Receiver<PipelineResult>,
    deadline: Option<Duration>) -> PipelineResult` — the wrapper the design doc
    asks for. `None` is a plain await of the oneshot (byte-for-byte the pre-9.1
    behavior, and the default — no implicit deadline anywhere). `Some(limit)`
    wraps it in `tokio::time::timeout`; on expiry it answers
    `DeadlineExceeded { request_id, timeout }` and, when a pipeline handle is
    given, best-effort sends the targeted `cancel` frame so the backend stops
    working on an answer nobody will read. A sender dropped unresolved still
    resolves as `BackendError::Broken` (new private `resolve_or_broken` helper),
    i.e. no change to the broken-pipe semantics.
  * `RequestPipeline::send_request_with_deadline(request, deadline)` — the
    handle-level convenience (submit + bounded await), for consumers that do not
    need the raw receiver.
  * Module docs gained a bullet for the deadline.
* `crates/chibi-client/src/lib.rs`: re-exported `await_terminal_with_deadline`.
* `src-tauri/src/bridge.rs`: `Bridge::send_request_with_deadline(spec, deadline)`
  plus `BridgeCommand::Send { deadline, .. }`. The terminal glue task became
  `forward_terminal(TerminalGlue { .. })` (a struct, so the argument-count lint
  stays silent) and applies the deadline through the chibi-client helper. A new
  explicit match arm maps `DeadlineExceeded` to a `backend://error` with code
  `deadline_exceeded` and a message naming the deadline; the connection state is
  deliberately untouched (a deadline is not a transport failure). `Bridge::send_request`
  delegates with `None`, so the default is unchanged. A `Some(Duration::ZERO)`
  deadline is refused before anything is sent (a caller bug, not a "give up
  immediately" request).

### 2. Bounded auto-retry with backoff (§9.3)

In `src-tauri/src/bridge.rs` (the bridge owns the connection state machine, and
§9.3 asks for the retry on unexpected death):

* `BridgeConfig` gained `max_auto_retries` (default `DEFAULT_MAX_AUTO_RETRIES = 3`)
  and `retry_backoff` (default `DEFAULT_RETRY_BACKOFF = 500 ms`) plus
  `with_auto_retry(max, backoff)`. `0` disables auto-retry (manual reconnect
  only).
* New pure helper `auto_retry_delay(attempt, base) = base * 2^(attempt-1)`, with
  the exponent clamped at 16 and saturating multiplication, so the curve grows
  exponentially and stays finite for any attempt count.
* `handle_link_lost` now: drops the dead session, publishes `disconnected`
  (unchanged §9.4 surface), then calls `auto_retry_or_exhaust`, which either
  arms the next attempt — emitting `backend://connection { state: "reconnecting",
  detail: "auto-retry N/max in <delay> ms: <reason>" }`, i.e. the existing
  payload contract with a string `detail` — or, once the budget is spent,
  settles on `disconnected` with `detail: "auto-retry exhausted after N attempt(s): <last failure>"`.
* Scheduling is non-blocking: each attempt gets a timer task that sleeps the
  backoff and then posts `BridgeCommand::AutoRetry { attempt, generation }` back
  to the actor, so a retry in flight never blocks user commands. `generation`
  stamps the timer; `cancel_auto_retry()` (called by shutdown, by a manual
  reconnect, and when the actor loop ends) bumps it and aborts the timer, so a
  queued tick can never resurrect a backend behind the user's back.
* Every successful connect resets the attempt counter, so each unexpected death
  gets a fresh budget.

### 3. Fresh reconnect with session-pump re-establishment (§9.3)

`connect_live` already re-handshakes, re-publishes `backend://ready` (fresh
advertised commands) and spawns a complete pump set for the new pipeline on every
connect; that is now proven rather than assumed (tests below), and the one
correctness hole left around it was closed:

* New `Actor::session_seq`, bumped by every successful connect and handed to that
  session's pumps. `BridgeCommand::LinkLost { reason, session }` carries it, and
  `handle_link_lost` acts only when `link_lost_applies(session, current_seq, has_live_session)`
  (new pure helper). A death notice that an old connection's pump had already
  queued while a newer session was being established can therefore no longer tear
  that newer session down — with auto-retry on by default this mattered, because
  a stale notice would have killed a healthy session and started a spurious retry
  cycle. Stale notices leave a `[client]` diagnostics line instead.

### 4. Thread-store temp-name collision fix (T4 review follow-up)

`src-tauri/src/thread_store.rs`:

* New `fn temp_path(dir, file_name)` used by `write_atomic`. The temp name is
  `.<file>.{pid}.{counter}.{nanos}.tmp`, with a process-wide `AtomicU64` counter:
  the counter alone makes the path unique inside one process (the old
  `pid + nanos` name could collide on this host, where clock granularity is about
  1 µs), the pid separates processes, the nanos value separates process
  restarts, and the temp file stays in the destination directory because a rename
  across filesystems is not atomic. No `O_EXCL`: uniqueness is structural, not
  racy.

### 5. Strengthened atomicity test (T4 review follow-up)

* `every_writer_gets_a_unique_temp_path` — 10 000 temp paths for the same thread
  id must all differ, sit beside the target and look like temp files.
* `save_publishes_by_replacing_the_snapshot_never_by_rewriting_it` (unix) — the
  directed half of the proof: the snapshot's inode must change on every save. A
  plain `fs::write` of the target would keep the old inode and fail this.
* `concurrent_rewrites_never_expose_a_torn_snapshot` — 4 writer threads × 25
  saves of the SAME thread id with distinct ~14 KB payloads, while a reader
  thread continuously parses the snapshot: every observed document must be
  complete JSON whose title and payload come from the same writer, every save
  must succeed (a rename race would surface here), and no `.tmp` residue may
  survive. The reader counts its observations so the test cannot pass vacuously.
* The old `save_is_atomic_and_leaves_no_temp_residue` test is kept (it pins
  overwrite semantics and no-residue) with its doc comment corrected: it no
  longer claims to prove atomicity — the two tests above do.

### 6. Fake backend seams for retry tests (`tests/fake_backend.py`)

* `--crash-on-prompt TEXT`: hard-exit (69) right after `status running` for a
  request whose prompt contains TEXT, normal behavior otherwise. A restarted
  process is healthy again, which is exactly the "flaky backend" the DoD
  suggests: the retry can be shown to land on a working session.
* `--fail-start-once-marker PATH`: create PATH on the first start and continue;
  exit 69 *before* the handshake `ready` when it already exists. Combined with
  `--crash-after-running` this makes every retry attempt fail, so exhaustion is
  provable end to end.
Both flags are documented in the module docstring and were smoke-tested directly
(`python3 tests/fake_backend.py --fail-start-once-marker …` → first start 0,
second start 69).

### 7. Tests added

chibi-client unit (`request_pipeline::tests`, default/opt-in/in-time/dropped-sender),
chibi-client integration against the real child process (deadline cuts off a
`--result-delay 1` backend at 100 ms while the no-deadline control waits its full
second), bridge unit (backoff curve, clamped exponent, config defaults, the
retry state machine: two announced attempts with growing delays then the
exhaustion event, and `0` = disabled; the stale-link-lost truth table), thread
store unit as described above, and three shell integration tests:
auto-retry recovers a full session (fresh `ready`, fresh status/delta/result, and
a session-scoped global error that only the NEW pipeline's broadcasts can
deliver), auto-retry budget bounds and reports exhaustion, and the bridge-level
opt-in deadline errors only its own request while the connection stays up.

## Files Created / Modified

Modified (all inside the worktree):

- `crates/chibi-client/src/backend_client.rs`
- `crates/chibi-client/src/lib.rs`
- `crates/chibi-client/src/request_pipeline.rs`
- `crates/chibi-client/tests/pipeline_integration.rs`
- `src-tauri/src/bridge.rs`
- `src-tauri/src/thread_store.rs`
- `src-tauri/tests/shell_integration.rs`
- `tests/fake_backend.py`

Created:

- `implementation/client-v1-fixes_report.md` (this file)

Nothing was committed; `git status` shows exactly the eight modified paths above
(plus the untracked task file). `src-tauri/src/commands.rs`, `app/`, `design/`
and the rest of `implementation/` are untouched.

## DoD Compliance

- [x] **Opt-in deadline wrapper (default none) with unit tests proving both
      default (no timeout) and opt-in (timeout fires) behavior** —
      `await_terminal_with_deadline` + `send_request_with_deadline`; 4 unit tests
      (`default_deadline_is_none_so_a_late_outcome_still_arrives`,
      `opt_in_deadline_reports_deadline_exceeded_for_a_silent_backend`,
      `opt_in_deadline_that_has_not_expired_resolves_the_real_outcome`,
      `dropped_sender_resolves_as_broken_with_and_without_a_deadline`) plus a
      chibi-client integration test against a real child process and a
      bridge-level integration test.
- [x] **Bounded auto-retry with exponential backoff + max attempts, tested
      (e.g. flaky fake backend)** — `auto_retry_delay` + `auto_retry_or_exhaust`
      + `handle_auto_retry` with `max_auto_retries`/`retry_backoff`; unit-tested
      for the curve, the defaults, the budget and the exhaustion report, and
      integration-tested with the flaky `--crash-on-prompt` backend (recovers)
      and the `--fail-start-once-marker` backend (exhausts after exactly 2
      announced attempts).
- [x] **Fresh reconnect re-establishes session pump; integration test proves
      events flow again after reconnect** —
      `live_auto_retry_recovers_the_session_after_an_unexpected_death` asserts the
      fresh handshake (`ready` count grows, `/help` re-advertised, `ready_info`
      present) and then that status, delta, result and the session-scoped
      `backend_error` all flow on the new session; the existing manual-reconnect
      test still proves the same for the user-driven path. The stale-link-lost
      guard (`link_lost_applies`) keeps a replaced session's pump from tearing
      the new one down.
- [x] **Thread-store temp-name uniqueness fix + strengthened atomicity test** —
      unique `temp_path` (pid + counter + nanos, same directory) and the three
      tests described in item 5.
- [x] **Gates green inside the worktree** — `cargo build --workspace` clean;
      `cargo clippy --workspace --all-targets -- -D warnings` clean (no new
      `#[allow]`, nothing silenced); `cargo fmt --all --check` clean;
      `cargo test --workspace` = **254 passed, 0 failed, 2 ignored** (both
      ignored tests are the pre-existing T2/T3 drift guards). Per target:
      chibi-client lib 136, chibi-client `pipeline_integration` 8,
      chibi-desktop lib 48, `shell_integration` 15, chibi-protocol 23 + 19 + 5.
      Baseline at T4 was 239 passed / 2 ignored, so +15 tests. The workspace test
      suite and `cargo test --test shell_integration` were re-run three extra
      times (stable), and no `fake_backend.py` child was left behind
      (`pgrep -fl fake_backend.py` empty).
- [x] **Report at `implementation/client-v1-fixes_report.md`** — this file.

## Notes

1. **Command-level deadline parameter NOT plumbed — needs a `commands.rs` edit,
   reported to the PM as instructed.** The `send_request` Tauri command builds
   `SendRequestSpec` from flat arguments (`src-tauri/src/commands.rs:561-577`), so
   exposing a `deadlineMs` argument to the frontend means editing `commands.rs`
   (forbidden by this task). What is in place instead: `Bridge::send_request_with_deadline`
   (bridge-level API, fully tested) and the chibi-client API. Adding the frontend
   parameter later is additive: one optional argument on the command plus a call
   to the existing bridge method. Task 6 (chat UI) is not blocked by this —
   nothing in v1 consumes a deadline today; the stall advisory covers the
   "long silence" UX.
2. **Timeouts on the deadline path.** The expiry cancels best-effort through the
   pipeline (`cancel` frame) and reports `deadline_exceeded`; if the cancel
   cannot reach a dead backend, the deadline verdict still stands (documented in
   `await_terminal_with_deadline`). The pipeline-level pending entry is retired by
   the resulting `error { cancelled }` frame, or by the broken-pipe path — no
   leak either way.
3. **Retry semantics chosen:** auto-retry only after an *unexpected* death (the
   link-lost notice); shutdown never schedules one, and a manual reconnect
   cancels a pending one. The `disconnected` event is still emitted immediately
   on death (so the frontend still learns the truth instantly) and is followed by
   the `reconnecting` progress events — matching the §3.4 state machine order.
4. **Pre-existing behaviour left alone (not in scope, not regressions):**
   `app_settings.rs` still uses a fixed `.tmp` name for its atomic save (the T4
   review noted the two different strategies); `Tables.threads` still drops its
   per-request entries only at session teardown (the T4 reviewer called the growth
   negligible). Both are worth a follow-up decision by the PM, not a silent fix in
   this task.
5. **Verification discipline:** every DoD claim above was produced by running the
   gate in the worktree; the integration tests genuinely spawn the vendored
   `fake_backend.py` through the `CHIBI_FAKE_BACKEND` seam (they are serialized by
   the existing `SERIAL` mutex because that seam is process-global).
