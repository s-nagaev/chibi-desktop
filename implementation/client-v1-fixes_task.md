# Task: client-v1-fixes

## Status
IN_PROGRESS

## Description
Implement the v1 resilience fixes at the chibi-client / bridge level (design-doc §9.1, §9.3), plus two review follow-ups from task 4.

Scope:
1. **Opt-in per-request deadline** (§9.1): a wrapper that applies `tokio::time::timeout` around the oneshot await for a request's terminal outcome. Default: no deadline (behavior unchanged). Opt-in via API (and plumb a command-level opt-in parameter if the bridge needs one — if that requires editing `src-tauri/src/commands.rs`, report it to the PM instead of editing).
2. **Bounded auto-retry with backoff** (§9.3): bounded retry for transient transport failures, exponential backoff, explicit max attempts. Surface retry progress as `backend://connection` events consistent with the existing connection-event payload contract (string `detail`).
3. **Fresh reconnect with session-pump re-establishment** (§9.3): on reconnect, re-establish the session pump correctly (handshake + resubscription of the global error broadcast), not just the basic `connect_with_bin_dir` path from task 4.
4. **Thread-store temp-name collision fix** (tauri-shell review finding): temp file name during atomic save must be unique per writer (e.g. uuid or pid+counter suffix) so concurrent saves of the same thread id cannot collide.
5. **Strengthen the thread-store atomicity test** (review finding: current test is weak) — e.g. fault-injection or concurrency test proving temp+rename atomicity semantics.

Constraints:
- Unit tests for every behavior in `chibi-client` (follow the existing sibling test-file conventions); integration tests in `src-tauri/tests/shell_integration.rs` where the bridge is involved.
- The lost-marking display and re-submit UI are task 6 (frontend) — do NOT build UI.
- Keep the diag conventions (`append_client_event`, `[client]` prefix).

## Dependencies
- Task 4 COMPLETED at commit 8f43287 on `main`.
- Work ONLY in the pre-created git worktree at /Users/sergio/Develop/personal/chibi-desktop-t9 (branch `client-v1-fixes`, based on main). Do ALL file edits, cargo runs and git commands THERE. Do not touch the main workdir.
- Reference: design/design-doc.md §9.1, §9.3; src-tauri/src/thread_store.rs; src-tauri/src/bridge.rs; crates/chibi-client/src/request_pipeline.rs.

## Forbidden
- Do NOT edit `app/` frontend files, `design/`, `implementation/` (except your report).
- Do NOT commit — the PM commits after review.

## Definition of Done
- [ ] Opt-in deadline wrapper (default none) with unit tests proving both default (no timeout) and opt-in (timeout fires) behavior
- [ ] Bounded auto-retry with exponential backoff + max attempts, tested (e.g. flaky fake backend)
- [ ] Fresh reconnect re-establishes session pump; integration test proves events flow again after reconnect
- [ ] Thread-store temp-name uniqueness fix + strengthened atomicity test
- [ ] Gates green inside the worktree: `cargo build --workspace`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo fmt --all --check`, `cargo test --workspace`
- [ ] Report at /Users/sergio/Develop/personal/chibi-desktop-t9/implementation/client-v1-fixes_report.md (create implementation/ dir there if missing)
