# Review: backend-models-frame

## Model
deepseek-v4.1-flash (session moderator reports deepseek-v4.1-flash)

## Verdict
APPROVED

## Summary
I verified the working tree of `/Users/sergio/Develop/personal/chibi` (branch `feat/stdio-model-selection`, HEAD
`d0add43`, uncommitted) against the task DoD, not against the report. Every non-superseded criterion is met:
the `models`/`models_result` frame is implemented as specified, the account-level `default` chain is added as a
new helper, `request_id` and pre-handshake validation behave as required, no `hide_models`/`hide_imagine`
filtering exists anywhere in the stdio path, the fixtures, README and changelog are updated, all gates are green,
and `chibi/services/providers/melious.py` carries only the owner's pre-existing `base_url` edit. The 5
`test_ide_thread_rename.py` failures on the shared Redis index are reproduced as storage-state pollution and are
not a regression.

## Independent verification performed

### Working tree / integrity
- `git status --short`, `git log -3`, `git rev-parse --short HEAD` → HEAD still `d0add43`, tree dirty, no commit,
  no branch switch. `git worktree list` clean after my check (temporary pristine worktree removed).
- `melious.py`: `git diff` shows exactly one line (`base_url`), file mtime `2026-11-16 15:34:52` — before the
  executor's edits (`stdio_runner.py` 17:09, `user.py` 17:09). Untouched by this task. md5 `e746c3dcdaae26b285dff738df15c672`.
- Diffstat matches the report: `changelog.md`, `stdio_runner.py`, `user.py`, 6 `*_output.jsonl`, `invalid_cases.jsonl`,
  `README.md`, 5 runner test files (1 line each), plus untracked `valid_models_{input,output}.jsonl` and
  `test_ide_models_frame.py`.

### DoD bullet by bullet
1. **`models_result` shape / order / default** — `_models_result_entry` emits exactly
   `name`/`provider`/`display_name`/`active`/`image_generation`; the list is `[_models_result_entry(m) for m in models]`
   with no reordering, so it is `/model` order. `default` is written unconditionally as `{provider, model}` or `null`.
   `chibi/services/user.py::get_default_chat_model` implements the account chain `gpt_settings.default_provider` →
   `first_chat_ready_provider_name`, model = provider `default_model`; this matches `User.get_active_llm_provider`
   (`chibi/models.py:756-778`) minus the thread / legacy per-user entries. MET.
2. **`ready.capabilities.models == true`, `commands` unchanged** — wire is
   `{"commands": COMMANDS, "models": True}`; `COMMANDS` and `PROTOCOL_VERSION = 1` are unchanged in the diff. MET.
3. **`request_id` validation / pre-handshake** — `_handle_message:1279` coerces a non-string `request_id` to
   `None`; the `models` branch answers `not_initialized`, then `malformed_request` (with `request_id: null`) for
   missing/empty/non-string, then `malformed_request` for a bad `thread_id`, otherwise `_emit_models_result`.
   No `models_result` is written on any error path. MET.
4. **No hide-filtering + `/model` text byte-identical** — `grep -n "hide_models\|hide_imagine\|_visible_models"
   chibi/interfaces/stdio_runner.py` → 0 hits (rc=1); repo-wide hits are only `chibi/config/app.py` (setting
   definitions) and `chibi/runners/telegram.py` (pre-existing menu gating). `get_models_available` is untouched
   (`git diff chibi/services/user.py` adds only the new helper), and the `/model` formatter at
   `stdio_runner.py:235` still uses the raw marker-bearing `display_name`, so the text path is byte-identical.
   Regression covered by `test_bare_model_listing_text_is_unchanged` / `test_image_model_listing_text_is_unchanged`,
   which pin the exact marker-bearing strings. MET.
5. **Fixtures** — programmatic walk of every `*.jsonl` in `tests/fixtures/ide_protocol/` found 12 `ready` frames,
   all with `capabilities.models is True` and `commands` present. `valid_models_{input,output}.jsonl` exist and
   match the frame shape (`active` on `gpt-example`, `default == {"provider":"openai","model":"gpt-example"}`);
   `invalid_cases.jsonl` gains `models_without_request_id` → `malformed_request`, `request_id: null`; README has
   the new scenario section and the new table row. MET.
6. **Test coverage** — `test_ide_models_frame.py` collects 21 tests: handshake capability, canonical fixture
   replay, thread-scoped marker-free `active`, default thread `0`, default independent of thread selection, `null`
   default, listing failure → `request_failed`, image models in order, `/model` text regression (bare + image),
   `request_id` validation (missing/empty/non-string), `thread_id` validation (negative/string/null), pre-handshake,
   and 4 `get_default_chat_model` unit tests. All pass. The trailing "visibility settings" clause of this bullet is
   void under the owner decision (no hide-filtering exists to test). MET (substance).
7. **changelog** — one `Added` bullet under `## [Unreleased]`, worded to the shipped behaviour, no visibility claim. MET.
8. **Gates** — reproduced independently: `ruff check .` → All checks passed; `mypy .` → Success, 293 files;
   `ruff format --check` on the 8 touched Python files → 8 already formatted; `ruff format --check .` → 4 files
   would be reformatted, all pre-existing and unmodified (`AGENTS.md`, `CONTRIBUTING.md`,
   `tests/services/tools/test_ocr_pdf_tool.py`, `tests/services/tools/test_vision_tools.py`); `pytest tests/runners`
   → RC 0 (368 collected: per-file collection counts sum to 368). MET.
9. **No commit / no push / melious untouched** — MET (see integrity above).

### Environment-noise claim checked
`tests/runners/test_ide_thread_rename.py` fails 5 tests on the default Redis index, in a single-file run as well
as the full suite. Root cause is separate from this change: the extra frame is a `thread_renamed` with
`name == "42"` produced by `_emit_stored_thread_name`'s first-request sync, i.e. a stored thread name for thread 42
left in the shared index by another session. Running `pytest tests/runners` against an isolated Redis db index
(DSN derived from the app settings, index replaced, value never printed) gives RC 0 — all 368 runner tests pass,
including `test_ide_thread_rename.py`. Confirmed as storage-state pollution, not a regression.

## Issues
- None affecting the result.
- Observation (non-blocking, PM-owned file): the task's DoD test-coverage bullet still lists "visibility settings"
  even though its sibling bullet establishes that no `hide_models`/`hide_imagine` filtering exists in the stdio
  branch. The two clauses contradict each other and the second one is void under the owner decision of 2026-11-16.
  The task is reviewed as compliant because the requirement itself was cancelled; the stale clause should be
  trimmed so future readers do not read it as unmet scope. The report already flags this, so no code/test/doc
  change is requested here.
- Observation (non-blocking): `get_default_chat_model` re-states the account half of the fallback chain order
  (`default_provider` → `first_chat_ready`) that also lives in `User.get_active_llm_provider`. There is no existing
  account-level helper to reuse, so the duplication is small and the two sites are covered by unit tests; worth a
  glance if the chain changes later.

## Recommendations
None required for approval. For the PM: trim the stale "visibility settings" clause from the DoD, and pass the
updated fixture set (`valid_models_*` plus the changed `ready` frames in the six `*_output.jsonl` files and
`invalid_cases.jsonl`) to T3 for the byte-parity desktop copy.
