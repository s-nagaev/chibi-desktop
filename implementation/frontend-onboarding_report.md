# Report: frontend-onboarding-install

## Model
GLM (executor sub-agent, lane 8 onboarding)

## Actions Taken
- Read the task, the mockup (`design/ui-mockup/onboarding.html` — the concrete onboarding spec; `index.html` only links to it), design-doc §5.1–§5.5 and §12.4, the verified transport types, `MockTransport`, `ModelSelector`, the stores, and the Rust truth (`install.rs`, `commands.rs`, chibi-client `backend_install.rs` rung labels / `backend_settings_vendored_template` provider keys).
- Implemented the 3-step wizard replacing the placeholder `OnboardingScreen.svelte`, with the wizard state machine extracted into `app/src/screens/onboarding/wizard.svelte.ts` (runes class, one instance per screen mount, no module-level state).
- Step 1 (install ladder): `install_probe` on mount (its returned plan and the `probe` phase event are deduplicated, first arrival wins), `install_status` restore for a re-mounted wizard mid-install, rung radio selection seeded from `recommended`, only applicable rungs rendered, mockup command block `pipx install chibi-bot` with Copy button, `install_start` with the picked rung, `backend://install_progress` rendering for all phases: `starting` (rung label), `running` (indeterminate bar + streamed tail), `finished` all three statuses (`installed` shows persisted binary from `detail.binary` + tail + Continue; `failed` shows `detail.reason`/`detail.code` + tail + Try again; `cancelled` shows notice + Try again). Cancel button during a run invokes `install_cancel`.
- Step 2 (verify): four checklist items wired to real bridge queries, run sequentially — binary resolved (`get_backend_info.resolvedProgram`), spawn/connect (`get_connection_state.state === 'connected'`), handshake (`get_ready_info.protocolVersion === 1`), command advertisement (`get_ready_info.commands.length > 0`). Per-item pass/fail marks with detail text, progress bar by pass ratio, Continue only when all pass, Back / Run again.
- Step 3 (model picker + provider key): reuses the shared `ModelSelector` from `components/index.ts` with the mockup's three models and descriptions; first-run provider-key panel offering exactly the vendored template's provider keys, saved via `backend_settings_save` (`edits: [{key, value}]`); "Start chatting" and "Skip for now" navigate to chat through the shared router.
- Suppression (§5.4): the forced key panel is suppressed for dev/mock sessions, detected via `get_backend_info.mock` (captured during the verify checks). See deviations below for the `CHIBI_ENV` gap.
- Tests: `app/src/screens/onboarding/OnboardingScreen.test.ts`, 10 tests driving the mounted screen through the singleton `MockTransport` (same convention as `App.test.ts`): plan rendering + applicable rungs, full happy path starting→running(tail)→finished(installed)→verify all-pass, failed terminal + retry, cancel + cancelled terminal, failing connect check + disabled continue + re-run, forced key screen + save payload + unlock, mock-backend suppression, model selection + mirror + finish navigation, skip navigation, probe failure surfaced as inline error. No real installer is ever spawned; everything is scripted command replies and emitted events.
- Fixed during iteration: optimistic `startInstall` fallback now only fills an idle state (never clobbers a terminal event that arrived early); key save no longer re-reads the snapshot (engine-confirmed write, avoids racing an external editor); per-test reset of the shared transport/router singletons.

## Files Created / Modified
- `app/src/screens/OnboardingScreen.svelte` (rewritten; lane-owned)
- `app/src/screens/onboarding/wizard.svelte.ts` (new, lane dir)
- `app/src/screens/onboarding/OnboardingScreen.test.ts` (new, lane dir)
- `implementation/frontend-onboarding_report.md` (this file)

No shared/forbidden file touched: `git status` shows only `M app/src/screens/OnboardingScreen.svelte` and the new `app/src/screens/onboarding/` directory (the untracked task file predates the lane).

## DoD Compliance
- [x] 3-step wizard per mockup (install ladder → verify checklist → model picker)
- [x] `backend://install_progress` rendering for all variants (probe/starting/running/finished installed|failed|cancelled) with per-rung progress and tail output
- [x] Verify checklist with per-item pass/fail wired to real commands (`get_backend_info`, `get_connection_state`, `get_ready_info`)
- [x] Model picker reuses shared `ModelSelector`; provider-key entry + persistence via app settings commands — see deviation on the default-model field
- [x] Screen tests via MockTransport cover all the above; vitest suite green (38/38 across the app, 10 new)
- [x] Gates green in the worktree: `pnpm -C app build` ok, `pnpm -C app check` 0 errors / 0 warnings, `pnpm -C app test` 38 passed
- [x] No edits outside the allowed file set
- [x] Report at `implementation/frontend-onboarding_report.md`

## Notes
Deviations and wire gaps, all implemented locally as instructed ("implement locally and report to PM"):

1. **No default-model field on the wire.** `AppSettings` (theme/fontSize/fontFamily/backendBin/window) has no field for a default model, and transport types were frozen. The picked model is mirrored to `localStorage['chibi-onboard-model']` (same pattern as the theme pre-paint mirror in `index.html` / settings store). A sanctioned `AppSettings` field (or a dedicated command) is needed to make the pick survive across machines; the chat lane's per-thread `lastModel` is unaffected.
2. **`CHIBI_ENV=dev` is not queryable.** §5.4 says dev suppresses the forced first-run key screen, but no command exposes that env var (nothing in `src-tauri` reads `CHIBI_ENV` either). The UI uses `get_backend_info.mock` as the dev-session stand-in, captured during the verify checks. If the owner wants exact `CHIBI_ENV` semantics, the Rust side needs to expose it (e.g. a `dev` flag on `BackendInfo`) — lane-external change.
3. **Installed state is user-advanced, not timed.** The mockup auto-advances to verify ~500 ms after "✓ Installed"; the screen instead shows the installed confirmation (persisted binary + tail) and a Continue button. With a real 30-second install, a timed auto-advance would flash by unreadably, and the terminal tail is part of the DoD's required rendering. Behavior is otherwise mockup-faithful.
4. **Model picker form.** The mockup draws model radio cards; the DoD mandates the shared `ModelSelector`, so the screen uses the shared select with the mockup's model list and shows the selected model's mockup description underneath. Card styling can be revisited if the shell later grows a model registry.
5. **Provider-key catalog** is the vendored template's key list (`PROVIDER_KEYS` in `wizard.svelte.ts`, template order); a key counts as present only when its dotenv state is `active` with a non-empty value.
6. No new runtime dependencies.
