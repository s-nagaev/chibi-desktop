//! Backend update check: the `chibi-bot` version published on PyPI, with a
//! small per-process cache so repeated Settings-screen calls do not re-hit
//! the registry. Failures are honest values on the wire (`latest: None` +
//! `error`), never panics and never blocking errors for the UI.

use std::cmp::Ordering;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use tokio::sync::Mutex;

use super::wire::BackendUpdateWire;

const PYPI_INDEX_URL: &str = "https://pypi.org/pypi/chibi-bot/json";
/// Total HTTP budget: the Settings screen must never hang on this.
const HTTP_TIMEOUT: Duration = Duration::from_secs(4);
/// Cache window: repeated calls within it answer from memory (task 5-10 min).
const CACHE_TTL: Duration = Duration::from_secs(7 * 60);

static UPDATE_CACHE: OnceLock<UpdateCache> = OnceLock::new();

fn cache() -> &'static UpdateCache {
    UPDATE_CACHE.get_or_init(|| UpdateCache::new(CACHE_TTL))
}

/// Is a newer `chibi-bot` published on PyPI? Answers the cached version within
/// the cache window, otherwise fetches once; a failure travels as `error` and
/// is never cached (the next call retries).
#[tauri::command]
pub async fn check_backend_update() -> BackendUpdateWire {
    if let Some(cached) = cache().get().await {
        return BackendUpdateWire {
            latest: Some(cached),
            error: None,
        };
    }
    let fetched = tokio::task::spawn_blocking(fetch_latest_version)
        .await
        .unwrap_or_else(|err| Err(format!("update-check task failed: {err}")));
    match fetched {
        Ok(version) => {
            cache().store(version.clone()).await;
            BackendUpdateWire {
                latest: Some(version),
                error: None,
            }
        }
        Err(message) => BackendUpdateWire {
            latest: None,
            error: Some(message),
        },
    }
}

/// One blocking PyPI round trip: total HTTP timeout of 4 s, `info.version`
/// pulled out of the JSON index response.
fn fetch_latest_version() -> Result<String, String> {
    let agent = ureq::AgentBuilder::new().timeout(HTTP_TIMEOUT).build();
    let response = agent
        .get(PYPI_INDEX_URL)
        .call()
        .map_err(|err| format!("PyPI request failed: {err}"))?;
    let status = response.status();
    if !(200..300).contains(&status) {
        return Err(format!("PyPI answered HTTP {status}"));
    }
    let text = response
        .into_string()
        .map_err(|err| format!("cannot read the PyPI response: {err}"))?;
    let body: serde_json::Value =
        serde_json::from_str(&text).map_err(|err| format!("invalid PyPI response: {err}"))?;
    body.get("info")
        .and_then(|info| info.get("version"))
        .and_then(|version| version.as_str())
        .map(str::to_owned)
        .ok_or_else(|| "PyPI response carries no info.version".to_owned())
}

/// Cache slot of the last successful fetch. `Option<(Instant, String)>` keyed
/// by the fetch time; entries older than `ttl` answer nothing.
pub(crate) struct UpdateCache {
    entry: Mutex<Option<(Instant, String)>>,
    ttl: Duration,
}

impl UpdateCache {
    pub(crate) fn new(ttl: Duration) -> Self {
        Self {
            entry: Mutex::new(None),
            ttl,
        }
    }

    /// The cached version, when present and younger than `ttl`.
    pub(crate) async fn get(&self) -> Option<String> {
        let entry = self.entry.lock().await;
        entry
            .as_ref()
            .filter(|(fetched_at, _)| fetched_at.elapsed() < self.ttl)
            .map(|(_, version)| version.clone())
    }

    pub(crate) async fn store(&self, version: String) {
        *self.entry.lock().await = Some((Instant::now(), version));
    }
}

/// Numeric dotted-version comparison (`1.2.10` > `1.2.9`, any segment count,
/// missing segments count as zero). Non-numeric prefixes of a segment
/// (`1.0.0rc1`) compare as their leading digits. Ships for the follow-up
/// "installed vs latest" comparison; until that lands it is test-covered only.
#[cfg_attr(not(test), expect(dead_code))]
pub(crate) fn compare_versions(a: &str, b: &str) -> Ordering {
    fn segments(version: &str) -> Vec<u64> {
        version
            .split('.')
            .map(|segment| {
                let digits: String = segment.chars().take_while(|c| c.is_ascii_digit()).collect();
                digits.parse().unwrap_or(0)
            })
            .collect()
    }
    let mut left = segments(a);
    let mut right = segments(b);
    let len = left.len().max(right.len());
    left.resize(len, 0);
    right.resize(len, 0);
    left.cmp(&right)
}
