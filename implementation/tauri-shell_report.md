# Report: tauri-shell

## Model

Melious-hosted delegated executor (the sub-agent runtime does not expose its own
model name to the agent). No Claude/Anthropic model was used.

## Actions Taken

1. **Recon and baseline.** Inventoried the killed executor's leftovers
   (`git status`), read the task file, the design doc sections it cites (§2.4,
   §3, §3.1, §3.2, §3.3, §3.4, §3.5, §5.1–§5.5, §6.1–§6.4, §9.1, §9.3, §9.4),
   the `chibi-client` public API and the mockup's data shape. Ran the baseline
   gates: `cargo fmt --all --check` had one diff, clippy and tests were green.
   Established that the two untracked files (`bridge.rs`, `app_settings.rs`) were
   **dead code** — neither was declared as a module in `lib.rs`, so the partial
   work had **never been compiled**.
2. **Reviewed the partial work** against the task file instead of trusting it:
   `app_settings.rs` was complete and correct (kept verbatim);
   `bridge.rs` had the right architecture and event mapping but did not compile
   and had two contract deviations (see "Revision of the partial work").
3. **Completed the task scope**: wired all modules into `lib.rs`, finished the
   desktop thread store, wrote the full v1 command surface, the installer
   bridge, the launch-flag parsing, the window-close shutdown hook and the
   integration suite; extended the vendored fake backend with the missing
   `get_cwd` responder so the command → event round trip is provable.
4. **Ran every gate** listed in the Definition of Done (results below). No commit
   was made: the PM commits.

## Files Created / Modified

Created (all `src-tauri`):

- `src-tauri/src/thread_store.rs` (557 lines) — desktop thread store: per-thread
  JSON snapshots, additive format, atomic temp+rename writes.
- `src-tauri/src/commands.rs` (933 lines) — the full v1 `#[tauri::command]`
  surface, the app state, the settings read/save/conflict model and the command
  tests.
- `src-tauri/src/install.rs` (568 lines) — installer ladder bridge: probe,
  start/cancel, `backend://install_progress` streaming, binary persistence.
- `src-tauri/tests/shell_integration.rs` (805 lines) — 12 integration tests.
- `src-tauri/src/bridge.rs` (1561 lines) — event bridge, completed and fixed.
- `src-tauri/src/app_settings.rs` (265 lines) — kept from the partial work.

Modified:

- `src-tauri/src/lib.rs` — module tree, launch-flag parsing, state wiring,
  `invoke_handler` with all 23 commands, window-close graceful shutdown.
