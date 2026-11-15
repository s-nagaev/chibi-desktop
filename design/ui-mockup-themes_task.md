# Task: ui-mockup-themes-and-features

## Status
COMPLETED

## Description
Iteration 2 on the approved HTML/CSS mockup in `/Users/sergio/Develop/personal/chibi-desktop/design/ui-mockup/`
(currently one warm-dark Claude-like theme). Owner feedback (2026-11-15):

1. **Theme support (IMPORTANT).** The current theme is too close to Claude Code; it stays as one
   option, but the mockup must be restructured around a theming system:
   - Design tokens must be per-theme: CSS custom properties organized as theme sets, switched
     via `data-theme` attribute on `<html>` (or `<body>`).
   - Ship these themes initially: `claude` (existing dark), **`tokyo-night`**, **`github-dark`**,
     **`dracula`**, **`monokai`**, and **one light theme** (`light`).
   - Add a theme picker in the settings screen AND a quick theme switcher in the main chat
     screen (e.g. in the sidebar footer or a small dropdown), with the choice persisted to
     `localStorage` and applied on load.
   - Code-block syntax highlighting colors must be themed too (each theme defines its own
     token colors).
2. **Settings page — a real settings editor (IMPORTANT).** Upgrade `settings.html` from a
   mock display into a plausible full settings screen with working form controls and
   structured sections, e.g.:
   - Appearance (theme picker, font size, font family)
   - Backend (binary path, install/manage chibi-bot, status, restart/stop)
   - Chat defaults (default model, streaming behavior, context meter on/off)
   - Agents (defaults for subagents: max parallel, timeout placeholder)
   - Data & privacy (telemetry off by default)
   - About (version, protocol version, links placeholder)
   - Persist mock values to `localStorage`; include Save/reset affordances and inline
     "saved" feedback. Keep it self-contained (no backend calls).
3. **Subagent status panel (IMPORTANT).** On the main chat screen add a subagent activity UI:
   - A collapsible "Subagents" panel or docked strip showing parallel subagent cards/rows:
     name/role, live status (queued/running/done/error), elapsed time or spinner, and a
     mini progress affordance.
   - Show at least 3 mock subagents in different states.
4. **Master-agent activity indicator (nice-to-have, mark as protocol-dependent).** A subtle
   "current activity" line for the main agent (like Claude Code's "● Running tool: ..."),
   rendered from a mock field. Add a one-line comment in the HTML/README noting this likely
   requires a protocol extension (status frame enrichment) — do not design the protocol here.

Constraints (unchanged): fully self-contained, opens from `file://`, zero network requests,
no CDNs, no build step, plain HTML/CSS + small vanilla JS. Update README.md (screens,
interactions, theme token structure, how to add a new theme). Do not regress existing
approved behavior (thread switching, slash commands, streaming caret, onboarding flow).

## Dependencies
- Existing mockup: `/Users/sergio/Develop/personal/chibi-desktop/design/ui-mockup/`
- Report/review from iteration 1: `/Users/sergio/Develop/personal/chibi-desktop/design/ui-mockup-html_report.md`, `_review.md`
- Research context (BackendEvent stream shape): `/Users/sergio/Develop/personal/chibi/desktop-app-research/stdio-research-synthesis_report.md`

## Definition of Done
- [ ] All existing files updated in place (index.html, settings.html, onboarding.html, styles.css, README.md); new files allowed (e.g. themes.css)
- [ ] 6 themes implemented (`claude`, `light`, `tokyo-night`, `github-dark`, `dracula`, `monokai`), switchable at runtime, persisted, applied on load; syntax highlighting colors themed per palette
- [ ] Theme pickers present in settings AND on the main screen
- [ ] Settings page restructured into labeled sections with working controls and localStorage persistence
- [ ] Subagent status panel with ≥3 mock subagents in different states, collapsible
- [ ] Master-agent activity line present with a comment/README note about protocol dependency
- [ ] Still fully self-contained (verified: no network refs), no regressions to iteration-1 features
- [ ] README.md updated: theme architecture, how to add a theme, updated screen/interaction inventory
- [ ] Report overwritten at `/Users/sergio/Develop/personal/chibi-desktop/design/ui-mockup-html_report.md` documenting iteration 2
