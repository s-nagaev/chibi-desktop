# Task: frontend-onboarding-install

## Status
IN_PROGRESS

## Description
Build the onboarding wizard of the desktop app per the approved UI mockup (`design/ui-mockup/index.html` onboarding section — the mockup is the visual/behavioral spec). Work ONLY inside the git worktree /Users/sergio/Develop/personal/chibi-desktop-onboarding (branch `frontend-onboarding`, based on main@33bff4e). Do ALL file edits, pnpm/vitest runs and git commands THERE. Never touch /Users/sergio/Develop/personal/chibi-desktop or other worktrees.

Scope (design-doc §5 + plan task 8):
1. **Onboarding wizard** replacing the placeholder `app/src/screens/OnboardingScreen.svelte`: 3-step flow per mockup (pipx install ladder → verify checklist → model picker + finish).
2. **Install ladder**: wire the install commands via transport; render `backend://install_progress` events (probe/starting/running per-rung progress + finished terminal with tail output) per mockup. Use the verified `InstallProgressEvent` types from `app/src/transport/types.ts` — trust them, do NOT edit transport.
3. **Verify checklist** per mockup: backend presence/version checks via existing commands, per-item pass/fail UI.
4. **Model picker final step**: reuses the shared `ModelSelector` component from `app/src/components/` (exported at `components/index.ts`); first-run provider-key entry per mockup; persist via app settings commands.
5. **First-run provider-key screen + `CHIBI_ENV=dev` suppression (§5.4)**: per mockup behavior; the suppression semantics live Rust-side — check design-doc §5.4 and wire UI accordingly.
6. **Generator**: the settings generator uses the vendored template (moved to chibi-client in task 3); check what the Rust commands expose and wire the UI; do NOT edit Rust.

Constraints:
- Screen tests driven through the transport interface with `MockTransport` scriptable events (§12.4): cover install progress rendering (probe→running→finished, failed/cancelled variants), checklist pass/fail, model picker selection + persistence, provider-key entry. Extend existing vitest conventions.
- `App.svelte`, `main.ts`, `app/src/lib/router*`, `app/src/stores/*`, `app/src/transport/*`, `src-tauri/**` FORBIDDEN to edit. You may ADD files under `app/src/screens/onboarding/` (or similar lane dir) and edit `OnboardingScreen.svelte`. If a store/transport change seems needed, implement locally and report to PM.
- No new runtime dependencies unless strictly necessary (justify in report).
- Do NOT trigger a real pip install in tests — MockTransport only.

## Dependencies
- Infra (task 5) at main@33bff4e: transport interface (verified command/event types), stores, `ModelSelector`, vitest setup, MockTransport.
- Design: `design/ui-mockup/index.html` (onboarding section is THE spec), `design/design-doc.md` §5, §12.4.
- Rust truth (read-only): `src-tauri/src/install.rs`, `src-tauri/src/commands.rs`.

## Forbidden
- Editing shared files (see Constraints). Editing `src-tauri/**`, `design/`, `implementation/` except your report. Committing (PM commits). Touching other worktrees.

## Definition of Done
- [ ] 3-step wizard per mockup (install ladder → verify checklist → model picker)
- [ ] `backend://install_progress` rendering for all variants (probe/starting/running/finished installed|failed|cancelled) with per-rung progress and tail output
- [ ] Verify checklist with per-item pass/fail wired to real commands
- [ ] Model picker reuses shared ModelSelector; provider-key entry + persistence via app settings commands
- [ ] Screen tests via MockTransport cover all the above; vitest suite green
- [ ] Gates green in the worktree: `pnpm -C app build`, `pnpm -C app check` (0/0), `pnpm -C app test`
- [ ] No edits outside the allowed file set (`git status` in the worktree shows only your lane files)
- [ ] Report at implementation/frontend-onboarding_report.md
