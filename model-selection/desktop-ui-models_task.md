# Task: Desktop UI — real model list and selection wiring

## Status
COMPLETED

## Description
Replace the hardcoded model lists in the desktop frontend (repo /Users/sergio/Develop/personal/chibi-desktop, branch feat/model-selection, HEAD f22ec2f) with the backend-provided catalog wired through the new `list_models` command + `backend://models` event (T4), and make the selector actually drive the wire.

1. `app/src/transport/types.ts`:
   - `SendRequestArgs` (~280-286): add `model?: string | null`.
   - Add command `list_models: [{ threadId?: number | null }, ModelsCatalog]` in `CommandMap` (~309-335; mirror `get_cwd` at ~312).
   - Add event name `backend://models` to the `BackendEventName` union (~29-40) + `EVENT_*` constant (~14-27) + payload type `ModelsCatalog` (or ModelsResult payload) in `EventPayloadMap`.
   - Extend `ReadyInfo` (~57-60) with `models: boolean` (capability flag from T4).
2. `app/src/transport/tauri.ts`: listen for `backend://models` and expose it through the same pattern as the existing cwd event; expose `listModels(threadId?)` invoke.
3. `app/src/screens/chat/state.svelte.ts` (the ChatViewModel):
   - New state: `models = $state<ModelEntry[]>([])` + `modelsLoaded` flag; fetch via `list_models` when the connection is ready AND `ready.models === true` (capability gate — the UI must not call list_models when the flag is false; show an empty/disabled selector instead); update from `backend://models` events if the app ever re-fetches.
   - `model` (lastModel, ~71-72): keep per-thread persistence, but the value stored/selected must be the model **id** (`ModelEntry.name`), not display_name. On load, map stored `lastModel` to an entry by id; if absent from the catalog, keep it but mark unknown (do NOT silently reset).
   - Selection change → just set `this.model` (persisted via the existing thread save at ~440); the wire send happens per request.
   - Send path (~221): include `model: this.model ?? null` in the `send_request` invoke.
   - Result frame handling (~309): `message.model` from the result is the id the backend actually used — update `this.model` to it (single id space), keeping lastModel persistence consistent.
4. `app/src/components/ModelSelector.svelte`: extend the option contract from `options: string[]` to `options: { value: string; label: string }[]` (value = model id, label = display_name); update the two call sites. Keep the component list-agnostic.
5. `app/src/screens/chat/Composer.svelte`: remove the hardcoded fallback (~33-36); receive the real list via a `models` prop (passed from ChatScreen) and bind selection to `chat.model` with `{value,label}` options.
6. `app/src/screens/ChatScreen.svelte` (~87): pass `models={chat.models}` (or equivalent) into Composer — this is THE wiring point (today `models` is never passed, so the fallback always shows).
7. `app/src/App.svelte`: remove the placeholder list (~24-26) and the separate `selectedModel` state (~26); the dev-harness footer selector (~68-71) should consume the same catalog source (via the chat view model or a minimal store alongside `connection`), or be removed if it is demo-only — your judgment, but NO hardcoded model strings may remain anywhere in app/src (grep 'claude-' must return 0 hits in src/).
8. Tests: frontend tests are vitest (`pnpm -C app test`); update/add unit tests for: state model mapping (id vs label), send_request carrying model, capability-gated fetch behavior (models flag false → no call), ModelSelector {value,label} rendering. Existing tests that assert the old hardcoded lists must be updated.
9. Gates: `pnpm -C app check` (svelte-check), `pnpm -C app test`, `pnpm -C app build`. Do NOT touch src-tauri/ or crates/ (T4, committed). Do NOT commit.

## Dependencies
- client-bridge-models_report.md (T4): list_models command signature, backend://models payload, ReadyInfo.models
- app/src/transport/types.ts (~14-40, 57-60, 280-286, 309-335), app/src/transport/tauri.ts
- app/src/screens/chat/state.svelte.ts (~71-72, 154, 173, 221, 309, 423-440)
- app/src/screens/ChatScreen.svelte ~87, app/src/screens/chat/Composer.svelte ~33-36, ~138
- app/src/components/ModelSelector.svelte (~8-21), app/src/App.svelte (~24-26, 68-71)
- plan.md T5 section

## Definition of Done
- [ ] Zero hardcoded model strings in app/src (grep 'claude-' = 0 hits)
- [ ] Catalog fetched via list_models, capability-gated (no call when ready.models false)
- [ ] Selector options {value: id, label: display_name}; selection persists as id (lastModel), unknown stored ids not silently reset
- [ ] send_request carries model; result frame model updates the single id space
- [ ] ModelSelector contract extended, both call sites updated, ChatScreen passes real models
- [ ] svelte-check 0 errors, vitest green (updated + new tests), build ok
- [ ] No changes outside app/ (transport/types+tauri included in app/); nothing committed
