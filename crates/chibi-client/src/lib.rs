//! chibi-client: transport, lifecycle and settings engine for the chibi
//! backend connection.
//!
//! In the full implementation (task 3) this crate receives the moved and
//! adapted modules from chibi-tui listed in design-doc section 2.2:
//! `request_pipeline`, `backend_client`, `backend_store`,
//! `backend_settings`, `backend_install`, `diag`, `backend` (with
//! `MockBackend`) and `live`. Until then it is an intentionally empty lib
//! crate so the workspace, dependency graph and CI gates are exercised.

/// Crate identity placeholder, matching the design decision for
/// `CLIENT_NAME` in `backend_client` (design-doc section 2.2).
pub const CLIENT_NAME: &str = "chibi-desktop";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_name_matches_product() {
        assert_eq!(CLIENT_NAME, "chibi-desktop");
    }
}
