# chibi-desktop

Claude Code-like desktop application for the chibi AI assistant backend, written in Rust.

## Status

🚧 **Research phase in progress.** No application code yet.

- Research artifacts (task/report/review files) live in [`../chibi/desktop-app-research/`](../chibi/desktop-app-research/).
- See `../chibi/desktop-app-research/plan.md` for the research plan.

## Goal

A Rust desktop app (Claude Code-like UX) that talks to the chibi Python backend
over its stdio JSONL protocol (the same protocol chibi-tui uses today).

## Roadmap

1. **Research** (current) — stdio protocol in backend, transport layer in chibi-tui, synthesis.
2. **Design** — architecture, UI framework decision (Tauri / egui / iced / Slint), crate layout.
3. **Implementation** — extract reusable transport crates from chibi-tui, build the app shell.
