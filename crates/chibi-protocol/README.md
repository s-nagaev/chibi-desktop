# chibi-protocol

Pure serde layer of the chibi client-server JSONL protocol (protocol v1):
frame types (`ClientMessage`, `ServerMessage`), capability flags
(`ClientCapabilities`, `Capabilities`), and the `ProtocolVersion` type that
only accepts the literal `1`. No tokio, no codecs — transports live in
`chibi-client`.

Extracted verbatim from chibi-tui's `src/protocol.rs` (design-doc section 2.1).

## Tests

- `tests/round_trip.rs` — round-trip for every frame type + compact-JSON
  wire-format exactness (`separators=(",", ":")`, one physical line).
- `tests/protocol_fixtures.rs` — conformance over the 19-file fixture union
  in `tests/fixtures/ide_protocol/`.
- `tests/fixture_drift.rs` — byte-compare against the canonical fixtures in
  the chibi repo (ignored by default; needs the chibi checkout).

## Fixture drift check

The fixtures here are byte-frozen copies of the canonical set in the chibi
repo (`tests/fixtures/ide_protocol/`, which also serves the Python test
suite). Do not edit them here: fix them upstream and re-copy. Drift is
caught by running:

```sh
cargo test -p chibi-protocol --test fixture_drift -- --ignored
```

The chibi repo is expected at `../../../chibi` relative to this repo root;
override the location with the `CHIBI_REPO` environment variable. Task 10
(Pull Request) wires this command into the PR gate list.

## Updating fixtures from upstream

```sh
cp -R "$CHIBI_REPO/tests/fixtures/ide_protocol" crates/chibi-protocol/tests/fixtures/
```
