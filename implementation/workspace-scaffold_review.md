# Review: workspace-scaffold

## Model
claude-sonnet-4-5 (Melious)

## Verdict
APPROVED

## Summary
Iteration 2 reviewed live. The single blocker from the previous round (Tauri hook paths pointing at a non-existent `../app` directory) is fixed in commit `4f67dd0`, verified by a real `pnpm tauri build --no-bundle` run from the repo root that exits 0, and the fix is confined to the two hook lines. All other DoD criteria re-verified on the current tree.

## Verification performed (live, not from the report)

Blocker fix:
- `git diff fec278b..4f67dd0 -- src-tauri/tauri.conf.json`: exactly 2 lines changed, `beforeDevCommand` and `beforeBuildCommand` moved from `pnpm -C ../app dev|build` to `pnpm -C app dev|build`. `devUrl` and `frontendDist: ../app/dist` untouched. `git show --stat 4f67dd0` shows 1 file, 2 insertions, 2 deletions.
- `pnpm tauri build --no-bundle` (repo root, twice): exit 0 both times. Log shows `Running beforeBuildCommand `pnpm -C app build``, Vite build of 110 modules with dist emitted, release compile of `chibi-desktop`, `Built application at: .../target/release/chibi-desktop`. Occurrences of the old `canonicalizing the --dir argument: ../app` failure message: 0.

DoD re-verification:
- `cargo build --workspace`: exit 0.
- `pnpm build` (repo root): exit 0, dist emitted (index.html, css, js).
- `cargo clippy --workspace --all-targets` after `cargo clean -p` of all three members (force re-check instead of relying on cache): exit 0, 0 warnings.
- `cargo check -p chibi-desktop`: exit 0.
- `pnpm check` (svelte-check, strict TS): exit 0, 0 errors, 0 warnings.
- Bonus check: `cargo test --workspace` passes; the two stub tests in `chibi-protocol` and `chibi-client` run green.
- `src-tauri/tauri.conf.json` bundle targets `["app","dmg","msi","nsis","deb","appimage"]` cover macOS, Windows and Linux, with `bundle.active = true` and icon entries present on disk (`src-tauri/icons`, 6 files).
- README documents the layout (frontend in `app/`, path choice documented) and the build commands, including `pnpm tauri dev`; prerequisites and tooling files (`rust-toolchain.toml` stable, `rustfmt.toml` edition 2024, `clippy.toml`) are referenced.
- Tauri 2 pinned via `workspace.dependencies` (`tauri = "2"`, `tauri-build = "2"`), Svelte 5 with runes (`$state` in `app/src/App.svelte`), TS `strict: true` with `noUnusedLocals`/`noUnusedParameters`, svelte-check wired as `pnpm check`.
- Task constraint "stubs only, no backend/protocol extraction": confirmed. `chibi-protocol` and `chibi-client` are placeholder libs with doc comments describing the future moves; `commands.rs` holds only `ping` and `app_version`.
- Commit convention: `fec278b` "Feat: Scaffold chibi-desktop workspace (Tauri 2 + Svelte 5)" matches the required title exactly; `4f67dd0` "Fix: Correct Tauri beforeDev/beforeBuild hook paths" uses a capitalized conventional prefix. Both on `main`, neither pushed.
- `design/` untouched: `git diff --stat 35152c1 -- design/` is empty, `git status --porcelain design/` is empty, and `git log -- design/` shows only the design-phase commit `35152c1`.

## Issues
None blocking.

## Recommendations
- Non-blocking, same as the previous round and intentionally out of scope: `implementation/` is still untracked in git (`git status` shows only `?? implementation/`). Decide whether task artifacts should be committed alongside the code or kept local.
- Non-blocking: the workspace sets `resolver = "2"` while all members are on `edition = "2024"` (edition 2024 defaults to resolver 3). Harmless today, worth aligning in a later task.
- Non-blocking: `chibi-client` already lists `serde`, `serde_json`, `thiserror`, `tokio` although the crate is empty. Fine as workspace-dependency pinning, but the deps are unused until task 3.
