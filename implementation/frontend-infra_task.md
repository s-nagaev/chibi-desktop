# Task: frontend-infra

## Status
IN_PROGRESS

## Description
Build the frontend infrastructure layer of the Svelte 5 + TS + Vite app in `app/` so that the three feature lanes (chat, settings, onboarding) can be built in parallel on top of it.

Scope:
1. **App shell + routing.** `App.svelte`, a router (Svelte 5 runes-based; a lightweight hash or state router is fine, no heavy deps), navigation wiring between the three stub screens.
2. **ChibiTransport interface** (design-doc §4.2) + two implementations:
   - `TauriTransport`: invoke over the Tauri command surface (23 commands in `src-tauri/src/commands.rs` — DO NOT edit that file) + subscribe to `backend://*` events.
   - `MockTransport`: in-memory test implementation of the same interface (§4.2), scriptable event queues for UI-level tests.
3. **Svelte stores** (`stores/` directory): connection/backend status, thread state, app settings access, global error handling surface. Global errors arrive as `backend://backend_error` broadcasts (already wired in the bridge).
4. **Theme system**: theme tokens (`data-theme` attribute approach, 6 themes from `design/mockups/themes.css`), pre-paint theme application so no flash: read theme from app settings via `get_app_settings` command before first paint (Rust store from task 4 persists it).
5. **Stub routes/screens** for chat, settings, onboarding — minimal placeholder screens ONLY (they are lanes 6/7/8 work). Do not implement any feature behavior.
6. **Shared model-selector component** (`components/`), reusable; will be consumed by chat (§4) and onboarding final step (§5.4).
7. **Webview ACL/capabilities file**: Tauri 2 capabilities config allowing the events/commands the frontend uses (flagged as missing by the tauri-shell review; verify invoke + event listen actually works from the webview, add capability entries as needed).

## Dependencies
- Task 4 (tauri-shell) is COMPLETED at commit 8f43287 on `main`. The bridge, command surface, thread store, and `--mock` flag exist.
- Read `design/design-doc.md` (esp. §4.2 transport interface, §6.1 theme persistence), `design/mockups/index.html` and `design/mockups/settings.html` for naming/visual conventions, `src-tauri/src/commands.rs` and `src-tauri/src/bridge.rs` for the exact command names and `backend://*` event payload shapes.
- Work in the MAIN workdir: /Users/sergio/Develop/personal/chibi-desktop. Do NOT create worktrees.

## Forbidden
- `src-tauri/src/commands.rs` (and any Rust file) — if a Rust-side change is needed, STOP and report it to the PM instead of editing.
- Do not implement chat/settings/onboarding feature logic.
- Do not touch `design/`, `implementation/` (except your report), `chibi-tui`, `chibi`.
- Do NOT commit — the PM commits after review.

## Definition of Done
- [ ] Router + app shell navigable between three stub screens
- [ ] `ChibiTransport` interface with `TauriTransport` and `MockTransport` implementations; MockTransport used by at least a few UI-level tests
- [ ] Stores wired to real command names/event payloads from src-tauri (verified against source, not guessed)
- [ ] Theme tokens + pre-paint application; switching theme works and persists via app settings
- [ ] Shared model-selector component exists and is exported for lanes
- [ ] Webview capabilities file present; a manual smoke check that invoke/listen works (document how you verified)
- [ ] Gates green: `pnpm -C app build`, `pnpm -C app check` (svelte-check), and `cargo clippy --workspace --all-targets -- -D warnings` + `cargo fmt --all --check` (to prove nothing Rust-side broke)
- [ ] No stubs/TODOs in infra code itself (stub SCREENS are expected and allowed)
- [ ] Report at implementation/frontend-infra_report.md
