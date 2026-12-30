//! Settings wire-shape tests: snapshot projection, stable error codes and the
//! `ViewFileRead` tagged serialization.

use super::*;
use crate::commands::threads::build_snapshot;

/// The snapshot builder is the settings screen's read model: every file key
/// shows up with its state, unknown keys are flagged, absent registry keys
/// are listed.
#[test]
fn settings_snapshot_reports_states_unknowns_and_missing_keys() {
    let doc = SettingsDoc::parse(
        "# comment\nFILESYSTEM_ACCESS=true\n# REDIS=redis://localhost\nCUSTOM_FUTURE_KEY=1\n",
    );
    let meta = FileMeta {
        mtime: std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_millis(1234),
        len: 5,
    };
    let snapshot = build_snapshot(Path::new("/tmp/settings"), true, meta, &doc, Vec::new());

    let values: std::collections::HashMap<&str, &KeyValueWire> = snapshot
        .values
        .iter()
        .map(|(k, v)| (k.as_str(), v))
        .collect();
    assert_eq!(values["FILESYSTEM_ACCESS"].state, "active");
    assert_eq!(values["FILESYSTEM_ACCESS"].value.as_deref(), Some("true"));
    assert_eq!(values["REDIS"].state, "commented");
    assert!(!values["CUSTOM_FUTURE_KEY"].known);
    assert_eq!(snapshot.unknown_keys, ["CUSTOM_FUTURE_KEY"]);
    assert!(snapshot.missing_keys.iter().any(|k| k == "JINA_API_KEY"));
    assert_eq!(snapshot.meta.map(|m| m.mtime_ms), Some(1234));
    assert!(snapshot.existed);
}

#[test]
fn codes_are_stable_strings() {
    assert_eq!(codes::CHANGED_ON_DISK, "changed_on_disk");
    let err = CmdError::from(SettingsError::ChangedOnDisk);
    assert_eq!(err.code, codes::CHANGED_ON_DISK);
    let err = CmdError::from("bridge actor stopped".to_owned());
    assert_eq!(err.code, codes::FAILED);
}

/// The wire shape of `ViewFileRead`: a tagged union keyed by `kind`, the
/// text branch carrying camelCase fields and the binary branch nothing
/// but the tag (the TypeScript mirror depends on both).
#[test]
fn view_file_read_serializes_as_the_tagged_wire_shape() {
    let text = ViewFileRead::Text {
        content: "hi".to_owned(),
        truncated: true,
        size: 100,
        mtime: Some(1_700_000_000),
    };
    let value = serde_json::to_value(&text).unwrap();
    assert_eq!(
        value,
        serde_json::json!({
            "kind": "text",
            "content": "hi",
            "truncated": true,
            "size": 100,
            "mtime": 1700000000,
        })
    );

    let binary = serde_json::to_value(ViewFileRead::Binary {}).unwrap();
    assert_eq!(binary, serde_json::json!({ "kind": "binary" }));

    let no_mtime = serde_json::to_value(ViewFileRead::Text {
        content: String::new(),
        truncated: false,
        size: 0,
        mtime: None,
    })
    .unwrap();
    assert!(
        no_mtime["mtime"].is_null(),
        "missing mtime is an explicit null"
    );
}
