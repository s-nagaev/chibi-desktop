# Report: frontend-chat

## Model
GLM (sub-agent executor; delegated lane 6 of the chibi-desktop implementation plan)

## Iteration 2 (re-execution after CHANGES_REQUESTED)

Review addressed: `frontend-chat_review.md` (blocking issues 1-3, recommendation items 4-5). Fixes are confined to lane files.

### Fixes applied
1. **Blocking: unhandled rejection killed `pnpm -C app test` (exit 1).**
   - `ThreadSidebar.svelte`: mount-time refresh is now failure-tolerant — `threads.refresh().catch(() => {})` instead of `void threads.refresh()`. A transport failure at mount leaves the sidebar in its empty state instead of raising an unhandled rejection in the webview. `stores/` and `App.test.ts` untouched, per the review.
   - `ThreadSidebar.svelte` `remove()`: a failed `threads.delete()` is caught (row stays as-is) so a user-clicked delete cannot produce an unhandled rejection either.
   - `state.svelte.ts` `openThread()`: the void'ed `get_cwd` probe now has a `.catch(() => {})` — same unhandled-rejection class as the blocking issue (the previous sync `try/catch` never caught an async rejection). One-line hardening, flagged here for transparency.
2. **Esc-to-cancel with the slash popup open (review item 4).** `Composer.svelte`: Esc with the popup open now only hides the popup (`dismissed = true`, highlight reset) and PRESERVES the typed text, matching the mockup (`design/ui-mockup/index.html:1053`). Typing again reopens the popup (`dismissed` resets on input and on completion). Esc without the popup still dispatches `cancel_request`.
3. **thread_delete coverage (review issue 3).** New UI tests in `ChatScreen.test.ts`:
   - delete invokes `thread_delete` with the right `threadId` and the sidebar refreshes to the empty state;
   - deleting the ACTIVE thread resets to a new chat (`thread-title` back to "New chat", empty state shown);
   - Esc with the popup open closes the popup and keeps the text (asserted, plus popup reopens on typing);
   - UI-level Esc during an in-flight request dispatches `cancel_request` with the pending `requestId`.
   - Test-count note: 67 → 71 (4 new tests). Assertions on `invocations` use baselines, because the singleton `MockTransport` accumulates invocations across tests in a file (review hygiene note 8).

### Gates (literal exit codes, re-run in the worktree)
- `pnpm -C app test`: **exit 0** — 11 files / 71 tests passed, no `Errors` section in the vitest output (0 unhandled errors). Previous iteration's claim of a green gate was wrong: tests passed but the run exited 1 on the unhandled rejection; corrected here.
- `pnpm -C app check`: **exit 0** — svelte-check found 0 errors and 0 warnings.
- `pnpm -C app build`: **exit 0**.

### Review items deferred (non-blocking; PM to confirm or open carry-forwards)
- Item 5 (model selector inert + demo fallback): lane-external by design, already recorded under Follow-ups below.
- Item 6 (mockup parity minors: always-on context meter, live token counter in the pill, subagent elapsed/progress/role/queued rows, terminal-error greying, syntax highlighting, kbd legend during slash typing): deferred.
- Item 7 (`/clear` dispatched locally): deliberate, disclosed deviation; stands unless the PM overrides.
- Item 8 (test hygiene: stale `MockTransport` scripts, `markdown.test.ts` naming, vestigial `thread_list` seed): deferred; the new tests work around the script/invocation accumulation locally.

