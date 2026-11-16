# Task: Protocol crate — model field + models discovery frames

## Status
IN_PROGRESS

## Description
Extend the desktop's protocol crate `crates/chibi-protocol` (repo /Users/sergio/Develop/personal/chibi-desktop) to match the backend's newly implemented protocol features (chibi commits d0add43 + 777079b on branch feat/stdio-model-selection):

1. Work on a NEW branch `feat/model-selection` created FROM `feat/v1-client2` (NOT main — main has no v1 code). Verify base: `git merge-base` shows the branch contains crates/chibi-protocol/src/protocol.rs.
2. `Request` struct: add `model: Option<String>` with `#[serde(default, skip_serializing_if = "Option::is_none")]` (lenient, absent on parse, omitted when None).
3. `ClientMessage`: add `Models { request_id: String }` variant (wire type tag `models`), with optional `thread_id: Option<i64>` (default None) to match the backend frame.
4. `ServerMessage`: add `ModelsResult { request_id, models: Vec<ModelEntry>, default: Option<DefaultModel> }` variant (wire tag `models_result`). `ModelEntry { name, provider, display_name, active, image_generation }` (serde snake_case, matching ModelChangeSchema on the backend). `DefaultModel { provider, model }`. `default` deserializes explicit `null` and absent (Option).
5. `Capabilities`: add `#[serde(default)] models: bool` (tolerate absence for older backends).
6. Fixtures byte-parity: copy from chibi repo (/Users/sergio/Develop/personal/chibi, branch feat/stdio-model-selection, HEAD 777079b) `tests/fixtures/ide_protocol/*` into `crates/chibi-protocol/tests/fixtures/ide_protocol/` — MUST be byte-identical (the crate's README/fixture_drift.rs declare these are verbatim frozen copies). This includes updated ready frames (capabilities.models), new valid_models_input/output.jsonl, updated invalid_cases.jsonl.
7. Update crate tests: round_trip / protocol_fixtures / fixture_drift expectations for the new frames and fields; add round-trip coverage for Models/ModelsResult and the optional model field.
8. Gates: `cargo build -p chibi-protocol`, `cargo clippy -p chibi-protocol -- -D warnings`, `cargo test -p chibi-protocol` (all test targets), plus `cargo test -p chibi-protocol --test fixture_drift -- --ignored` if a sibling chibi checkout path can be provided via env (if not runnable, state so explicitly in the report).
9. Do NOT touch anything outside crates/chibi-protocol. Do NOT commit.

## Dependencies
- /Users/sergio/Develop/personal/chibi-desktop/model-selection/plan.md (T3 section)
- Backend implementation: /Users/sergio/Develop/personal/chibi branch feat/stdio-model-selection (d0add43, 777079b) — chibi/interfaces/stdio_runner.py + tests/fixtures/ide_protocol/
- Spec: /Users/sergio/Develop/personal/chibi/.project/protocol_v11/v11_01_discovery_task.md
- crates/chibi-protocol/src/protocol.rs, src/lib.rs, tests/

## Definition of Done
- [ ] New branch feat/model-selection based on feat/v1-client2
- [ ] Request.model optional field, serialized only when Some
- [ ] Models/ModelsResult variants round-trip against the new backend fixtures
- [ ] Capabilities.models flag (serde default false, tolerant of absence)
- [ ] Fixtures directory byte-identical to chibi repo at 777079b (diff -r proves it)
- [ ] cargo build/clippy -D warnings/test all green for chibi-protocol
- [ ] No files outside crates/chibi-protocol modified; nothing committed
