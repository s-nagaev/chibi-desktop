# Review: desktop-ui-models

## Model
deepseek-v4.1-flash (reviewer for T5)

## Verdict
APPROVED

## Summary
All seven DoD criteria pass on independent verification: the hardcoded lists are gone, the catalog is capability-gated on both selection surfaces, the selector uses a `{value,label}` contract with the model id as the single id space, and all three gates are green on the uncommitted tree. The executor's one declared deviation (no edit to `transport/tauri.ts`) is a defensible reading of a task text that assumed per-event wrappers the transport does not have.

## Independent verification (commands actually run, all in /Users/sergio/Develop/personal/chibi-desktop)

| Check | Command | Result |
| --- | --- | --- |
| DoD 1: no hardcoded model strings | `grep -rn 'claude-' app/src` | 0 hits (only remaining `claude` strings are the `THEMES`/`DEFAULT_THEME` theme id) |
| DoD 6: svelte-check | `pnpm -C app check` | 0 errors, 0 warnings |
| DoD 6: vitest | `pnpm -C app test` | 14 files, 108 tests passed |
| DoD 6: build | `pnpm -C app build` | OK, 150 modules, `dist/assets/index-CLN0xsrx.js` 143.22 kB |
| DoD 7: scope | `git status --porcelain` | only `app/src/**` modified plus untracked `app/src/components/modelOptions.ts`, `app/src/screens/onboarding/wizard.test.ts`; no `src-tauri/`, no `crates/` |
| DoD 7: not committed | `git rev-parse HEAD`, `git branch --show-current` | HEAD still `f22ec2f` on `feat/model-selection`, worktree dirty |
| Test-count integrity | `git diff app/ \| grep -cE '^[-+]\s*(it\|test)\('` | 14 net new `it(` (12 added/1 renamed in tracked files, 3 in the new `wizard.test.ts`); baseline 94 -> 108. No test deleted. |

### DoD 1: no hardcoded lists
`App.svelte` placeholder list and `selectedModel` removed, together with the demo footer (permitted by task item 7). `Composer.svelte` fallback list removed. `wizard.svelte.ts` `MODEL_OPTIONS` and `modelDescription()` deleted. The only survivor is `registry.ts` (untouched, see Observations).

### DoD 2: catalog fetched, capability-gated
`ChatState.refreshModels()` (state.svelte.ts ~200-228) reads `get_ready_info` first and only then invokes `list_models`; `ready?.models !== true` settles to an empty catalog without a wire call. `OnboardingWizard.loadModels()` mirrors the same gate with `threadId: null`. Proven by three independent tests that count invocations: `state.test.ts` "never calls list_models when the capability is absent", `ChatScreen.test.ts` "leaves the selector disabled when the backend does not advertise models" (asserts `data-models-state="unsupported"`, `select.disabled`, `select.options.length === 0`, call count unchanged), `wizard.test.ts` "never asks for a catalog the backend does not advertise".

### DoD 3: {value:id, label:displayName}, id persistence, unknown id kept
`modelOptions.ts` maps `ModelEntry.name -> value`, `displayName -> label`, and prepends a `"<id> (unknown)"` entry for a selected id the catalog does not carry. `ModelSelector.svelte` now keys and renders `option.value`/`option.label`. `ChatState.model` is documented and used as the id; `openThread` keeps `stored.lastModel` verbatim and `save()` writes `lastModel: this.model`. Covered by `state.test.ts` "keeps a stored lastModel the catalog does not carry" (`state.model === 'retired-model'`, catalog does not contain it) and `wizard.test.ts` "keeps a mirrored pick the catalog does not carry, marked unknown".

### DoD 4: send_request carries model; result frame updates the id space
`sendUserMessage` invokes `send_request` with `model: this.model ?? null`; the result handler sets `this.model = event.model` when the frame carries one. Tests: "carries the selected model id on send_request" (wire arg + persisted `lastModel`), "sends null when nothing is selected", and the extended result-frame test asserting `state.model` and `stored.lastModel` both become the frame's model. Cross-checked against the backend: `chibi/interfaces/stdio_runner.py:1195` emits `result["model"] = interface.response_model`, which is the catalog id (fixtures: `"model": "gpt-example"` matches `name` in `valid_models_output.jsonl`), so the single id space holds at the protocol level.

