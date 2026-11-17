# Task: Client crate + Tauri bridge — model plumbing and models discovery

## Status
COMPLETED

## Description
Extend `crates/chibi-client` and `src-tauri` (repo /Users/sergio/Develop/personal/chibi-desktop, branch feat/model-selection, HEAD ed2f006) to (a) fix the compile break T3 introduced, (b) forward the model selection, (c) expose models discovery to the UI.

1. `crates/chibi-client/src/request_pipeline.rs`:
   - Fix E0063: add `model: Option<String>` to `RequestArgs` (builder setter, skip-none serialization).
   - Fix E0004: non-exhaustive match handling new `ClientMessage::Models` (send path) and `ServerMessage::ModelsResult` (receive path).
   - Add a models-result channel mirroring the existing `cwd_tx`/`agent_tx` pattern (~lines 500-508): `ModelsResult` parsed → forwarded as an event to the bridge.
   - Store advertised `Capabilities`; extend the `commands()` accessor pattern with a `models_capability()` (bool) accessor so the client only sends `Models` frames when the backend advertised `capabilities.models` (backend REJECTS unknown message types with an error frame — do NOT send models requests unconditionally).
   - Add the `Models { request_id, thread_id: Option<i64> }` send path (a `Command` variant + send_frame).
2. `src-tauri/src/bridge.rs`:
   - `SendRequestSpec` (line ~200-207) gains `model: Option<String>`; set it on `RequestArgs` at the frame-builder call site (~912-921) via the new setter.
   - Ready handling (~241-244, ~718-721): carry the models capability through `ReadyInfo`.
   - New Tauri event `backend://models` mirroring the existing `backend://cwd` event wiring (~663-670): emitted when the pipeline forwards a models result.
   - New bridge command `list_models(thread_id: Option<i64>)` mirroring `get_cwd` (~1010-1035): capability-gated (returns an error result when `capabilities.models` is false), sends the Models frame, waits for the correlated models result with the same deadline pattern as get_cwd.
   - `BridgeMode::Mock`: add a `list_models` arm mirroring the Mock `handle_get_cwd` branch (~1008-1034) returning a small canned list (e.g. two entries, one active) with `models: true` capability in Mock ready.
3. `src-tauri/src/commands.rs`: register `list_models` invoke command (mirror get_cwd ~591+); extend `send_request` (~561) to accept `model: Option<String>` and pass into the spec.
4. `tests/fake_backend.py`: add a `models` handler (capability-gated like `handle_get_cwd` at ~467-490): validates request_id, replies `models_result` with 2-3 entries (one `active: true`), plus a malformed `models` without request_id → error frame scenario.
5. Tests: unit tests for RequestArgs model setter + frame serialization (model omitted when None, present when Some); pipeline test: ModelsResult forwarded to the models channel; bridge-level test for list_models happy path + capability-ungated error path (use existing test harness patterns; the repo has tests for get_cwd — mirror them).
6. Gates: `cargo build`, `cargo clippy --all-targets -- -D warnings`, `cargo fmt --check`, `cargo test` (workspace: chibi-protocol + chibi-client + the Tauri crate), `pytest tests/` (fake_backend suite) if such a pytest target exists (check how fake_backend tests are run; if it is driven by Rust integration tests, cover it there).
7. Do NOT touch `app/` (frontend, that is T5) or `crates/chibi-protocol` (T3, already committed). Do NOT commit. Do NOT modify model-selection/ artifacts.

## Dependencies
- protocol-crate-models_report.md (T3 result) + crates/chibi-protocol @ ed2f006 (Request.model, Models/ModelsResult, Capabilities.models)
- request_pipeline.rs RequestArgs (~177-191), frame builder (~856-865), channels (~500-508), parse_frame (~1157-1173)
- bridge.rs: SendRequestSpec ~200, ReadyInfo ~241, ready wiring ~718, cwd event ~663, get_cwd ~1010, Mock ~1008
- commands.rs: send_request ~561, get_cwd ~591
- tests/fake_backend.py: handle_get_cwd ~467
- plan.md T4 section

## Definition of Done
- [ ] Workspace compiles again (E0063/E0004 fixed)
- [ ] RequestArgs.model forwarded end-to-end into ClientMessage::Request, omitted when None
- [ ] list_models command (capability-gated) + backend://models event + Mock arm
- [ ] ReadyInfo carries models capability
- [ ] fake_backend.py handles models (+ malformed scenario), tests cover happy + error paths
- [ ] All gates green: build, clippy -D warnings, fmt, cargo tests, fake_backend-driven tests
- [ ] No changes in app/ or crates/chibi-protocol; nothing committed
