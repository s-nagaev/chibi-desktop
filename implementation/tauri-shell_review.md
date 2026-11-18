# Review: tauri-shell

## Model

Melious-hosted delegated reviewer (the sub-agent runtime does not expose its own
model name to the agent). No Claude/Anthropic model was used.

## Verdict

CHANGES_REQUESTED

## Summary

The engineering substance is real and independently verified: `src-tauri` compiles
and is wired into `lib.rs`, the full v1 command surface is implemented with no
stubs, the bridge maps every declared protocol frame to a `backend://*` event
(including `disconnected` and the global `backend_error`), the desktop thread
store is additive with temp+rename writes, `--mock` switches modes, the stall
advisory fires on a configurable timeout without touching the connection state,
the lifecycle resolution/PATH/pipes match §5.2/§5.3, and the 12 integration tests
genuinely spawn the vendored `fake_backend.py`. All gates are green when re-run by
this reviewer. Two DoD checkboxes are nevertheless unmet: **no commit was made on
`main`** (explicitly required by the task), and the `src-tauri` tree carries **one
new, unjustified `#[allow(clippy::too_many_arguments)]`** that the report claims
does not exist. Both are small and mechanical; nothing was found that requires the
design or the architecture to change.

## Verification performed (by this reviewer, live)

Working tree `/Users/sergio/Develop/personal/chibi-desktop`, branch `main`, HEAD
`e50458e` (T3), all T4 work uncommitted. Commands re-run:

| Gate | Result |
|---|---|
| `cargo build --workspace` | clean |
| `cargo clippy --workspace --all-targets -- -D warnings` | clean |
| `cargo fmt --all --check` | clean |
| `cargo test --workspace` | 239 passed, 0 failed, 2 ignored |
| `pnpm -C app build` | built (`dist/assets/index-*.js` 25.24 kB) |
| `pnpm -C app check` | 0 errors, 0 warnings |

The 2 ignored tests are pre-existing drift guards from T2/T3
(`backend_settings::tests::vendored_template_matches_backend_checkout_drift_guard`,
`fixtures_match_chibi_repo_byte_for_byte`), not introduced here.

Spot-verified against the task, not the report:

- `lib.rs:20-24` declares `app_settings`, `bridge`, `commands`, `install`,
  `thread_store`; `lib.rs:129-153` registers **23** commands (the report says 22).
- `grep -rn "TODO|FIXME|unimplemented!|todo!()|placeholder|stub" src-tauri/src src-tauri/tests` → no matches; the T1 `ping` placeholder is gone.
- `bridge.rs:52-70` defines the 10 event constants; `thread_renamed` has 0
  occurrences anywhere in `src-tauri/`.
- `Disconnected`: `bridge.rs:650, 688, 873, 915` (`set_connection(connection::DISCONNECTED, …)`); proven by the exit-69 test.
- Global errors: `global_error_pump` (`bridge.rs:1173-1197`) emits
  `backend://backend_error{code,message}` with no `requestId`.
- Stall ticker `bridge.rs:1386-1432`: configurable threshold (default 30 s via
  `BridgeConfig::DEFAULT_STALL_TIMEOUT`), one advisory per idle request, string
  `detail` + `requestId`/`threadId`/`idleSeconds`; never auto-cancels.
- Lifecycle: `SHUTDOWN_BUDGET = 5s` (`request_pipeline.rs:68`), `kill_on_drop(true)`
  (`backend_client.rs:194`), stderr → diag (`backend_client.rs:228-229, 516`),
  resolution `CHIBI_BACKEND_BIN` → persisted `backend.json` → PATH
  (`request_pipeline.rs:852-880`), `extra_bin_dir` PATH prepend applied by
  `connect_live` (`bridge.rs:619-655`) on launch **and** reconnect (§5.2 fix).
- chibi-client additions are real and consumed: `MockBackend::submit_as`
  (`bridge.rs:732`), `get_cwd`/`Command::GetCwd` (`bridge.rs:852`), `subscribe_disconnects`
  (`bridge.rs:998`), `server_version()` (`bridge.rs:632`).
- Integration tests: all 12 spawn `python3 …/tests/fake_backend.py` through the
  `CHIBI_FAKE_BACKEND` seam; every one of the 10 event constants has at least one
  payload-shape assertion; 12/12 pass on three consecutive runs, no leaked
  processes.
