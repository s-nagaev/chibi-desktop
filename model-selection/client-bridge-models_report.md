# Report: client-bridge-models

## Model
Claude (executor for T4, per PM thread assignment)

## Actions Taken

### 1. `crates/chibi-client/src/request_pipeline.rs` (compile break + model plumbing)
- **E0063 fixed**: `RequestArgs` gained `model: Option<String>` plus the builder setter `RequestArgs::model(impl Into<String>)`; `None` keeps the frame byte-identical to the pre-model shape.
- **Frame construction extracted** into the pure helper `request_message(&RequestArgs, &str) -> ClientMessage` (previously inline in `handle_send`), so the serialized request shape is unit-testable without a backend. `handle_send` now calls it and the frame carries `model: args.model`.
- **E0004 fixed**: `dispatch_frame` handles `ServerMessage::ModelsResult { request_id, models, default }`, fanning it out to a new models broadcast. No pending entry is touched (the frame answers a standalone `models` request, which registers no correlation entry).
- **New `ModelsResultUpdate { request_id, models, default }`** public type and a `models_tx` broadcast channel mirroring `cwd_tx`/`agent_tx`, with `subscribe_models()`.
- **Advertised capabilities are stored**: the handle keeps the `Ready` frame's `Capabilities` block; the accessors are now the single source of truth (`commands()` reads `capabilities.commands`, new `models_capability() -> bool` reads `capabilities.models`). The former duplicated `commands` field was dropped.
- **Send path**: new `Command::Models { request_id, thread_id }` + `handle_models` (write the frame, no correlation entry) + `RequestPipeline::request_models(request_id, thread_id: Option<i64>)`, documented as fire-and-forget with the caller's obligation to gate on `models_capability()` first (an unadvertised message type is rejected by the backend with an error frame).
- Module doc gained a bullet describing the models catalog channel and the capability gate.

### 2. `src-tauri/src/bridge.rs`
- **Wire types** (camelCase, like the rest of the bridge): `ModelWire` (`name`, `provider`, `displayName`, `active`, `imageGeneration`), `DefaultModelWire` (`provider`, `model`), `ModelsCatalog { models, default }` with `From<ModelsResultUpdate>`.
- `SendRequestSpec` gained `#[serde(default)] model: Option<String>`; `handle_send` destructures it and sets it on `RequestArgs` via the new setter.
- `ReadyInfo` gained `models: bool`; `publish_ready` emits it in the `backend://ready` payload. Live value comes from `pipeline.models_capability()`, the mock session advertises `true`.
- **New event `EVENT_MODELS = "backend://models"`** with a `models_pump` in `spawn_live_pumps` mirroring `cwd_pump`; the payload is `{ models: [...], default: {...} }` (`default` omitted when absent, per the `no_nulls` convention).
- **New bridge command** `Bridge::list_models(thread_id: Option<&str>) -> Result<ModelsCatalog, String>` + `BridgeCommand::ListModels` + `Actor::handle_list_models`:
  - capability-gated: a session whose ready frame did not advertise `capabilities.models` fails with `backend does not advertise the models capability` and puts no frame on the wire;
  - subscribes to the models broadcast **before** sending (subscribe-before-send rule), mints a request id, sends `Models` with the wire thread id derived from the frontend UUID, and waits for the correlated `models_result` under a 5 s deadline (`MODELS_ANSWER_TIMEOUT`, `await_models_answer`), which skips answers for foreign ids;
  - `BridgeMode::Mock` arm mirrors `handle_get_cwd`: emits the canned catalog on the same event contract and returns it (`mock_models_catalog`: two entries, first one active, one image model, plus a mock default).
- New `MODELS_UNSUPPORTED` message constant, `models_payload`, `mock_models_catalog`, `await_models_answer` helpers.

### 3. `src-tauri/src/commands.rs` + `src-tauri/src/lib.rs`
- `send_request` gained `model: Option<String>` and passes it into the spec (the frontend may omit it: Tauri treats a missing `Option` arg as `None`, exactly like `workspaceRoot`/`editorContext` today).
- New `list_models(thread_id: Option<String>)` command returning `ModelsCatalog`, registered in `invoke_handler` next to `get_cwd`.

### 4. `tests/fake_backend.py`
- `models` handler (capability-gated like `handle_get_cwd`): validates the mandatory `request_id` (missing/empty → global `malformed_request` error), tolerates an absent `thread_id`, and answers `models_result` with the deterministic `MODELS_CATALOG` (three entries, exactly one `active`, one `image_generation`) plus `MODELS_DEFAULT`.
- `ready_frame()` now advertises `capabilities.models: true` (matching chibi@777079b); new `--without-models-capability` flag withholds it, which is the seam that makes the client-side gate provable.
- The result frame now echoes the request's `model` when it carried one (`selected_models` map), so a selection can be proven to have travelled the whole way; without a selection the value stays `gpt-example` as before.
- Module docstring updated (models request/answer contract, new flag).

