# Report: backend-models-frame

## Model
deepseek-v4.1-flash (self-reported by the platform moderator of this session)

## Iteration context
**Iteration 3 (finalize) after an interrupted run.** The previous executor's process died mid-task for
infrastructure reasons, leaving uncommitted work in the tree of `/Users/sergio/Develop/personal/chibi`
(branch `feat/stdio-model-selection`, HEAD `d0add43`). The tree therefore arrived in an *unknown* state:
the `hide_models` / `hide_imagine` filtering had already been stripped from
`chibi/interfaces/stdio_runner.py`, but nothing was known about the tests, the fixtures, the gates or the
report.

Outcome of this iteration: **the recovered work is complete and consistent with the PM decisions of
2026-11-16; no code, test or fixture change was required.** This iteration verified every claim
independently, re-ran all gates, and rewrote this report so it describes the final state rather than the
superseded one. The only file this iteration changed is this report.

## Verification of the intended final state

### (a) Optional `thread_id` on `models`, default `0` — ACCEPTED, implemented
`chibi/interfaces/stdio_runner.py`:
- dispatch reads `message.get("thread_id", 0)`, rejects a present non-integer / negative value with
  `malformed_request`, and answers `_emit_models_result(request_id, int(...))`;
- `_emit_models_result` forwards the thread to the listing and uses it only for the `active` flag.
Evidence: `borrowed` test `test_missing_thread_id_queries_the_default_thread` asserts the listing is asked
about thread `0` and that `active` lands on the thread-0 model; `test_active_model_is_thread_scoped_and_marker_free`
asserts `REGISTRY.threads == [7]` for `thread_id: 7`. Both green.

### (b) No `hide_models` / `hide_imagine` filtering anywhere in the stdio models branch — CONFIRMED (removed)
- `grep -n "hide_models\|hide_imagine\|_visible_models" chibi/interfaces/stdio_runner.py` → **0 hits** (rc=1).
- `grep -rn "hide_models\|hide_imagine" chibi tests changelog.md` → only `chibi/config/app.py` (the settings
  definitions) and `chibi/runners/telegram.py` (the pre-existing Telegram menu gating). Nothing in the
  stdio path, nothing in the wire, nothing in the fixtures or the changelog.
- `git diff | grep hide_` → no hits, i.e. no leftover or partially-removed filtering in the working tree.
- Consequence: the `/model` and `/info` text paths are trivially byte-identical, because the shared
  `get_models_available` listing is not filtered or otherwise transformed anywhere on their way out. The
  `get_models_available` source itself is untouched by this task (`git diff chibi/services/user.py` adds only
  the new helper).

