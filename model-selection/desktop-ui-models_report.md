# Report: desktop-ui-models

## Model
deepseek-v4.1-flash (executor for T5)

## Actions Taken

### 1. Wire contract (`app/src/transport/types.ts`)
- `EVENT_MODELS = 'backend://models'` added to the `EVENT_*` constants and the `BackendEventName` union; `EventPayloadMap[EVENT_MODELS] = ModelsCatalog`.
- New `ModelEntry` (`name`, `provider`, `displayName`, `active`, `imageGeneration`), `DefaultModel` (`provider`, `model`) and `ModelsCatalog` (`models`, `default?: DefaultModel | null`) mirroring `bridge.rs`, documented as both the `list_models` answer and the event payload.
- `SendRequestArgs.model?: string | null` (omitted/null keeps the backend default).
- `CommandMap.list_models: [{ threadId?: string | null }, ModelsCatalog]`.
- `ReadyInfo.models: boolean` (required; the bridge always emits it, `false` when unadvertised).

### 2. Transport (`app/src/transport/tauri.ts`, `mock.ts`)
- No change needed, and this is deliberate: `TauriTransport` is a fully generic passthrough (one `listen`/`invoke` pair for all events and commands; `get_cwd` has no wrapper either, `grep get_cwd app/src/transport/tauri.ts` = 0 hits). `backend://models` and `list_models` therefore already travel through the same path as the cwd event, and `MockTransport` scripts them with no new code. Adding bespoke methods would have been the only deviation from the existing pattern.

### 3. Chat view model (`app/src/screens/chat/state.svelte.ts`)
- New state: `models = $state<ModelEntry[]>([])` and `modelsLoaded = $state(false)`.
- `refreshModels()`: reads the capability with `get_ready_info`; when `ready?.models !== true` it never invokes `list_models` and settles with an empty catalog, otherwise it fetches `list_models({ threadId })` (the frontend thread UUID, `null` before the first send). Best effort: any failure leaves an empty catalog instead of a UI error; a single in-flight fetch is enforced.
- `attach()` subscribes `backend://models` (adopts the pushed catalog, so a re-fetch keeps the UI in step) and `backend://ready` (retries the fetch when the capability arrives after an earlier miss), then kicks one fetch.
- `model` documented as the model **id** (`ModelEntry.name`), the single id space shared with `thread_save(lastModel)` and the result frame.
- Send path now invokes `send_request` with `model: this.model ?? null`.
- Result frame: `if (event.model !== undefined) this.model = event.model` (the id the backend actually ran) before the thread save, so `lastModel` stays in the same space.
- Fix found by the new tests: `newThreadIfNeeded()` used to call `newThread()`, which resets `model = undefined`, so a model picked before the first send of a fresh screen was silently dropped. The implicit thread now preserves the selection (an explicit new thread / `/clear` still resets to the backend default).

### 4. Selector contract
- New `app/src/components/modelOptions.ts`: `ModelOption {value, label}` plus `toModelOptions(catalog, selected)`. The value is the model id, the label the display name; a selected id the catalog does not carry keeps its own entry, labelled `<id> (unknown)`, instead of being silently reset. Shared by both call sites (no duplicated mapping).
- `ModelSelector.svelte`: `options: ModelOption[]`, keyed by `option.value`, renders `option.label`. Still catalog-agnostic.
- `ModelSelectorHarness.svelte` updated to the new option shape.

### 5. Call sites
- `Composer.svelte`: hardcoded fallback list removed; takes `models: ModelEntry[]` (default `[]`), maps it with `toModelOptions(models, chat.model)`, binds `bind:value={chat.model}`, disables the selector when there is nothing to offer, and publishes the honest state on `data-testid="composer-models"` / `data-models-state` (`loading` | `ready` | `unsupported`).
- `ChatScreen.svelte`: `models={chat.models}` passed into the Composer. This is the wiring point that was missing: today `models` was never passed, so the fallback always showed.
- `OnboardingScreen.svelte` + `wizard.svelte.ts`: `MODEL_OPTIONS` and `modelDescription()` deleted (they held the last hardcoded `claude-*` ids in `app/src`); the wizard now fetches the real catalog with `loadModels()` (same capability gate, `threadId: null`) when step 3 opens, exposes `modelOptions`, and the step renders an empty disabled picker with an explanatory line when the backend advertises no catalog. The `chibi-onboard-model` mirror is unchanged except that a stored id is kept as-is (marked unknown by the selector) rather than validated against the deleted list.
- `App.svelte`: the dev-harness footer selector and its `selectedModel`/`models` placeholder state are removed (demo-only, and the real selection lives in the composer). No model string remains in the shell.

