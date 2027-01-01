//! Snapshot document types: the persisted thread, message, usage and group
//! shapes in the frontend's camelCase wire form.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::ThreadMeta;

/// Token accounting of one answer, in the frontend's camelCase shape.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StoredUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
}

/// One chat bubble. `extra` carries fields this build does not know (additive
/// format: they are preserved, never dropped).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StoredMessage {
    pub id: String,
    /// [`ROLE_USER`] or [`ROLE_ASSISTANT`]; free-form by design.
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thoughts: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<StoredUsage>,
    /// Unknown fields of a newer format revision, written back verbatim.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// One persisted thread: the sidebar row plus its full message list.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StoredThread {
    /// Stable thread UUID (also the file name and the wire-id source).
    pub id: String,
    /// User-visible title; a rename rewrites it in place.
    pub title: String,
    #[serde(default)]
    pub created_at: u64,
    /// Last-activity timestamp (unix seconds) driving the newest-first order.
    pub updated_at: u64,
    pub messages: Vec<StoredMessage>,
    /// Last known model label of the thread, for the sidebar/panel readout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_model: Option<String>,
    /// Last known turn usage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_usage: Option<StoredUsage>,
    /// Optional folder-group name the sidebar files this thread under
    /// (roadmap item 9). Absent means ungrouped; the value is free-form
    /// user text, so it is never interpreted by the shell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    /// The chat's tool-call and subagent dock snapshot: opaque to the shell,
    /// the frontend owns the row shape (rows paired by wire ids, terminal
    /// rows carrying their removal deadline). Absent means no rows recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dock: Option<Value>,
    /// Unknown fields of a newer format revision, written back verbatim.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// The `groups.json` document: the explicit folder group names. A struct (not
/// a bare array) leaves room for future fields without breaking the format,
/// matching the additive discipline of the thread snapshots.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GroupsFile {
    /// Group names, canonical order.
    #[serde(default)]
    pub groups: Vec<String>,
}

impl StoredThread {
    /// Sidebar projection of this thread.
    pub fn meta(&self) -> ThreadMeta {
        ThreadMeta {
            id: self.id.clone(),
            title: self.title.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at,
            message_count: self.messages.len(),
            last_model: self.last_model.clone(),
            group: self.group.clone(),
        }
    }
}
