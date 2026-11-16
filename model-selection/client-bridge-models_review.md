# Review: client-bridge-models

## Model
Claude (review for T4; independent verification, no trust in the report)

## Verdict
APPROVED

## Summary
Every DoD bullet holds against the actual files and gates, verified independently: the workspace compiles, clippy/fmt are clean, `cargo test --workspace` is green (plus `fixture_drift --ignored` against the live chibi checkout), the scope is exactly the declared file set with nothing committed, and the three risk points named in the review request (capability gating, `model` omission on the wire, Mock arm) are each backed by code plus a test that would fail if the behaviour regressed. Observations below are non-blocking.

## Verification performed (what I reproduced myself)

State and scope
- `git status --porcelain`: exactly the 7 declared modified files plus untracked `model-selection/` and `src-tauri/tests/fake_backend_models.rs`. `git diff --name-only | grep -E '^(app/|crates/chibi-protocol)'` → nothing.
- HEAD is still `ed2f006` (`Feat: Add model field and models discovery frames to protocol crate`), no new commits, no amend.
- Task file still reads `## Status IN_PROGRESS` → executor did not touch the PM's task file.

Gates (re-run, not read from the report)
- `cargo build --workspace`: OK.
- `cargo clippy --all-targets --workspace -- -D warnings`: clean.
- `cargo fmt --all -- --check`: clean.
- `cargo test --workspace`: green on 3 consecutive full runs — chibi-client lib 139 passed / 1 ignored, `pipeline_integration` 11, chibi-desktop lib 52, `shell_integration` 18, `fake_backend_models` 3, chibi-protocol 28 / 24 / 7. Counts match the report.
- `cargo test -p chibi-protocol --test fixture_drift -- --ignored`: passes byte-for-byte against the chibi checkout.

DoD, criterion by criterion
1. Compiles again: `RequestArgs.model: Option<String>` + `RequestArgs::model()` setter exist (`request_pipeline.rs:220`, `:261`), the frame is built by the extracted pure `request_message()` (`:980-995`) and `dispatch_frame` handles `ServerMessage::ModelsResult` (`:1241-1256`) — the E0063/E0004 breaks are gone (green build/clippy).
2. `model` end-to-end, omitted when `None`: the field rides on `ClientMessage::Request`, which carries `#[serde(default, skip_serializing_if = "Option::is_none")]` in the protocol crate (`protocol.rs:220-224`); `SendRequestSpec.model` (`bridge.rs:213`) is destructured into the spec (`bridge.rs:1039`) and applied via `args.model(selected)` (`bridge.rs:1086-1087`); `commands::send_request` accepts `model: Option<String>` (`commands.rs:570`) and `list_models` is registered in `invoke_handler` (`lib.rs:133`). Pinned by the unit test `request_frame_carries_the_model_override_only_when_selected` (asserts the `model` key is absent when unset and that the frame round-trips), plus two live tests where the fake backend echoes the model it received (`live_request_forwards_the_selected_model_to_the_backend`, `request_model_override_reaches_the_backend`, the latter with an unset-selection control that stays on `gpt-example`).
3. Capability gating of `list_models` (the risk called out in the request): `models_capability()` reads the stored ready `Capabilities` (`request_pipeline.rs:581`), and `Actor::handle_list_models` refuses BEFORE any frame is sent when the flag is false, returning `MODELS_UNSUPPORTED` and no wire traffic (`bridge.rs:1239-1240`). `live_list_models_is_refused_when_the_capability_is_missing` runs the real child with `--without-models-capability` and proves the negative on two surfaces (no `backend://models` payload, no `unknown_message` global error), plus the connection stays `CONNECTED` and requests keep working. `pipeline.models_capability()` is the single gate source for both the ready payload (`bridge.rs:888`) and the command path — there is no unconditional `models` frame anywhere; the only in-repo caller of `request_models` is the gated bridge arm (grep across `*.rs/*.svelte/*.ts`).
4. `backend://models` event: `EVENT_MODELS` (`bridge.rs:78`), `models_pump` wired into `spawn_live_pumps` (`bridge.rs:1437`, `:1616-1630`), camelCase payload via `models_payload` + `no_nulls` (`default` absent when `None`); asserted in the live catalog test (`displayName`, `active`, `default.model`).
5. `ReadyInfo.models` (`bridge.rs:256`, emitted in `publish_ready` `:836`) is fed from `pipeline.models_capability()` live (`:888`) and `true` in Mock (`:1014`), with a unit test for both branches.
6. Mock arm present and shape-identical to the live answer: `handle_list_models` Mock branch emits the event and returns `mock_models_catalog()` (2 entries, one active, one image model, a mock default) — covered inside the mock-mode shell test, and asserted against `ModelsCatalog` in `models_catalog_maps_the_wire_update_and_the_mock_is_shape_identical`.
7. fake_backend seam: `ready_frame(with_models_capability)` and `--without-models-capability` exist (`tests/fake_backend.py`), the `models` handler is capability-gated first, validates the mandatory `request_id` (→ global `malformed_request`) and answers the deterministic 3-entry catalog (exactly one active, one image model) plus `MODELS_DEFAULT`. Happy path, malformed path and gated path are each driven over raw JSONL by the new `src-tauri/tests/fake_backend_models.rs` (necessary because the typed client cannot emit a `request_id`-less frame).
8. Process: nothing committed, `app/` and `crates/chibi-protocol` untouched, task file untouched. The report's claim that no pytest target exists is correct (`tests/` holds only `fake_backend.py`; no `pyproject.toml`/`conftest.py`/`pytest.ini` anywhere), so covering the script from Rust satisfies the task's instruction. Added-line scan across the whole diff: no long dash, none of the forbidden PR phrases.

## Issues
None blocking. Two non-blocking observations:

- **Pre-existing load-sensitive test.** On the very first full `cargo test --workspace` of this review, `backend_client::tests::stderr_lines_land_in_diag_ring_buffer` failed once on its last assertion ("trailing partial line flushed as a final line at EOF"). It passes in isolation (3/3) and the three subsequent full workspace runs are green. The test lives in `crates/chibi-client/src/backend_client.rs`, which this diff does not touch, and it depends on two fixed sleeps (200 ms / 300 ms) racing a child's stderr flush, so the added 3 tests/processes in the same binary raise the chance of missing that window under load. This is environment sensitivity of pre-existing code, not a regression introduced here. Worth a separate future task (raise the sleeps or poll for the line) if it reappears in CI.
- **Docstring placement in `tests/fake_backend.py`.** The new prose block ends with the `--without-models-capability` entry immediately followed by `` ``--result-delay`` seconds between a request's status running and its result``, inside the prose part of the "Desktop-bridge behaviour flags" section, with no blank line before the next option entry. The `--result-delay` line is a drive-by addition (it was previously only in argparse, where the help reads "…and its result timer", slightly different wording). Cosmetic only: the documented flag, its default and its gate semantics are accurate.

## Recommendations
None required for approval. Optional polish for a later touch of the same file: move the two flag entries into the option-list block of that section (and drop or align the `--result-delay` wording with its argparse help).

## Note for the PM
The report's `Notes` 1-9 were checked and are accurate, including the two deliberate deviations from the task text: the bridge `list_models` takes the frontend thread UUID (`Option<&str>`) and derives the wire id with `wire_thread_id` exactly like `get_cwd`, and the `Option<i64>` appears at the protocol layer (`Command::Models`); and the capability gate is enforced at the send site (the bridge, the only caller) rather than inside `RequestPipeline::request_models`, which documents the obligation on the caller. Neither weakens a DoD bullet.