### 6. Tests (14 new/updated, `pnpm -C app test`)
- `state.test.ts` (+7): catalog fetched for the open thread when the capability is advertised; `list_models` never called when it is absent; retry once `backend://ready` reports the capability; catalog adopted from `backend://models`; `send_request` carries the picked id; `null` without a selection; a stored `lastModel` the catalog does not carry is kept. Extended the existing result-frame test with the single-id-space assertions (`state.model` and persisted `lastModel`).
- `ChatScreen.test.ts` (+2): the catalog renders (`GLM 5.3 Flash` / `DeepSeek 4.1 Flash`) and the picked id travels on `send_request`; with no capability the selector is disabled, empty and the backend is never asked.
- `wizard.test.ts` (new, +3): option mapping to `{value,label}`, unknown mirrored pick marked unknown, and the closed capability gate.
- `types.test.ts` (+2): the catalog payload satisfies both the event map and the command signature, including the `default` split (the event omits it, the command answers `null`).
- `App.test.ts`: harness test now uses `{value,label}` options (value = id, label = display name); the shell footer assertion became a composer-selector assertion. All `ReadyInfo` fixtures across `App/ChatScreen/state/settings/connection/mock` tests gained `models`.

## Files Created / Modified
- app/src/transport/types.ts (modified)
- app/src/components/modelOptions.ts (created)
- app/src/components/ModelSelector.svelte (modified)
- app/src/components/ModelSelectorHarness.svelte (modified)
- app/src/screens/chat/state.svelte.ts (modified)
- app/src/screens/chat/Composer.svelte (modified)
- app/src/screens/ChatScreen.svelte (modified)
- app/src/App.svelte (modified)
- app/src/screens/OnboardingScreen.svelte (modified)
- app/src/screens/onboarding/wizard.svelte.ts (modified)
- app/src/screens/onboarding/wizard.test.ts (created)
- app/src/screens/chat/state.test.ts, app/src/screens/chat/ChatScreen.test.ts, app/src/App.test.ts, app/src/transport/types.test.ts, app/src/transport/mock.test.ts, app/src/stores/connection.test.ts, app/src/screens/settings/settings.test.ts, app/src/screens/onboarding/OnboardingScreen.test.ts (modified)
- 17 files changed, +511/-101; nothing committed; `git status` shows only `app/` (plus the pre-existing untracked `model-selection/` artifact dir and the regenerated, ignored `app/dist/`).

## Gate Results
- `pnpm -C app check` (svelte-check): 0 errors, 0 warnings.
- `pnpm -C app test` (vitest): 14 files, 108 tests passed (baseline 94, so 14 new).
- `pnpm -C app build`: OK (150 modules, `dist/assets/index-CLN0xsrx.js` 143.22 kB).
- `grep -rn 'claude-' app/src` = 0 hits (the only remaining `claude` strings are the `THEMES`/`DEFAULT_THEME` theme id).
- Added-line scan of `git diff -- app/src`: 0 long dashes, 0 en dashes, none of the forbidden phrases.

## DoD Compliance
- [x] Zero hardcoded model strings in app/src (grep 'claude-' = 0 hits)
- [x] Catalog fetched via list_models, capability-gated (no call when ready.models false; proven by three tests spanning chat, composer and onboarding)
- [x] Selector options {value: id, label: display_name}; selection persists as id (lastModel), unknown stored ids not silently reset
- [x] send_request carries model; result frame model updates the single id space
- [x] ModelSelector contract extended, both call sites updated (composer + onboarding), ChatScreen passes real models
- [x] svelte-check 0 errors, vitest green (updated + new tests), build ok
- [x] No changes outside app/; nothing committed

## Notes
1. **tauri.ts untouched by design.** The task's item 2 assumed per-event wrappers, but the transport is generic: `on`/`invoke` are the only entry points, and `get_cwd` has no wrapper either. The models event/command ride the same path with zero new code; any reviewer looking for an edit there will find none, intentionally.
2. **`list_models` arg type.** The task text said `{ threadId?: number | null }`, but T4 (report item 2/6) takes the frontend thread UUID and derives the wire `i64` behind the bridge, so the frontend type is `string | null`. Followed the T4 report; the number never crosses the bridge boundary.
3. **Onboarding was in scope after all.** The DoD's `grep 'claude-' = 0` includes `wizard.svelte.ts`, which held the mockup's hardcoded picker. It now consumes the same catalog through the same gate; its per-model descriptions had no wire counterpart and were dropped (the section's explanatory line replaced the `model-desc` paragraph). The testid changed from `model-desc` to `model-none` accordingly.
4. **App footer selector removed** (task item 7 permits it): it was demo-only, duplicated the selection state, and the shell is the wrong owner of a catalog. The component contract stays covered by the harness test in `App.test.ts`.
5. **Bug fixed beyond the letter of the task:** the first send on a fresh screen called `newThread()`, wiping a model picked before that send. Now the implicit thread keeps it. An explicit new thread or `/clear` still returns to the backend default (no selection).
6. **`active` flags are per thread.** The catalog is fetched when the screen attaches (and retried on the ready event), so `active` describes the thread that was open at that moment; a thread switch does not re-fetch. Nothing in the current UI renders `active`, so this is documented, not worked around. `default` from the catalog is likewise not applied to a fresh thread (the task pins selection to the user's pick and the result frame).
7. **Empty-catalog UX.** When the capability is absent, the composer selector renders disabled and empty with `data-models-state="unsupported"` rather than a fabricated list; the onboarding step explains the same in words.
