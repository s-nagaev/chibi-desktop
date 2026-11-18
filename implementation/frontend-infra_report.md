# Report: frontend-infra

## Model
deepseek-v4.1-flash (Melious)

> **Iteration 2 (re-execution after CHANGES_REQUESTED review).** Fixed the two
> blocking issues from `frontend-infra_review.md`; sections updated in place.
> New work this iteration is flagged with *(i2)*.

## Actions Taken
- Verified the exact command surface (23 commands, arg shapes) and every `backend://*` event payload shape against `src-tauri/src/commands.rs`, `src-tauri/src/bridge.rs`, `src-tauri/src/install.rs`, `src-tauri/src/app_settings.rs` and `src-tauri/src/thread_store.rs` before wiring anything.
- **Transport layer** (`app/src/transport/`): `types.ts` — the `ChibiTransport` interface (design-doc §4.2), the full `CommandMap` (23 commands, typed args/results), typed `EventPayloadMap` for all 11 `backend://*` events, wire DTOs (`AppSettings`, `ThreadMeta`, `StoredThread`, `SettingsSnapshot`, `InstallPlan`, `CmdError`, ...), `THEMES` list, and an `asCmdError` narrow. `tauri.ts` — `TauriTransport` over `@tauri-apps/api` invoke/listen (async-listen race handled: unsubscribe before resolve tears the listener down). `mock.ts` — `MockTransport` with scriptable command responses (`respond`/`respondWith`), queueable events with delays (`queueEvent`/`pumpEvents`/autoPump) and an invocation log for assertions. `index.ts` — selects TauriTransport inside the shell (`__TAURI_INTERNALS__` present), MockTransport otherwise (browser dev/tests).
- **App shell + routing**: `lib/router.svelte.ts` — runes-based hash router over three routes (`chat`/`settings`/`onboarding`), hashchange-synced. `App.svelte` — nav, connection pill, global error banner, router outlet, footer model selector; initializes the stores once.
- **Stores** (`app/src/stores/`): `connection.svelte.ts` (seeds from `get_connection_state`/`get_ready_info`, follows `backend://connection`/`backend://ready`; a live event landing mid-seed wins over the seed — race covered by a test), `settings.svelte.ts` (load via `get_app_settings`, persist via `set_app_settings`, applies `data-theme` + `--chibi-font-size`, mirrors theme to localStorage for pre-paint), `errors.svelte.ts` (subscribes `backend://backend_error` — the §9.4 banner surface; `catchCommandFailure` funnels `CmdError`-shaped rejections in), `threads.svelte.ts` (thread CRUD over `thread_list/load/save/delete`).
- **Theme system**: `app/themes.css` + `app/styles.css` lifted verbatim from `design/ui-mockup/` (design-doc §2 layout); `lib/theme.ts` applies the `data-theme` attribute; `app/index.html` carries an inline pre-paint script (theme cannot round-trip through async IPC before first paint, so the store mirrors the last authoritative theme to `localStorage['chibi-theme']` and the inline script applies it synchronously; unknown ids fall back to `claude`, mirroring the Rust `THEMES` list). Documented in both files.
- **Stub screens**: `screens/ChatScreen.svelte`, `SettingsScreen.svelte`, `OnboardingScreen.svelte` — placeholders only (lanes 6/7/8 work).
- **Shared model selector**: `components/ModelSelector.svelte` (`$bindable` value, options list caller-provided) + `components/index.ts` export; test harness `components/ModelSelectorHarness.svelte` for the binding test.
- **Webview ACL**: created `src-tauri/capabilities/default.json` for the `main` window. First attempt with per-command `allow-*` entries failed the build with "Permission allow-send-request not found" — in this Tauri version (2.12.5) app-defined commands are not part of the ACL permission namespace; only core permissions exist. The correct capability is `core:default`, which resolves to include `core:event:allow-listen/allow-emit/allow-unlisten` (the `backend://*` surface). No Rust files touched; tauri.conf.json untouched (capabilities dir is auto-included).
- **Tests**: added vitest + jsdom (devDeps), `test` script, jsdom environment in `vite.config.ts` with the client-runtime condition for vitest (documented inline). 28 tests / 7 files, all green (i2: was 26/6; added `transport/types.test.ts` with 2 tests).
- *(i2)* **Fix 1 — `InstallProgressEvent` `finished` variant** (`app/src/transport/types.ts`): corrected to match the emitter in `src-tauri/src/install.rs` (lines 271-309): added the always-present `tail: string[]` and nested the outcome extras under an optional `detail` object (`{binary, binDir}` when installed, `{reason, code}` when failed, stripped by `no_nulls` when cancelled). Verified directly against `install.rs` (the `finished` emit is `no_nulls(json!({phase, rung, status, tail, detail}))`). No consumer code existed for the type (grep: only `types.ts` + the new test), so no other call sites needed changes. Added `app/src/transport/types.test.ts`: representative installed/failed/cancelled fixtures must satisfy `EventPayloadMap[typeof EVENT_INSTALL_PROGRESS]` at compile time and behave correctly at runtime.
- *(i2)* **Fix 2 — real webview invoke/listen smoke evidence** (details in the Smoke check section below): ran the app with a temporary, self-removing IPC probe that exercised `invoke` and `listen` from inside the real Tauri webview and persisted its findings to disk through the app's own command surface. Evidence captured, probe removed, gates re-run.

