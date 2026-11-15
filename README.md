# chibi-desktop

Claude Code-like desktop application for the chibi AI assistant backend, written in Rust.

## Status

🚧 **Scaffold in place, implementation in progress.** The workspace compiles; crates still contain placeholder code (see `implementation/plan.md`).

- Design artifacts: [`design/`](design/) (design doc, UI mockup, settings inventory).
- Implementation plan: [`implementation/plan.md`](implementation/plan.md).
- Research artifacts live in [`../chibi/desktop-app-research/`](../chibi/desktop-app-research/).

## Workspace layout

```
chibi-desktop/
├── Cargo.toml              # Cargo workspace (3 members)
├── crates/
│   ├── chibi-protocol/     # JSONL protocol types (moved from chibi-tui in task 2)
│   └── chibi-client/       # transport, lifecycle, settings engine (task 3)
├── src-tauri/              # Tauri 2 app shell (bridge, commands, settings)
│   ├── src/main.rs
│   ├── src/lib.rs
│   ├── src/commands.rs     # #[tauri::command] surface (stub)
│   ├── tauri.conf.json     # bundle targets: macOS (app/dmg), Windows (msi/nsis), Linux (deb/appimage)
│   └── icons/              # placeholder icons
├── app/                    # frontend: Svelte 5 (runes) + TypeScript + Vite
├── design/                 # design-phase artifacts (do not modify during implementation)
└── implementation/         # task/report/review artifacts for the implementation phase
```

The frontend lives in `app/` (not the repo root) to keep the Cargo workspace root clean; the path is documented here and wired in `src-tauri/tauri.conf.json` (`frontendDist: ../app/dist`).

## Prerequisites

- Rust (stable) — see [`rust-toolchain.toml`](rust-toolchain.toml)
- Node.js >= 20 and [pnpm](https://pnpm.io) (>= 9; enabled locally via `corepack enable pnpm`)
- Tauri 2 system prerequisites: see the [official prerequisites page](https://tauri.app/start/prerequisites/)

## Build & run

```sh
# Rust workspace (protocol + client + tauri shell)
cargo build
cargo clippy --workspace        # clippy defaults, must be warning-free

# Frontend (installs workspace deps, builds Svelte/Vite bundle to app/dist)
pnpm install
pnpm build
pnpm check                      # svelte-check with strict TS

# Desktop dev loop (starts Vite dev server on :1420 + Tauri window)
pnpm tauri dev
```

## Tooling

- `rust-toolchain.toml` pins the stable channel.
- [`rustfmt.toml`](rustfmt.toml): rustfmt defaults with `edition = "2024"`.
- [`clippy.toml`](clippy.toml): clippy defaults; `cargo clippy --workspace` must pass with no warnings.

## Goal

A Rust desktop app (Claude Code-like UX) that talks to the chibi Python backend
over its stdio JSONL protocol (the same protocol chibi-tui uses today).

## Roadmap

1. **Research** (done) — stdio protocol in backend, transport layer in chibi-tui, synthesis.
2. **Design** (done) — architecture, frontend decision: Tauri 2 + Svelte 5, crate layout.
3. **Implementation** (current) — extract reusable transport crates from chibi-tui, build the app shell.
