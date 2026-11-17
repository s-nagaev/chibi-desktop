# Task: backend-models-frame

> Provenance note (executor): the PM task file was absent at the delegated path when this task started. This file
> was written by the executor from `plan.md` T2 (authoritative) and the PM-provided context so the artifact chain
> is complete. The PM owns it: replace it with the canonical text if it differs, and flip `Status` after review.

## Status
COMPLETED

## Description
Add a `models` request to the stdio JSONL transport and answer it with a `models_result` frame, per
`.project/protocol_v11/v11_01_discovery_task.md`. Repo: `/Users/sergio/Develop/personal/chibi`, branch
`feat/stdio-model-selection` (both T1 and T2 land on it; T1 = optional `model` field on `request`, already
committed as `d0add43`).

Wire:
- client → server: `{"type":"models","request_id":"<str>"}` (plus the optional `thread_id` extension below)
- server → client: `{"type":"models_result","request_id":"<str>","models":[{"name","provider","display_name",
  "active","image_generation"}],"default":{"provider","model"}|null}`
- `ready` gains `capabilities.models: true` and keeps `commands`.

Rules:
- `active` is computed for the requesting thread with the same marker logic as `/model` selection.
- `default` is the ACCOUNT-level fallback chain (`chibi/models.py:756-778` without the thread and legacy
  per-user overrides: `gpt_settings.default_provider` → `first_chat_ready_provider_name`), never the thread
  override. Model is the resolved provider's `default_model`.
- ~~`hide_models` / `hide_imagine` applied at the new stdio branch~~ **SUPERSEDED (owner, 2026-11-16):
  no hide-filtering in stdio at all — Telegram-only feature, dead code in stdio. The shared**
  `get_models_available` helper must stay byte-compatible because it feeds `/model` and `/info` text output.
- Missing or invalid `request_id` → error frame (README global invariant #3).
- No `PROTOCOL_VERSION` bump (`.project/protocol_v11/README.md:22`).
- Recorded deviation (plan L6): the optional top-level `agent: {name}` in `ready` is NOT implemented.

## Dependencies
- `.project/protocol_v11/v11_01_discovery_task.md` (frame shape)
- `/Users/sergio/Develop/personal/chibi-desktop/model-selection/plan.md` (T2 section)
- `tests/fixtures/ide_protocol/README.md` + `tests/runners/test_ide_cwd_updates.py` (patterns)
- `chibi/services/user.py::get_models_available`, `chibi/models.py` (fallback chain), T1's
  `_apply_model_selection` (reuse, not duplicate)

## Definition of Done
- [ ] `models` branch answers `models_result` with `name`/`provider`/`display_name`/`active`/`image_generation`
      per model, in `/model` listing order, plus `default` per the account-level chain.
- [ ] `ready.capabilities.models` is `true` and `capabilities.commands` is unchanged.
- [ ] `request_id` validation: missing/empty/non-string → error frame, no `models_result`; frames before the
      handshake → `not_initialized`.
- [ ] NO `hide_models`/`hide_imagine` filtering in the stdio branch (superseded by owner decision 2026-11-16); `/model` text output byte-identical
      (regression test).
- [ ] Protocol fixtures updated: all `ready` frames carry `capabilities.models`, new valid models scenario,
      new malformed case, README scenario + case entries.
- [ ] Backend tests cover listing shape/order, active flag (thread-scoped), default resolution (unit + frame),
      validation errors, listing failure, visibility settings.
- [ ] `changelog.md` entry under `[Unreleased]`.
- [ ] Gates green: `ruff format --check` + `ruff check` + `mypy .` + `pytest` (pre-existing env-driven failures
      excepted and identified).
- [ ] No commit, no push; `chibi/services/providers/melious.py` untouched.
