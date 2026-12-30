use serde::{Deserialize, Serialize};

/// Presentation kind of an attachment (`attachment.kind`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentKind {
    Image,
    Video,
    Audio,
    File,
}

/// Where an attachment's bytes live (`attachment.source`): `file` payloads
/// name an absolute path in the backend attachment storage the client reads
/// itself; `url` payloads name a remote URL the media came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentSource {
    File,
    Url,
}

/// One media attachment: the body of an `attachment` frame and one entry of
/// an `attachments_result` listing.
///
/// The bytes never travel on the wire; `payload` is an absolute path in the
/// backend storage (`source: file`) or a remote URL (`source: url`). All
/// correlation fields parse leniently: a live push carries `request_id` and
/// `thread_id`, a history entry carries `message_id`/`role` and rides on the
/// `attachments_result` frame's own `thread_id`, and the unknown-extra
/// tolerance lets either shape parse the other's absent fields as `None`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct Attachment {
    /// Owning request id for an interactive turn; `null`/absent for
    /// scheduled and background turns (correlation then happens by thread).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// Wire thread id the media was produced on. Always present on live
    /// pushes; history entries leave it to the top-level frame (absent
    /// parses as `0`, a value no consumer reads on that path).
    #[serde(default)]
    pub thread_id: i64,
    /// Backend message id the attachment metadata is persisted on. `null` in
    /// v1 live pushes (the assistant message is persisted after the turn
    /// completes); present on history entries. The backend emits an integer
    /// (`Message.id: int`), so the wire type is a number.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<u64>,
    /// Role of the owning message (history entries only, e.g. `assistant`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// Presentation kind: image, video, audio or file.
    pub kind: AttachmentKind,
    /// MIME type of the media.
    pub mime_type: String,
    /// Original filename (metadata only; the on-disk name is a backend uuid).
    pub filename: String,
    /// File size in bytes (`0` for `url` sources the backend did not fetch).
    pub size: u64,
    /// Whether `payload` is a local storage path or a remote URL.
    pub source: AttachmentSource,
    /// The path-or-url the bytes can be loaded from.
    pub payload: String,
    /// Optional display caption supplied with the media.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
}

/// One user-upload registration inside a `request` frame (desktop media
/// capability): the absolute path of the file the desktop copied into the
/// uploads directory, plus display metadata. The backend treats the path as
/// untrusted input (canonicalize, prefix assert, symlink rejection, uuid
/// rename); the original filename survives as metadata only.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct RequestAttachment {
    /// Absolute path of the uploaded file inside the backend uploads dir.
    pub path: String,
    /// Original filename, kept as metadata only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    /// Known MIME type hint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    /// File size in bytes, as the desktop measured it at copy time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    /// Marks this entry as the downscaled describe-copy of a larger image
    /// (media vision feature): the desktop also uploads a ≤10 MB jpeg copy
    /// next to an oversized original, flagged with this field, so the
    /// backend's vision path describes the copy while the original keeps
    /// preview/lightbox. Omitted (absent = false) on ordinary uploads; a
    /// backend that predates the flag ignores the unknown per-item field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub describe_copy: Option<bool>,
}
