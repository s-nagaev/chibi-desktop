//! Wire payload types (camelCase, converted once here, section 3.2).

// ---------------------------------------------------------------------------
// Wire payload types (camelCase, converted once here — section 3.2)
// ---------------------------------------------------------------------------

/// `send_request` arguments (design-doc section 3.3): the frontend's flat
/// invoke shape. `workspace_root` travels in every request frame; editor
/// context is optional (desktop v1 sends `null`s, same as the TUI today).
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendRequestSpec {
    pub prompt: String,
    pub thread_id: String,
    #[serde(default)]
    pub workspace_root: Option<String>,
    #[serde(default)]
    pub editor_context: Option<EditorContext>,
    /// Per-request model override (the model selector's value, in the id space
    /// the `backend://models` catalog reports). `None` leaves the thread's own
    /// model in place; the field is then omitted from the request frame.
    #[serde(default)]
    pub model: Option<String>,
    /// User uploads registered for this turn (media capability): the files
    /// must already sit in the backend uploads directory (the composer's
    /// `stage_upload` copied them); the backend validates every path on
    /// receipt. Omitted when empty, keeping the pre-media wire shape.
    #[serde(default)]
    pub attachments: Option<Vec<RequestAttachmentSpec>>,
}

/// Frontend's camelCase shape of one registered upload (`SendRequestSpec`
/// `attachments` entry); mirrored one-to-one onto the protocol's
/// `RequestAttachment` (snake_case) when the request frame is built.
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestAttachmentSpec {
    /// Absolute path of the copied upload inside the backend uploads dir.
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
    /// Marks a downscaled describe-copy of an oversized image (media vision).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub describe_copy: Option<bool>,
}

impl From<RequestAttachmentSpec> for chibi_protocol::RequestAttachment {
    fn from(spec: RequestAttachmentSpec) -> Self {
        Self {
            path: spec.path,
            filename: spec.filename,
            mime_type: spec.mime_type,
            size: spec.size,
            describe_copy: spec.describe_copy,
        }
    }
}

/// Optional editor context attached to a request (validated client-side;
/// server-side validation is weak, research gap #13).
#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorContext {
    pub active_file: Option<String>,
    pub language_id: Option<String>,
    pub cursor_position: Option<CursorWire>,
    pub selection: Option<SelectionWire>,
}

/// Wire form of the zero-based cursor position (camelCase for the frontend).
#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorWire {
    pub line: u64,
    pub character: u64,
}

/// Wire form of the zero-based half-open selection range.
#[derive(Clone, Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionWire {
    pub start_line: u64,
    pub end_line: u64,
    pub text: String,
}

/// Handshake info exposed to the frontend (`backend://ready` payload shape
/// plus the synchronous `get_ready_info` query).
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyInfo {
    pub server_version: Option<String>,
    pub protocol_version: u64,
    pub commands: Vec<String>,
    /// `capabilities.models` of the handshake: whether the backend answers a
    /// `models` request. The model selector reads it and stays disabled when
    /// it is false, instead of invoking `list_models` against a backend that
    /// would only reject the frame.
    pub models: bool,
    /// Subagent event stream. The ready frame itself carries no server-side
    /// `subagents` flag (the Python backend's ready capabilities are just
    /// `commands` + `models`); the opt-in runs the other way: this bridge
    /// declares `subagents: true` in its initialize frame
    /// (backend_client.rs) and the backend then delivers mid-turn
    /// `agent_event` frames. A backend without subagent support ignores the
    /// flag and simply never emits frames, so this reports the bridge-side
    /// opt-in and the frontend uses it as the panel's gate.
    pub subagents: bool,
    /// Foreground tool-call stream (`backend://tool_event`). Mirror of
    /// [`ReadyInfo::subagents`] for the `tool_events` opt-in: the bridge
    /// declares `tool_events: true` in its initialize frame and the backend
    /// then delivers `tool_event` start/end frames. Reported as the
    /// bridge-side opt-in (an older backend ignores the flag and emits
    /// nothing); the frontend gates the tool-call UI on it.
    pub tool_events: bool,
    /// Media feature pair (`backend://attachment` live pushes and the
    /// `get_attachments` history command). Unlike the flags above this is a
    /// SERVER-side advertisement: the backend's ready frame carries
    /// `capabilities.media` and an older backend omits it (parses as
    /// `false`), so the frontend gates the composer's upload affordance on
    /// it instead of sending `get_attachments` frames the backend would
    /// reject with `unknown_message`.
    pub media: bool,
}

