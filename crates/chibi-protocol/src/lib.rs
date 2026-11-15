//! chibi-protocol: client-server JSONL protocol types for the chibi backend.
//!
//! In the full implementation (task 2) this crate receives a verbatim move of
//! chibi-tui's `src/protocol.rs`: `ClientMessage`, `ServerMessage`,
//! `ProtocolVersion`, `ErrorCode`, `Usage`, `Selection`,
//! `ClientCapabilities` and `Capabilities`. Dependencies stay limited to
//! `serde` and `serde_json` (design-doc section 2.1).
//!
//! This scaffold only pins the protocol version constant and reserves the
//! test-module structure that the moved unit tests will slot into.

/// The only protocol version this build speaks. Kept explicit so a future
/// `ProtocolVersion` single-variant type has a literal to accept.
pub const PROTOCOL_VERSION: u32 = 1;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_version_is_one() {
        assert_eq!(PROTOCOL_VERSION, 1);
    }
}
