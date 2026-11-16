# Review: protocol-crate-models

## Model
deepseek-v4.1-flash (T3 assigned reviewer model, Melious)

## Verdict
APPROVED

## Summary
Verified independently against the task file, not the report: every DoD bullet holds. The wire contract matches the live backend source (`chibi/interfaces/stdio_runner.py`, `_models_result_entry` / `_emit_models_result` / `handle_message` `models` branch), the fixture directory is byte-identical to the canonical set at `chibi@777079b` (whole-directory `diff -r` empty, both directions, including `README.md`), all chibi-protocol gates are green on a forced re-run, and the working tree is untouched outside `crates/chibi-protocol` with nothing committed.

## Verification performed (independent evidence)

Branch / base
- `git rev-parse --abbrev-ref HEAD` → `feat/model-selection`; `HEAD` = `9b07ec2800bf2acfe0dc31bbb74e6c6c15bcc8bf`.
- `git merge-base --is-ancestor feat/v1-client2 HEAD` → true, and `feat/v1-client2` tip == `HEAD`, i.e. the branch is exactly the base commit plus uncommitted work.

Requested behaviour, verified by reading the code
- `ClientMessage::Request.model: Option<String>` with `#[serde(default, skip_serializing_if = "Option::is_none")]` (`src/protocol.rs:221-227`). Backend accepts `str | None | absent` (`stdio_runner.py:980`, `:1145`), so lenient-parse + omit-when-`None` is correct.
- `ClientMessage::Models { request_id: String, thread_id: Option<i64> }` (`:233-237`), optional `thread_id` skip-when-`None`. Backend `thread_id` defaults to `0` (`:1395`), matching the crate's doc comment. `request_id` mandatory — backend answers `malformed_request` without it (`:1389`), and the crate makes it a required field.
- `ServerMessage::ModelsResult { request_id, models: Vec<ModelEntry>, default: Option<DefaultModel> }` (`:389-394`), served tag `models_result` via the enum's `tag = "type", rename_all = "snake_case"`. `ModelEntry` fields `name/provider/display_name/active/image_generation` are exactly the keys `_models_result_entry` emits (`stdio_runner.py:289-296`). `DefaultModel { provider, model }` matches `:821` (`{"provider": ..., "model": ...}`). `default` has `#[serde(default)]` and no `skip_serializing_if`, so explicit `null` and an omitted key both parse to `None`, and `None` re-serializes as the explicit `null` the backend actually writes — the correct direction of leniency.
- `Capabilities.models: bool` with `#[serde(default)]` (`:102-104`) — absent flag parses as `false`.
- `ModelEntry` / `DefaultModel` exported from `src/lib.rs`; module-doc frame enumeration updated to list `models` / `models_result`.

Fixtures (byte-parity DoD, hard-checked)
- `diff -r /Users/sergio/Develop/personal/chibi/tests/fixtures/ide_protocol /Users/sergio/Develop/personal/chibi-desktop/crates/chibi-protocol/tests/fixtures/ide_protocol` → empty, `rc=0`; both directories hold the same 16 files with identical sizes.
- Source side is the canonical state: chibi is on `feat/stdio-model-selection` at `777079b` with `git status` clean for `tests/fixtures/ide_protocol/`.
- The ignored drift test `cargo test -p chibi-protocol --test fixture_drift -- --ignored` was re-run by me against the live checkout: `fixtures_match_chibi_repo_byte_for_byte ... ok`. Note it byte-compares the 15 `.jsonl` files (README.md is covered by my `diff -r`, which is clean).
- New pair present and well-formed: `valid_models_input.jsonl` (`initialize` + `models` without `thread_id`), `valid_models_output.jsonl` (`ready` with `"models":true` + `models_result` with two entries and an account default). All six updated `*_output.jsonl` ready frames carry `"models":true`; no fixture exercises a legacy `false` re-serialization.

Gates (re-run by me, clippy forced fresh via `touch` on `src/protocol.rs`)
- `cargo build -p chibi-protocol` → OK.
- `cargo clippy -p chibi-protocol --all-targets -- -D warnings` → recompiled the crate and finished clean.
- `cargo fmt -p chibi-protocol -- --check` → clean (rc=0).
- `cargo test -p chibi-protocol` → all green: lib unit 28/28, `protocol_fixtures` 24/24, `round_trip` 7/7, doc-tests 0, `fixture_drift` 1 ignored by design.
- New tests are substantive, not tautological: `models-request` exact compact bytes with and without `thread_id`; `request.model` asserted absent (not `null`) on the wire when `None`, plus all three parse spellings (`"str"`, `null`, omitted); `models_result` exact byte round-trip; `default` `null`-vs-omitted; legacy `ready` → `false`; fixture decode asserting exact variants, `active`, and the account default; `invalid_cases` extended with the `models_without_request_id` → `malformed_request` arm.

Scope / hygiene
- `git status --porcelain` touches only `crates/chibi-protocol/**` (13 modified + 2 new fixtures). The only other untracked entry is the PM-owned `model-selection/` artifact directory, which is not attributable to this executor.
- Nothing committed (`HEAD` is still the base `9b07ec2`, nothing staged); chibi repo carries only the owner's pre-existing `melious.py` edit and pre-existing untracked dirs.

Downstream break (as pre-briefed, not a T3 defect)
- `cargo check -p chibi-client` fails with exactly two errors, both inherent to the required protocol change: `E0063 missing field model` at `crates/chibi-client/src/request_pipeline.rs:856` and `E0004 non-exhaustive patterns: ServerMessage::ModelsResult not covered` at `:1028`. Both are in `chibi-client` (T4 scope); `chibi-protocol` itself compiles clean and the task forbids touching anything outside `crates/chibi-protocol`.

## Issues
None blocking. Two non-blocking observations carried over from the executor's own report, both checked and both acceptable:
- `Capabilities.models` has no `skip_serializing_if`, so a hypothetical `ready` frame with the feature off would re-serialize as `"models":false` rather than omitting the key. The task prescribed `#[serde(default)]` only, the backend always advertises `true`, no fixture or test exercises the legacy path, and the consequence would be a semantic-equal (not byte-equal) legacy frame. No action required.
- The duplicated doc-comment line at `src/protocol.rs:680` is pre-existing: `git show HEAD:...` contains the same corruption at line 615, so it is not introduced here and correctly left untouched.

## Recommendations
None. Task is complete; proceed to the PM commit step under the mandated message format and then to T4 (client + bridge).
