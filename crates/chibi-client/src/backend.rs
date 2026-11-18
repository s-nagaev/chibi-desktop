//! Backend abstraction. The UI never talks to a process/network — it only
//! feeds prompts to a `Backend` and consumes `BackendEvent`s from a channel.
//! Swapping mocks for the real JSONL client later means providing another
//! implementation; UI code stays untouched.
//!
//! Reshaped for the desktop (design-doc section 2.2) from chibi-tui's
//! `backend.rs`: `request_id` is the wire UUID `String` (not the TUI-era
//! `u64` numeric stand-in), and the TUI's per-thread FIFO glue variant
//! `QueueDrain` is gone (desktop queueing lives in the frontend store).

use tokio::sync::mpsc;

use chibi_protocol::{AgentEventKind, Usage};

/// Events pushed from the backend towards the UI, mirroring the coarse
/// lifecycle of protocol v1 (`status queued/running`, then `result`/`error`).
///
/// Request-scoped variants carry `thread_id` so the app can route them to the
/// right chat even while several chats run concurrently (per-thread async).
/// The mock backend fills it with a placeholder — its events only ever target
/// the active chat.
#[derive(Clone, Debug)]
#[allow(dead_code)]
pub enum BackendEvent {
    /// Request accepted, will start soon.
    Queued {
        request_id: String,
        thread_id: String,
    },
    /// Backend is processing the request.
    Running {
        request_id: String,
        thread_id: String,
    },
    /// Mid-turn subagent progress for a request (real backend only, emitted
    /// for clients that declared `capabilities.subagents`). NON-terminal:
    /// the app folds it into the live subagent counter and must never
    /// resolve the request lifecycle from it. `request_id` follows the same
    /// UUID correlation convention as every other variant.
    AgentProgress {
        request_id: String,
        thread_id: String,
        event: AgentEventKind,
        active: u64,
        total: u64,
    },
    /// Final markdown answer.
    ///
    /// `model` is the display label of the model that produced the answer —
    /// already resolved by the source (prefer
    /// `model`, fall back to `provider`); `None` renders the plain role
    /// header (fieldless frame, old backend, mock fallback variant).
    Result {
        request_id: String,
        markdown: String,
        thread_id: String,
        model: Option<String>,
        /// Latest-turn token accounting; retained in app state.
        usage: Option<Usage>,
        /// Latest-turn LLM reasoning; retained in app state.
        thoughts: Option<String>,
    },
    /// Request failed.
    Error {
        request_id: String,
        message: String,
        thread_id: Option<String>,
    },
    /// Out-of-band continuation answer from a `message` frame (opt-in via
    /// `capabilities.background_messages`): the backend produced an answer
    /// AFTER a background tool result arrived, when the parent request's
    /// lifecycle is already over. Carries the WIRE thread id (i64 hash) —
    /// the consumer maps it to the owning chat; no request id exists.
    /// NON-terminal by construction: it must never resolve any request
    /// lifecycle, spinner or queue state.
    BackgroundMessage {
        wire_thread_id: i64,
        markdown: String,
        model: Option<String>,
        thoughts: Option<String>,
    },
    /// Effective working directory of the agent state for a thread (opt-in
    /// via `capabilities.cwd_updates`): a `cwd_update` frame forwarded by
    /// the pump. Carries the WIRE thread id (i64 hash) — the consumer maps
    /// it to the owning chat. NON-terminal by construction: it must never
    /// resolve any request lifecycle, spinner or queue state.
    CwdUpdate { wire_thread_id: i64, cwd: String },
    /// Live text chunk for a running request (real backend only, emitted
    /// for clients that declared `capabilities.streaming`). NON-terminal:
    /// the app appends it to the request's in-flight placeholder; the
    /// final [`BackendEvent::Result`] carries the authoritative full text
    /// and overwrites whatever the deltas accumulated. `request_id`
    /// follows the same UUID correlation convention as every other
    /// request-scoped variant. Deltas are in-memory only: they must never
    /// trigger persistence and a delta
    /// racing a resolved request is dropped.
    Delta {
        request_id: String,
        thread_id: String,
        text: String,
    },
    /// The event source itself reported the transport link down (no
    /// particular request to blame). Flips the connection indicator; never
    /// opens the popup by itself.
    Disconnected,
}

/// Source of assistant answers. Implementations MUST NOT spawn processes,
/// open sockets or touch the filesystem in mock mode — mocks are static
/// data.
pub trait Backend: Send + 'static {
    /// Submit a user prompt; progress events are delivered on `tx`,
    /// correlated by `request_id`, terminated by `Result` or `Error`.
    fn submit(&mut self, prompt: String, tx: mpsc::Sender<BackendEvent>);
}

