# Review: chibi-protocol-extract

## Model
Reviewer sub-agent (harness did not expose a model name to this agent).

## Verdict
APPROVED

## Summary
Every DoD criterion was verified live against the repository, not against the executor's claims: `protocol.rs` is byte-identical to the chibi-tui source, the 14-file fixture union is byte-identical to the chibi repo's canonical set, `cargo test -p chibi-protocol` reports 47 passed / 0 failed (exit 0) plus the `#[ignore]`d drift test which passes live with `--ignored`, the dependency tree is serde + serde_json only (no tokio), all three workspace gates exit 0, and commit `8831803` carries the exact required title on `main`, unsigned and unpushed (the repo has no remote at all). The two source repos and `design/` are untouched. Quality is good and the report is accurate; the remarks below are non-blocking and mostly forward-looking for the PR task.

## Verification Evidence

| Check | Command / method | Result |
|---|---|---|
| protocol.rs verbatim | `diff` + `shasum -a 256` vs `/Users/sergio/Develop/personal/chibi-tui/src/protocol.rs` | byte-identical, sha `2baa2095c130…e735`, 966 lines both |
| Fixture union | `ls \| wc -l`; `diff -rq` vs `chibi/tests/fixtures/ide_protocol/` | 14 files, set + bytes identical to chibi's (incl. `valid_thread_renamed_input/output.jsonl`); chibi-tui's 12 are a filename subset |
| Tests | `cargo test -p chibi-protocol` | exit 0; 23 unit + 19 fixture + 5 round-trip = **47 passed, 0 failed** |
| Drift test live | `cargo test -p chibi-protocol --test fixture_drift -- --ignored` | 1 passed |
| No tokio | `cargo tree -p chibi-protocol \| grep -i tokio` | none; deps = serde, serde_json |
| Gates | `cargo build --workspace` / `cargo clippy --workspace -- -D warnings` / `cargo fmt --all --check` | BUILD_EXIT=0, CLIPPY_EXIT=0, FMT_EXIT=0 |
| Commit | `git show --stat 8831803`, `git branch -r --contains` | `Feat: Extract chibi-protocol crate from chibi-tui`, `%G? = N` (unsigned), HEAD on `main`, touches only `crates/chibi-protocol/**`, no remote configured → not pushed |
| Source repos | `git status --porcelain` in chibi-tui and chibi | only pre-existing untracked files, no tracked modifications |
| `design/` | `git status --porcelain design/` | clean, untouched |

Supplemental checks: all 5 `ClientMessage` variants and all 8 `ServerMessage` variants (Error twice, request-scoped and global `request_id: null`) are covered by round-trip tests; all 6 `valid_*` fixture pairs have dedicated tests; `invalid_cases.jsonl` has 7 cases each asserted against its manifest error code; compact-JSON wire exactness is asserted both structurally and byte-for-byte against two canonical backend frames. `serde_json` is genuinely used (protocol.rs inline tests), so the two declared deps match actual usage.

## Issues
None blocking. Four non-blocking remarks:

1. **Drift check scope is narrower than the report claims.** `tests/fixture_drift.rs` filters to `*.jsonl`, so the fixture-directory `README.md` is not compared. The report states the test "fails on any filename-set or byte difference", which is true of the `.jsonl` set only. Immaterial to the DoD.
2. **The drift test is `#[ignore]`d**, so it does not run in the default `cargo test -p chibi-protocol`. This is explicitly permitted by the task, but it means the guard is passive until task 10 wires `-- --ignored` into the gate list (the wiring intent is documented in both the test doc comment and the crate README).
3. **Scaffold constant removed.** Task 1's `pub const PROTOCOL_VERSION: u32 = 1` was dropped in favour of `ProtocolVersion::CURRENT`. This matches design-doc §2.1, which names the `ProtocolVersion` type as the exposed item, and nothing in the workspace references the removed constant. Recorded as an intentional, low-risk API adjustment for task 3 to inherit.
4. **Long dashes (U+2014) appear in the newly authored files** (`src/lib.rs`, crate `README.md`, `tests/protocol_fixtures.rs`, `tests/round_trip.rs`), and are also inherited in the verbatim `protocol.rs` and the byte-frozen fixture `README.md`. If the owner's PR-format rule on the long dash is enforced at the chibi-desktop level, task 10 should clean up the authored instances (the verbatim and byte-frozen ones cannot change without breaking the move guarantee). Out of scope for this task's DoD.

## Recommendations
- For task 10 (PR): decide explicitly whether the crate's authored doc/README files must be scrubbed of long dashes before the PR, and wire `cargo test -p chibi-protocol --test fixture_drift -- --ignored` into the PR gate list.
- Optionally widen the drift check to the whole fixture directory (drop the `.jsonl` filter) so `README.md` drift is caught too.
- Importing consumer (task 3, chibi-client) should depend on `ProtocolVersion::CURRENT` rather than a removed `PROTOCOL_VERSION` constant.