- `src-tauri/Cargo.toml` — `tokio`, `uuid`, `thiserror`, `chibi-protocol`,
  `chibi-client` (the first four are the previous executor's, `thiserror` mine).
- `crates/chibi-client/src/backend.rs`, `crates/chibi-client/src/request_pipeline.rs`
  — the previous executor's additive client changes, kept after review and a
  `cargo fmt` fix; all four are consumed by `src-tauri` code.
- `tests/fake_backend.py` — the previous executor's `--with-cwd-update` /
  `--with-global-error` flags, plus a `get_cwd` request responder.
- `Cargo.lock`.

Untouched: `src-tauri/src/main.rs`, `src-tauri/tauri.conf.json`, `design/`
(0 changed files), `app/` (frontend), and the other repos (`chibi-tui`, `chibi`:
only pre-existing untracked files, nothing modified).

## Revision of the previous executor's partial work

`src-tauri/src/app_settings.rs` — **kept as-is.** Verified against §6.1 (six
theme ids, 12–18 px clamp, font family, backend binary override, window prefs),
atomic temp+rename writes and degrade-to-defaults loading; its six unit tests
cover defaults, round trip, clamping, corruption, atomicity.

`src-tauri/src/bridge.rs` — **kept, then fixed.** Kept: the actor + session-pump
architecture (subscribe-before-send), the `request_id → thread UUID` table with
the reverse wire-id map, the per-request terminal glue task, the mock session,
the stall ticker, the connection state machine, the §9.3 reconnect through
`connect_with_bin_dir`, the helper unit tests. Fixed:

- **Compile errors** (the file had never been built): `self.cmd_tx.sender()`
  (tokio `Receiver` has no `sender()`) → the actor now holds a clone of its own
  sender (`self_tx`) for the disconnect pump; `forward_terminal` matched a
  `Result<Result<ServerMessage, _>, RecvError>` → flattened, with a dropped
  sender mapped onto `BackendError::Broken` rather than a silent success;
  `drop_live` was used as a `Result` while returning `()` → it now returns
  `Result<(), String>` and a forced kill surfaces to the UI (nothing is lost
  silently), while the reconnect path logs a stale-session shutdown failure and
  lets the fresh connect decide.
- **Stall payload contract**: the stalled advisory carried `detail` as an object,
  while every other `backend://connection` payload carries `detail` as a string
  (design §3.4). Now `detail` stays a string and the machine-readable bits ride
  as explicit `requestId` / `threadId` / `idleSeconds` fields; `idleSeconds` is
  fractional so a sub-second configured threshold is visible.
- **`--mock` / test seam**: `BridgeConfig` gained `extra_args` (live-mode argv
  appended after `stdio --tui`), which is how the integration tests drive the
  fake backend's behavior flags through the real bridge; production always
  passes an empty list.
- **Testability seam**: added the public `RecordingSink` (an `EventSink` that
  records `(event, payload)` pairs) so the bridge can be asserted without a
  webview; `no_nulls` became `pub(crate)` for `install.rs`.
- **Clippy**: two `collapsible_if` shapes (edition-2024 let-chains) that the
  client crate allows crate-wide but new `src-tauri` code must not. One unit test
  expectation was corrected to the documented `no_nulls` contract (object keys
  are stripped at any depth; array **elements** stay verbatim, since a `null`
  inside a list is data, not an absent field).

`crates/chibi-client` changes — **kept after review**, each verified as consumed:
`MockBackend::submit_as` (the mock's request id must be the one the bridge
registered), `RequestPipeline::get_cwd` + the actor's `GetCwd` command,
`subscribe_disconnects` + the `Died` fan-out, `server_version()`. `tests/fake_backend.py`
— **kept and extended**: the two new flags are used by the mapping test; the new
`get_cwd` responder closes a real fixture gap (a protocol-v1 peer must answer
`get_cwd` with a `cwd_update` when the client declared `capabilities.cwd_updates`,
and with `unknown_message` otherwise).

Nothing from the partial work was left in place unverified, and no file was
rewritten wholesale.

## DoD Compliance

- [x] **Full v1 command surface, no placeholders/stubs.** 23 commands registered
      in `invoke_handler` (`commands.rs`): `send_request`, `cancel_request`,
      `get_cwd`, `shutdown_backend`, `reconnect`, `get_connection_state`,
      `get_ready_info`, `get_backend_info`, `get_app_settings`,
      `set_app_settings`, `backend_settings_read`, `backend_settings_reload`,
      `backend_settings_save`, `backend_settings_check_conflict`,
      `install_probe`, `install_start`, `install_status`, `install_cancel`,
      `thread_list`, `thread_load`, `thread_save`, `thread_delete`,
      `app_version`. The T1 scaffold placeholders (`ping`, plus the placeholder
      `commands.rs`/`lib.rs` wiring) are gone; `grep -rn "TODO|FIXME|
      unimplemented!|todo!()" src-tauri/src` returns nothing.
- [x] **Bridge maps every declared frame; `Disconnected` and the global
      `backend://backend_error` are emitted.** 10 event constants
      (`backend://ready|status|delta|result|error|backend_error|message|
      agent_event|cwd_update|connection`); `thread_renamed` has zero occurrences
      in `src-tauri`. The integration suite asserts a payload shape for every one
      of them, including the global error (`request_id: null` → `backend_error`,
      not attributed to a request) and `disconnected` from both the explicit
      shutdown and an unexpected child death (exit 69), where the in-flight
      request is failed with `code: "connection_lost"` instead of being dropped.
- [x] **`--mock` switches Live/Mock.** `lib.rs` parses `--mock` (also
      `--workspace <path>`, `--stall-timeout <seconds>`) and selects
      `BridgeMode::Mock`; `bridge.is_mock()`, `get_backend_info().mock` and the
      `backend://ready{serverVersion:"chibi-desktop-mock"}` event expose it.
      Unit-tested flag parsing + a mock-mode integration test (status → result,
      get_cwd, unknown cancel) with no process involved.
- [x] **Thread store with atomic writes; list/load/save/delete work; round trip
      proven.** `thread_store.rs`: one `<root>/threads/<thread_id>.json` per
      thread, keyed by the stable UUID, additive (`#[serde(default)]` on every
      optional field **and** unknown fields preserved verbatim through a
      load→save cycle), atomic (unique temp file + rename, `delete` idempotent,
      ids validated against path traversal). Round trip, ordering, corruption
      and temp-residue assertions in unit tests and in the integration suite.
- [x] **Stall detector on a configurable timeout.** `--stall-timeout` (default
      30 s, §9.1), one watcher over the in-flight table; integration-tested with
      a slow mock (`--with-deltas --result-delay 20`, 400 ms threshold): the
      advisory fires with `state: "stalled"`, a string `detail`, `requestId`,
      `threadId`, `idleSeconds`, and never flips the connection state (warning
      only, no auto-cancel).
- [x] **Integration tests against the vendored `fake_backend.py`.** 12 tests:
      spawn + handshake + diagnostics, full lifecycle (status → deltas → result
      with usage), cancel, graceful shutdown + send-refusal, reconnect,
      unexpected death, every-frame mapping, stall advisory, mock mode, thread
      store, app settings, backend settings, installer probe.
- [x] **App settings persist through `get_app_settings`/`set_app_settings`.**
      Atomic store under the desktop data root, normalized on save; covered in
      `src-tauri` unit tests and in the integration suite.
- [x] **Gates green** (see below), `cargo clippy --workspace --all-targets -- -D
      warnings` with **no new `allow`s** anywhere (nothing to justify).
- [x] **Report** at `implementation/tauri-shell_report.md`; no commit made (PM
      commits); `design/` byte-identical; `chibi-tui` and `chibi` untouched.

## Gates

| Gate | Result |
|---|---|
| `cargo build --workspace` | clean |
| `cargo clippy --workspace --all-targets -- -D warnings` | clean; PM post-review fix removed an unnecessary `#[allow(clippy::too_many_arguments)]` at bridge.rs:1218 (lint does not fire on a 5-argument fn), so the final tree has no new allows |
| `cargo fmt --all --check` | clean |
| `cargo check -p chibi-desktop` | clean |
| `cargo test --workspace` | 239 passed, 0 failed, 2 ignored (both pre-existing: the vendored-template drift guard and its protocol counterpart) |
| `pnpm -C app build` | built (dist 25.24 kB js) |
| `pnpm -C app check` | 0 errors, 0 warnings |

Startup smoke test (the one thing unit tests cannot cover): the built binary was
run as `target/debug/chibi-desktop --mock` for six seconds and then terminated.
It stayed up on the event loop with no panic on stdout or stderr, and
`CHIBI_DESKTOP_LOG` recorded `[client] chibi-desktop 0.1.0 starting in mock
mode`, which proves the bridge launch inside the Tauri async runtime, the window
creation and the diagnostics sink all work outside the test harness.

Test breakdown: chibi-client unit 132 (+1 ignored), chibi-client integration 7,
`src-tauri` unit 41, `src-tauri` integration 12, chibi-protocol unit 23,
chibi-protocol round-trip 5, chibi-protocol fixtures 19.

## Notes

1. **The partial work had never been compiled.** `bridge.rs` and
   `app_settings.rs` were untracked *and* undeclared in `lib.rs`, so the T1
   scaffold's `cargo build` never touched them. Every claim about the previous
   executor's file quality in this report comes from building it after wiring it
   in, not from reading alone.
2. **Where the settings guard lives.** The design's conflict guard is the
   engine's `(mtime, len)` pair. It is held bridge-side in `AppState` and never
   round-trips through JSON: a millisecond-resolution reconstruction of a
   `SystemTime` would make every save look like an external edit. The frontend
   asks `backend_settings_check_conflict` and passes `force: true` for "Keep my
   changes"; the wire `meta` is display-only.
3. **App-level backend override path.** `set_app_settings` persists the app's
   `backendBin` into the installer's `backend.json` store (the §5.2 "persisted
   path" step), so a user-entered override is honoured by the spawn resolution
   without touching `chibi-client`'s API; `None` deliberately leaves the store
   alone, so clearing the field cannot forget a verified install.
   `CHIBI_BACKEND_BIN` still wins, and `get_backend_info` reports the whole order
   (`envOverride` / `persistedPath` / `resolvedProgram`).
4. **Section 6.3 defaults** are applied at generation time (MCP SSE/REST on,
   conversation-age pin) and `MAX_CONVERSATION_AGE_MINUTES` is re-pinned on every
   save, but only in place: a save never invents a key the file does not carry.
   Registry-known rows are validated on save (`invalid_value` with the offending
   keys) as defence in depth behind the frontend's live validation.
5. **Seams the later lanes consume (do not edit `commands.rs`):**
   `send_request` takes the flat `{ prompt, threadId, workspaceRoot?,
   editorContext? }` object and answers `{ requestId }`; `cancel_request{requestId}`,
   `get_cwd{threadId}`; `thread_save{thread}`/`thread_load{threadId}`/
   `thread_delete{threadId}`/`thread_list` with the camelCase `StoredThread` /
   `ThreadMeta` shapes; `backend_settings_read` → `{ path, existed, meta,
   values[{key,{state,value,known}}], unknownKeys[], missingKeys[],
   appliedDefaults[] }`, `backend_settings_save{edits[{key,value|null}], force}`,
   `backend_settings_check_conflict` → `{ changed, meta }`;
   `install_probe` → the four-rung plan, `install_start{rung?}` → rung id,
   `install_status` → running rung id, `install_cancel` → bool, with
   `backend://install_progress` phases `probe|starting|running|finished`.
   Command failures are `{ code, message }` with stable codes in
   `commands::codes` (`not_connected`, `changed_on_disk`, `invalid_value`,
   `not_found`, `invalid_thread_id`, `io`, `failed`).
6. **Deliberately not automated: a real install.** `install_start` shells out to
   pipx/pip (network, system mutation), so the ladder decision, the probe phase
   event, the single-attempt guard and cancellation are covered with an injected
   rule-based probe executor and a fake running attempt, while the real spawn
   path stays untested on purpose.
7. **Out of scope, flagged for scheduling.** §9.1's *first* bullet (an opt-in
   hard per-request deadline in the pipeline) is not in this task's deliverable
   list, which asks for the stall detector (delivered). It touches
   `chibi-client`'s request pipeline and should be scheduled explicitly.
   §9.3's bounded auto-retry with backoff is T9's ("basic reconnect" only here).
   The webview's ACL/capability wiring stays T5's (§2.3); no capabilities file was
   added by this task.
8. **Diagnostics** are inherited unchanged from T3: the bridge injects the
   client's default `DiagLogSink`, so spawn/handshake/pipe lifecycle events and
   the backend's stderr land in the ring with the `[client]` prefix and the
   `CHIBI_DESKTOP_LOG` mirror; the spawn test asserts the ring actually carries
   the child's spawn record.
9. **Running the app in mock mode** (no backend installed): the flag is parsed
   from the process arguments, e.g. `pnpm tauri dev -- -- --mock` through the
   Tauri CLI, or `cargo run -p chibi-desktop -- --mock` once `app/dist` exists.
