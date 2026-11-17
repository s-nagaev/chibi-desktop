# Task: backend-model-field

## Status
COMPLETED (commit d0add43, APPROVED review iter1)

## Description
Add an optional `model` field to the stdio protocol `request` message so a client can select the active model per thread.

Repo: `/Users/sergio/Develop/personal/chibi` (Python). Work on NEW branch `feat/stdio-model-selection` (create from current HEAD). DO NOT commit anything; leave changes uncommitted in the worktree. Pre-existing dirty file `chibi/services/providers/melious.py` must NOT be touched, reverted, or included in anything.

Implementation (file: `chibi/interfaces/stdio_runner.py`):
1. `_valid_request` (static method, return block ~lines 846-859): accept optional `model` field — `isinstance(message.get("model"), (str, type(None)))`.
2. Factor the model-selection logic out of the `/model <arg>` slash branch (lines ~1042-1065) into a shared helper. The `/model` branch must call the helper too — its text behavior must stay byte-identical (add a regression test proving bare `/model` listing and `/model <n>` confirmation text is unchanged).
3. In `_run_request` (~:984), BEFORE `handle_user_prompt` is called: if `message.get("model")` is a non-empty string, resolve it through the helper (the helper matches 1-based index | `name` | `display_name` over the listing; the field is documented as the model id `name`) and activate via the same path the slash branch uses (`set_active_model`, `chibi/services/user.py:50`). On unknown/invalid model: emit the existing `invalid_argument` error frame with the request_id and do NOT run the prompt. `None`/absent/empty string = no-op.
   - IMPORTANT: never match against `display_name` containing the active marker "🟢" — that marker is prepended to the active model's display_name (`chibi/services/user.py:2502-2504`). The request `model` field semantics: exact id match preferred; index/display_name matching inherited from the helper is acceptable but the id path must work.
   - Semantic deviation to record in the report: null/absent `model` is a no-op, NOT "clear per-thread override" (spec v11_01b's `model:null` semantics are deliberately NOT implemented).
4. `result` frame already reports the used model (`stdio_runner.py:1072-1081` via `interface.response_model`) — no changes needed there. Verify with a test.

Tests (`tests/runners/test_ide_*.py`, pattern: existing `test_ide_cwd_updates.py` / `test_ide_transport_contract.py`):
- request with valid model id → conversation runs with that model active; `result.model` reflects it (or the mock interface reports it).
- request without `model` → behavior identical to today (no-op).
- request with unknown model → `error` frame, code `invalid_argument`, conversation NOT run.
- `/model` text regression: bare listing + `/model <n>` byte-identical to before refactor.

Wire fixtures: if the existing fixture format (`tests/fixtures/ide_protocol/`, 14 files + README) covers request messages, add cases per README scenario conventions; do not modify existing fixtures.

Gates (repo AGENTS.md §4): `task lint && task test` must pass (fallback: `ruff format --check . && ruff check . && mypy chibi/ && pytest -q`).

CHANGELOG (`changelog.md`): add a `## [Unreleased]` section at the top (Keep-a-Changelog style; repo currently has none) with an Added bullet.

## Dependencies
- Repo AGENTS.md at /Users/sergio/Develop/personal/chibi/AGENTS.md — read and follow (naming, tests, gates, changelog rules).
- Protocol spec (context only): `.project/protocol_v11/v11_01b_select_model_task.md`.
- Plan: /Users/sergio/Develop/personal/chibi-desktop/model-selection/plan.md (tasks T1; T2 will build on this).

## Definition of Done
- [ ] New branch `feat/stdio-model-selection` exists; changes uncommitted; `melious.py` untouched (verify with `git status` / `git diff --stat` that only expected files changed).
- [ ] `request` accepts optional `model`; valid id activates per-thread model before prompt processing.
- [ ] Unknown model → `invalid_argument` error, prompt not run; absent/null → no-op.
- [ ] `/model` slash behavior byte-identical (regression test present and passing).
- [ ] New tests pass; full gate suite (`task lint && task test`) green.
- [ ] CHANGELOG has `## [Unreleased]` Added entry.
- [ ] Report file `backend-model-field_report.md` created next to this task file.
