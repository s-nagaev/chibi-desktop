# Review: frontend-settings

**Latest verdict (iteration 3, 2026-11-16): APPROVED.** The iteration-1 and iteration-2 verdicts and findings below are kept as history. The current verdict, with live evidence, is in the "Iteration 3" section at the end of this file.

## Model
glm-5.3-flash (Melious) — reviewer; live verification performed with direct file reads, greps, registry diff and gate re-runs.

## Verdict
CHANGES_REQUESTED

## Summary
The screen is a faithful, high-quality build of the mockup: the 10 backend sections match the mockup registry key-for-key and in order (102 rows, identical diff), typed editors, conditional reveal, validation, dirty bar, conflict banner and restart modal are all present and wired to the real commands, and all three gates are green when re-run in the worktree. One explicit DoD criterion fails in production: the hidden key MAX_CONVERSATION_AGE_MINUTES is rendered in the "Other keys" card (the executor's own test asserts this), which contradicts "must not appear in the UI at all". A few smaller mockup deviations are listed below.

## Verification performed (live, in the worktree /Users/sergio/Develop/personal/chibi-desktop-settings)

Forbidden-file rule — PASS.
`git status --porcelain`:
```
 M app/src/screens/SettingsScreen.svelte
?? app/src/screens/settings/
?? implementation/frontend-settings_report.md
?? implementation/frontend-settings_task.md
```
Untracked lane files: `app/src/screens/settings/{registry.ts, model.svelte.ts, settings.test.ts}`. No edit to `App.svelte`, `main.ts`, `lib/`, `stores/`, `transport/`, `src-tauri/`, `package.json` or any lockfile. Branch `frontend-settings` still at the base commit `33bff4e` (nothing committed) — correct, the PM commits.

Gates re-run by me (exit codes checked, not just output):
- `pnpm -C app test` → exit 0, 8 files / 41 tests passed (13 in `settings.test.ts`).
- `pnpm -C app check` → exit 0, "svelte-check found 0 errors and 0 warnings".
- `pnpm -C app build` → exit 0, built in 342 ms.

Registry fidelity — PASS (strongest evidence). Extracted `SECTIONS` from the mockup and from `registry.ts` and diffed the key lists: both 102 rows (100 dotenv keys + 2 app-level rows), **byte-identical key lists in identical section order** (`diff` empty). Section ids/titles/descriptions/searchable flag, per-key kinds, defaults, min/max and enum option lists also checked row by row against the mockup.

Evidence for the failure (issue 1), all reproduced live:
- `src-tauri/tests/shell_integration.rs:670` asserts the generated file contains `MAX_CONVERSATION_AGE_MINUTES=99999`, and `:693-696` asserts the **read/save snapshot's `values` map contains that key** with value `99999`.
- `model.svelte.ts:90-92` (and `:265-267`) builds `unknownValues` from `snap.values` filtered only by `defOf(key)` — the pinned key is not in the registry, so it is included.
- `SettingsScreen.svelte:872-890` renders every `unknownValues` entry with `<code>{key}</code>` → the literal string `MAX_CONVERSATION_AGE_MINUTES` is on screen on a normal first run.
- `settings.test.ts:130-144` asserts exactly that: `expect(other?.textContent).toContain('MAX_CONVERSATION_AGE_MINUTES')`.

## Issues

1. **BLOCKER — DoD not met: the hidden key is shown in the UI.** Task §8 and the DoD require MAX_CONVERSATION_AGE_MINUTES to be hidden ("must not appear in the UI at all"). It has no editor row (correct), but it surfaces in the new read-only "Other keys" card, and in practice it always will: the backend generates `MAX_CONVERSATION_AGE_MINUTES=99999` into the file on first run and the lossless `backend_settings_read` reports every file key in `values`. Refs: `SettingsScreen.svelte:872-890`, `model.svelte.ts:90-92`, `settings.test.ts:130-144`, `src-tauri/tests/shell_integration.rs:670,693-696`. The same card would also expose other retired keys if an older file carries them (Telegram-era / `GOOGLE_SEARCH_*`), which the task also excludes from the UI.

2. **Mockup deviation — blocked save does not focus the first invalid field.** The mockup scrolls the first invalid row into view *and* focuses its `.text-input`. The implementation only scrolls: `SettingsScreen.svelte:328-336` (`scrollToKey(firstInvalid); return;`); `grep -n "\.focus("` over the file returns nothing.

3. **Mockup deviation — Install button never becomes "Reinstall / Update".** The mockup flips the label after a successful install; the label is static `Install chibi-bot` (`SettingsScreen.svelte:496`), only disabled while `installRunning`. `grep -n "Reinstall"` over the file returns no match.

4. **Minor — install progress percentages are synthesised.** `InstallProgressEvent` carries `phase`/`status`/`tail` but no progress value (`transport/types.ts:119-146`), yet the bar is driven by hardcoded `5 / 10 / 55 / 100` (`SettingsScreen.svelte:141,145,149,162,502`). Phase-derived steps are defensible, but the bar reads as a real percentage; a phase-indeterminate bar would be honest.

5. **Minor — theming rule violation in one place.** All styling uses tokens except the `<select>` chevron, baked into a data URI with a hardcoded `#857d70` (`SettingsScreen.svelte:1447`), so the control does not follow dark themes. The report itself claims no colour literals per design-doc §7.

6. **Minor — About links are not meaningful destinations.** "Repository", "Documentation" and "Report an issue" all point at `https://github.com/search?q=chibi` (`SettingsScreen.svelte:862-864`), which is a search page, not documentation or an issue tracker. The mockup deliberately used `href="#"` placeholders; pointing at a wrong URL is a regression relative to a placeholder.

Accepted deviations (verified, no action requested): filtered and conditionally-hidden rows are removed from the DOM rather than `display:none` toggled (mockup note) — user-visible behaviour is identical and no state lives in the DOM, the report discloses it; storage-mode `redis` prefills the example URL where the mockup does not (needed because the mode is derived from `REDIS`); the app-level Appearance prefs persist through `app_settings` instead of `localStorage`, and "Simulate external edit" is replaced by the real `backend_settings_check_conflict` (mount + window focus) — both disclosed and sanctioned by design-doc §6.

## Recommendations
1. Exclude the retired-key set from the display path: filter `MAX_CONVERSATION_AGE_MINUTES` (and the Telegram / Google CSE / telegram-era UI keys) out of `unknownValues` in `model.svelte.ts` so the "Other keys" card can never show a key the task bans, while the engine keeps preserving it on save. Update `settings.test.ts:130-144` accordingly — assert the key is absent from the whole rendered screen (`document.body.textContent`, not just the row testid) instead of asserting it appears.
2. Focus the first invalid field in the blocked-save path (`scrollToKey` → also focus the row's `.text-input`).
3. Flip the Install button to "Reinstall / Update" once the install reports `status: 'installed'`.
4. Fix the select chevron to a token-derived colour (mask + `currentColor`, or a `var(--*)` in the data URI).
5. Point the About links at the real project URLs, or restore `href="#"` placeholders.
6. Optional: make the install bar phase-indeterminate instead of showing synthesised percentages.

Gate re-runs after the fix are required (test / check / build in the worktree), plus the forbidden-file rule re-check.

---

# Iteration 2 (re-review)

## Model
Melious reviewer sub-agent (lane policy); live verification performed with direct file reads, greps, registry/template inspection, gate re-runs and HTTP probes.

## Verdict
CHANGES_REQUESTED

## Summary
Four of the six iteration-1 items are genuinely fixed and re-verified live: the MAX_CONVERSATION_AGE_MINUTES / TELEGRAM_ display leak, the blocked-save focus, the hardcoded chevron colour and the Install label. The blocker is not fully closed, though. The new retired-key filter covers MAX_CONVERSATION_AGE_MINUTES, the TELEGRAM_ family, GOOGLE_SEARCH_, AWS_ and DDB_, but five banned key names are still missing from it and all five are active lines in the settings file generated on every first run. They therefore render in the read-only "Other keys" card on a normal first launch: BOT_NAME (a Telegram section 13 key, so the DoD line "Telegram keys absent" fails) plus PUBLIC_MODE, HIDE_MODELS, HIDE_IMAGINE and IMAGE_GENERATIONS_WHITELIST (the telegram-era UI keys that owner decision had removed from the mockup entirely). The report's claim that the card "can never render a banned key" is contradicted by the template. Gates are green and the forbidden-file rule holds, so the remaining work is a small, well-bounded fix: extend the retired set and extend the test to seed all five keys.

## Verification performed (live, in the worktree /Users/sergio/Develop/personal/chibi-desktop-settings)

Forbidden-file rule: PASS. `git status --porcelain` before and after the gate runs:
```
 M app/src/screens/SettingsScreen.svelte
?? app/src/screens/settings/
?? implementation/frontend-settings_report.md
?? implementation/frontend-settings_review.md
?? implementation/frontend-settings_task.md
```
Branch `frontend-settings` still at base commit `33bff4e`, nothing committed. No edit to `App.svelte`, `main.ts`, `lib/`, `stores/`, `transport/`, `src-tauri/`, `package.json` or any lockfile. `dist/` from the build is not tracked.

Gates re-run by me (exit codes checked, not just captured output):
- `pnpm -C app test` -> exit 0, 8 files / 41 tests passed (13 in `settings.test.ts`, unchanged from iteration 1, no test removed).
- `pnpm -C app check` -> exit 0, "svelte-check found 0 errors and 0 warnings".
- `pnpm -C app build` -> exit 0, built in 343 ms.

Iteration-1 items 1, 2, 3, 5, 6:
- Item 1 (partial, see blocker): `RETIRED_KEY_PREFIXES` / `RETIRED_KEYS` / `isRetiredKey` at `model.svelte.ts:37-50`, applied to `unknownValues` in both paths (`adopt()` at `:112`, post-save refresh at `:287`). The rewritten test (`settings.test.ts:130-157`) seeds the pinned key and `TELEGRAM_BOT_TOKEN`, asserts both are absent from `document.body.textContent`, asserts `SOME_LEGACY_KEY` is still surfaced, and asserts the save payload's `edits` equals `['TEMPERATURE']`. Both halves hold: `changedKeys()` iterates registry keys only (`model.svelte.ts:150-159`), so retired keys are never transmitted and preservation stays engine-side.
- Item 2: PASS. `scrollToKey` (`SettingsScreen.svelte:218-224`) focuses the row's first `input, select, textarea` with `focus({ preventScroll: true })` after `scrollIntoView`, and it is reached from the blocked-save branch (`save()` at `:335-341`).
- Item 3: PASS. `installDone` state (`:55`) is set when the progress event reports `status: 'installed'` (`:151`); the button label flips (`:501`, `Reinstall / Update`) and stays disabled while running. Not derived on mount, and the report discloses that limitation.
- Item 5: PASS. `.select` (`SettingsScreen.svelte:1449-1460`) uses `conic-gradient(from 135deg at 50% 33%, var(--text-faint) 90deg, transparent 0deg)` with `background-size: 10px 6px`, `no-repeat`, `background-position: right 12px center`. Grep for hex literals, `rgb`/`rgba`/`hsl`/`hsla` and bare named colours over the whole file returns nothing.
- Item 6: PASS by the stated rule. `SettingsScreen.svelte:867-869` point at `https://github.com/sergio/chibi-desktop` (+ `#readme`, + `/issues`), and the URL is corroborated by a repo file: `Cargo.toml:13` reads `repository = "https://github.com/sergio/chibi-desktop"`. Non-blocking observation in the report below.

Evidence for the remaining blocker (all reproduced live):
- `app/src/screens/settings/registry.ts` has no `BOT_NAME`, no `PUBLIC_MODE`, no `HIDE_MODELS`, no `HIDE_IMAGINE`, no `IMAGE_GENERATIONS_WHITELIST` (grep, any quoting).
- `model.svelte.ts:38-46` lists only `MAX_CONVERSATION_AGE_MINUTES`, `USERS_WHITELIST`, `GROUPS_WHITELIST`, `ALLOW_BOTS`, `WEBAPP_URL`, `ANSWER_DIRECT_MESSAGES_ONLY`, `MESSAGE_FOR_DISALLOWED_USERS`; `:37` prefixes are `TELEGRAM_`, `GOOGLE_SEARCH_`, `AWS_`, `DDB_`. None of the five names matches any of them.
- The generated settings file is built from `VENDORED_TEMPLATE` (`crates/chibi-client/src/backend_settings.rs:1643`, `generate_settings_text` at `:1687`, written on first run by `write_generated_settings`), and that template carries all five as active lines: `IMAGE_GENERATIONS_WHITELIST=` (`crates/chibi-client/src/backend_settings_vendored_template:269`), `HIDE_MODELS=false` (`:272`), `HIDE_IMAGINE=false` (`:275`), `BOT_NAME=Chibi` (`:457`), `PUBLIC_MODE=false` (`:516`). `BOT_NAME` is also a live key in the Rust registry (`backend_settings.rs:1373`, section S13).
- Read returns every file key in `values` (the same mechanism the iteration-1 blocker relied on, `src-tauri/tests/shell_integration.rs:670,693-696`), so with `!defOf(key)` true and `isRetiredKey` false, each of the five is pushed into `model.unknownValues` and rendered by `SettingsScreen.svelte:877-890` (`{#each model.unknownValues as [key, value]}`, `<code>{key}</code>`) on a normal first launch.
- The spec says they must not be shown at all. The mockup is THE spec, and `design/ui-mockup/settings.html` contains zero occurrences of `BOT_NAME`, `PUBLIC_MODE`, `HIDE_MODELS`, `HIDE_IMAGINE`, `IMAGE_GENERATIONS_WHITELIST` (its only `MAX_CONVERSATION_AGE_MINUTES` hits are inside the inline persistence script, not user-visible). That removal was an explicit owner decision, `design/ui-mockup-settings4_task.md:16`: "Remove keys entirely from settings.html: HIDE_MODELS, HIDE_IMAGINE, IMAGE_GENERATIONS_WHITELIST, PUBLIC_MODE (telegram-paid-bot history; irrelevant for desktop)".
- `registry.ts:6-9` already claims these keys are excluded, so the comment and the enforcement disagree today.
- The iteration-2 test does not seed any of the five, which is why the suite is green while the leak persists (`settings.test.ts:130-133`).

## Issues

1. **BLOCKER (residual of iteration-1 issue 1): banned keys still reach the UI through the "Other keys" card.** FIVE names pass the filter and are active lines in the file generated on first run, so they render on screen: `BOT_NAME` (Telegram section 13 per `design/backend-settings-inventory.md:99`, and part of "all Telegram section 1/section 13 keys" in design-doc section 6.2), plus `PUBLIC_MODE`, `HIDE_MODELS`, `HIDE_IMAGINE`, `IMAGE_GENERATIONS_WHITELIST` (the telegram-era UI keys the owner removed from the mockup entirely). Refs: `model.svelte.ts:37-50,112,287`, `SettingsScreen.svelte:877-890`, `backend_settings_vendored_template:269,272,275,457,516`, `backend_settings.rs:1643,1687,1373`, `ui-mockup-settings4_task.md:16`, task section 7/8 and the DoD line "Telegram keys absent". The report's iteration-2 statement "The 'Other keys' card can never render a banned key" is therefore not true as written.

## Recommendations

1. Extend the retired set in `model.svelte.ts` with the five missing names: `BOT_NAME`, `PUBLIC_MODE`, `HIDE_MODELS`, `HIDE_IMAGINE`, `IMAGE_GENERATIONS_WHITELIST`. Keep the single `isRetiredKey` predicate so both call sites (`:112`, `:287`) stay filtered, and keep `registry.ts`'s doc comment and the code in agreement.
2. Extend the iteration-2 test to seed all five names (plus the already-present `MAX_CONVERSATION_AGE_MINUTES`, `TELEGRAM_BOT_TOKEN`, `SOME_LEGACY_KEY`) and assert absence from `document.body.textContent`, so the guard covers the full banned set rather than one sample of it.
3. Re-run the gates in the worktree (`pnpm -C app test`, `check`, `build`) and re-check the forbidden-file rule; report the results in the report file. Do not commit (the PM commits after approval).
4. Non-blocking, for the PM to decide, no code change required by this review: the About links point at `https://github.com/sergio/chibi-desktop`, which is corroborated by `Cargo.toml:13` (the stated criterion, so not a change request), but it resolves to HTTP 404 today. The sibling `chibi` repo's remote is `git@github.com:s-nagaev/chibi.git` and the `chibi-desktop` repo has no remote configured, so the handle in `Cargo.toml` is unverifiable from the repo itself. Any URL would 404 while the desktop repo is unpublished; if the owner wants live links, the fix belongs in `Cargo.toml` metadata first, then in the three anchors.
5. Iteration-1 issue 4 (synthesised install percentages, `SettingsScreen.svelte:141,145,149,162,502`) stays deferred, unchanged. It was marked optional in iteration 1 and the deferral is acceptable; the phase-derived values are still presented as if they were measured progress.

---

# Iteration 3 (re-review)

## Model
Melious reviewer sub-agent (lane policy); live verification in the worktree `/Users/sergio/Develop/personal/chibi-desktop-settings` with direct file reads, greps, gate re-runs with explicit exit-code capture, and a git-state re-check.

## Verdict
APPROVED

## Summary
The iteration-2 blocker is fully closed. The five previously-unfiltered key names (`BOT_NAME`, `PUBLIC_MODE`, `HIDE_MODELS`, `HIDE_IMAGINE`, `IMAGE_GENERATIONS_WHITELIST`) are now members of `RETIRED_KEYS`, and the single `isRetiredKey` predicate still guards both `unknownValues` construction sites, so the read-only "Other keys" card can no longer render them. The test now seeds all seven exact-match retired keys (not just two) and asserts per-key row-testid absence, whole-screen `document.body.textContent` absence and absence from the "Other keys" card while a genuinely unknown key is still surfaced, and that a save transmits only registry keys. All three gates exit 0 when re-run live, and every iteration-1/2 fix is intact. No regression found.

## Verification performed (live)

Forbidden-file rule: PASS. `git status --porcelain` before and after the gate runs:
```
 M app/src/screens/SettingsScreen.svelte
?? app/src/screens/settings/
?? implementation/frontend-settings_report.md
?? implementation/frontend-settings_review.md
?? implementation/frontend-settings_task.md
```
`git rev-parse HEAD` = `33bff4ed8b9cb1b153d4e6a1ffd10fd7d9f77a5e` (base), nothing committed. Untracked lane files: `app/src/screens/settings/{model.svelte.ts, registry.ts, settings.test.ts}`. `git diff --stat` shows only `app/src/screens/SettingsScreen.svelte` (M, the owned lane file). No edit to `App.svelte`, `main.ts`, `lib/`, `stores/`, `transport/`, `src-tauri/`, `package.json` or any lockfile; build `dist/` is untracked.

Gates re-run by me (exit codes captured from the pipeline, not just output):
- `pnpm -C app test` -> exit 0, 8 files / 41 tests passed (13 in `settings.test.ts`, unchanged from iteration 2, no test removed).
- `pnpm -C app check` -> exit 0, "svelte-check found 0 errors and 0 warnings".
- `pnpm -C app build` -> exit 0, "built in 345ms", 134 modules transformed.

Blocker closure (iteration-2 issue 1):
- `model.svelte.ts:38-51` — `RETIRED_KEYS` now contains all five added names (`BOT_NAME`, `PUBLIC_MODE`, `HIDE_MODELS`, `HIDE_IMAGINE`, `IMAGE_GENERATIONS_WHITELIST`) alongside the seven from iteration 2, and `RETIRED_KEY_PREFIXES` still holds `TELEGRAM_`, `GOOGLE_SEARCH_`, `AWS_`, `DDB_`.
- `isRetiredKey` (`model.svelte.ts:56-58`) stays the single predicate, and both `unknownValues` sites use `!defOf(key) && !isRetiredKey(key)`: `adopt()` at `:119-120` and the post-save refresh at `:294-295`. No third, unfiltered construction site exists (grep for `unknownValues` returns only the declaration `:81` and those two).
- `SettingsScreen.svelte:877-886` renders `model.unknownValues` into the card, so the filter governs exactly what the card can show.
- `registry.ts` carries none of the five as key definitions (the only grep hit is the doc comment at line 8, which now agrees with the enforcement); registry and enforcement are in agreement.
- Test (`settings.test.ts:129-183`) seeds all seven retired names plus `SOME_LEGACY_KEY` and `OPENAI_API_KEY`, then loops over the full list asserting no `row-<key>` testid, absence from `document.body.textContent`, and absence from the "Other keys" card, while positively asserting the card still surfaces `SOME_LEGACY_KEY`. The assertions are non-vacuous: `target()` appends the mount host to `document.body`, and the positive `SOME_LEGACY_KEY` assertion on the same `other?.textContent` node proves the card content is in scope for the negative assertions. The save-payload assertion still holds (`edits` keys equal `['TEMPERATURE']`), so no retired key is transmitted.

Regression check on iteration-1/2 fixes (all intact):
- Focus on blocked save: PASS. `scrollToKey` (`SettingsScreen.svelte:218-222`) focuses the row's `input, select, textarea` with `focus({ preventScroll: true })`, reached from the blocked branch (`:337-339`).
- Select chevron: PASS. `conic-gradient(from 135deg at 50% 33%, var(--text-faint) 90deg, transparent 0deg)` (`:1451-1454`); grep for hex / `rgb`/`rgba`/`hsl` literals over the file returns nothing.
- Install / Reinstall label: PASS. `installDone` (`:55`) set on `status === 'installed'` (`:151`); label flips at `:501`.
- About links: PASS by the stated rule. `:867-869` point at `https://github.com/sergio/chibi-desktop` (+ `#readme`, + `/issues`), corroborated by `Cargo.toml:13`.
- MAX_CONVERSATION_AGE_MINUTES / TELEGRAM_ filter: PASS. Still in `RETIRED_KEYS` / `RETIRED_KEY_PREFIXES`, applied at both sites.

## Issues
None.

## Recommendations
None blocking. The deferred iteration-1 issue 4 (synthesised install percentages) remains deferred and acceptable, and the non-blocking About-URL note from iteration 2 stands (a live URL requires publishing the repo / fixing `Cargo.toml` metadata first). Neither affects this verdict.
