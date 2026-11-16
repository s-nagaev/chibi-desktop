# Task: workspace-scaffold

## Status
IN_PROGRESS

## Description
Create the initial project skeleton for chibi-desktop per design-doc.md (§2) and implementation/plan.md (task 1). Everything from scratch in the existing repo `/Users/sergio/Develop/personal/chibi-desktop` (branch `main`; commit all new files, do NOT push).

Deliverables:
1. **Cargo workspace** at repo root with three members:
   - `crates/chibi-protocol` — empty lib crate scaffold (name `chibi-protocol`, lib.rs placeholder with `#[cfg(test)] mod` structure ready for fixtures later).
   - `crates/chibi-client` — empty lib crate scaffold (name `chibi-client`, will receive moved modules in task 3).
   - `src-tauri` — Tauri 2 app crate (binary name `chibi-desktop`), with `tauri.conf.json` bundling config targeting **mac/win/lin** (bundle identifiers, targets, icons placeholders are fine), and commands module stub.
2. **Frontend scaffold**: Svelte 5 + TypeScript + Vite at repo root (or `ui/` if cleaner — your call, document it), wired to Tauri 2 per official Tauri+Svelte setup. Include svelte-check and a minimal `App.svelte` that renders "chibi-desktop".
3. **Dev tooling**: `rust-toolchain.toml` (stable), `rustfmt.toml`, `clippy.toml` (or defaults documented), ESLint/prettier optional but no linter-blocking config.
4. **README.md**: update root README with workspace layout and build instructions (`cargo build`, `pnpm install && pnpm build`, `pnpm tauri dev`).
5. **.gitignore**: extend for Rust target/, node_modules/, dist/.

Constraints:
- Tauri 2 (not 1.x), Svelte 5 (runes), TypeScript strict.
- Do NOT attempt real backend integration, protocol code, or extraction — later tasks own that. Stubs/placeholders only.
- Do not modify `design/` directory.
- Versions: pin major versions in Cargo.toml / package.json; workspace `workspace.dependencies` for shared deps.

## Dependencies
- design/design-doc.md (§2 architecture, §4 frontend decisions)
- implementation/plan.md (task 1 description, commit conventions)

## Definition of Done
- [ ] `cargo build` succeeds for the whole workspace (all three members compile, including empty crates)
- [ ] `pnpm install && pnpm build` (or npm) succeeds for the frontend
- [ ] `cargo clippy --workspace` passes with no warnings (allow empty-crate pedantic lints via standard attributes)
- [ ] `pnpm tauri dev` is documented in README; launching is NOT required to pass (no need to open a window) but `cargo check -p chibi-desktop` (the src-tauri crate) must pass
- [ ] `tauri.conf.json` contains bundle config for mac/win/lin targets
- [ ] Commit(s) created on `main` with title prefix per convention: `Feat: Scaffold chibi-desktop workspace (Tauri 2 + Svelte 5)`, `--no-gpg-sign`, never push
- [ ] No files under `design/` modified (verify with `git status`)