### 5. Tests (16 new)
- `request_pipeline.rs` unit (3): `request_frame_carries_the_model_override_only_when_selected` (key omitted when unset, present when set, round-trips back into `ClientMessage::Request`), `models_result_dispatch_never_resolves_pending`, `models_result_dispatch_ignores_a_pending_id_collision`.
- `crates/chibi-client/tests/pipeline_integration.rs` (3): `request_model_override_reaches_the_backend` (fake backend echoes the selection; control request without a selection answers the default), `models_capability_and_catalog_request_round_trip`, `models_capability_is_false_when_the_backend_lacks_it`.
- `bridge.rs` unit (4): `send_request_spec_carries_the_selected_model_or_none`, `models_catalog_maps_the_wire_update_and_the_mock_is_shape_identical`, `await_models_answer_skips_foreign_ids_and_respects_the_deadline` (foreign id skipped, deadline, closed channel), `ready_payload_carries_the_models_capability`.
- `src-tauri/tests/shell_integration.rs` (3 new + 2 extended): `live_list_models_returns_the_catalog_and_emits_the_event`, `live_list_models_is_refused_when_the_capability_is_missing` (also proves nothing went on the wire: no catalog event, no `unknown_message` global error, connection stays up, requests keep working), `live_request_forwards_the_selected_model_to_the_backend`; the mock-mode test now also covers the mock `list_models` arm and the mock ready flag.
- `src-tauri/tests/fake_backend_models.rs` (new file, 3 tests): drives `tests/fake_backend.py` directly over raw JSONL for the happy path, the `models` frame without `request_id` (malformed) scenario, and the capability gate. Raw frames are required because the client cannot emit a `Models` frame without a `request_id`; the file needs no env seam and no serialization against the rest of the suite.

## Files Created / Modified
- crates/chibi-client/src/request_pipeline.rs (modified)
- crates/chibi-client/tests/pipeline_integration.rs (modified)
- src-tauri/src/bridge.rs (modified)
- src-tauri/src/commands.rs (modified)
- src-tauri/src/lib.rs (modified)
- src-tauri/tests/shell_integration.rs (modified)
- src-tauri/tests/fake_backend_models.rs (created)
- tests/fake_backend.py (modified)
- Nothing committed; branch `feat/model-selection` still at `ed2f006` with a dirty working tree.

## Gate Results
- `cargo build --workspace`: OK.
- `cargo clippy --all-targets --workspace -- -D warnings`: clean.
- `cargo fmt --all -- --check`: clean.
- `cargo test --workspace`: all green.
  - chibi-client lib 139 passed / 1 ignored
  - chibi-client `pipeline_integration` 11 passed
  - chibi-desktop lib 52 passed
  - chibi-desktop `shell_integration` 18 passed
  - chibi-desktop `fake_backend_models` 3 passed
  - chibi-protocol lib 28, `protocol_fixtures` 24, `round_trip` 7, `fixture_drift` 1 ignored
- `cargo test -p chibi-protocol --test fixture_drift -- --ignored`: passes against the live chibi checkout.
- Added-line scan of the whole diff: 0 long dashes and none of the forbidden phrases in the PR rules (prepared for T6).

## DoD Compliance
- [x] Workspace compiles again (E0063/E0004 fixed)
- [x] RequestArgs.model forwarded end-to-end into ClientMessage::Request, omitted when None (unit test on the frame + live test through the fake backend)
- [x] list_models command (capability-gated) + backend://models event + Mock arm
- [x] ReadyInfo carries models capability (and the ready payload carries it too)
- [x] fake_backend.py handles models (+ malformed scenario), tests cover happy + error paths
- [x] All gates green: build, clippy -D warnings, fmt, cargo tests, fake_backend-driven tests
- [x] No changes in app/ or crates/chibi-protocol; nothing committed

## Notes
1. **Accessor name**: implemented `RequestPipeline::models_capability()` as the task file specifies; the plan's alternative name `models_advertised()` was not added (one accessor, one place to read the gate).
2. **`list_models` signature**: the bridge method takes the frontend thread UUID (`Option<&str>`) and derives the wire `i64` with `wire_thread_id`, because the bridge never exposes wire ids to the frontend (same convention as `get_cwd`). The task's `Option<i64>` appears at the protocol layer (`Command::Models`, `RequestPipeline::request_models`).
3. **Deadline interpretation**: `get_cwd` itself is fire-and-forget in the bridge, so "waits for the correlated models result with the same deadline pattern as get_cwd" was implemented as a bounded wait plus the event: `list_models` returns the catalog (the selector's synchronous answer) and the same catalog is emitted as `backend://models`. `MODELS_ANSWER_TIMEOUT` is 5 s; a timeout or a closed channel returns a plain failure and never touches the connection.
4. **Gate placement**: the capability gate is enforced where the frame is sent (the bridge) and documented on `RequestPipeline::request_models`, which does not gate internally: the only honest error variant for a capability miss would be a new `BackendError` variant, and reusing `Broken` would misreport a healthy connection as broken. The pipeline's `models_capability()` accessor is the intended gate for any other caller.
5. **Error code of the refusal**: `commands::list_models` maps the gate failure through the existing `CmdError::from_bridge` classifier (`failed`, or `not_connected` when the session is down). No new `CmdError` code was invented, since the UI is expected to gate on `ready.models` before invoking.
6. **Frontend contract for T5**: the ready payload gained an additive `models: boolean` (always present, `false` when unadvertised) and `list_models` takes `{ threadId?: string }` and returns `{ models: { name, provider, displayName, active, imageGeneration }[], default: { provider, model } | null }`. `app/src/transport/types.ts` still needs `models` on `ReadyInfo`, `list_models` in `CommandMap`, and `backend://models` in the event union; nothing in `app/` was touched here.
7. **No pytest target exists**: `tests/` contains only `fake_backend.py`, and there is no pytest/`pyproject`/`conftest` anywhere in the repo, so per the task the fake_backend behaviour is covered by Rust integration tests (the new `fake_backend_models.rs` binary plus the existing bridge/pipeline suites).
8. **Storage refactor inside the client**: the pipeline handle now stores the advertised `Capabilities` block and derives both `commands()` and `models_capability()` from it (the previously separate `commands` field was removed; behaviour is unchanged, `ready.commands()` was the same source).
9. **No app/ or crates/chibi-protocol edits**, verified with `git diff --name-only`. The working tree also carries the pre-existing untracked `model-selection/` artifact directory, untouched by this task.