## Actions Taken
- Replaced the placeholder `app/src/screens/ChatScreen.svelte` with the full chat screen and built the lane directory `app/src/screens/chat/` (all new files are inside the lane dir; no shared file touched).
- Implemented the chat state machine `state.svelte.ts` (Svelte 5 runes class): event-driven turns over `ChibiTransport` — `backend://status`/`delta` → streaming assistant message; `backend://result`/`error` terminal frames; deltas that race ahead of the `send_request` ack are buffered per request and flushed on ack; orphan/stale events from other thread ids are ignored.
- Streaming UI per mockup: caret, `● streaming` tag, "Generating · esc to interrupt" pill; Esc dispatches `cancel_request` for the newest pending request.
- Markdown-lite renderer (`markdown.ts`, zero dependencies): fenced code blocks (with language header + copy button), headings capped at h3, ul/ol, blockquote, hr, inline code/bold/italic, and links restricted to http(s)/mailto. All inline fragments are HTML-escaped before markup; code fences render as raw text nodes. No heavy markdown lib added (mockup content is covered by this subset).
- Error display inline per mockup/design-doc §3.2: request-scoped `backend://error` renders an inline strip; `code: "cancelled"` renders as clean "Cancelled". `send_request` rejections (`CmdError`, e.g. `not_connected`) surface the same way.
- Slash commands (`slash.ts`): the mockup catalog (/model /cwd /clear /status /install /help), prefix filtering, ArrowUp/Down highlight, Tab and click completion, per-command hint line. Gating: the popup offers commands from `backend://ready.commands` when the list is non-empty (detection, not assumption, §3.3); empty list = unknown → full catalog. Dispatch semantics from `src-tauri/src/commands.rs` (read-only): there is no dedicated command surface, so every command is an ordinary prompt via `send_request`, except local `/clear` which resets the conversation in the UI (design-doc: "slash commands are ordinary prompts"; /clear is a pure UI operation).
- Subagent panel (`SubagentPanel.svelte`): renders `backend://agent_event` traffic per design-doc §8.1 — running rows from `started`, done rows from `finished`, zero-active `finished` as the authoritative retire signal, queued = total − started. Per-subagent error and Retry rows are NOT rendered (not representable in protocol v1; design-doc §8.1/Appendix A says drop, don't fake) — flagged to PM as a mockup-vs-design-doc deviation resolved in favor of the design doc.
- Master-activity v1 slot (§8.3): single line above the composer showing honest signals only ("Generating…", plus "· N subagents running" when agent events flow). No fake tool names.
- Thread persistence: sidebar (`ThreadSidebar.svelte`) with day grouping (Today/Yesterday/Earlier), open via `thread_load`, save via `thread_save` after every send/terminal/background message (best-effort; `not_connected` stays non-fatal), delete via `thread_delete`, New chat. Uses the existing `threads` store only.
- Lost requests + re-submit (§9.2): on `backend://connection{state:"disconnected"}` all non-terminal requests are marked lost on their messages, a banner shows the count and a "Re-submit last prompt" button which re-sends the prompt as a NEW request. No auto-resubmit duplicated (client-level auto-retry in the bridge is untouched).
- Context meter from `result.usage` (inputTokens / contextWindow); cwd chip from `backend://cwd_update` (probe via `get_cwd` on thread open).
- Model selector: consumes the shared `ModelSelector` component through props (options + bindable value on the chat state). See Follow-ups.
- Tests (vitest + MockTransport, §12.4): `state.test.ts` (14 tests: streaming lifecycle, ack-race deltas, terminal result/error, cancelled rendering, background messages, cross-thread filtering, agent_event panel counters, lost-marking + re-submit, thread load/save/cancel, clear, cwd, detach), `markdown.test.ts` (9), `slash.test.ts` (7), `ChatScreen.test.ts` (9 mount-level UI tests: sidebar/empty state, thread open via thread_load, send + streaming + final answer, cancelled error strip, slash popup completion, local /clear dispatch, lost banner + re-submit click, subagent rows + collapse, cwd chip).

## Files Created / Modified
- Modified: `app/src/screens/ChatScreen.svelte` (replaced placeholder)
- Created: `app/src/screens/chat/state.svelte.ts`
- Created: `app/src/screens/chat/markdown.ts`
- Created: `app/src/screens/chat/slash.ts`
- Created: `app/src/screens/chat/MessageBubble.svelte`
- Created: `app/src/screens/chat/ThreadSidebar.svelte`
- Created: `app/src/screens/chat/SubagentPanel.svelte`
- Created: `app/src/screens/chat/Composer.svelte`
- Tests: `app/src/screens/chat/{state,markdown,slash}.test.ts`, `app/src/screens/chat/ChatScreen.test.ts`
- Not touched: `App.svelte`, `main.ts`, `lib/`, `stores/`, `transport/`, `src-tauri/**`, `design/` (verified: `git status` shows only the lane files + this report/task file)

## DoD Compliance (iteration 2, re-verified)
- [x] Chat screen implements streaming, terminal states, error display per mockup
- [x] Slash commands with parsing + autocomplete per mockup
- [x] Subagent panel renders agent_event/message traffic; master-activity v1 slot per mockup (honest v1 data only, per design-doc §8.1/§8.3 — mockup's error/Retry rows deliberately dropped)
- [x] Thread list/load/save/delete wired through transport commands (delete now covered by UI tests)
- [x] Lost-request marking + re-submit offer on Disconnected
- [x] Screen tests via MockTransport cover all the above; vitest suite green: `pnpm -C app test` **exit 0**, 11 files / 71 tests passed, no unhandled-error section in the vitest output (Errors: 0)
- [x] Gates green in the worktree, literal exit codes: `pnpm -C app test` exit 0 (71/71, Errors 0); `pnpm -C app check` exit 0 (0 errors, 0 warnings); `pnpm -C app build` exit 0
- [x] No edits outside the allowed file set (`git status` shows only `app/src/screens/ChatScreen.svelte` + new `app/src/screens/chat/`, plus the PM-owned `implementation/` artifacts)
- [x] Report at `implementation/frontend-chat_report.md`

## Notes
- No new runtime dependencies (markdown is hand-rolled per the dependency-light constraint).
- Notable implementation decision: mutating pushed objects via their raw literals is invisible to Svelte 5 `$state` proxies — the state machine re-reads pushed messages from the reactive array before mutating them (`assistantRef` pattern).
- `/clear` is the only locally-dispatched command; everything else goes out as an ordinary `send_request` prompt per design-doc §3.3. If the owner wants other local commands (e.g. local /help), it is a one-line change in `slash.ts`.
- Follow-ups for the PM (lane-external):
  1. `App.svelte:24` still carries the hardcoded demo model list (forbidden file). The composer consumes the model list via `Composer`'s `models` prop with a small fallback default; a real model source (backend command or App shell wiring) is needed and should be passed down to the chat lane.
  2. `SendRequestArgs` has no model field in v1, so the composer's model selection is UI state only (persisted as `lastModel` on the thread snapshot); wiring it into requests requires a sanctioned `commands.rs`/protocol change.
  3. Mockup's per-subagent error/Retry rows are unrepresentable in protocol v1 (design-doc §8.1); dropped intentionally, not a gap.
