# Plan: chibi-desktop Design Phase

## Goal
Turn the approved research (protocol spec, reuse/decouple/replace verdicts) into a concrete,
approved design for the Tauri-based desktop app: UI design (interactive mockup) and a design doc
(architecture, crate layout, event flow).

Fixed decisions (owner, 2026-11-15):
- UI framework: **Tauri 2** (web tech UI; Svelte or similar for the front — to be finalized in the design doc).
- Transport: extract **chibi-protocol** + **chibi-client** crates from chibi-tui (owner-approved).
- Targets: native apps for macOS / Windows / Linux.
- Visual direction: close to Claude Code (dark theme, mono-friendly, markdown/code-centric chat).

## Tasks (in execution order)
1. **ui-mockup-html** — Interactive HTML/CSS mockup (self-contained, no build tools): main chat
   screen, sidebar with threads, settings screen (backend config), onboarding screen.
   Dark Claude Code-like style. Goes straight into the repo as the future UI foundation.
   Dependencies: none. **Owner explicitly approved starting here.**
2. **design-doc** — Architecture document: app structure (Tauri shell + Rust core + web front),
   crate layout (chibi-protocol / chibi-client extraction plan), event flow
   (RequestPipeline broadcast → Tauri events → UI), backend lifecycle (spawn/install/config),
   and the MockBackend testability rule. Dependencies: task 1 (visual structure informs the doc).
3. **Plan/implementation handoff** — after owner approves both artifacts, the Design phase ends
   and an implementation plan is drafted (out of scope of this plan file).

## Open Questions
- Front-end stack inside Tauri: Svelte vs React vs vanilla — decided in the design doc.
- Settings surface for v1 (which backend settings are editable in-app vs dotenv file).

## Notes
- Design artifacts live in /Users/sergio/Develop/personal/chibi-desktop/design/.
- Research inputs: /Users/sergio/Develop/personal/chibi/desktop-app-research/ (all APPROVED).
- Delegation ONLY Melious (owner policy).
