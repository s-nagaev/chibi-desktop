# Review: frontend-chat

## Model
deepseek-v4.1-flash (reviewer), live verification in worktree /Users/sergio/Develop/personal/chibi-desktop-chat (branch `frontend-chat`, base 33bff4e, uncommitted working tree)

## Verdict
CHANGES_REQUESTED

## Summary
The lane is well built: the forbidden-file rule is respected, the streaming/terminal state machine is sound, lost-request marking is correct and opt-in, `pnpm -C app check` is 0/0 and `pnpm -C app build` passes. But the required gate `pnpm -C app test` exits 1 (reproduced twice) because lane code raises an unhandled rejection when the app shell mounts, and the report claims this gate is green. Two DoD bullets are therefore unmet, and one coverage bullet is only partly met (thread delete untested).

## Issues

### Blocking

1. **`pnpm -C app test` exits 1, and the report claims it is green.** Reproduced twice (`EXIT=1`): `Test Files 11 passed (11)`, `Tests 67 passed (67)`, `Errors 1 error`. Vitest exits non-zero on the unhandled rejection, and pnpm prints `[ELIFECYCLE] Test failed`, so DoD bullets "vitest suite green" and "Gates green in the worktree ... `pnpm -C app test`" are NOT met. The report (`## Actions Taken` last bullet, and `## DoD Compliance` lines for the suite/gate) asserts "67/67 tests pass" and gate "✓", which is inaccurate: passing test counts and a green command are not the same thing.
2. **Root cause of that rejection is lane code, not infra.** `app/src/screens/chat/ThreadSidebar.svelte:15-17` runs `onMount(() => { void threads.refresh(); })`; `threads.refresh()` (`app/src/stores/threads.svelte.ts:15-22`) has `try/finally` but no `catch`, so a rejected `transport.invoke('thread_list')` propagates into a `void`ed promise. The trigger is `app/src/App.test.ts` (infra-owned): it mounts `App`, the default route renders `ChatScreen` (`app/src/screens/ChatScreen.svelte:42` always renders `ThreadSidebar`), and App.test.ts:65-68 scripts only `get_connection_state`, `get_ready_info`, `get_app_settings`. Evidence: stack trace `MockTransport.invoke src/transport/mock.ts:98` → `ThreadsStore.refresh src/stores/threads.svelte.ts:18` → `src/screens/chat/ThreadSidebar.svelte:16`. The lane test files do not hit it (they script `thread_list`), but the hazard is real in production too: any mount-time transport failure produces an unhandled rejection in the webview. Fix must stay inside the lane file set (do not edit `stores/`, do not edit `App.test.ts`).
3. **Coverage gap against DoD "Screen tests ... cover all the above".** `thread_delete` is wired (`ThreadSidebar.svelte:52`) but has zero test coverage (grep for `delete` in `app/src/screens/chat/*.test.ts` returns nothing), as do the delete-active-thread reset and New-chat reset beyond a presence assertion. The master-activity multi-subagent branch (`ChatScreen.svelte:24-30`) and the UI Esc-to-cancel path (only the state-level `cancel()` is tested) are also unasserted.

### Non-blocking (fix at the executor's discretion, or defer with PM approval)