## Files Created / Modified
Created:
- `app/src/transport/types.ts`, `tauri.ts`, `mock.ts`, `index.ts`, `mock.test.ts`
- `app/src/transport/types.test.ts` *(i2 — fixture test for the corrected `finished` payload shape)*
- `app/src/lib/router.svelte.ts`, `router.test.ts`, `theme.ts`
- `app/src/stores/connection.svelte.ts`, `settings.svelte.ts`, `errors.svelte.ts`, `threads.svelte.ts`, `connection.test.ts`, `settings.test.ts`, `errors.test.ts`
- `app/src/components/ModelSelector.svelte`, `ModelSelectorHarness.svelte`, `index.ts`
- `app/src/screens/ChatScreen.svelte`, `SettingsScreen.svelte`, `OnboardingScreen.svelte`
- `app/src/App.test.ts`
- `app/themes.css`, `app/styles.css` (verbatim copies from `design/ui-mockup/`)
- `src-tauri/capabilities/default.json`

Modified:
- `app/src/App.svelte` (shell replaces placeholder), `app/src/main.ts` (imports styles/themes), `app/src/app.css` (font-size knob), `app/index.html` (pre-paint script), `app/package.json` (+vitest/jsdom/test script), `app/vite.config.ts` (test env), `pnpm-lock.yaml`.

Temporary, removed after the smoke (i2): `app/src/ipc_probe.ts` and its import in `main.ts` were deleted; `main.ts` restored to its exact pre-probe content (verified via `git diff`). Nothing else was touched for the smoke; no Rust file was edited at any point (`git diff -- src-tauri crates` is empty; the debug binary was rebuilt from unchanged sources so the new capabilities file gets embedded).

## DoD Compliance
- [x] Router + app shell navigable between three stub screens (hash router; proven by UI test and smoke run)
- [x] `ChibiTransport` with `TauriTransport` + `MockTransport`; MockTransport drives 5 of the 7 test files
- [x] Stores wired to real command names/event payloads — verified against Rust source, not guessed; the one wrong shape found by the review is fixed and pinned by a test *(i2)*
- [x] Theme tokens + pre-paint application; switching persists via `set_app_settings` (store test asserts the full path)
- [x] Shared model-selector exported for lanes (`components/index.ts`)
- [x] Webview capabilities file present; **webview invoke/listen smoke now backed by real runtime evidence** — see "Smoke check" *(i2)*
- [x] Gates green *(i2, re-run after fixes)*: `pnpm -C app build` OK; `pnpm -C app check` 0 errors 0 warnings; `pnpm -C app test` 28/28 in 7 files; `cargo clippy --workspace --all-targets -- -D warnings` green; `cargo fmt --all --check` green
- [x] No stubs/TODOs in infra code (grep clean outside the allowed placeholder screens; the temporary probe was removed)
- [x] Report at `implementation/frontend-infra_report.md`

