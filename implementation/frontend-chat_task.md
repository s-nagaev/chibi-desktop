# Task: frontend-chat

## Status
IN_PROGRESS

## Description
Build the chat screen of the desktop app per the approved UI mockup (`design/ui-mockup/index.html` — the mockup is the visual/behavioral spec). Work ONLY inside the git worktree /Users/sergio/Develop/personal/chibi-desktop-chat (branch `frontend-chat`, based on main@33bff4e). Do ALL file edits, pnpm/vitest runs and git commands THERE. Never touch /Users/sergio/Develop/personal/chibi-desktop or other worktrees.

Scope (design-doc §4 + plan task 6):
1. **Chat screen** replacing the placeholder `app/src/screens/ChatScreen.svelte`: streaming delta rendering (`backend://delta` → `backend://result`/`backend://error` terminal), markdown-lite rendering of assistant output if the mockup shows it (keep it dependency-light; no heavy markdown lib unless the mockup demands it), user/assistant message bubbles per mockup, in-flight state (spinner/streaming cursor), error display inline per mockup.
2. **Slash commands** per mockup: input parsing of `/`-prefixed commands, command list/autocomplete per mockup behavior. The actual command dispatch semantics: consult `src-tauri/src/commands.rs` command names via the transport interface — do NOT edit Rust.
3. **Subagent panel** per mockup: renders `backend://agent_event` + `backend://message` traffic (background subagent activity), collapsible panel per mockup.
4. **Master-activity v1 slot** per mockup (single line; full viewer deferred to v1.1 by owner decision).
5. **Thread persistence** via existing commands (`thread_list/load/save/delete`) using the threads store from infra (§2.4 additive format is handled by the Rust store; the UI just calls the commands). Thread sidebar/list per mockup if present.
6. **Pending-requests-lost marking + re-submit offer UI**: when `backend://connection` reports Disconnected, requests that never reached a terminal state get marked lost in the UI, and a re-submit offer is shown (renders from events already provided by the bridge — the auto-retry itself is client-level, do not duplicate it).
7. **Replace the hardcoded demo model list** in `App.svelte:24` is FORBIDDEN (shared file — lane-external). Instead: your screen consumes the model list through the shared `ModelSelector` component's props; leave App.svelte untouched and report the follow-up to the PM.

Constraints:
- Screen tests driven through the transport interface with `MockTransport` scriptable events (§12.4): cover streaming deltas, terminal states, error display, slash parsing, lost-marking on Disconnected, thread load/save via commands. Extend the existing test conventions in `app/src/` (vitest).
- `App.svelte`, `main.ts`, `app/src/lib/router*`, `app/src/stores/*`, `app/src/transport/*`, `src-tauri/**` are FORBIDDEN to edit (infra-owned). If you need a store/transport change, implement it locally in your screen dir and report it to the PM for infra integration. Exception: you may ADD new files anywhere under `app/src/screens/chat/` (or similar lane dir) and edit `ChatScreen.svelte` itself.
- No new runtime dependencies unless strictly necessary (justify in report).

## Dependencies
- Infra (task 5) at main@33bff4e: transport interface (`app/src/transport/`), stores (`app/src/stores/`), `ModelSelector` in `app/src/components/`, stub screens, vitest setup, MockTransport.
- Design: `design/ui-mockup/index.html` (chat section is the spec), `design/design-doc.md` §4, §12.4.
- Rust truth for command/event names and payload shapes: `app/src/transport/types.ts` (verified against Rust in T5 — trust it) and `src-tauri/src/commands.rs`/`bridge.rs` (read-only).

## Forbidden
- Editing shared files (see Constraints). Editing `src-tauri/**`, `design/`, `implementation/` except your report. Committing (PM commits). Touching other worktrees.

## Definition of Done
- [ ] Chat screen implements streaming, terminal states, error display per mockup
- [ ] Slash commands with parsing + autocomplete per mockup
- [ ] Subagent panel renders agent_event/message traffic; master-activity v1 slot per mockup
- [ ] Thread list/load/save/delete wired through transport commands
- [ ] Lost-request marking + re-submit offer on Disconnected
- [ ] Screen tests via MockTransport cover all the above; vitest suite green (`pnpm -C app test`)
- [ ] Gates green in the worktree: `pnpm -C app build`, `pnpm -C app check` (0/0), and `pnpm -C app test`
- [ ] No edits outside the allowed file set (`git status` in the worktree must show only your lane files)
- [ ] Report at implementation/frontend-chat_report.md
