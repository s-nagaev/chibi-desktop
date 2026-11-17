# Report: backend-model-field

## Model
Executor sub-agent (delegated by the PM to a Melious executor-tier model; the process itself exposes no model identifier).

## Actions Taken

1. Read `AGENTS.md` (repo `/Users/sergio/Develop/personal/chibi`) before any work: style rules (§3), test rules (§3.9), gates (§4), architecture (§5).
2. Created branch `feat/stdio-model-selection` from the current HEAD (`26db23f`) in the main worktree. Nothing was committed; nothing was pushed.
3. Recorded the pre-existing dirty file `chibi/services/providers/melious.py` by SHA-256 before touching anything (`2b6fc0f738483b14650dde907897d02a7a86c4774bbe59da99390dbc0c001dad`) and re-verified the hash after every gate run. It is unchanged, never staged, never reverted.
4. TDD: wrote `tests/runners/test_ide_model_selection.py` (14 tests) **before** the implementation and ran it against unmodified `stdio_runner.py`:
   - 5 feature tests failed (they exercise the new field),
   - 6 `/model` regression tests passed **pre-refactor**, which is what makes them a real byte-identity pin,
   - the absent/null/empty no-op tests passed pre-refactor (they pin today's behavior).
5. Implemented the change in `chibi/interfaces/stdio_runner.py` (details below).
6. Re-ran the new file: 14/14 pass.
7. Changelog entry added.
8. Gate runs (`task lint`, `task test`, plus the fallback chain) with evidence and a pre-existing-failure investigation (see Notes).

### Implementation

**`_apply_model_selection` — new module-level helper, `chibi/interfaces/stdio_runner.py:207-250`.**
Single place that turns a selection token into a model and activates it: empty token → numbered listing, in-range 1-based index → listing position, otherwise id (`name`) match first, then `display_name` match; unknown → sets `interface.error_code = "invalid_argument"` and returns no lines; success → `set_active_model(interface=..., model=...)` and one `Selected model: {display_name} ({provider})` line. This is the exact text of the old `/model` branch (same listing join, same `or "No models available."`, same `Unknown model selection. Available models: ...` message, same `", "` join of display names).

**`_valid_request` (`:898`)** — added `isinstance(message.get("model"), (str, type(None)))`, so a non-string `model` is a `malformed_request`.

**`_run_request` (`:1063-1076`)** — before the slash-command routing and therefore before every `handle_user_prompt` call: a non-empty string `model` is resolved through the helper on `user_id=IDE_STORAGE_ID, thread_id=<request thread>`; an unknown selection emits the existing `invalid_argument` error frame with the request id and returns without running the prompt (mirrors the existing in-`try` command-error path: `_drop_deltas` + `_error` + `return`, with `finally` still doing `end_request`). The helper's confirmation line is deliberately **not** appended to the answer; the selection surfaces through `result.model` / `result.provider` only.

**`/model` branch (`:1098-1100`)** — reduced to `get_models_available(...)` + `responses.extend(await _apply_model_selection(..., selection=args))`. Behavior moved verbatim into the helper.

**`result` frame** — untouched; it already reports `interface.response_model` / `response_provider` (`:1078-1081`). Pinned by tests.

## Files Created / Modified

- `chibi/interfaces/stdio_runner.py` — modified (helper added, `_valid_request` extended, `_run_request` selection block, `/model` branch refactored).
- `tests/runners/test_ide_model_selection.py` — **new** (14 tests, 2 classes: `TestRequestModelField`, `TestSlashModelRegression`).
- `changelog.md` — modified (`## [Unreleased]` → `### Added`, one bullet).
- Not committed, not staged. `git status` shows exactly: ` M changelog.md`, ` M chibi/interfaces/stdio_runner.py`, ` M chibi/services/providers/melious.py` (pre-existing, hash-verified unchanged), `?? tests/runners/test_ide_model_selection.py`.
- Evidence logs written to the git-ignored `logs/` directory of the worktree (no effect on `git status`): `logs/task_lint.log`, `logs/task_test_asis.log`, `logs/gate_full_asis.log`, `logs/gate_full_baseline.log`, `logs/gate_runners_isolated.log`, `logs/pristine_head_full.log`.

## DoD Compliance

- [x] New branch `feat/stdio-model-selection` exists; changes uncommitted; `melious.py` untouched.
      Branch confirmed (`git branch --show-current`), `git diff --stat` lists only the two intended files plus the pre-existing `melious.py` (2-line pre-existing change, SHA-256 identical before/after all runs).
- [x] `request` accepts optional `model`; a valid id activates the per-thread model before prompt processing.
      `test_valid_model_id_activates_and_result_reports_it` (activation recorded for thread 7, `result.model == "qwen-fake"`, `result.provider == "alibaba"`, answer produced by the newly active model), `test_model_index_selects_the_listed_model`, `test_selection_is_scoped_to_the_request_thread`.
- [!] Unknown model → error, prompt not run; absent/null → no-op. **Met, with one wire-code clarification**: the emitted frame is the *existing* `/model` error frame, i.e. backend code `invalid_argument`, which the transport translates to the frontend code `invalid_request` (`_FRONTEND_CODE_MAP`, `stdio_runner.py:146`). The task's DoD spells the backend-internal name; the test asserts the wire value `invalid_request` and additionally asserts the message is byte-equal to the one the `/model` path produces, so the "existing frame" claim is proven rather than asserted. Prompt is not run (prompt-call counter 0), no `result` frame, no activation. Absent / `null` / `""` are no-ops (3 tests). Non-string `model` → `malformed_request`.
- [x] `/model` slash behavior byte-identical (regression test present and passing).
      Six tests pin literal strings captured from the pre-refactor implementation and pass both before and after the refactor: bare listing (`"1. 🟢 GPT-Example (openai)\n2. Qwen-Fake (alibaba)"`), confirmation for index `1` (`"Selected model: 🟢 GPT-Example (openai)"`), id `qwen-fake`, display name `Qwen-Fake`, unknown argument (`"Unknown model selection. Available models: 🟢 GPT-Example, Qwen-Fake."`), and empty listing (`"No models available."` / `"...Available models: none."`).
- [!] New tests pass; full gate suite green. **Partial, with a proven pre-existing environmental deviation**:
      - `task lint` → exit 0 (`ruff format .`, `ruff check --fix .`, `mypy .` all clean).
      - `task test` (`pytest -vv .`) → 2489 passed, 24 failed, 2 skipped (2515 collected = 2501 baseline tests + the 14 new ones). Every one of the 24 failures is pre-existing and environment-driven; none is related to this task (full proof and root cause in Notes). The neighbouring `tests/runners/` suite — the surface this task touches — is 346/346 green, and the whole suite is green in a pristine checkout at HEAD.
- [x] CHANGELOG has `## [Unreleased]` Added entry.
      `changelog.md` top: `## [Unreleased]` / `### Added` / one user-facing bullet describing the new optional `model` field and its error/no-op behavior.
- [x] Report file `backend-model-field_report.md` created next to the task file.

### Deviations to record (as instructed / discovered)

1. **`null`/absent `model` is a no-op, not "clear per-thread override".** Spec `v11_01b_select_model_task.md` defines `model: null` as clearing the per-thread override; per the task instruction this is deliberately **not** implemented. Documented in the helper docstring and pinned by `test_nullish_model_field_is_a_no_op`.
2. **Wire error code is `invalid_request`, not `invalid_argument`** (see DoD item 3). Consistency with the existing `/model` frame was chosen over the literal spelling.
3. **Id-first matching in the helper.** The old single-pass `model.name == args or model.display_name == args` became two passes (all ids first, then all display names) to satisfy "exact id match preferred". Observable `/model` output is identical for every input where a display name does not collide with another model's id — the regression tests pin the text, and the display names of the active model always carry the `🟢` marker, so collisions are not reachable in practice. The request field never depends on the marker.
4. **Selection also applies to slash-command requests.** The field is resolved at the top of the `try` block, i.e. before the routing, so it also applies when the prompt is a command. This is the strict reading of "BEFORE `handle_user_prompt` is called" and keeps one code path. No test pins this either way.
5. **No wire fixtures added.** The fixture directory is a cross-project contract artifact (`README.md` documents it is consumed by the `chibi-vscode` extension tests). The request-message scenarios that exist are replayed only through `tests/runners/test_ide_transport_contract.py`, whose fakes are single-model (`MODELS`/`fake_prompt` in that module) and would have to become stateful for a selection scenario, and `invalid_cases.jsonl` is a single existing file that must not be modified. A new pair would therefore be a dead file that also implies a client-side fixture update, out of scope for this backend-only task. Deterministic coverage lives in the 14 new mocked tests instead.

## Notes

### Gate evidence

| Run | Command | Result |
|-----|---------|--------|
| Lint | `task lint` | exit 0 — `ruff format .`, `ruff check --fix .` clean, `mypy .` "no issues found in 293 source files" |
| Fallback lint | `ruff format --check . && ruff check . && mypy chibi/` | my two files "already formatted", "All checks passed!", `mypy chibi/` 131 files clean; repo-wide `ruff format --check .` is **red at baseline** on 4 unrelated files (see below) |
| New tests | `pytest -q tests/runners/test_ide_model_selection.py` | 14 passed (5 failed / 9 passed before the implementation) |
| IDE surface | `pytest -q tests/runners/` | 346 passed, 0 failed |
| Full suite (this worktree) | `task test` | 2489 passed, 24 failed, 2 skipped |
| Full suite (pristine HEAD worktree) | `pytest -q .` in `git worktree add /tmp/chibi-baseline HEAD` | **0 failed**, 2501 tests, 2 skipped (manual OpenAI e2e) |

Failure-set comparison (same worktree, same environment):
- with this change: 22 failures in `pytest -q .`;
- with `stdio_runner.py` reverted to HEAD and the new test file moved aside: 24 failures;
- the two sets are identical except for `tests/services/test_failover_notification.py::TestEngineHooksAuto` (2 tests), which fail non-deterministically with and without the change (flaky: 2 or 3 of the trio fail per run). **The change introduces zero new failures.**

### Root causes of the pre-existing failures (all reproduced without the change)

- `tests/runners/test_ide_thread_rename.py` — 5 tests. Leftover state in the owner's Redis DB 0: `data/` shows `LOCAL_DATA_PATH=./data`, but storage is Redis, and `get_thread_name(storage_id=-10000000000000000, thread_id=42)` returns `'42'` (persisted Sep 30; `data/-10000000000000000.pkl` mtime is Sep 30 00:26, long before this task). The first-request thread-name sync therefore emits one `thread_renamed` frame these tests do not expect. Proof: with `REDIS=<same server>/14` (empty DB, nothing deleted) the same file passes 23/23 and the whole `tests/runners/` suite passes 346/346, and a pristine HEAD worktree passes 23/23. **Nothing was flushed or deleted in the owner's Redis DB.**
- The other ~19 failures (`tests/services/providers/*`, `tests/services/test_failover_config.py::test_default_is_auto_when_env_unset`, `tests/services/tools/test_video_tools.py`, `tests/test_mcp_rest.py`, `tests/services/test_video_generation_plumbing.py`, `tests/services/test_forced_compaction_trigger.py`) are driven by the worktree's local `.env` (present, git-ignored, modified today 15:37, **not modified by this task**) and its Redis state; they pass in a pristine checkout. I did not touch `.env` or any of those files.

### Tooling caveat worth knowing

`task lint` runs `ruff format .` over the whole repo, and 4 files are unformatted at baseline: `AGENTS.md`, `CONTRIBUTING.md`, `tests/services/tools/test_ocr_pdf_tool.py`, `tests/services/tools/test_vision_tools.py`. Running the gate rewrites them. I reverted those four with `git checkout --` so the diff contains only intended files; a reviewer re-running `task lint` will see the same four unrelated rewrites appear and can revert them the same way. `tests/runners/test_ide_model_selection.py` and `stdio_runner.py` are ruff-format clean and are not among them.

### Notes for the dependent task (T2)

- The field is a request-level string: model id (`name`) is the documented, marker-free path; 1-based index and display name also work; `null`/absent/`""` change nothing.
- Delivery of the model list to clients is still missing (as the PM noted, `App.svelte:25` hardcodes a demo list); this task only makes the *selection* side of the protocol work.
- `result.model` / `result.provider` already report the model that served the answer, so a client can verify its selection took effect without an extra frame.