/// One entry of the model catalog, in the frontend's camelCase wire shape.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelWire {
    /// The model id a `send_request` selects (the protocol's `name`).
    pub name: String,
    pub provider: String,
    pub display_name: String,
    /// The model the requesting thread currently uses.
    pub active: bool,
    pub image_generation: bool,
}

/// Account-level default chat selection (`null` when no chat provider is
/// configured).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultModelWire {
    pub provider: String,
    pub model: String,
}

/// The structured model catalog: the `list_models` answer and the
/// `backend://models` payload (`models` in listing order, `default` for a
/// fresh thread).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelsCatalog {
    pub models: Vec<ModelWire>,
    pub default: Option<DefaultModelWire>,
}

impl From<chibi_client::request_pipeline::ModelsResultUpdate> for ModelsCatalog {
    fn from(update: chibi_client::request_pipeline::ModelsResultUpdate) -> Self {
        Self {
            models: update
                .models
                .into_iter()
                .map(|entry| ModelWire {
                    name: entry.name,
                    provider: entry.provider,
                    display_name: entry.display_name,
                    active: entry.active,
                    image_generation: entry.image_generation,
                })
                .collect(),
            default: update.default.map(|default| DefaultModelWire {
                provider: default.provider,
                model: default.model,
            }),
        }
    }
}

/// One media attachment in the frontend's camelCase wire shape: the body of
/// a `backend://attachment` event and one entry of the `get_attachments`
/// answer. Mirrors `chibi_protocol::Attachment` (the backend's wire shape is
/// snake_case; the bridge normalizes, like every other payload).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentWire {
    /// Owning request id; `null` for scheduled/background turns (absent on
    /// the event payload via `no_nulls`).
    pub request_id: Option<String>,
    /// Local thread UUID the media belongs to (annotated by the pump).
    pub thread_id: Option<String>,
    /// Backend message id the metadata is persisted on (`null` on live v1
    /// pushes, present on history entries). The backend emits an integer
    /// (`Message.id: int`), so the wire type is a number.
    pub message_id: Option<u64>,
    /// Role of the owning message (history entries only).
    pub role: Option<String>,
    /// Presentation kind: image, video, audio or file.
    pub kind: String,
    pub mime_type: String,
    pub filename: String,
    pub size: u64,
    /// `file` (local storage path) or `url`.
    pub source: String,
    /// Path-or-url the bytes load from.
    pub payload: String,
    pub caption: Option<String>,
}

impl From<chibi_protocol::Attachment> for AttachmentWire {
    fn from(a: chibi_protocol::Attachment) -> Self {
        Self {
            request_id: a.request_id,
            thread_id: None,
            message_id: a.message_id,
            role: a.role,
            kind: match a.kind {
                chibi_protocol::AttachmentKind::Image => "image".to_owned(),
                chibi_protocol::AttachmentKind::Video => "video".to_owned(),
                chibi_protocol::AttachmentKind::Audio => "audio".to_owned(),
                chibi_protocol::AttachmentKind::File => "file".to_owned(),
            },
            mime_type: a.mime_type,
            filename: a.filename,
            size: a.size,
            source: match a.source {
                chibi_protocol::AttachmentSource::File => "file".to_owned(),
                chibi_protocol::AttachmentSource::Url => "url".to_owned(),
            },
            payload: a.payload,
            caption: a.caption,
        }
    }
}
