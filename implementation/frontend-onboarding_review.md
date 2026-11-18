# Review: frontend-onboarding-install

## Model
deepseek-v4.1-flash (reviewer sub-agent)

## Verdict
APPROVED

## Summary
The lane delivers the full 3-step onboarding wizard in the correct worktree (`frontend-onboarding`, base `33bff4e`) with the install ladder driven only through the shared transport, all `backend://install_progress` variants rendered, the verify checklist wired to the real bridge queries, the shared `ModelSelector` reused, and the provider key persisted through `backend_settings_save`. The forbidden-file rule holds exactly (`git status` shows `M app/src/screens/OnboardingScreen.svelte` plus the new `app/src/screens/onboarding/` lane files and the PM artifacts, nothing else), and all three gates were re-run by the reviewer with green results.

## Verification performed (live, in `/Users/sergio/Develop/personal/chibi-desktop-onboarding`)
- `git status --porcelain -uall`: `M app/src/screens/OnboardingScreen.svelte`, `?? app/src/screens/onboarding/wizard.svelte.ts`, `?? app/src/screens/onboarding/OnboardingScreen.test.ts`, `?? implementation/frontend-onboarding_{task,report}.md`. `git diff --name-only` filtered against `App.svelte|main.ts|lib/|stores/|transport/|src-tauri/|package.json|vite.config|tsconfig` returns nothing. No forbidden path touched, no dependency changes.
- `pnpm -C app test`: exit 0, 8 files / 38 tests passed, 10 of them the new onboarding suite; no unhandled rejections, no error/warning lines in the output.
- `pnpm -C app check`: `svelte-check found 0 errors and 0 warnings`.
- `pnpm -C app build`: `vite build` succeeded (133 modules, `dist/assets/index-D6iws4-3.js` 66.52 kB).
- Source inspection: `OnboardingScreen.svelte`, `onboarding/wizard.svelte.ts`, `onboarding/OnboardingScreen.test.ts` against `transport/types.ts` (`InstallProgressEvent`, `InstallPlan`, `RungWire`, `SettingsSnapshot`, `KeyValueWire`, `CommandMap`), `components/ModelSelector.svelte` + `components/index.ts`, `lib/router.svelte.ts`, `src-tauri/src/commands.rs` (nothing reads `CHIBI_ENV`; `BackendInfo.mock` is `bridge.is_mock()`), the mockup `design/ui-mockup/onboarding.html`, design-doc §5.4/§5.5.

## DoD verification
- [x] 3-step wizard per mockup — step indicator (`Install backend` / `Verify` / `Pick model`) with active/done states; panels 1/2/3 render conditionally in one `panel-card`; welcome block, command block with Copy, "takes about 30 seconds" hint, "How it works" explainer, "Skip for now" and final "Start chatting" all present with the mockup's copy. Verified in `OnboardingScreen.svelte` and by test 1/9.
- [x] `backend://install_progress` variants — single listener subscribed in `init()`; `probe` folds into the plan (deduplicated with the `install_probe` reply, first arrival wins), `starting` paints the rung label, `running` streams `tail` into `<pre>`, `finished` branches on `installed` (uses nested `detail.binary`), `failed` (uses `detail.reason`/`detail.code`), `cancelled`. `install_status` restores an in-flight run on re-mount. Nested `detail` shapes match `types.ts` exactly. Covered by tests 2, 3, 4.
- [x] Verify checklist per-item pass/fail on real commands — four sequential checks against `get_backend_info` (`resolvedProgram`), `get_connection_state` (`state === 'connected'`), `get_ready_info` (`protocolVersion === 1`), `get_ready_info` (`commands.length > 0`); per-item ✓/✕ marks with detail text, ratio progress bar, Continue unlocked only when all pass, Back / Run again. Covered by tests 2 and 5 (partial 75% bar, disabled continue, re-run).
- [x] Model picker reuses shared `ModelSelector` — imported from `../components` (barrel export verified), `options={MODEL_OPTIONS.map(o => o.id)}` with the mockup's three model ids, bound `value`, plus the selected model's mockup description. Covered by test 8 (3 options, default `claude-opus-4-6`, description switch, mirror, `#/chat` navigation).
- [x] Provider-key entry + persistence via app settings commands — key panel shown only when `backend_settings_read` reports no `active` non-empty key among the vendored template keys; selection from `PROVIDER_KEYS`; save invokes `backend_settings_save` with `{ request: { edits: [{ key, value }] } }` (asserted byte-equal in test 6); panel clears and finish unlocks on success. Covered by tests 6 and 7.
- [x] Screen tests via `MockTransport`, suite green — 10 tests driving the mounted screen through the singleton mock transport, command replies scripted via `respond`/`emit`; no `child_process`/spawn/exec anywhere in the lane files or the mock. 38/38 pass, exit 0.
- [x] Gates green — all three re-run by the reviewer, results above.
- [x] No edits outside the allowed file set — confirmed by `git status` / `git diff --name-only`.
- [x] Report at `implementation/frontend-onboarding_report.md` — present, accurate on counts and file list.

## Issues
None blocking. Observations:
- The `probe` phase of `InstallProgressEvent` is handled in code (`onProgress` → `applyPlan`) but never exercised by a test; the plan path is covered only through the `install_probe` command reply (test 1). Coverage is real, the event branch itself is not asserted.
- The step-2 checklist labels differ from the mockup's four lines (`spawn …`, `handshake`, `tool sync · 14 tools`, `model list · 3 models`): the screen substitutes real bridge queries, which the DoD demands, and there is no model-list command on the wire. Intentional and disclosed.
- Step 1 requires a `Continue` click instead of the mockup's ~500 ms auto-advance (disclosed), so the persisted binary and terminal tail stay readable. Mockup-faithful in every other respect.
- `binDir` is stored in the `installed` state but never rendered. Harmless.
- Dev suppression uses `get_backend_info.mock` as the stand-in for `CHIBI_ENV=dev` (disclosed). Verified independently: nothing under `src-tauri/src` reads `CHIBI_ENV`, and `BackendInfo.mock` is `bridge.is_mock()`, so no sanctioned frontend surface exists. The lane was forbidden from editing Rust and from touching transport/stores, so the fallback plus a report was the only available path. This is a lane-external wire gap, not a defect of this task.
- Default-model persistence via `localStorage['chibi-onboard-model']` (disclosed): `AppSettings` has no model field and transport types were frozen. Same mirror pattern the theme already uses. Also lane-external.

## Recommendations
- Optionally add one assertion for the `probe` event payload (emit `{ phase: 'probe', plan }` and check the rungs paint) to close the only uncovered variant branch. Not a condition of approval.
- Carry the two wire gaps to the PM as lane-external follow-ups: a sanctioned default-model field (or command) in `AppSettings`, and a queryable dev flag (e.g. on `BackendInfo`) if exact `CHIBI_ENV=dev` semantics are wanted.
