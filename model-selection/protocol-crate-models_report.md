# Report: protocol-crate-models

## Model
deepseek-v4.1-flash (per PM thread assignment for T3)

## Actions Taken
- Created branch `feat/model-selection` from `feat/v1-client2` (base commit `9b07ec2`). Verified the base contains the crate: `git cat-file -e feat/v1-client2:crates/chibi-protocol/src/protocol.rs` OK and `git merge-base --is-ancestor feat/v1-client2 HEAD` OK.
- Read the backend implementation (`chibi` 777079b, `chibi/interfaces/stdio_runner.py`) to pin the wire contract: `models` request = mandatory `request_id` + optional `thread_id` (backend default 0); `models_result` = `request_id` + `models[]` (`name`, `provider`, `display_name`, `active`, `image_generation`) + `default` (`{provider, model}` or `null`).
- `ClientMessage::Request`: added `model: Option<String>` with `#[serde(default, skip_serializing_if = "Option::is_none")]` (absent → `None` on parse, omitted on serialize; explicit `null` also parses to `None`).
- `ClientMessage`: added `Models { request_id: String, thread_id: Option<i64> }` with `thread_id` as optional/skip-when-`None`.
- `ServerMessage`: added `ModelsResult { request_id, models: Vec<ModelEntry>, default: Option<DefaultModel> }`; new public `ModelEntry` and `DefaultModel` structs (serde `snake_case` field names match the backend schema); `default` uses `#[serde(default)]` so both explicit `null` and an omitted key parse to `None`, and it re-serializes as the explicit `null` the backend writes.
- `Capabilities`: added `#[serde(default)] models: bool`, exactly as the task specifies (tolerates absence from older backends). No `skip_serializing_if` was added here, so a `false` flag would be written if a `ready` frame were ever re-serialized from a legacy shape; no fixture or test exercises that path, and the task text prescribed only `default`. Flagging for the reviewer in case byte-fidelity on legacy `ready` frames matters.
- Exported `ModelEntry` and `DefaultModel` from `src/lib.rs`; updated the module-doc frame enumeration.
- Fixtures: copied all of `chibi/tests/fixtures/ide_protocol/*` into `crates/chibi-protocol/tests/fixtures/ide_protocol/` (byte-identical; 2 new files `valid_models_input.jsonl`, `valid_models_output.jsonl`; updated `invalid_cases.jsonl`, all `*_output.jsonl` ready frames now carry `capabilities.models: true`, README).
- Tests updated:
  - `tests/round_trip.rs`: `model` added to both `Request` values; new `Models` client frames (with and without `thread_id`); new `ModelsResult` server frames (populated default + `None` default); new tests `models_request_frame_wire_shape` (exact compact bytes), `request_model_field_serializes_only_when_selected`.
  - `tests/protocol_fixtures.rs`: new `valid_models_input_roundtrip` / `valid_models_output_roundtrip`; new decode test `models_fixture_decodes_into_expected_variants` (exact variants, active flag, account default); `ready_without_models_flag_defaults_false`; `models_result_default_tolerates_null_and_absence`; `invalid_cases_are_rejected_with_meaningful_errors` extended with the `models_without_request_id` arm (`malformed_request`).
  - `src/protocol.rs` unit tests: `models_request_frame_serializes_and_parses`, `models_result_frame_parses_and_round_trips` (exact byte round-trip), `models_result_default_null_and_absent_parse`, `capabilities_models_flag_is_lenient`, `request_model_field_is_optional`. `request_prompt_newlines_...` initializer updated with `model: None`.
  - `README.md`: fixture union size 14 → 15.

## Files Created / Modified
- crates/chibi-protocol/src/protocol.rs (modified)
- crates/chibi-protocol/src/lib.rs (modified)
- crates/chibi-protocol/README.md (modified)
- crates/chibi-protocol/tests/round_trip.rs (modified)
- crates/chibi-protocol/tests/protocol_fixtures.rs (modified)
- crates/chibi-protocol/tests/fixtures/ide_protocol/valid_models_input.jsonl (created, copied byte-identical)
- crates/chibi-protocol/tests/fixtures/ide_protocol/valid_models_output.jsonl (created, copied byte-identical)
- crates/chibi-protocol/tests/fixtures/ide_protocol/{invalid_cases,valid_cancel_output,valid_session_output,valid_shutdown_output,valid_streaming_session_output,valid_subagent_events_output,valid_thread_renamed_output}.jsonl, README.md (re-copied byte-identical)
- Nothing committed; branch tip is still the base commit `9b07ec2`.

## Gate Results
- `cargo build -p chibi-protocol` — OK.
- `cargo clippy -p chibi-protocol --all-targets -- -D warnings` — OK (clean).
- `cargo test -p chibi-protocol` — all green: lib unit 28, `protocol_fixtures` 24, `round_trip` 7, doc-tests 0; `fixture_drift` 1 ignored (by design).
- `cargo test -p chibi-protocol --test fixture_drift -- --ignored` — **ran and passed** against the live chibi checkout (default path `../../../chibi`, HEAD `777079b`, fixtures tree clean vs HEAD).
- `cargo fmt -p chibi-protocol -- --check` — clean.
- `diff -r` between the chibi fixture dir and the crate fixture dir — empty (byte-identical).

## DoD Compliance
- [x] New branch feat/model-selection based on feat/v1-client2
- [x] Request.model optional field, serialized only when Some
- [x] Models/ModelsResult variants round-trip against the new backend fixtures
- [x] Capabilities.models flag (serde default false, tolerant of absence)
- [x] Fixtures directory byte-identical to chibi repo at 777079b (diff -r proves it; drift test passes)
- [x] cargo build/clippy -D warnings/test all green for chibi-protocol
- [x] No files outside crates/chibi-protocol modified; nothing committed

## Notes
- **Known downstream break (expected, T4 scope):** `cargo check -p chibi-client` now fails with two errors — `E0063 missing field 'model'` at `crates/chibi-client/src/request_pipeline.rs:856` and `E0004 non-exhaustive patterns: ServerMessage::ModelsResult { .. } not covered`. This is inherent to adding a required enum-variant field / a new variant; the task explicitly forbids touching anything outside `crates/chibi-protocol`, so the client fix belongs to T4 (RequestArgs.model + models event branch).
- `Capabilities.models` was implemented literally as `#[serde(default)]` per the task text (see Actions Taken for the one design caveat).
- A pre-existing corrupted doc-comment line in `src/protocol.rs` (`/// The out-of-band continuation frame parses leniently: only    /// ...` duplicated) was left untouched; it is present on HEAD and is unrelated to this task.
- Model override id space: the crate stores the model id as an opaque string; the doc comment states it uses the `models_result` `name`/`provider` id space, which T5 will unify on the desktop side.
