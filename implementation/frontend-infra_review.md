# Review: frontend-infra

## Model
deepseek-v4.1-flash (Melious)

## Verdict
CHANGES_REQUESTED

## Summary
Strong, honest implementation work: the transport layer, stores, router, shell, theme plumbing, stub screens, model selector and capabilities file all exist and are wired to the real Rust surface (23 commands, 11 `backend://*` events, camelCase args) as far as I could verify line by line, and every gate reproduces green on the working tree. One DoD criterion is nevertheless violated: the `backend://install_progress` `finished` payload type in `app/src/transport/types.ts` contradicts the emitter in `src-tauri/src/install.rs` (missing required `tail`, and the outcome extras are nested under `detail`, not top-level), which is exactly the "verified against source, not guessed" claim. The manual invoke/listen smoke of DoD item 6 also stops short of demonstrating the webview path.

## Verified environment
- Workdir `/Users/sergio/Develop/personal/chibi-desktop`, branch `main`, `HEAD = 8f43287` (unchanged, same as the task's stated base). Working tree uncommitted, as expected.
- `git status --porcelain src-tauri crates` → only `?? src-tauri/capabilities/`; `git diff -- src-tauri crates` is empty. **No Rust file modified.**
- Modified tracked files: `app/index.html`, `app/package.json`, `app/src/App.svelte`, `app/src/app.css`, `app/src/main.ts`, `app/vite.config.ts`, `pnpm-lock.yaml`, plus (not the executor's) `implementation/tauri-shell_task.md`.
- `design/` untouched; `implementation/` contains only the task, the report and the PM-owned task status files.
- The `implementation/tauri-shell_task.md` diff is a 1-line PM status flip (`IN_PROGRESS` → `COMPLETED`), i.e. not an executor change. The report's attribution is correct.

## Gates re-run by the reviewer
| Gate | Command | Result |
| --- | --- | --- |
| Frontend build | `pnpm -C app build` | PASS (131 modules, `dist/` emitted) |
| Type/lint check | `pnpm -C app check` | PASS, 0 errors / 0 warnings |
| Rust clippy | `cargo clippy --workspace --all-targets -- -D warnings` | PASS, exit 0 |
| Rust format | `cargo fmt --all --check` | PASS, exit 0 |
| Unit/UI tests | `pnpm -C app test` | PASS 26/26 in 6 files |

## DoD verification (against the code, not the report)
- [x] **Router + shell navigable between three stub screens** — `lib/router.svelte.ts` (runes hash router, 3 routes, unknown hash → `chat`), `App.svelte` nav + outlet + `router.current`. Stub screens are genuine 3-line placeholders (`ChatScreen/SettingsScreen/OnboardingScreen.svelte`). Covered by real UI tests (`App.test.ts` mounts the shell over `MockTransport` and asserts the screen swap on `hashchange`).
- [x] **`ChibiTransport` + `TauriTransport` + `MockTransport`; Mock drives UI-level tests** — `transport/types.ts` (§4.2 interface, `on` returns unlisten, typed `invoke`), `tauri.ts` (async-listen race handled: `disposed` flag tears down an unlisten that resolves after cancellation), `mock.ts` (scriptable replies, queued events, invocation log), `index.ts` (Tauri vs browser selection). `MockTransport` drives `mock.test.ts`, the three store tests and `App.test.ts` — 4 of 6 test files.
- [x] **Stores wired to real command names/event payloads** — verified command by command against `src-tauri/src/lib.rs` `generate_handler!` (23 commands, exact set match) and `src-tauri/src/commands.rs` signatures; args are camelCase (`requestId`, `threadId`, `workspaceRoot`, `editorContext`, `{settings}`, `{request}`, `{rung}`, `{thread}`), matching Tauri 2's camelCase argument default and the explicit `rename_all = "camelCase"` on the snake_case-arg commands. Return types match `SendRequestAck`, `ConnectionState`, `ReadyInfo`, `BackendInfo`, `AppSettings`, `SettingsSnapshot`, `ConflictReport`, `InstallPlan`, `ThreadMeta`, `StoredThread`. All 11 event names match the constants in `bridge.rs`/`install.rs`, and payload shapes match the `json!` emitters (`connection` = state+detail only, `ready`, `status`, `delta`, `result`+`usage_json`, `error`, `backend_error`, `message`, `agent_event`, `cwd_update`) — **with one exception, see Issues.** `THEMES` (6 ids) and `DEFAULT_THEME` mirror `app_settings.rs` exactly; `CmdError` code list mirrors `commands::codes`.
- [x] **Theme tokens + pre-paint application; switching persists via app settings** — `app/themes.css` and `app/styles.css` are byte-identical to `design/ui-mockup/` (diffed); `data-theme` on `<html>`, inline pre-paint script in `index.html`, `lib/theme.ts` shares the vocabulary with it, `settings.svelte.ts` applies theme + `--chibi-font-size` on load and on `set_app_settings`, and mirrors the theme to `localStorage['chibi-theme']` (the same key the mockup's own `theme.js` uses). The mock `save()` test asserts the whole path. Note: the pre-paint read is served by the localStorage mirror rather than by an IPC `get_app_settings` call, a documented and sound deviation (async IPC cannot complete before first paint).
- [~] **Webview capabilities file + manual invoke/listen smoke** — file present and correct; the smoke does not prove the webview path. Details in Issues #2.
- [x] **Gates green** — reproduced independently, see table.
- [x] **No stubs/TODOs in infra code** — grep for `todo|fixme|xxx|hack|not implemented` is clean; the only "placeholder" hits are the three allowed stub screens and a comment on the shell's demo model list.
- [x] **Report at `implementation/frontend-infra_report.md`** — present and unusually candid about its own limitations.

## Issues
1. **`backend://install_progress` `finished` payload type is wrong in `app/src/transport/types.ts` (lines 130-138).** The emitter (`src-tauri/src/install.rs:300-309`) sends
   `{ phase: "finished", rung, status, tail: string[], detail?: {...} }`, where `detail` is `{binary, binDir}` for `installed`, `{reason, code}` for `failed`, and stripped by `no_nulls` for `cancelled`. The TS union declares the outcome fields at the top level (`binary?`, `binDir?`, `reason?`, `code?`) and omits the always-present `tail: string[]` entirely. A lane-8 onboarding consumer trusting this type reads `undefined`. The `probe`, `starting` and `running` variants are correct. This contradicts the DoD criterion "Stores wired to real command names/event payloads from src-tauri (verified against source, not guessed)" and the report's claim that every payload shape was checked against source.
2. **The DoD's manual smoke does not demonstrate webview invoke/listen.** I verified the ACL side independently and it is sound: `src-tauri/tauri.conf.json` declares its window without a `label`, and `tauri-utils-2.10.2/src/config.rs:2471` defaults it to `"main"`, matching `capabilities/default.json`'s `windows: ["main"]`; `core:default` resolves through `src-tauri/gen/schemas/acl-manifests.json` to `core:event:default` = `allow-listen/allow-unlisten/allow-emit/allow-emit-to`; and app commands bypass the ACL because the ACL is only consulted for app-defined commands when an app ACL manifest exists (`tauri-2.12.5/src/webview/mod.rs:2080`, `has_app_acl_manifest`), while this repo has no `src-tauri/permissions/` directory. What is left unproven is the runtime path itself: the documented smoke only shows a rendering window and an absence of Rust-side `emit ... failed` lines, and `emit` never fails for lack of a listener, so neither `invoke` nor `listen` is exercised by that evidence. The report states this honestly, but the criterion is not met.
3. **Minor (non-blocking).** `App.svelte` carries a hardcoded demo model list (`claude-opus-4-6`, ..., `glm-5.3 (melious)`) for the shell footer, which is a placeholder living in infra code rather than in a stub screen. `components/ModelSelectorHarness.svelte` is a test-only component placed in `src/components/`; it is not exported by `components/index.ts`, so the lane-facing API stays clean.

## Recommendations
1. Correct the `finished` variant of `InstallProgressEvent` to match `install.rs`: add `tail: string[]` and nest the outcome under `detail?: { binary?: string; binDir?: string; reason?: string; code?: string }`. A one-assertion unit test over a representative payload (installed / failed / cancelled) would keep it from drifting again. Change only `app/src/transport/types.ts` (+ a test); no Rust edits are needed, and nothing else in the lane API changes.
2. Close the smoke criterion with evidence the webview actually used IPC. The cheapest honest option is a temporary probe in the T10 end-to-end gate: render an element whose presence depends on a successful `invoke('app_version')` plus a received `backend://connection` event, and capture it in the T10 smoke screenshot. Alternatively run a debug build with devtools and record `invoke`/`listen` from the console. If neither is achievable before this task closes, say so explicitly in the report and hand the item to T10 rather than implying it was verified.
3. Optional polish while touching the file: move the shell's demo model list into the chat stub (or note it as lane-6 input), and relocate `ModelSelectorHarness.svelte` next to the test that uses it.