## Smoke check (capabilities / invoke / listen) — *(i2) real webview evidence*
**Method.** The debug binary loads `build.devUrl` (`http://localhost:1420`, tauri.conf.json) because the crate has no `custom-protocol` feature. So the webview runs the frontend from a vite dev server that I control:
1. Added a temporary `app/src/ipc_probe.ts` (imported from `main.ts`, no-op without `__TAURI_INTERNALS__`, so browser dev and vitest were unaffected). The probe: (a) invoked `get_connection_state`, (b) registered a `backend://connection` listener via `@tauri-apps/api/event`, (c) invoked `reconnect` (which makes the Rust bridge restart the mock session and emit fresh `backend://connection` events), and (d) after each step persisted a marker thread via `thread_save` with the observed data embedded in its content. Persistence through the app's own commands was the observation channel because screen capture and clipboard reads are blocked by command moderation in this environment.
2. Launched `./target/debug/chibi-desktop --mock` with `CHIBI_DESKTOP_HOME=/tmp/chibi-ipc-probe-home` so the thread store was sandboxed and the real store untouched.
3. Read the persisted thread JSON files from the sandbox after the app ran.

**Evidence captured (verbatim contents of `/tmp/chibi-ipc-probe-home/threads/`):**
- `ipcprobe-invoke.json` — message content `{"state":"connected","detail":null,"mock":true}`. This is a full webview round trip: the webview executed `invoke('get_connection_state')`, received the typed result from Rust, then executed `invoke('thread_save')` and the Rust thread store wrote the file to disk.
- `ipcprobe-listen-ok.json` — message content `{"event":{"state":"connected"},"at":"2026-11-16T00:51:49.550Z"}`. The webview registered a `backend://connection` listener and received a real Rust→webview event (emitted by the bridge in response to the probe's `reconnect` invoke), then persisted it via `thread_save`.

**Bonus finding (documents why the capabilities file is load-bearing).** The first smoke run used the debug binary built *before* `src-tauri/capabilities/default.json` existed; `listen` silently failed (the run persisted `ipcprobe-listen-failed.json`) because Tauri embeds capabilities at compile time and the old binary had none. After rebuilding the binary — sources unchanged, only the capabilities file now embedded — the same probe received the event. This is direct runtime proof that `capabilities/default.json` (with `core:default` → `core:event:allow-listen/unlisten/emit`) is what enables the webview event surface, and that app-defined commands work without per-command entries.

**Cleanup.** Smoke app instance killed, sandbox and vite dev server removed, probe files deleted, `main.ts` restored (diff verified to be exactly the two style imports), all five gates re-run green afterwards. Screenshot- and clipboard-based capture were attempted first but rejected by command moderation; the disk-persistence channel above is the strongest evidence available and it does not overclaim: every step above was executed inside the real WKWebView of the real debug binary.

## Notes
- The mockups live at `design/ui-mockup/` (the task text said `design/mockups/`) — same files, including `themes.css`.
- `backend://connection` live events omit `mock` (bridge emits only state+detail); the synchronous `get_connection_state` query always carries it. Typed as `mock?: boolean` accordingly. The smoke's captured event payload (`{"state":"connected"}`) confirms this on the wire.
- Connection store: seed queries can resolve after live events; implemented so live events always win (test covers the interleaving).
- The Tauri-ACL discovery (app commands not in the permission namespace) is worth a line in the task-9/T10 review context: no per-command capability maintenance is needed when lanes 6/7/8 add no new commands. **T10 caveat (i2):** any T10 end-to-end build must happen after `src-tauri/capabilities/default.json` exists — a stale binary predating it will have `listen` denied.
- `src-tauri/gen/schemas/*` regenerated as a build side effect (gitignored); `implementation/tauri-shell_task.md` was already modified before I started (not mine), and `implementation/client-v1-fixes_task.md` / `frontend-infra_task.md` are the PM's files. Nothing committed, per instructions.
- Review recommendation 3 (optional polish: move the shell's demo model list into the chat stub, relocate `ModelSelectorHarness.svelte` next to its test) was explicitly marked non-blocking and left as-is, since it changes lane-facing surface area that lanes 6/7/8 are about to consume; flagged here so the PM can decide.