/// Static canned replies for the mock backend. Copied verbatim from
/// chibi-tui's `src/mock.rs` (`MOCK_REPLIES`, the only part of that TUI
/// demo-data module that the desktop keeps; design-doc section 2.2).
const MOCK_REPLIES: &[&str] = &[
    "## Quick answer\n\nHere is the short version:\n\n- `chibi stdio --tui` speaks **JSONL v1**\n- every line is one JSON object\n- handshake comes first: `initialize` → `ready`\n\n```rust\nlet msg: Message = serde_json::from_str(&line)?;\n```\n\nWant me to go deeper on cancel semantics?",
    "### Plan\n\n1. Extract the transport layer (`mpsc` based)\n2. Keep the UI as a pure renderer\n3. Swap mocks for the real JSONL client later\n\n> The protocol only exposes coarse `status` events, so the spinner is driven by `queued`/`running`.\n\n```python\ndef parse(line: str) -> dict:\n    return json.loads(line)\n```\n\nThat keeps the swap-in painless.",
    "Found it — the issue was a **missing handshake**. Until `initialize` completes with `ready`, every request fails with `not_initialized`.\n\n- Fix: await `ready` before sending anything\n- Also correlate replies by `request_id`\n\n```rust\nmatch event {\n    Event::Status(s) => ui.set_status(s),\n    Event::Result(r) => ui.push_answer(r),\n    _ => {}\n}\n```\n\nShould be stable now.",
    "## Notes on threading\n\nTokio tasks are cheap, but the render loop should stay on the main task:\n\n- `tokio::select!` between key events and backend messages\n- render **on change**, not on a fixed tick\n- keep `crossterm` polling non-blocking via `event::poll`\n\n```python\nimport asyncio\n\nasync def main():\n    await tui.run()\n```\n\nHappy to sketch the full select loop if useful.",
];

/// Mock backend: static canned replies with simulated latency and the same
/// event shape a real JSONL client would emit. Request ids are client-minted
/// UUIDs, matching the wire protocol's string ids (design-doc section 2.2).
pub struct MockBackend {
    reply_counter: usize,
}

impl Default for MockBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl MockBackend {
    pub fn new() -> Self {
        Self { reply_counter: 0 }
    }

    /// [`Backend::submit`] with a caller-chosen request id: the desktop
    /// shell bridge mints the id itself so its request table is filled
    /// before the first event arrives (annotation parity with the live
    /// path). The trait method keeps its self-minted UUID.
    pub fn submit_as(
        &mut self,
        request_id: String,
        _prompt: String,
        tx: mpsc::Sender<BackendEvent>,
    ) {
        self.reply_counter = (self.reply_counter + 1) % MOCK_REPLIES.len();
        let markdown = MOCK_REPLIES[self.reply_counter].to_string();

        // mock results alternate between a labelled
        // reply (even index) and a fieldless one (odd index) so both the
        // `● Chibi (model)` and the plain fallback rendering are exercised
        // end-to-end in mock mode.
        let model = if self.reply_counter.is_multiple_of(2) {
            Some("chibi-mock".to_owned())
        } else {
            None
        };

        tokio::spawn(async move {
            let _ = tx
                .send(BackendEvent::Queued {
                    request_id: request_id.clone(),
                    thread_id: String::new(),
                })
                .await;
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            let _ = tx
                .send(BackendEvent::Running {
                    request_id: request_id.clone(),
                    thread_id: String::new(),
                })
                .await;
            // ≈1.5–2.5s total perceived latency before the answer lands.
            tokio::time::sleep(std::time::Duration::from_millis(1200 + jitter_ms())).await;
            let _ = tx
                .send(BackendEvent::Result {
                    request_id,
                    markdown,
                    thread_id: String::new(),
                    model,
                    usage: None,
                    thoughts: None,
                })
                .await;
        });
    }
}

impl Backend for MockBackend {
    fn submit(&mut self, prompt: String, tx: mpsc::Sender<BackendEvent>) {
        self.submit_as(uuid::Uuid::new_v4().to_string(), prompt, tx);
    }
}

/// Cheap latency jitter in `[0, 900)` ms (no external crates).
fn jitter_ms() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::from(d.subsec_nanos()) % 900)
        .unwrap_or(300)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The mock mints wire-shaped UUID request ids (design-doc section 2.2:
    /// string ids, not the TUI's u64 stand-ins).
    #[tokio::test]
    async fn mock_emits_lifecycle_with_uuid_request_ids() {
        let mut backend = MockBackend::new();
        let (tx, mut rx) = mpsc::channel(8);
        backend.submit("demo prompt".to_owned(), tx);
        let queued = rx.recv().await.expect("queued event");
        let request_id = match queued {
            BackendEvent::Queued { request_id, .. } => request_id,
            other => panic!("expected Queued, got {other:?}"),
        };
        assert!(
            uuid::Uuid::parse_str(&request_id).is_ok(),
            "request id must be a UUID string, got {request_id}"
        );
        let running = rx.recv().await.expect("running event");
        assert!(matches!(
            running,
            BackendEvent::Running { request_id: ref id, .. } if *id == request_id
        ));
        let result = rx.recv().await.expect("result event");
        assert!(matches!(
            result,
            BackendEvent::Result { request_id: ref id, .. } if *id == request_id
        ));
    }
}