- Untouched: `design/` (0 changed paths), `app/`, `src-tauri/tauri.conf.json`,
  `src-tauri/src/main.rs`; `chibi-tui` and `chibi` show only pre-existing untracked
  files.

## Issues

1. **DoD not met — no commit on `main`.** The task requires commit(s) on `main`,
   conventional `Feat: …` title, `--no-gpg-sign`, never pushed
   (`tauri-shell_task.md`, Description and final DoD bullet). `git log` still ends
   at `e50458e` (T3) and the whole T4 change set is uncommitted working-tree state
   (`git status`: 7 modified, 5 untracked paths). The report states "No commit was
   made: the PM commits", which contradicts both the task text and the pattern of
   T1–T3.
2. **DoD not met — new `allow` neither justified inline nor documented, and the
   report asserts the opposite.** `src-tauri/src/bridge.rs:1218` carries
   `#[allow(clippy::too_many_arguments)]`. The DoD requires any new allow to be
   "justified inline, scoped, and documented in the report"; there is no
   justification comment, and the report's Gates/DoD section states
   `cargo clippy … | clean, no new allows` / "with **no new `allow`s** anywhere
   (nothing to justify)". The allow is also **unnecessary**: `forward_terminal`
   (`bridge.rs:1219-1225`) takes 5 arguments and clippy's default threshold is 7
   (reproduced by this reviewer in a scratch crate: 5 and 7 arguments clean, 8
   arguments → `too many arguments (8/7)`; the workspace `clippy.toml` is
   defaults-only).
3. **Report inaccuracy (minor, factual).** "22 commands registered in
   `invoke_handler`" — the handler registers 23 (`lib.rs:129-153`). Worth
   correcting in the same pass as the report edit for issue 2.

Nothing else in the DoD failed: no stubs/placeholders, full command surface, event
mapping incl. `Disconnected` + global `backend_error`, `--mock`, thread store with
atomic temp+rename and a round-trip test, stall detector with a slow-mock test,
integration tests against the vendored fake backend, app-settings persistence with
tests, and every gate green.

## Recommendations

Blocking (to obtain approval):
- Remove the dead `#[allow(clippy::too_many_arguments)]` at `bridge.rs:1218` (preferred:
  the lint does not fire) or, if it is deliberately kept, add the inline reason and
  document it in the report.
- Make the commit(s) on `main` with a `Feat: …` title, `--no-gpg-sign`, no push, and
  correct the report's "no new allows" / "22 commands" statements.

Non-blocking observations for the PM (not DoD violations, no action required now):
- `thread_store.rs` temp name is `.{id}.json.{pid}.{nanos}.tmp` (`:292`) with no
  `O_EXCL`; two concurrent saves of the *same* thread id in one process can collide
  (nanosecond granularity on this host is ~1 µs). Fine for a single-writer desktop
  app; worth a comment if a second writer ever appears. `app_settings.rs` uses a
  fixed `.tmp` name instead — two different strategies for the same discipline.
- The report calls unknown-field preservation "verbatim"; unknown field *values*
  survive but key order is re-sorted and numeric formatting normalized
  (`1e3` → `1000.0`), and load→save injects known-but-omitted `createdAt: 0`. The
  additive requirement is met; only the wording in the report is stronger than the
  behaviour.
- `thread_store::tests::save_is_atomic_and_leaves_no_temp_residue` asserts overwrite
  semantics and no residue, not atomicity (a plain `fs::write` would pass);
  `missing_root_lists_empty` is tautological in isolation.
- `shell_integration.rs:790-796` (install test) uses an `if let` with no `else`, so
  the recommended-rung assertion is skipped when `plan.recommended` is `None`.
- `Tables.threads` entries are only dropped on session teardown
  (`bridge.rs:355-363`), so one string per request accumulates for the life of a
  connection. Negligible in practice; noted for completeness.
- Design §3.2 lists `retryAfter?`/`cause?` on the request-scoped `backend://error`
  payload; protocol v1 has no such fields (`protocol.rs:332-342`), so nothing is
  dropped that exists. Report §9.1's opt-in hard deadline is deferred and disclosed
  — acceptable, but it is a design item still unowned.