### (c) Frame contract per `.project/protocol_v11/v11_01_discovery_task.md`
| Requirement | State | Evidence |
| --- | --- | --- |
| `models` → `models_result` with `name`/`provider`/`display_name`/`active`/`image_generation` | done | `_models_result_entry`; canonical fixture replay test |
| listing order = `/model` order | done | no reordering anywhere; `test_image_generation_models_are_listed_in_order` |
| `ready.capabilities.models == true`, `commands` unchanged | done | `capabilities: {"commands": COMMANDS, "models": True}`; 5 `READY_FRAME` tests + handshake capability test |
| `get_default_chat_model` account fallback chain | done | new `chibi/services/user.py::get_default_chat_model` (`gpt_settings.default_provider` → `first_chat_ready_provider_name`, registry-resolved, model = the provider's `default_model`); 4 unit tests |
| `request_id` validation → error frame | done | missing/empty/non-string → `malformed_request` with `request_id: null`; `_handle_message:1279` already coerces a non-string `request_id` to None, so the branch mirrors the existing `request` behaviour exactly |
| `display_name` marker-free + separate `active` flag | done | `_clean_display_name` strips `🟢` plus the trailing variation selector; `active = ACTIVE_MODEL_MARKER in display_name` |
| `default` explicit `null` when unresolvable | done | `"default": default` written unconditionally; `test_default_is_null_without_a_chat_provider` |
| listing failure → `request_failed` | done | `_emit_models_result` wraps listing + default resolution; `test_listing_failure_answers_an_error_frame` asserts `request_failed` and no `models_result` |
| pre-handshake frame → `not_initialized` | done | `test_models_before_initialize_is_rejected` |
| no `PROTOCOL_VERSION` bump | done | stays `1` everywhere, including fixtures |

### Fixtures and docs
- All `ready` frames carry `"models": true`: the 6 `*_output.jsonl` files (including the two written without
  spaces after `:` — `valid_subagent_events_output.jsonl`, `valid_thread_renamed_output.jsonl`) and the 5
  ready frames inside `invalid_cases.jsonl`. Programmatic scan: no `ready` frame in
  `tests/fixtures/ide_protocol/` lacks the key.
- `valid_models_input.jsonl` / `valid_models_output.jsonl` exist; the output carries the two-model listing
  with `active` on `gpt-example` and `default == {"provider": "openai", "model": "gpt-example"}`.
- `invalid_cases.jsonl` gains `models_without_request_id` (`{"type": "models"}` → `malformed_request`,
  `request_id: null`), and `tests/fixtures/ide_protocol/README.md` documents the new scenario, the optional
  `thread_id`, the `null` default and the new malformed-case row.
- README and changelog contain no visibility-settings claim, so both match the final behaviour.

### Tests
- `tests/runners/test_ide_models_frame.py` — 21 collected tests (17 functions, plus parametrisation):
  handshake capability, canonical fixture replay, thread-scoped `active` + marker-free names, `thread_id`
  default, default independent of the thread selection, `null` default, listing failure, image-generation
  models listed in order, `/model` text byte-unchanged (bare and image listing), validation of
  `request_id` / `thread_id` / pre-handshake, and the 4 `get_default_chat_model` unit tests.
- No test pins `hide_models` / `hide_imagine` behaviour in stdio: `grep -rn` across `tests/runners/` finds
  only a stale `__pycache__/*.pyc` binary from the pre-decision version of the file; the source has none.
- The 5 ready-frame-asserting files (`test_ide_background_messages.py`, `test_ide_cwd_updates.py`,
  `test_ide_scheduler_delivery.py`, `test_ide_subagent_events.py`, `test_ide_thread_rename.py`) changed on
  exactly one line each: `"capabilities": {"commands": COMMANDS, "models": True}`. Nothing else.

## Actions taken in this iteration
1. Read the task file, the previous report, `git status --short`, `git log -3` and the full working-tree diff.
2. Verified items (a), (b) and (c) against the source, the fixtures and the tests (grep, direct file reads,
   programmatic scan of the ready frames).
3. Confirmed no fixture/test/doc remnant of the removed filtering exists anywhere in the tree.
4. Re-ran every gate: `ruff check .`, `mypy .`, `ruff format --check` (repo-wide + on every touched file),
   `tests/runners/` and the related non-runner subsets on an isolated Redis index.
5. Removed the throwaway helper used to derive the isolated Redis DSN index; no other file touched.
6. Rewrote this report for the final state.

## Files Created / Modified
Created / rewritten by this iteration:
- `/Users/sergio/Develop/personal/chibi-desktop/model-selection/backend-models-frame_report.md` (this file)

Recovered from the interrupted iteration (verified, unchanged by me), branch `feat/stdio-model-selection`,
HEAD `d0add43`, uncommitted:
- `chibi/interfaces/stdio_runner.py` — ready capability, `models` branch, `_emit_models_result`,
  `_clean_display_name`, `_models_result_entry`, marker constants
- `chibi/services/user.py` — new `get_default_chat_model`
- `changelog.md` — one `[Unreleased] → Added` bullet
- `tests/fixtures/ide_protocol/README.md`, `invalid_cases.jsonl`, and the six `*_output.jsonl` ready frames
- `tests/fixtures/ide_protocol/valid_models_input.jsonl`, `valid_models_output.jsonl` (untracked)
- `tests/runners/test_ide_models_frame.py` (untracked)
- `tests/runners/test_ide_{background_messages,cwd_updates,scheduler_delivery,subagent_events,thread_rename}.py`

Untouched, as instructed: `chibi/services/providers/melious.py` (still shows `M` from the owner's
pre-existing `base_url` edit), no commit, no push, no branch switch.

## Wire shape produced
```
→ {"type":"models","request_id":"<str>"[,"thread_id":<non-negative int>]}
← {"type":"models_result","request_id":"<str>",
   "models":[{"name","provider","display_name","active","image_generation"}],
   "default":{"provider","model"}|null}
ready.capabilities = {"commands":[...], "models":true}
```

## Gates evidence
| Gate | Result |
| --- | --- |
| `ruff check .` | `All checks passed!` |
| `mypy .` | `Success: no issues found in 293 source files` |
| `ruff format --check` on the 8 touched Python files | `8 files already formatted` |
| `ruff format --check .` | 4 files would be reformatted, all pre-existing and untouched by this task: `AGENTS.md`, `CONTRIBUTING.md`, `tests/services/tools/test_ocr_pdf_tool.py`, `tests/services/tools/test_vision_tools.py` (the repo formats Markdown) |
| `pytest tests/runners` on isolated Redis index | **368 passed, 0 failed** (86 s) |
| `pytest` on the non-runner files that touch these boundaries (`test_delegate_subagent_events.py`, `test_say_ack_tools.py`, `test_compaction_concurrency.py`, `test_app_settings.py`) on isolated Redis index | **58 passed, 0 failed** |

The isolated index is the same `/14` override used previously (DSN taken from the repo `.env`, db index
replaced, value never printed). The 5 `tests/runners/test_ide_thread_rename.py` failures seen on the shared
index do **not** occur here, confirming them as Redis state pollution rather than a consequence of this
change.

## DoD Compliance (against the task file as it stands)
- [x] `models` branch answers `models_result` with the five per-model fields, in `/model` listing order, plus the account-level `default`.
- [x] `ready.capabilities.models == true`, `capabilities.commands` unchanged.
- [x] `request_id` validation: missing/empty/non-string → error frame, no `models_result`; pre-handshake → `not_initialized`.
- [~] `hide_models` / `hide_imagine` at the stdio branch — **SUPERSEDED by the owner decision of 2026-11-16: no filtering anywhere in the stdio models branch.** Removed and confirmed absent; the `/model` and `/info` text paths are therefore byte-identical to before by construction. The task-file bullet and the "visibility settings" test bullet in the DoD are stale, see the action item below.
- [x] Protocol fixtures updated: all ready frames carry `capabilities.models`, new valid models scenario, new malformed case, README scenario + case entries.
- [~] Backend tests cover listing shape/order, thread-scoped `active`, default resolution (4 unit + frame-level), validation errors, listing failure. The DoD's "visibility settings" coverage is void with the filtering (superseded).
- [x] `changelog.md` entry under `[Unreleased]`, worded to the final behaviour (the listed models are the ones `/model` renders, no visibility claim).
- [x] Gates green: `ruff check` + `mypy` + `ruff format --check` on touched files + `tests/runners` (368 passed) and the related non-runner subsets on an isolated index; the only `ruff format` offenders are 4 pre-existing untouched files.
- [ ] Optional top-level `agent: {name}` in `ready` — not implemented (recorded deviation, plan L6; the owner's decision list does not include it).
- [x] No commit, no push, no branch switch, `chibi/services/providers/melious.py` untouched.

## ACTION FOR THE PM before the review delegation
1. **Update the task file.** DoD bullet `hide_models / hide_imagine respected at the stdio branch only; /model
   text output byte-identical` and the `visibility settings` item in the test-coverage bullet contradict the
   owner decision of 2026-11-16 and the shipped code. The executor must not edit the task file (PM-owned), so
   it is left as-is. A reviewer verifying against it will return `CHANGES_REQUESTED` for a requirement the
   owner explicitly cancelled. `.project/protocol_v11/v11_01_discovery_task.md` still requires `hide_*`
   filtering and `agent.name` too; it is a spec from before the decision and is stale on both points.
2. Note that the task file is itself an executor reconstruction (its provenance note at the top says the PM
   path was empty at delegation time), so the DoD text is not necessarily the PM's canonical wording.
3. T3 (desktop side) needs the new fixtures copied byte-identically: the two `valid_models_*` files plus the
   updated ready frames in the six `*_output.jsonl` files and `invalid_cases.jsonl`.

## Deviations from `v11_01_discovery_task.md` (final contract)
1. **No `hide_models` / `hide_imagine` filtering** — owner decision 2026-11-16; the frame carries the same
   listing `/model` renders, image-generation models included.
2. **No top-level `agent: {name}` in `ready`** — plan L6, explicitly out of scope.
3. **Optional `thread_id` on `models`, default `0`** — additive extension, needed because the spec requires
   `active` "for the requesting thread" while its wire carries only `request_id`. Accepted by the PM.
4. **`default` is emitted as an explicit `null`** rather than omitted, so a client `Option<DefaultModel>`
   deserialises either way.
5. **Listing or resolution failure → `request_failed`** rather than an empty `models` array, so a client can
   distinguish an outage from "no models".

## Notes for the reviewer
- The one-line change in the 5 ready-frame test files and in the six `*_output.jsonl` fixtures is forced by
  the legitimate `ready` wire change; it is not incidental churn.
- `chibi-tui` and `chibi-vscode` keep their own fixture copies, which are now stale against this `ready`
  frame. Their suites are self-contained (no `deny_unknown_fields`) and still pass; the desktop copies are
  plan T3's byte-parity job, deliberately out of scope here.
- No commit was made; the branch state is HEAD `d0add43` plus the uncommitted working tree described above.
