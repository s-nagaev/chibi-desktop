# Task: ui-mockup-html

## Status
COMPLETED

## Description
Create a self-contained interactive HTML/CSS (minimal vanilla JS allowed) mockup of the
chibi-desktop application UI. This mockup is the visual design artifact AND the future
foundation for the Tauri webview UI, so it must be plain HTML/CSS with no build tools,
no frameworks, no external network dependencies (all CSS/JS inline or local files).

Style direction: **Claude Code-like** — dark theme (warm dark background, restrained accent
color, Anthropic-adjacent palette is fine), monospace-friendly typography, markdown/code-centric
chat. Density and restraint over flashiness: this is a developer tool.

Deliverables under `/Users/sergio/Develop/personal/chibi-desktop/design/ui-mockup/`:

1. **`index.html` — main chat screen:**
   - Left sidebar: thread list (with active thread), "New chat" button, collapsible, app title.
   - Main pane: conversation view with user and assistant messages; assistant messages rendered
     as markdown with at least: headings, lists, inline code, fenced code blocks WITH syntax
     highlighting (hand-rolled spans for one or two languages is fine — no CDN).
   - Streaming state visible on at least one assistant message (partial text + blinking cursor
     or subtle "generating" affordance).
   - Message metadata affordances: model name, thread name, timestamps (subtle, secondary).
   - Input area: auto-growing multiline input, send button, model selector, a "tool call" or
     command affordance (e.g. slash-command hint) — developer-tool feel.
2. **`settings.html` — settings screen (or modal):**
   - Backend configuration: backend binary path (CHIBI_BACKEND_BIN analog), backend status
     (running/stopped with indicator), install button (chibi-bot via pipx), settings file
     location display.
   - App preferences: theme toggle placeholder, font size, telemetry off by default.
3. **`onboarding.html` — first-run screen:**
   - Welcome, 3 steps: (1) backend not found → install chibi-bot (pipx), (2) verify with
     progress/status, (3) pick default model → go to chat.
   - Must communicate the "parent spawns child backend process" model in simple words.
4. **`README.md`** — how to open the mockup, what each screen demonstrates, design tokens
   (colors, spacing, fonts) documented as CSS custom properties (reuse them in the future app).

Interaction polish (vanilla JS, small): sidebar thread switching between 2-3 mock threads,
settings modal open/close if implemented as modal, focus states. No network calls.

## Dependencies
- Visual/style context: `/Users/sergio/Develop/personal/chibi/desktop-app-research/stdio-research-synthesis_report.md` §4.4 (framework notes; the UI consumes a BackendEvent-shaped stream — reflect streaming/status affordances in the mockup).

## Definition of Done
- [ ] Files created under `/Users/sergio/Develop/personal/chibi-desktop/design/ui-mockup/`: index.html, settings.html, onboarding.html, README.md
- [ ] Fully self-contained: opens from file:// with zero network requests, zero build step
- [ ] All three screens implemented per description, dark Claude Code-like theme, consistent design tokens
- [ ] Code blocks show syntax highlighting without any CDN/external asset
- [ ] README documents design tokens and screen inventory
- [ ] No files created or modified outside `/Users/sergio/Develop/personal/chibi-desktop/design/`
