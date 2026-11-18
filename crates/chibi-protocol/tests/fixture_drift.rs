//! Fixture-drift guard (design-doc section 12): the fixtures under
//! `tests/fixtures/ide_protocol/` are byte-frozen copies of the canonical
//! set in the chibi repo (`tests/fixtures/ide_protocol/`). This test
//! byte-compares the two sets and fails on any drift.
//!
//! It is `#[ignore]`-d by default because the chibi repo checkout is not
//! guaranteed to exist next to this repo (e.g. CI runners). Run it
//! explicitly with:
//!
//! ```text
//! cargo test -p chibi-protocol --test fixture_drift -- --ignored
//! ```
//!
//! The chibi repo location defaults to `../../../chibi` relative to this
//! repo's root and can be overridden with the `CHIBI_REPO` environment
//! variable. Task 10 (PR gate) wires this command into the check list.

use std::fs;
use std::path::{Path, PathBuf};

fn chibi_fixtures_dir() -> PathBuf {
    let chibi_repo = std::env::var("CHIBI_REPO").unwrap_or_else(|_| {
        // crate dir → crates/ → repo root → ../chibi
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../..")
            .join("chibi")
            .to_string_lossy()
            .to_string()
    });
    Path::new(&chibi_repo).join("tests/fixtures/ide_protocol")
}

fn local_fixtures_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/ide_protocol")
}

fn list_jsonl(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("cannot list {}: {e}", dir.display()))
        .map(|e| e.expect("dir entry").path())
        .filter(|p| p.extension().is_some_and(|ext| ext == "jsonl"))
        .collect();
    files.sort();
    files
}

#[test]
#[ignore = "requires the chibi repo checkout; run with `cargo test -p chibi-protocol --test fixture_drift -- --ignored` (see tests/fixture_drift.rs docs and crate README)"]
fn fixtures_match_chibi_repo_byte_for_byte() {
    let canonical = chibi_fixtures_dir();
    let local = local_fixtures_dir();
    let canonical_files = list_jsonl(&canonical);
    let local_files = list_jsonl(&local);

    let names = |files: &[PathBuf]| -> Vec<String> {
        files
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().to_string())
            .collect()
    };
    assert_eq!(
        names(&local_files),
        names(&canonical_files),
        "fixture file sets drifted: local {:?} vs canonical {:?}",
        names(&local_files),
        names(&canonical_files)
    );

    for (local_path, canonical_path) in local_files.iter().zip(canonical_files.iter()) {
        let local_bytes = fs::read(local_path).expect("read local fixture");
        let canonical_bytes = fs::read(canonical_path).expect("read canonical fixture");
        assert_eq!(
            local_bytes,
            canonical_bytes,
            "byte drift in {}: local copy differs from {} (fix upstream, then re-copy)",
            local_path.display(),
            canonical_path.display()
        );
    }
}
