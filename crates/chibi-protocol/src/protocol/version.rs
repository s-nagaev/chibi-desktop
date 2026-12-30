use std::fmt;

use serde::de::{self, Deserializer};
use serde::{Deserialize, Serialize};

/// Protocol version negotiated during the handshake.
///
/// Deliberately a single-variant type: deserialization rejects anything but
/// `1` with a precise error message, which is how an `initialize` frame with
/// e.g. `protocol_version: 99` is turned away at the type level.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ProtocolVersion;

impl ProtocolVersion {
    /// The one supported protocol version.
    pub const CURRENT: Self = Self;
}

impl Serialize for ProtocolVersion {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u64(1)
    }
}

impl<'de> Deserialize<'de> for ProtocolVersion {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl de::Visitor<'_> for Visitor {
            type Value = ProtocolVersion;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("protocol version 1")
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
                if v == 1 {
                    Ok(ProtocolVersion)
                } else {
                    Err(E::custom(format_args!(
                        "unsupported protocol version: {v} (supported: 1)"
                    )))
                }
            }
            // JSON numbers may arrive as f64 even when integral.
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
                if v == 1.0 {
                    Ok(ProtocolVersion)
                } else {
                    Err(E::custom(format_args!(
                        "unsupported protocol version: {v} (supported: 1)"
                    )))
                }
            }
        }
        deserializer.deserialize_u64(Visitor)
    }
}
