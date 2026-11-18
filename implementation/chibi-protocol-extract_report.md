# Report: chibi-protocol-extract

## Model
glm-5.3-flash (Melious)

## Actions Taken
- Moved chibi-tui's `src/protocol.rs` verbatim into `crates/chibi-protocol/src/protocol.rs`. Verified byte-identical to the source via `diff` (`VERBATIM` check). No `crate::` path adjustments were needed (the file references only `std::fmt` and `serde`). All public types unchanged: `ClientMessage`, `ServerMessage`, `ProtocolVersion`, `ClientCapabilities`, `Capabilities`, `ClientInfo`, `ServerInfo`, `Usage`, `Selection`, `CursorPosition`, `AgentEventKind`, `StatusState`, `ErrorCode`. The moved inline `#[cfg(test)] mod tests` (23 unit tests) came along in the move.
- `src/lib.rs` rewritten as a re-export facade over `src/protocol.rs` with crate docs. The task-1 scaffold's `pub const PROTOCOL_VERSION: u32 = 1` was dropped as redundant: the moved `ProtocolVersion` single-variant type (with `ProtocolVersion::CURRENT`) is the protocol version constant required by the task's API-surface list.
- Cargo.toml: unchanged from the scaffold (`serde`, `serde_json` — both workspace deps). `thiserror` was NOT added because protocol.rs does not use it (it builds errors via `serde::de::Error::custom`). Verified with `cargo tree -p chibi-protocol`: dependency tree is serde + serde_json only; no tokio, no schemars, no tokio-util.
- Fixtures: copied the 14-file set from the chibi repo (`chibi/tests/fixtures/ide_protocol/` → `crates/chibi-protocol/tests/fixtures/ide_protocol/`), byte-identical (verified with `diff -rq` after copy). Union analysis: the two repos' fixture dirs share the same filenames; chibi's files are the newer superset (differences are only the added `/rename_thread` command in `capabilities.commands` plus the two `valid_thread_renamed_*` files chibi-tui lacks), so the filename-union equals chibi's 14 files. chibi is the backend and the design-doc-declared canonical owner of the fixture set, so its bytes were taken.
- Fixture-driven tests (`tests/protocol_fixtures.rs`, adapted from chibi-tui's `tests/protocol_fixtures.rs`): round-trip for all 7 `valid_*` pairs (input as `ClientMessage`, output as `ServerMessage`, semantic JSON comparison), exact-variant decoding for the session/streaming scenarios, the full `invalid_cases.jsonl` manifest handling (7 cases, per-name expected error-code assertions), unknown-field forward safety, null-vs-absent context fields, status tag casing, fieldless-result backward compat. Fixture path resolution anchored on `CARGO_MANIFEST_DIR`.
- Round-trip + wire-format tests (`tests/round_trip.rs`): canonical fully-populated round-trip for every `ClientMessage` variant (Initialize, Request, GetCwd, Cancel, Shutdown) and every `ServerMessage` variant (Ready, Status, AgentEvent, Delta, Result, Message, CwdUpdate, Error in both request-scoped and global `request_id: null` spellings); compact-JSON wire-format exactness (no `, `/`: ` spaces, single physical line, matching the backend's `separators=(",", ":")`); byte-identical re-serialization of two canonical backend frames; `ProtocolVersion` rejecting versions != 1.
- Fixture-drift check delivered as `tests/fixture_drift.rs` + crate `README.md`:
  - Test `fixtures_match_chibi_repo_byte_for_byte` compares the local fixture set against the chibi repo's dir (path default `../../../chibi` from the repo root, override via `CHIBI_REPO` env var); fails on any filename-set or byte difference.
  - It is `#[ignore]`-d by default (the chibi checkout is not guaranteed present, e.g. on CI runners) and documented in the crate README with the run command: `cargo test -p chibi-protocol --test fixture_drift -- --ignored`. Wiring into task 10's PR gate list is stated in both the test's doc comment and the README (task 10 owns the gate list).
- Verified chibi-tui and chibi repos untouched (`git status` in both shows only pre-existing untracked files, no modifications).

## Design decisions to flag to the reviewer
- The `valid_thread_renamed_*` pair needed conditional handling, per design §12 ("thread_renamed tests run conditionally on the declared capability") and Appendix A (desktop keeps `thread_renames` undeclared in v1):
  - Output side: the `thread_renamed` frame is outside the v1 `ServerMessage` type set, so the shared output round-trip helper skips lines whose `type` is `thread_renamed` (with a documented rationale: the backend never sends it to a client that did not opt in); the other frames of that session (ready/status/result) are round-tripped normally.
  - Input side: the handshake declares `thread_renames: true`, an unknown flag for the v1 `ClientCapabilities` type. Per the lenient unknown-fields policy it parses fine but is dropped on re-serialization, so a byte round-trip of that line is impossible without changing the type (a logic/API change, out of scope for a verbatim move). The test instead asserts the initialize parses and the remaining lines round-trip.
  - No protocol.rs logic was touched for this; the handling lives entirely in the tests.
- A pre-existing typo in chibi-tui's `protocol.rs` (one duplicated doc-comment line above `background_message_frame_parses_and_round_trips`) was preserved verbatim, consistent with the pure-move requirement. Cosmetic only.

## Files Created / Modified
- crates/chibi-protocol/src/protocol.rs (new — verbatim move, 966 lines)
- crates/chibi-protocol/src/lib.rs (rewritten facade)
- crates/chibi-protocol/README.md (new — drift-check documentation)
- crates/chibi-protocol/tests/round_trip.rs (new)
- crates/chibi-protocol/tests/protocol_fixtures.rs (new)
- crates/chibi-protocol/tests/fixture_drift.rs (new)
- crates/chibi-protocol/tests/fixtures/ide_protocol/* (new — 14 files, byte-identical to chibi's)
- crates/chibi-protocol/Cargo.toml (unchanged; no thiserror/tokio added)
- Commit: `8831803` "Feat: Extract chibi-protocol crate from chibi-tui" on `main` (--no-gpg-sign, not pushed)

## DoD Compliance
- [x] `crates/chibi-protocol` contains the verbatim-moved protocol.rs (public types unchanged) — byte-identical, `diff`-verified
- [x] 14-fixture union present (14 files, verified against both source repos; byte-identical to chibi's canonical set)
- [x] Round-trip + fixture-driven + wire-format tests implemented and passing (`cargo test -p chibi-protocol`: 23 unit + 19 fixture + 5 round-trip = 47 passed, 0 failed)
- [x] No tokio dependency in the crate (`cargo tree -p chibi-protocol`: serde/serde_json only)
- [x] `cargo build --workspace`, `cargo clippy --workspace -- -D warnings`, `cargo fmt --all --check` all green
- [x] Fixture drift check delivered: `#[ignore]`-able byte-compare test + documented run command in crate README; task 10 wiring stated in test docs and README
- [x] One commit on `main`: "Feat: Extract chibi-protocol crate from chibi-tui" with --no-gpg-sign, never pushed
- [x] Report at `implementation/chibi-protocol-extract_report.md`
- [x] Nothing outside chibi-desktop modified; chibi-tui untouched

## Notes
- Drift test execution verified live: `cargo test -p chibi-protocol --test fixture_drift -- --ignored` → 1 passed against the real chibi checkout.
- After `cargo fmt --all`, only the new test files were reformatted (one `assert_eq!` arg break in fixture_drift.rs); `src/protocol.rs` was already rustfmt-clean, keeping the verbatim guarantee intact.
- The task file (owned by the PM) was not modified; its Status field remains IN_PROGRESS for the PM to update.
