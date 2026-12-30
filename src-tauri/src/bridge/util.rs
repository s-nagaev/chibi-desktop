//! Small shared helpers: backend binary resolution, backoff, payload cleaning, wire strings.

use std::path::PathBuf;
use std::time::Duration;

use chibi_protocol::{AgentEventKind, ErrorCode, Usage};
use serde_json::{Map, Value, json};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Resolve the backend binary exactly like the pipeline's spawn argv
/// (§5.2 order: `CHIBI_BACKEND_BIN` → persisted `backend.json` → PATH
/// lookup). The bridge needs it only to derive the PATH-prepend directory.
pub(crate) fn resolved_backend_bin() -> Option<PathBuf> {
    if let Some(value) = std::env::var_os("CHIBI_BACKEND_BIN")
        && !value.is_empty()
    {
        return Some(PathBuf::from(value));
    }
    chibi_client::backend_store::load_backend_path()
}

/// Exponential backoff for auto-retry attempt `attempt` (1-based):
/// `base * 2^(attempt - 1)`, saturating so a huge attempt count can neither
/// overflow nor grow the wait without bound (section 9.3: bounded retry).
/// Pure, so the curve is unit-testable without a live backend.
pub(crate) fn auto_retry_delay(attempt: u32, base: Duration) -> Duration {
    let exponent = attempt.saturating_sub(1).min(16);
    base.saturating_mul(1u32 << exponent)
}

/// Serialize optional payload fields away: `null` values never reach the
/// webview; the frontend treats absent keys as "not present".
pub(crate) fn no_nulls(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.into_iter()
                .filter_map(|(k, v)| match no_nulls(v) {
                    Value::Null => None,
                    cleaned => Some((k, cleaned)),
                })
                .collect::<Map<String, Value>>(),
        ),
        Value::Array(items) => Value::Array(items.into_iter().map(no_nulls).collect()),
        other => other,
    }
}

pub(crate) fn usage_json(usage: Usage) -> Value {
    json!({
        "inputTokens": usage.input_tokens,
        "outputTokens": usage.output_tokens,
        "contextWindow": usage.context_window,
    })
}

pub(crate) fn agent_kind_str(kind: AgentEventKind) -> &'static str {
    kind.as_str()
}

/// Wire form of an [`ErrorCode`] (snake_case string, parsed opaquely by the
/// frontend per research gap #8: unknown codes must still display).
pub(crate) fn error_code_str(code: &ErrorCode) -> String {
    serde_json::to_value(code)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "unknown".to_owned())
}
