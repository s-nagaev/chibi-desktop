# Task: frontend-settings

## Status
IN_PROGRESS

## Description
Build the settings screen of the desktop app per the approved UI mockup (`design/ui-mockup/settings.html` — the mockup is the visual/behavioral spec). Work ONLY inside the git worktree /Users/sergio/Develop/personal/chibi-desktop-settings (branch `frontend-settings`, based on main@33bff4e). Do ALL file edits, pnpm/vitest runs and git commands THERE. Never touch /Users/sergio/Develop/personal/chibi-desktop or other worktrees.

Scope (design-doc §6 + plan task 7):
1. **Settings screen** replacing the placeholder `app/src/screens/SettingsScreen.svelte`: 10 sections / ~100 dotenv keys per the mockup's section structure, configured-first grouping, per-section "set/default" counts, live filter field, per the mockup exactly.
2. **Typed editors** per mockup: string/number/bool/enum/path editors per key type; enum dropdowns (e.g. Storage: LOCAL/REDIS only — no DynamoDB per owner decision); conditional reveal for ChromaDB-related and Storage-related keys per mockup.
3. **Save-blocking validation**: invalid values block save, per-key error display per mockup.
4. **Unsaved-changes bar** per mockup: appears on dirty state, save/discard actions.
5. **Disk-conflict banner**: when `check_backend_settings_conflict` reports a disk version newer than the edited one, show the conflict banner per mockup (reload-edits-or-overwrite choice per mockup).
6. **Restart modal**: after a successful save requiring backend restart, show the restart modal per mockup, wired to the existing restart/reconnect command path via transport.
7. **Owner-fixed defaults and exclusions** (design-doc §6, owner decisions 2026-11-15): MAX_CONVERSATION_AGE_MINUTES hidden and pinned 99999; Telegram keys excluded entirely; FILESYSTEM_ACCESS=true and ENABLE_INFINITE_CONTEXT=true defaults; MCP all 3 transports default ON. Honor these in defaults display.
8. **Hidden key** — MAX_CONVERSATION_AGE_MINUTES must not appear in the UI at all.

Constraints:
- The lossless settings engine lives Rust-side (task 4 commands: settings read/save/conflict-check). Verify exact command names/arg shapes from `app/src/transport/types.ts` (verified against Rust in T5 — trust it); do NOT edit Rust.
- Screen tests driven through the transport interface with `MockTransport` scriptable events (§12.4): cover load, edit → dirty bar, validation block, conflict banner, save, restart modal, filter, conditional reveal. Extend existing vitest conventions.
- `App.svelte`, `main.ts`, `app/src/lib/router*`, `app/src/stores/*`, `app/src/transport/*`, `src-tauri/**` FORBIDDEN to edit. You may ADD files under `app/src/screens/settings/` (or similar lane dir) and edit `SettingsScreen.svelte`. If a store/transport change seems needed, implement locally and report to PM.
- No new runtime dependencies unless strictly necessary (justify in report).

## Dependencies
- Infra (task 5) at main@33bff4e: transport interface, stores, vitest setup, MockTransport.
- Design: `design/ui-mockup/settings.html` (THE spec), `design/backend-settings-inventory.md` (key inventory), `design/design-doc.md` §6, §12.4.
- Rust truth (read-only): `src-tauri/src/app_settings.rs`, backend-settings commands in `src-tauri/src/commands.rs`.

## Forbidden
- Editing shared files (see Constraints). Editing `src-tauri/**`, `design/`, `implementation/` except your report. Committing (PM commits). Touching other worktrees.

## Definition of Done
- [ ] Settings screen: 10 sections, configured-first grouping, live filter per mockup
- [ ] Typed editors with enum dropdowns (LOCAL/REDIS storage), conditional reveal (ChromaDB/Storage)
- [ ] Save-blocking validation with per-key errors; unsaved-changes bar
- [ ] Disk-conflict banner + restart modal wired to real commands
- [ ] Owner defaults honored; MAX_CONVERSATION_AGE_MINUTES hidden; Telegram keys absent
- [ ] Screen tests via MockTransport cover all the above; vitest suite green
- [ ] Gates green in the worktree: `pnpm -C app build`, `pnpm -C app check` (0/0), `pnpm -C app test`
- [ ] No edits outside the allowed file set (`git status` in the worktree shows only your lane files)
- [ ] Report at implementation/frontend-settings_report.md
