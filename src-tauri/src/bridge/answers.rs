//! Answers to asynchronous bridge requests: the models catalog and the attachment list.

use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::{broadcast, oneshot};

use super::util::no_nulls;
use super::wire::{AttachmentWire, DefaultModelWire, ModelWire, ModelsCatalog};

// ---------------------------------------------------------------------------
// Model catalog (model selector)
// ---------------------------------------------------------------------------

/// How long `list_models` waits for the `models_result` it asked for. The
/// answer is a single frame from an already-connected backend, so this only
/// guards against a backend that accepts the frame and never answers; the
/// connection itself stays up either way.
pub(crate) const MODELS_ANSWER_TIMEOUT: Duration = Duration::from_secs(5);

/// Failure reported when the session's backend never advertised
/// `capabilities.models`: the frame is deliberately NOT sent.
pub(crate) const MODELS_UNSUPPORTED: &str = "backend does not advertise the models capability";

/// How long `get_attachments` waits for its `attachments_result`. Single
/// frame from an already-connected backend, same reasoning as
/// [`MODELS_ANSWER_TIMEOUT`].
pub(crate) const ATTACHMENTS_ANSWER_TIMEOUT: Duration = Duration::from_secs(5);

/// Failure reported when the session's backend never advertised
/// `capabilities.media`.
pub(crate) const MEDIA_UNSUPPORTED: &str = "backend does not advertise the media capability";

/// Wait for the `attachments_result` correlated to `request_id` on the
/// attachments-result broadcast, bounded by `timeout` (same contract as
/// [`await_models_answer`]).
pub(crate) async fn await_attachments_answer(
    rx: &mut broadcast::Receiver<chibi_client::request_pipeline::AttachmentsResultUpdate>,
    request_id: &str,
    thread_id: &str,
    timeout: Duration,
) -> Result<Vec<AttachmentWire>, String> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        match tokio::time::timeout_at(deadline, rx.recv()).await {
            Ok(Ok(update)) if update.request_id == request_id => {
                return Ok(update
                    .attachments
                    .into_iter()
                    .map(|a| {
                        let mut wire = AttachmentWire::from(a);
                        wire.thread_id = Some(thread_id.to_owned());
                        wire
                    })
                    .collect());
            }
            Ok(Ok(_)) => continue,
            Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(broadcast::error::RecvError::Closed)) => {
                return Err("attachments answer channel closed".to_owned());
            }
            Err(_elapsed) => {
                return Err(format!(
                    "timed out after {} ms waiting for the attachments answer",
                    timeout.as_millis()
                ));
            }
        }
    }
}

/// Event payload of one model catalog: `models` in listing order, `default`
/// for a fresh thread (`null`/absent when no chat provider is configured).
pub(crate) fn models_payload(catalog: &ModelsCatalog) -> Value {
    no_nulls(json!({
        "models": catalog.models,
        "default": catalog.default,
    }))
}

/// The canned `--mock` catalog: two entries with distinct providers, the first
/// one active, plus the account default the real backend would report.
pub(crate) fn mock_models_catalog() -> ModelsCatalog {
    ModelsCatalog {
        models: vec![
            ModelWire {
                name: "mock-chat".to_owned(),
                provider: "mock".to_owned(),
                display_name: "Mock Chat".to_owned(),
                active: true,
                image_generation: false,
            },
            ModelWire {
                name: "mock-vision".to_owned(),
                provider: "mock".to_owned(),
                display_name: "Mock Vision".to_owned(),
                active: false,
                image_generation: true,
            },
        ],
        default: Some(DefaultModelWire {
            provider: "mock".to_owned(),
            model: "mock-chat".to_owned(),
        }),
    }
}

/// Wait for the outcome of one `models` request, bounded by `timeout`. The
/// answer is the correlated outcome receiver the pipeline's `request_models`
/// handed back, so the backend's own `error` frame for this request (a
/// listing outage, say) resolves the wait immediately with the real error.
/// A receiver dropped unresolved (session torn down mid-wait) is reported as
/// a closed channel, and the deadline still wins over a backend that never
/// answers at all.
pub(crate) async fn await_models_answer(
    rx: oneshot::Receiver<chibi_client::request_pipeline::ModelsOutcome>,
    timeout: Duration,
) -> Result<ModelsCatalog, String> {
    let deadline = tokio::time::Instant::now() + timeout;
    match tokio::time::timeout_at(deadline, rx).await {
        Ok(Ok(Ok(update))) => Ok(ModelsCatalog::from(update)),
        Ok(Ok(Err(e))) => Err(e.to_string()),
        Ok(Err(_recv)) => Err("models answer channel closed".to_owned()),
        Err(_elapsed) => Err(format!(
            "timed out after {} ms waiting for the models answer",
            timeout.as_millis()
        )),
    }
}