### DoD 5: selector contract, both call sites, ChatScreen wiring
Contract extended; the only two consumers (`Composer.svelte:142`, `OnboardingScreen.svelte:307`) both pass `{value,label}` options; the test harness was updated too. `ChatScreen.svelte:87` now passes `models={chat.models}` where previously nothing was passed, so the fallback can no longer appear. `ChatScreen.test.ts` mounts the real screen and asserts the rendered option texts are display names while the value is the id, and that the picked id reaches `send_request`.

## Issues (non-blocking observations, no action required for this task)

1. **`registry.ts` still holds model-ish example strings.** `app/src/screens/settings/registry.ts:108,116` carry `ex: 'melious/glm-5.3, deepseek/deepseek-chat'` and `ex: 'gpt-5-mini'` as the example text of `FAILOVER_CHAIN_MASTER` / `VISION_MODEL` settings hints. These are env-var examples in a settings editor, not a model-selection surface; the file is outside the task's file list and was left untouched (0 diff lines). The DoD operationalizes criterion 1 as `grep 'claude-' = 0 hits`, which holds. Flagged only so the owner can decide whether the "examples" text should also read from the catalog or stay illustrative.
2. **`ModelSelectorHarness.svelte` lost its trailing newline.** `git diff` prints `\ No newline at end of file`; the committed version ended with a LF. Cosmetic, test-only file, not a DoD item.
3. **`active` flags are per-thread and not re-fetched on thread switch.** The catalog is fetched on attach with the then-current thread id; switching threads does not re-fetch, so `active` describes the thread that was open at mount. Nothing in the UI renders `active`, and the task did not require it; the executor documents it (report note 6) rather than hiding it.
4. **Catalog `default` is not applied to a fresh thread.** A new thread keeps the user's explicit pick or no selection; the task pinned selection to the user's pick and the result frame, so this matches the DoD.

## Assessment of the declared deviation: `transport/tauri.ts` untouched

**Defensible, not a gap.**

- The task text of item 2 ("listen for `backend://models` and expose it through the same pattern as the existing cwd event; expose `listModels(threadId?)` invoke") presumes per-event wrappers. That pattern does not exist: `TauriTransport` exposes exactly two methods, `on<K extends BackendEventName>()` and `invoke<K extends BackendCommand>()`, both fully generic, and `grep get_cwd app/src/transport/tauri.ts` returns 0 hits, i.e. the cwd event/command the task cites as the model already has no wrapper. Adding bespoke `listModels`/`onModels` methods would have been a new pattern, not "the same pattern".
- The DoD clause reads "No changes outside app/ (transport/types+tauri included in app/)". Its function is to draw the write boundary (transport lives inside `app/`), not to mandate an edit to a specific file. `tauri.ts` and `mock.ts` are inside `app/` and needed no change.
- The wiring is nonetheless real and type-checked: `EVENT_MODELS` joined `BackendEventName` and `EventPayloadMap`, `list_models` joined `CommandMap`, and `MockTransport` drives both generically (no mock code added, only fixtures scripted). Both the type-level test (`types.test.ts`) and the end-to-end `ChatScreen` UI test exercise the path.
- The frontend contract matches the committed T4 bridge exactly: `src-tauri/src/bridge.rs:78` `EVENT_MODELS = "backend://models"`, `src-tauri/src/commands.rs:620` `list_models(thread_id: Option<String>)` with `rename_all = "camelCase"` (so `{ threadId }` is right), `bridge.rs:836` emits `"models": info.models` in the ready payload, and `bridge.rs` `ModelsCatalog` is `rename_all = "camelCase"` (`displayName`, `imageGeneration`), matching the frontend `ModelEntry`/`ModelsCatalog`. The task's `threadId?: number | null` is a stale note: T4 takes the frontend thread UUID, so `string | null` is correct here (report note 2 agrees).

Correcting the task text before reuse (drop the assumption of per-event transport wrappers; state the boundary requirement only) is the recommendation, and it is a PM-side fix, not an executor defect.

## Recommendations
None required for approval. Optional cleanups for a later pass: restore the trailing newline in `ModelSelectorHarness.svelte`, and decide on the `registry.ts` example strings (observation 1). Both are outside the DoD.