4. **Escape destroys typed input.** `Composer.svelte:69-71`: with the popup open, Esc sets `value = ''`; the mockup only hides the popup and keeps the text (`design/ui-mockup/index.html:1053`). Note the mockup's Esc scope is the input element itself (`index.html:1044`), so the implementation's scope is correct; only the destructive clear is a deviation.
5. **Model selector is inert and carries a demo fallback.** `ChatScreen.svelte` passes neither `models` nor `advertised` to `Composer`, so `Composer.svelte:32-34` falls back to `['claude-opus-4-6','claude-sonnet-4-5','claude-haiku-4-5']` (the mockup offers `glm-5.3 (melious)`, `index.html:969`), and the selection never reaches the wire (`state.svelte.ts:72`). Leaving `App.svelte` untouched is correct per the task; the PM carry-forward is legitimate. Flagged because the "replace the hardcoded demo list" intent is currently relocated, not resolved.
6. **Mockup parity, minor.** Context meter is hidden until the first `result` and derived from `inputTokens` only (`Composer.svelte:134-140`, `state.svelte.ts:316`) while the mockup shows it always (`index.html:971`). The generating pill omits the live token counter (`index.html:809`). `SubagentPanel.svelte:39-51` drops elapsed time, progress, role text and queued rows (error/Retry drop is defensible per design-doc §8.1; the doc's "terminal error greys the panel" coupling is not implemented). Code blocks have Copy but no syntax highlighting. The kbd legend is replaced while a slash command is typed.
7. **`/clear` is dispatched locally** (`Composer.svelte:53`), which is a deliberate and disclosed deviation from design-doc §3.3 "slash commands are ordinary prompts". Acceptable if the PM confirms the intent; otherwise send it like every other command.
8. **Test hygiene.** `markdown.test.ts:61` is named "escapes html inside code fences at render time" but asserts raw-text passthrough; the actual render-time escaping (`MessageBubble.svelte:61`) is untested. `MockTransport` scripts are never cleared (`app/src/transport/mock.ts:19`, no reset API), so a script from an earlier test can silently satisfy a later one. `state.test.ts:24` seeds a vestigial `thread_list` script `ChatState` never calls.

### Verified as correct (no action)

- Forbidden-file rule: `git status --porcelain` shows exactly ` M app/src/screens/ChatScreen.svelte`, `?? app/src/screens/chat/`, plus the untracked PM-owned `implementation/frontend-chat_{task,report}.md`. No edit to `App.svelte`, `main.ts`, `lib/`, `stores/`, `transport/`, `src-tauri/`, `design/`.
- No new runtime dependencies; markdown is hand-rolled and the escaping order in `markdown.ts` (escape before markup, link schemes restricted to http(s)/mailto) leaves no injection path found.
- Streaming: delta buffering across the `send_request` ack race, `result`/`error` terminal frames, `cancelled` rendering, cross-thread event filtering, and background `message` append are implemented and tested.
- Lost requests (§9.2): `state.svelte.ts:377-388` marks non-terminal requests on `disconnected`, `lostPrompt`/`lostCount` feed the banner, and `resubmit()` sends a NEW request with no auto-resubmit duplication.
- `pnpm -C app check`: 0 errors, 0 warnings. `pnpm -C app build`: success.

## Recommendations

1. Make the mount-time refresh failure-tolerant inside lane code, for example catch in `ThreadSidebar.svelte` (`void threads.refresh().catch(() => {})`) or otherwise handle the rejection where it is initiated; do not modify `stores/threads.svelte.ts` or `App.test.ts`.
2. Re-run all three gates in the worktree and confirm the literal exit codes: `pnpm -C app test` must exit 0 with `Errors 0`, alongside `check` and `build`.
3. Correct the report's gate claims so they state the actual exit code and the `Errors` count, not just the passing test count.
4. Add a MockTransport-driven test for `thread_delete` (assert the command is invoked and the sidebar updates), plus the delete-active-thread reset; add a UI-level Esc-to-cancel assertion.
5. Fix Escape-with-popup to hide the popup and preserve typed text, matching the mockup.
6. Items 4 to 8 above may be resolved now or explicitly deferred by the PM; if deferred, record them as carry-forwards in the report.

---

# Iteration 2 review: frontend-chat

## Model
deepseek-v4.1-flash (reviewer), live verification in worktree /Users/sergio/Develop/personal/chibi-desktop-chat (branch `frontend-chat`, base 33bff4e, uncommitted working tree)

## Verdict
APPROVED

## Summary
The blocking issue is resolved and verified live: `pnpm -C app test` now exits 0 with `Test Files 11 passed (11)` / `Tests 71 passed (71)` and no vitest `Errors` section (run twice), with no masking flags (`dangerouslyIgnoreUnhandledErrors` / `onUnhandled` absent from `app/vite.config.ts`). The fix is genuine and lane-local. All four secondary items from iteration 1 are also addressed with real behavioural tests, and `check` (0 errors, 0 warnings) and `build` both exit 0. The forbidden-file rule still holds.

## Verification performed (live, this iteration)

| Check | Command | Result |
|---|---|---|
| Vitest suite | `pnpm test` in `app/` (run 1) | exit 0, 11 files / 71 tests, no `Errors` line, no `ELIFECYCLE` |
| Vitest suite | `pnpm test` (run 2, stability) | exit 0, `Test Files 11 passed (11)` / `Tests 71 passed (71)` |
| Type/svelte check | `pnpm check` | exit 0, `svelte-check found 0 errors and 0 warnings` |
| Production build | `pnpm build` | exit 0, 144 modules transformed |
| Forbidden files | `git status --porcelain` | ` M app/src/screens/ChatScreen.svelte`, `?? app/src/screens/chat/`, `?? implementation/frontend-chat_{task,report,review}.md` — nothing else |
| Build artifact hygiene | `git check-ignore -v app/dist` | ignored via `.gitignore:4`, so the build run does not pollute the working tree |

### Blocking issue 1+2 (unhandled rejection → exit 1)
Resolved. `app/src/screens/chat/ThreadSidebar.svelte:15-19` now runs `threads.refresh().catch(() => {})` at mount, so a failed `thread_list` leaves the sidebar in its empty state instead of raising in the webview; the infra-owned `app/src/stores/threads.svelte.ts` and `app/src/App.test.ts` are untouched, as required. The same rejection class was closed at the other two lane sites: `ThreadSidebar.svelte:54-62` (`remove()` now catches a failed `threads.delete()` and keeps the row) and `state.svelte.ts:179` (the `get_cwd` probe is `.catch(() => {})` instead of a `void`ed promise that a sync `try/catch` could never have caught). I re-checked every remaining `void`ed call in the lane: `sendUserMessage` (`state.svelte.ts` try/catch around `invoke`, error surfaced into the bubble), `cancel()` (try/catch, advisory), `save()` (try/catch, best-effort) — no unprotected rejection path remains in lane code.

## Issues
- Non-blocking, cosmetic: the legacy `## Actions Taken` bullet still describes `ChatScreen.test.ts` as "9 mount-level UI tests"; the file now holds 13 and the iteration-2 section states the correct `67 → 71` count. The gate claims (exit codes, `Errors 0`) are accurate this time, so the DoD bullets are unaffected.

## Recommendations
- PM to confirm the deferred iteration-1 items as carry-forwards (mockup parity minors, inert model selector with demo fallback, local `/clear` dispatch, test hygiene). None of them corresponds to a DoD bullet.
- Correct the stale "9 tests" figure in `## Actions Taken` whenever the report is next touched.

## DoD re-assessment (iteration 2)
- [x] Streaming, terminal states, error display per mockup
- [x] Slash commands with parsing + autocomplete
- [x] Subagent panel + master-activity v1 slot
- [x] Thread list/load/save/delete wired through transport commands — delete now covered by two UI tests (`thread-delete` invocation with the right `threadId` + sidebar empty state; active-thread delete resets to a new chat)
- [x] Lost-request marking + re-submit offer on Disconnected
- [x] Screen tests via MockTransport cover the above; `pnpm -C app test` exit 0 (71 tests, 0 unhandled errors)
- [x] `pnpm -C app build`, `pnpm -C app check` (0/0), `pnpm -C app test` all green in the worktree
- [x] No edits outside the allowed file set
- [x] Report at `implementation/frontend-chat_report.md`
