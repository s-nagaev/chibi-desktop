use chibi_protocol::{Selection, ServerMessage};

use crate::backend_client::BackendError;

/// A fully-formed protocol request ready for
/// [`RequestPipeline::send_request`].
///
/// Construct with [`RequestArgs::new`] plus the optional builder methods.
/// Serialization happens inside the actor, so callers cannot emit multi-line
/// frames; the workspace root always comes from the pipeline's configuration.
#[derive(Clone, Debug)]
pub struct RequestArgs {
    pub(crate) request_id: String,
    pub(crate) thread_id: i64,
    pub(crate) prompt: String,
    /// Never serialized from here: the actor substitutes the pipeline's
    /// configured root (kept so a caller may inspect/override later).
    #[allow(dead_code)]
    pub(crate) workspace_root: String,
    pub(crate) active_file: Option<String>,
    /// Boxed: `Selection` carries inline file text and is rarely present,
    /// keeping `RequestArgs` cheap to clone.
    pub(crate) selection: Option<Box<Selection>>,
    pub(crate) cursor_position: Option<chibi_protocol::CursorPosition>,
    pub(crate) language_id: Option<String>,
    /// Optional per-request model override, in the id space the
    /// `models_result` listing reports (`name` within a `provider`). `None`
    /// (the default) leaves the frame exactly as it was before the field
    /// existed: it is omitted on the wire.
    pub(crate) model: Option<String>,
    /// User uploads registered for this turn (media capability). Empty (the
    /// default) leaves the frame exactly as it was before the field existed:
    /// `attachments` is omitted on the wire.
    pub(crate) attachments: Vec<chibi_protocol::RequestAttachment>,
}

impl RequestArgs {
    /// Minimal request: id, thread and prompt.
    pub fn new(request_id: impl Into<String>, thread_id: i64, prompt: impl Into<String>) -> Self {
        Self {
            request_id: request_id.into(),
            thread_id,
            prompt: prompt.into(),
            workspace_root: String::new(), // filled from config in the actor
            active_file: None,
            selection: None,
            cursor_position: None,
            language_id: None,
            model: None,
            attachments: Vec::new(),
        }
    }

    pub fn active_file(mut self, path: impl Into<String>) -> Self {
        self.active_file = Some(path.into());
        self
    }

    pub fn selection(mut self, selection: Selection) -> Self {
        self.selection = Some(Box::new(selection));
        self
    }

    pub fn cursor_position(mut self, position: chibi_protocol::CursorPosition) -> Self {
        self.cursor_position = Some(position);
        self
    }

    pub fn language_id(mut self, language: impl Into<String>) -> Self {
        self.language_id = Some(language.into());
        self
    }

    /// Pick the model that answers this request. Unset means "whatever the
    /// thread is already configured with".
    pub fn model(mut self, model: impl Into<String>) -> Self {
        self.model = Some(model.into());
        self
    }

    /// Register one user upload for this turn (media capability): the file
    /// must already sit in the backend uploads directory; the backend
    /// validates the path on receipt. Repeatable; an empty list omits the
    /// wire field entirely.
    pub fn attachment(mut self, attachment: chibi_protocol::RequestAttachment) -> Self {
        self.attachments.push(attachment);
        self
    }
}

/// The final answer for one request, delivered through its dedicated channel.
pub(crate) type PipelineResult = Result<ServerMessage, BackendError>;
