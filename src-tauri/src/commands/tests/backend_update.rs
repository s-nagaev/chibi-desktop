//! Tests for the PyPI update check: the dotted-version comparison and the
//! per-process cache window (the network itself is not exercised).

use std::cmp::Ordering;
use std::time::Duration;

use crate::commands::backend_update::{UpdateCache, compare_versions};

#[test]
fn compare_versions_compares_segments_numerically() {
    assert_eq!(compare_versions("1.2.9", "1.2.10"), Ordering::Less);
    assert_eq!(compare_versions("1.23.3", "1.23.3"), Ordering::Equal);
    assert_eq!(compare_versions("0.10.0", "0.9.5"), Ordering::Greater);
    assert_eq!(compare_versions("2.0", "1.9.9"), Ordering::Greater);
}

#[test]
fn compare_versions_pads_missing_segments() {
    assert_eq!(compare_versions("1.2", "1.2.0"), Ordering::Equal);
    assert_eq!(compare_versions("1.2", "1.2.1"), Ordering::Less);
}

#[test]
fn compare_versions_tolerates_non_numeric_suffixes() {
    assert_eq!(compare_versions("1.0.0rc1", "1.0.0"), Ordering::Equal);
    assert_eq!(compare_versions("1.0", "broken"), Ordering::Greater);
}

#[tokio::test]
async fn cache_answers_within_the_window() {
    let cache = UpdateCache::new(Duration::from_secs(600));
    assert_eq!(cache.get().await, None);
    cache.store("1.23.4".to_owned()).await;
    assert_eq!(cache.get().await.as_deref(), Some("1.23.4"));
}

#[tokio::test]
async fn cache_forgets_expired_entries() {
    let cache = UpdateCache::new(Duration::from_secs(0));
    cache.store("1.23.4".to_owned()).await;
    std::thread::sleep(Duration::from_millis(1));
    assert_eq!(cache.get().await, None, "an expired entry answers nothing");
}
