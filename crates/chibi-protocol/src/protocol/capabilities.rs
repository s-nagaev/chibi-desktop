use serde::{Deserialize, Serialize};

/// Client identification sent with `initialize`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientInfo {
    pub name: String,
    pub version: String,
}

/// Server identification returned in `ready`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerInfo {
    pub name: String,
    pub version: String,
}

/// Backend capabilities advertised in `ready`.
///
/// `commands` is the slash-command set; `models` is the feature flag for the
/// structured `models`/`models_result` pair (a backend that does not advertise
/// it answers `unknown_message` to a `models` request). The flag parses
/// leniently (`default`): a `ready` frame from a backend that predates the
/// discovery pair simply yields `false`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Capabilities {
    pub commands: Vec<String>,
    /// Advertises support for `models` requests answered by `models_result`.
    #[serde(default)]
    pub models: bool,
    /// Advertises support for `attachment` frames and `get_attachments`
    /// requests (the media feature pair). `default` keeps a `ready` frame
    /// from a backend that predates the flag parsing as `false`, so a media
    /// client gates instead of sending frames a backend would reject. An
    /// unadvertised flag stays off the wire (`skip_serializing_if`), keeping
    /// the frozen fixture bytes byte-identical.
    #[serde(default, skip_serializing_if = "is_false")]
    pub media: bool,
}

/// Feature flags the client advertises during the handshake. The backend
/// gates each capability on an explicit `true`; absent fields mean "off".
///
/// Every flag parses leniently (`default`) and re-serializes only when
/// enabled (`skip_serializing_if`): canonical handshake frames carry just
/// the flags the editor opted into, and the frozen-bytes round-trip keeps
/// exactly that shape. The TUI always sends the full set as `true`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientCapabilities {
    #[serde(default, skip_serializing_if = "is_false")]
    pub thoughts: bool,
    /// Opts in to mid-turn `agent_event` frames (subagent progress).
    #[serde(default, skip_serializing_if = "is_false")]
    pub subagents: bool,
    /// Opts in to out-of-band `message` frames: continuation answers the
    /// backend produces after a background tool result arrives (the parent
    /// request's lifecycle is already over, so there is no request id).
    #[serde(default, skip_serializing_if = "is_false")]
    pub background_messages: bool,
    /// Opts in to `cwd_update` frames: the backend reports the effective
    /// working directory of the agent state per thread (including runtime
    /// changes made by the `set_working_dir` tool). Old backends ignore the
    /// unknown flag, so the field is safe to always send.
    #[serde(default, skip_serializing_if = "is_false")]
    pub cwd_updates: bool,
    /// Opts in to `delta` frames: the backend streams partial LLM text while
    /// a request is still running (the terminal `result` frame stays
    /// authoritative and overwrites the accumulated deltas). `default` keeps
    /// initialize frames that never carried the flag parsing; old backends
    /// ignore the unknown flag, so the field is safe to always send.
    #[serde(default, skip_serializing_if = "is_false")]
    pub streaming: bool,
    /// Opts in to `thread_renamed` frames: the backend reports an
    /// agent-initiated thread title change (the `rename_thread` tool). Like
    /// `cwd_update` it is non-terminal and thread-scoped. Old backends
    /// ignore the unknown flag, so the field is safe to always send.
    #[serde(default, skip_serializing_if = "is_false")]
    pub thread_renames: bool,
    /// Opts in to `tool_event` frames: the backend reports each foreground
    /// tool call's start/end around the request's turn (`start` carries the
    /// tool name and its arguments, `end` an ok flag and a result preview).
    /// The opt-in is independent of `subagents` (the owning request is
    /// resolved from the transport's own active-request bookkeeping), so a
    /// client that declares `tool_events` without `subagents` still receives
    /// its frames. Old backends ignore the unknown flag, so the field is
    /// safe to always send.
    #[serde(default, skip_serializing_if = "is_false")]
    pub tool_events: bool,
    /// Opts in to the media pair: out-of-band `attachment` frames (live push
    /// for interactive turns, `request_id: null` for scheduled/background
    /// turns) and the `get_attachments`/`attachments_result` history
    /// command. Old backends ignore the unknown flag, so the field is safe
    /// to always send.
    #[serde(default, skip_serializing_if = "is_false")]
    pub media: bool,
    /// Opts in to `show_file` frames: the backend reports that the `show_file`
    /// tool asked the client to display an existing file. The flag is also
    /// what makes the backend offer that tool at all. Old backends ignore the
    /// unknown flag, so the field is safe to always send.
    #[serde(default, skip_serializing_if = "is_false")]
    pub file_viewer: bool,
}

/// `skip_serializing_if` predicate: a capability flag that stays "off" is
/// omitted from the wire frame instead of being spelled out as `false`.
fn is_false(flag: &bool) -> bool {
    !*flag
}
