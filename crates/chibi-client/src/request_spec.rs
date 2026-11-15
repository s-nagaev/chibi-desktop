//! Client-owned request specification (design-doc section 2.2).
//!
//! Extracted from chibi-tui's `app.rs` `Submitted` struct (the
//! `request_id`/`thread_id`/`prompt` bundle `App::take_input` used to mint)
//! so the request shape is owned by the client crate, decoupled from any
//! UI-state module (`live.rs`'s only app-state coupling was exactly these
//! three public fields). The desktop's shell layer and the future
//! `live.rs` move both consume this type.

/// Everything the caller needs to hand one accepted prompt to a backend.
///
/// Generated atomically by the shell layer so the UI state and the backend
/// agree on the protocol `request_id` (used later for targeted cancel).
#[derive(Clone, Debug)]
pub struct RequestSpec {
    /// Protocol `request_id` (UUID v4, client-chosen).
    pub request_id: String,
    /// Stable thread id of the active chat (UUID v4).
    pub thread_id: String,
    /// The user prompt text (trimmed, non-empty).
    pub prompt: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The type is self-contained: three owned strings, no app-state or
    /// model types (the design constraint that made `live.rs` portable).
    #[test]
    fn request_spec_is_three_owned_strings() {
        let spec = RequestSpec {
            request_id: "01HXY9K1ABCDEFGH".to_owned(),
            thread_id: "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071".to_owned(),
            prompt: "Explain what this function does.".to_owned(),
        };
        assert_eq!(spec.request_id, "01HXY9K1ABCDEFGH");
        assert_eq!(spec.thread_id, "0e5f6f5e-4c1d-4f8e-9a1b-2c3d4e5f6071");
        assert_eq!(spec.prompt, "Explain what this function does.");
    }
}
