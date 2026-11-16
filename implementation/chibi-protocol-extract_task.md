# Task: chibi-protocol Extract

## Status
COMPLETED

## Description
Extract the wire protocol layer from chibi-tui into the new `crates/chibi-protocol` crate (scaffold exists from task 1), per design-doc §2.1.

Work only in `/Users/sergio/Develop/personal/chibi-desktop`. Do NOT modify `/Users/sergio/Develop/personal/chibi-tui` or `/Users/sergio/Develop/personal/chibi`.

### What to move
1. `protocol.rs` from chibi-tui (`/Users/sergio/Develop/personal/chibi-tui/src/protocol.rs`) → `crates/chibi-protocol/src/lib.rs` (or `src/protocol.rs` re-exported via lib.rs). This is a **verbatim move** (pure move; only `crate::` path adjustments if any are required for compilation; no logic changes, no renames of public types).
2. **Fixture union (14 files)**: copy protocol fixtures from BOTH repos' fixture/test dirs (chibi has 14 files including the `valid_thread_renamed_*` pair; chibi-tui has 12). Place them in `crates/chibi-protocol/tests/fixtures/` (or matching existing layout convention). Verify final count = 14 files, union of both sets, no duplicates lost.
3. Cargo.toml: declare only needed deps (serde, serde_json, thiserror — match what protocol.rs actually uses; no schemars, no tokio-util codecs per design).

### Tests (design §12)
- Serde round-trip tests for every client→server and server→client frame type defined in protocol.rs.
- Fixture-driven tests: each `valid_*` fixture must deserialize successfully; each `invalid_*` fixture must fail with the expected error kind (follow the naming convention in the fixture files).
- Wire-format exactness tests: compact JSON serialization (no spaces), matching the backend's `separators=(",", ":")` framing.

### CI (design §12: fixture drift check)
- Add a test (or make target / CI step documented in crate README) that byte-compares the fixture set against the chibi repo's fixture dir and fails if drift is detected. If a real CI config is not part of this task, provide the check as a `#[ignore]`-able test or documented script + wire it into task 10's gate list. State clearly in the report what was delivered.

### Constraints
- Public API surface: only what chibi-client will need (all frame types, capability flags, protocol version constant).
- No tokio dependency in this crate (pure serde layer).
- rustfmt + clippy clean, edition 2024 conventions per workspace config.

## Dependencies
- Source: `/Users/sergio/Develop/personal/chibi-tui/src/protocol.rs`
- Fixtures: fixture dirs in both chibi and chibi-tui repos (locate them; chibi's includes the 2 `valid_thread_renamed_*` files chibi-tui lacks)
- Reference: `/Users/sergio/Develop/personal/chibi-desktop/design/design-doc.md` §2.1, §12
- Existing scaffold: `/Users/sergio/Develop/personal/chibi-desktop/crates/chibi-protocol/`

## Definition of Done
- [ ] `crates/chibi-protocol` contains the verbatim-moved protocol.rs (public types unchanged)
- [ ] 14-fixture union present (14 files, verified against both source repos)
- [ ] Round-trip + fixture-driven + wire-format tests implemented and passing (`cargo test -p chibi-protocol`)
- [ ] No tokio dependency in the crate
- [ ] `cargo build --workspace`, `cargo clippy --workspace -- -D warnings`, `cargo fmt --all --check` all green
- [ ] Fixture drift check delivered (test/script + documented in report)
- [ ] One commit on `main`: "Feat: Extract chibi-protocol crate from chibi-tui" with --no-gpg-sign, never push
- [ ] Report at `implementation/chibi-protocol-extract_report.md`
- [ ] Nothing outside chibi-desktop modified; chibi-tui untouched
