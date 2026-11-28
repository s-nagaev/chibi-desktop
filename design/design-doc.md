# chibi-desktop Design Document

Status: draft for owner approval. Date: 2026-11-15.
Sources: the approved research synthesis and exploration reports in
`/Users/sergio/Develop/personal/chibi/desktop-app-research/`, the approved UI mockup
(`design/ui-mockup/`), the settings inventory (`design/backend-settings-inventory.md`)
and the CSE status memo (`design/google-cse-status.md`). Claims below come from those
artifacts; specific crate/file claims were verified read-only against chibi-tui.

---

## 1. Overview and goals

chibi-desktop is a Claude Code-like desktop chat client for the chibi backend, written
in Rust around a Tauri 2 shell. It talks to the backend over the existing "Chibi IDE
JSONL protocol v1" (JSONL over the child's stdin/stdout), reusing the transport
already proven in chibi-tui.

Fixed owner decisions (not re-litigated here):

- Tauri 2 shell, Rust core, webview UI. Native targets: macOS, Windows, Linux.
- Extract `chibi-protocol` and `chibi-client` crates from chibi-tui (lowest-risk
  path recommended by the research synthesis, §4.1 of
  `stdio-research-synthesis_report.md`).
- Visual style close to Claude Code: markdown/code-centric chat, warm dark default,
  own theme system (six themes, per the approved mockup).
- Backend embedding model: parent-spawns-child stdio, exactly as chibi-tui does.
  No sockets, no remote transport, no auth work in v1.
- A web version sharing the same UI is planned later (section 11); the UI must be
  transport-agnostic from day one.
- No Telegram surface in the desktop app (deliberate; Telegram remains a supported
  backend deployment mode, its keys simply are not edited here).

Goals, in priority order:

1. A desktop chat client that streams, renders markdown, shows subagent progress and
   is driven entirely by backend events, with the backend never touched directly by
   UI code.
2. Transport parity with chibi-tui: same protocol, same fixtures, same fake-backend
   test seams, so both clients stay conformant against one backend.
3. A settings editor over the real dotenv file `~/chibi-bot/settings`, with the
   lossless engine proven in chibi-tui.
4. An install/onboarding ladder so a machine with no backend gets one (pipx first).

Non-goals for v1: web version, remote/socket transport, auth handshake, protocol
version bump, master-agent activity frames (deferred, section 8), backend repo
cleanups (listed in section 10 but executed in the chibi repo).

---

## 2. Workspace and crate layout

One Cargo workspace at `/Users/sergio/Develop/personal/chibi-desktop`:

```
chibi-desktop/
├── Cargo.toml                 # [workspace] members: crates/*, src-tauri
├── crates/
│   ├── chibi-protocol/         # wire types only (serde), no tokio
│   │   ├── src/lib.rs          # ← chibi-tui src/protocol.rs, pure move
│   │   └── tests/              # ← protocol fixtures (union set) + fixture tests
│   └── chibi-client/           # transport, lifecycle, settings engine
│       └── src/
│           ├── lib.rs
│           ├── backend_client.rs      # ← chibi-tui src/backend_client.rs
│           ├── request_pipeline.rs    # ← chibi-tui src/request_pipeline.rs
│           ├── backend_store.rs       # ← chibi-tui src/backend_store.rs (adapted root)
│           ├── backend_settings.rs    # ← chibi-tui src/backend_settings.rs (engine verbatim)
│           ├── backend_install.rs     # ← chibi-tui src/backend_install.rs (TargetOs seam)
│           ├── diag.rs                # ← chibi-tui src/diag.rs
│           ├── backend.rs             # ← BackendEvent reshaped + MockBackend (adapted)
│           ├── live.rs                # ← chibi-tui src/live.rs (adapted: RequestSpec move)
│           └── model.rs / history.rs # NOT moved (see 2.4)
├── src-tauri/                 # Tauri 2 shell
│   ├── src/main.rs             # app bootstrap, tray/window state
│   ├── src/bridge.rs           # LiveBackend/MockBackend ↔ Tauri events (section 3)
│   ├── src/commands.rs         # #[tauri::command] surface (section 3.3)
│   ├── src/app_settings.rs     # desktop app-level settings store (section 6.1)
│   ├── src/settings_registry.rs# desktop 100-key registry (section 6.2)
│   └── tauri.conf.json
├── app/                        # frontend (Svelte 5 + Vite, section 4)
│   ├── index.html              # head script applies data-theme pre-paint
│   ├── src/                    # Svelte components + transport interface
│   ├── themes.css              # ← lifted from the mockup verbatim
│   └── styles.css              # ← lifted from the mockup verbatim
├── tests/                      # shared integration assets (fake_backend.py, e2e later)
└── design/                     # this phase's artifacts
```

### 2.1 chibi-protocol (verbatim)

| From chibi-tui | Action | Justification |
|---|---|---|
| `src/protocol.rs` (966 L) | Pure move, becomes `chibi-protocol/src/lib.rs` | serde/serde_json only, no UI deps, no tokio. Own unit tests move with it (round-trip, newline-escaping, partial-capability round-trip). |
| `tests/fixtures/ide_protocol/` + `tests/protocol_fixtures.rs` | Move, using the 14-file union from the chibi repo | chibi carries 14 fixtures, chibi-tui 12 (missing `valid_thread_renamed_*`). The union covers the full protocol; with the `thread_renames` capability now declared (section 8.4), the `thread_renamed` fixture tests run unconditionally. |

The crate exposes `ClientMessage`, `ServerMessage`, `ProtocolVersion` (single-variant
type that accepts only literal `1`), `ErrorCode`, `Usage`, `Selection`,
`ClientCapabilities`, `Capabilities`. The only v1 type change beyond the pure
move is the rename completion (section 8.4): the `ThreadRenamed` variant plus
the `thread_renames` capability flag the desktop declares.

Dependencies: `serde`, `serde_json` only.

### 2.2 chibi-client

| From chibi-tui | Action | Justification |
|---|---|---|
| `src/request_pipeline.rs` (1314 L) | Pure move | Actor model, pending map, targeted cancel, broadcast fan-out, broken-pipe latch, reconnect. Channel-based public API (`mpsc`/`broadcast`/`oneshot`) maps onto Tauri without changes. One adaptation (v1): forward global `error` frames (`request_id: null`) on a broadcast instead of dropping them (research gap #12, section 9). |
| `src/backend_client.rs` (968 L) | Move with one seam | Spawn/handshake/`BackendError`/stderr capture are framework-neutral. Replace the hard `diag` dependency with an injected sink trait so the crate stays log-agnostic. Client identity: `CLIENT_NAME = "chibi-desktop"`, version from `CARGO_PKG_VERSION`. Capability set: all six flags `true` (`thoughts`, `subagents`,
`background_messages`, `cwd_updates`, `streaming`, `thread_renames`), section 8.4. |
| `src/backend_store.rs` (133 L) | Move, adapted root | Same file format (`backend.json`, key `backend_path`, atomic temp+rename). Desktop reads its own root `<data>/chibi-desktop/backend.json`; on first run, if absent, it also probes the TUI's `<data>/chibi-tui/backend.json` so an existing TUI install is detected without reinstalling. Writes always go to the desktop root. |
| `src/backend_settings.rs` (1814 L) | Pure move of the engine | The lossless dotenv engine (line-preserving parse/render, key registry mechanics, redacted Debug, atomic save with `settings.tmp` → `settings.bak`, chmod 0600, mtime+length external-change guard) is explicitly free of UI/IO-side deps. The TUI's 79-key `REGISTRY` moves with it unchanged (chibi-tui still consumes it); the desktop's 100-key registry is defined separately in `src-tauri/settings_registry.rs` (section 6.2). |
| `src/backend_install.rs` (1270 L) | Move with a tiny seam | Only foreign type is `setup_screen::TargetOs`; define `TargetOs` inside `chibi-client` and delete the TUI-side copy later. Ladder (Pipx → Venv → PipUser → BreakSystemPackages), PyPI package `chibi-bot`, Python probe by execution for `>=3.11,<4`, 10 s probe timeout, piped installer children: all reused as-is. |
| `src/diag.rs` (583 L) | Move | UI-agnostic ring buffer (512 lines) + optional file sink, parses the `YYYY-MM-DD HH:MM:SS \| LEVEL \| message` loguru format. The desktop ships a diagnostics viewer over it. |
| `src/live.rs` (1046 L) | Move after decoupling | The frame→event glue, `wire_thread_id`, and `pump_*` are framework-neutral. The only coupling is `crate::app::Submitted {request_id, thread_id, prompt}`; move that shape into `chibi-client` as `RequestSpec` (verified: exactly three public fields) and `live.rs` becomes portable. |
| `src/backend.rs` (186 L) | Move, reshaped | `BackendEvent` carries TUI-era concerns: `request_id: u64` numeric stand-ins (desktop uses the wire UUID string directly), model-label resolution (desktop shows the raw `model`/`provider` from the `result` frame), `QueueDrain` per-thread FIFO glue (desktop queueing lives in the frontend store). Reshape: keep the variant set semantically, change `request_id` to `String`, drop `QueueDrain`, keep `MockBackend` so UI development works with no backend installed. |

Dependencies: `tokio` (rt-multi-thread, macros, sync, time, process, io-util),
`serde`, `serde_json`, `thiserror`, `uuid`, `dirs`. Everything ratatui-flavored
(`ratatui`, `crossterm`, `pulldown-cmark`, `syntect`, `two-face`, `unicode-width`,
`futures-util`, `clap`, `arboard`) stays in chibi-tui and does not enter this tree.

### 2.3 src-tauri and frontend

`src-tauri` depends on `chibi-protocol` + `chibi-client` + `tauri` and contains only
shell concerns: window lifecycle, the event bridge (section 3), the command surface
(section 3.3), the desktop settings registry, and the app-level settings store. The
frontend is a standard Vite build output served by Tauri's webview (section 4).

### 2.4 What is deliberately not moved

- `app.rs`, `ui.rs`, `theme.rs`, `markdown.rs`, `md_cache.rs`, `keymap.rs`, `mouse.rs`,
  `input.rs`, `popup.rs`, `splash.rs`, `main.rs`, `config_screen.rs`,
  `setup_screen.rs`: TUI rendering and terminal interaction, replaced wholesale.
  The pure cores of the config/setup screens that survive as logic
  (`provider_key_configured`, `is_dev_mode`, `resolve_settings_path`,
  `backend_override`) are re-homed in `chibi-client`/`src-tauri` as plain functions.
- `history.rs` (895 L) and `model.rs` (255 L): persisted chat state. The engine is
  portable but it serializes the TUI's UI-state shape (`app::Chat`,
  `model::Message`). Decision for v1: the desktop app writes its own persistence
  under its own data dir using the same conventions (per-thread JSON snapshots,
  atomic temp+rename writes, additive format), and does not promise to read
  chibi-tui history. Whether to gain TUI-history import later is an open question
  for the owner (Appendix B); it changes nothing about the transport.

### 2.5 Relationship to chibi-tui after extraction

Extraction is by copy into chibi-desktop; chibi-tui keeps working unchanged. A later
(optional) chibi-tui change swaps its in-tree modules for the published crates so
both clients share one transport implementation. That follow-up belongs to the
chibi-tui repo and is not part of desktop v1 scope; the crate layout above is chosen
so it stays possible (module boundaries and public APIs match the TUI's).

---

## 3. Event flow

One rule, inherited from chibi-tui's AGENTS.md and kept verbatim as the desktop's
central architecture rule: **UI code never talks to processes. It consumes a
BackendEvent-shaped stream.** The frontend knows only Tauri events and Tauri
commands; the child process, its pipes, the installer and the dotenv file live
entirely behind `src-tauri/bridge.rs`.

### 3.1 The bridge

```
frontend (Svelte)                src-tauri                          chibi-client
────────────────                 ─────────                           ────────────
invoke("send_request")  ───────► commands.rs ──► LiveBackend.submit(RequestSpec)
invoke("cancel_request") ──────►                 RequestPipeline::cancel
invoke("get_cwd")       ───────►                 RequestPipeline::get_cwd
invoke("shutdown_backend") ───►                 graceful shutdown (5 s budget)
invoke("reconnect")     ───────►                 fresh LiveBackend::connect_with_bin_dir

backend://status       ◄──────── bridge.rs ◄──── broadcast (status)
backend://delta        ◄──────── bridge.rs ◄──── broadcast (delta)
backend://agent_event  ◄──────── bridge.rs ◄──── broadcast (agent_event)
backend://tool_event   ◄──────── bridge.rs ◄──── broadcast (tool_event)
backend://message      ◄──────── bridge.rs ◄──── broadcast (message)
backend://cwd_update   ◄──────── bridge.rs ◄──── broadcast (cwd_update)
backend://result       ◄──────── bridge.rs ◄──── per-request oneshot (terminal)
backend://error        ◄──────── bridge.rs ◄──── per-request oneshot (terminal)
backend://backend_error ◄─────── bridge.rs ◄──── broadcast (global error; new surface, 9.4)
backend://connection   ◄──────── bridge.rs ◄──── bridge connection state machine
backend://ready        ◄──────── bridge.rs ◄──── handshake result (cached commands)
```

`bridge.rs` owns one `LiveBackend` (or one `MockBackend` in dev/mock mode), runs the
session-scoped pumps (background messages, cwd updates) exactly as chibi-tui's
`connect_live` does, and forwards every event with `app.emit(event_name, payload)`.
The per-request glue task pattern from `live.rs` (subscribe to broadcasts before
sending, pump deltas/status/agent events, forward terminal outcome, abort pumps) is
reused as-is.

The bridge keeps a `request_id → thread UUID` table filled at submit time, and
annotates every forwarded event with the frontend thread id, because several
protocol frames (`status`, `agent_event`, `tool_event`, request-scoped `error`)
carry only `request_id` while the UI keys state by thread.

Deltas arrive already coalesced server-side (flush at ≥512 chars or 0.2 s). The
bridge forwards them unchanged; render throttling (batching per animation frame) is
a frontend concern, not a transport concern.

### 3.2 Event payload mapping (every server→client frame of protocol v1)

Payloads are JSON objects; camelCase on the Tauri side, converted once in the
bridge. `threadId` is the frontend UUID string; `requestId` is the wire UUID string.

| Protocol frame | Tauri event | Payload |
|---|---|---|
| `ready` | `backend://ready` | `{ serverVersion, protocolVersion: 1, commands: string[], models, subagents, toolEvents }`. Emitted once per connection; the advertised `commands` list gates slash-command UI (detection, not assumption). `models` is the backend's advertised `capabilities.models`; `subagents`/`toolEvents` are the bridge-side opt-ins (it always declares them in its initialize frame) and gate the subagent panel and the tool-call UI respectively. |
| `status` | `backend://status` | `{ requestId, threadId, state: "running" \| "queued" }`. `threadId` annotated by the bridge. Not terminal. |
| `delta` | `backend://delta` | `{ requestId, threadId, text }`. The frame carries `thread_id` itself; still normalized to the UUID. All deltas for a request precede its terminal frame. |
| `result` | `backend://result` | `{ requestId, threadId, content, model?, provider?, usage?: { inputTokens, outputTokens, contextWindow? }, thoughts? }`. Terminal. |
| `error` (request-scoped) | `backend://error` | `{ requestId, threadId, code, message, retryAfter?, cause? }`. Terminal. `code: "cancelled"` renders as a clean "Cancelled", exactly as chibi-tui's `render_pipeline_error` does. Unknown `code` strings must parse (research gap #8): the payload carries them opaquely. |
| `error` (global, `request_id: null`) | `backend://backend_error` | `{ code, message }`. New surface: the pipeline currently drops these by design; chibi-client v1 forwards them on a broadcast (adaptation, section 9.4) so backend-level warnings reach the UI. |
| `message` | `backend://message` | `{ threadId, content, model?, provider?, thoughts? }`. Out-of-band background tool answers and scheduler delivery. Never resolves a request. |
| `agent_event` | `backend://agent_event` | `{ requestId, threadId, event: "started" \| "finished", active, total, name?, id? }`. Feeds the subagent panel (section 8.1). `id` is the backend's unique per-instance subagent id (absent from an older backend), the grouping key that keeps two same-named concurrent subagents distinguishable. |
| `tool_event` | `backend://tool_event` | `{ requestId, threadId, phase: "start" \| "end", name, args?, ok?, resultPreview? }`. Foreground tool-call lifecycle, gated on the `toolEvents` opt-in (section 8.2). `start` carries `name` + `args`, `end` carries `name` + `ok` + optional `resultPreview`. The backend caps `args`/`resultPreview` at 2000 characters (`args` becomes `{"_truncated": true}` when oversized); the bridge forwards them verbatim and strips absent optionals. Non-terminal. |
| `cwd_update` | `backend://cwd_update` | `{ threadId, cwd }`. Emitted on a thread's first request and on `get_cwd`. |
| `thread_renamed` | `backend://thread_renamed` | `{ threadId, name }`. Delivered: the desktop declares `thread_renames`, the pipeline routes the `ThreadRenamed` variant on a broadcast, and the bridge resolves the wire thread id to the local thread uuid at emission (unknown ids drop with a diagnostics event, never forwarded). Section 8.4. |
| `master_activity` (proposed, deferred) | `backend://master_activity` | Not in protocol v1. Section 8.2 defines the deferred proposal; the UI slot exists. |

Post-handshake duplicate `ready` frames remain a no-op (dropped by the pipeline, as
in chibi-tui).

### 3.3 UI commands (client→server frames)

| Tauri command | Protocol frame | Notes |
|---|---|---|
| `send_request({ prompt, threadId, workspaceRoot, editorContext? })` | `request` | Returns `{ requestId }`. `workspace_root` travels in every request frame, never on the command line. Editor context (`active_file`, `language_id`, `cursor_position`, `selection`) is optional and validated client-side before submit (server-side validation is weak, research gap #13). Desktop v1 sends `null`s, same as the TUI today. |
| `cancel_request({ requestId })` | `cancel` | Per-request. Unknown ids fail fast client-side with `UnknownRequest`, no wire round trip. |
| `get_cwd({ threadId })` | `get_cwd` | Honored because the desktop declares `cwd_updates`. The answer arrives as a `backend://cwd_update` event, not as the command's return value. |
| `shutdown_backend()` | `shutdown` | No ack frame exists; completion is EOF within the 5 s budget (section 5). |
| `reconnect()` | (transport-level) | Fresh `LiveBackend` connect, mirrors the TUI's `R`-reconnect path, with the bin-dir PATH prepend preserved (section 5.2). |

`initialize` is sent by the bridge at connect time; the frontend never sees the
handshake beyond the resulting `backend://ready` / `backend://connection` events.

Slash commands are ordinary prompts: the user's `/model` text is sent as the
`request` prompt and the reply parsed, with the advertised `commands` list gating
which commands the popup offers (the same detection-based gating chibi-tui uses).

### 3.4 Connection state machine

`backend://connection` carries `{ state: "connecting" | "connected" |
"disconnected" | "reconnecting", detail? }` and drives the sidebar status dot, the
topbar pill and the error banner. `disconnected` is emitted from the pipeline's
broken-pipe path (the `BackendEvent::Disconnected` variant exists in chibi-tui but
is never emitted there; the desktop bridge starts emitting it, research gap #12).

### 3.5 MockBackend testability

Because all UI input is the event stream, `MockBackend` (moved with `backend.rs`)
plugs into the same bridge behind a `--mock` dev flag, exactly as chibi-tui does.
Every screen is developable and testable with no backend installed: the mock
emits queued/running/deltas/result/agent events on demand.

---

## 4. Frontend stack decision

**Decision: Svelte 5 (runes) + TypeScript + Vite**, with the mockup's `themes.css`
and `styles.css` lifted in verbatim as global styles. React is rejected; vanilla TS
is rejected as the primary stack for the shipping app. Reasoning below.

What the frontend must do (from the approved mockup):

- Chat screen: thread sidebar (grouping, active state, collapse), streaming markdown
  with a live caret, fenced code blocks with syntax highlighting and copy buttons,
  tool-call blocks, message metadata, composer with auto-grow, slash-command popup
  with filtering, context meter, model selector.
- Subagent panel with live state rows and counters.
- Settings screen: a two-pane editor over 102 rows (100 dotenv keys + 2 app-level
  dropdown controls), per-key typed editors (secret/bool/enum/int/float/path/csv/
  multiline), live validation with save-blocking, per-section set/default counts,
  live filter, configured-first grouping recomputed on save, unsaved-changes bar,
  disk-conflict banner, restart-prompt modal.
- Onboarding wizard with install progress and a sequential verification checklist.
- Six themes applied pre-paint, persisted.

### 4.1 Trade-offs

**Vanilla TS.** The mockup proves the screens work with zero dependencies, and the
mockup's inline JS would be the seed. But the settings editor is where that stops
scaling: 102 rows with per-key typed editors, live draft state, validation gating
and derived counts mean either a hand-written DOM-sync layer per screen or a
sprawl of ad-hoc update functions. Streaming chat is the second cost: appending
deltas into a markdown-rendered message tree with manual reconciliation is exactly
the bookkeeping a reactive layer removes. Bundle and toolchain simplicity remain
vanilla's genuine advantages, which is why the global CSS and token vocabulary stay
framework-free.

**Svelte 5.** Compiled output with no virtual DOM: a delta event appends text and
only the affected nodes update, which fits a stream-heavy chat view. Components map
one-to-one onto mockup structures (MessageBubble, CodeBlock, SubagentRow, KeyEditor
with a `Kind` discriminator, SectionCard, ThemePicker), and the settings editor
benefits most: each row is one component instance over a typed key definition, with
reactive validation and draft tracking instead of imperative bookkeeping. A store
per thread plus a global connection store gives the transport a single write point.
Runes-mode Svelte 5 is a small, stable mental model. Cost: a Vite toolchain and a
one-time mechanical port of the mockup markup into components (the mockup's inline
interaction JS is discarded; its behavior is the spec). Official Tauri 2 templates
ship with Vite, so the integration path is standard.

**React.** Solves the same problems but with a larger runtime, and a virtual DOM
re-rendering a long streamed conversation on every delta chunk is the wrong
default for this view without extra memoization discipline. No React-specific need
exists in the requirements. Rejected.

### 4.2 Web-version transport-agnosticism

The frontend never calls Tauri APIs directly. All communication goes through one
interface:

```ts
interface ChibiTransport {
  on(event: BackendEventName, handler: (payload: any) => void): () => void;
  invoke(cmd: BackendCommand, args: object): Promise<any>;
}
```

with two implementations: `TauriTransport` (wrapping `@tauri-apps/api` event/listen)
and, later, `HttpTransport` (WebSocket sidecar, section 11). Components receive the
interface (or stores fed by it) and stay identical across deployments. The mockup's
localStorage keys (`chibi-theme`, `chibi-settings`) are replaced in the real app by
the transport's settings commands (section 6.1), so the web version needs no
localStorage coupling either.

Markdown and syntax highlighting run fully offline: bundled markdown renderer and a
bundled highlighter (no CDN, per the mockup's foundation note), with highlight
colors driven by the `--syn-*` tokens (section 7).

---

## 5. Backend lifecycle

### 5.1 Spawn

Parent-spawns-child, exactly the proven model: `tokio::process::Command` with all
three streams piped and `kill_on_drop(true)`, so no orphan backend can survive a
dropped client. argv is `<resolved> stdio --tui` (no `--workspace` flag; the
workspace root travels inside every request frame). A small backend PR adding a
`--desktop` client flag is a nice-to-have for clean `application_settings.client`
telemetry; v1 uses `--tui` unmodified, since the flag is informational. stderr is
never protocol: a dedicated task drains it into `diag.rs` (loguru format,
machine-parseable).

Handshake: `initialize` with `protocol_version: 1`, `client: {name:
"chibi-desktop", version}` and the five supported capabilities all `true`. Version
mismatch maps to the existing `unsupported_protocol_version` error path and a UI
explanation; premature stdout EOF uses the 500 ms reap-grace distinction
(`UnexpectedExit` vs clean `Handshake`) inherited from `backend_client.rs`.

### 5.2 Binary resolution

Copy the tested order: `CHIBI_BACKEND_BIN` env var (empty counts as unset) →
persisted path from `backend_store` (`backend.json`, desktop root with first-run
fallback probe of the TUI's store, section 2.2) → plain `chibi` from `PATH`. When a
persisted binary exists, its parent directory is prepended to the child's `PATH` so
pipx/venv installs resolve their helpers. One deliberate fix over the TUI: the PATH
prepend is applied on **reconnect** too (the TUI's app-level reconnect path drops
it, a known observation in the synthesis), by always reconnecting through
`connect_with_bin_dir`.

### 5.3 Shutdown

`shutdown` frame (or `/quit` prompt) → wait 5 s (`SHUTDOWN_BUDGET`) for EOF →
SIGKILL → report `UnexpectedExit{-9}` if it had to kill. `kill_on_drop(true)` is
the last-resort backstop when the app itself exits; the Tauri window-close and
app-quit hooks route through the same graceful path. No shutdown ack exists in
protocol v1; that stays a v2 candidate (`goodbye` frame) and is not needed for
correctness.

### 5.4 Onboarding and install ladder

First run without a resolvable backend opens the onboarding wizard
(`onboarding.html` screen as spec): pipx install ladder from `backend_install.rs`
(Pipx → Venv → PipUser → BreakSystemPackages), installing the PyPI package
**`chibi-bot`** (not `chibi`, which is an unrelated PyPI package), Python probed by
execution for `>=3.11,<4`, every probe time-limited at 10 s, installer children
piped so their output cannot corrupt anything. Progress surfaces to the UI as
bridge-emitted events; the verified path is persisted via `backend_store`. Step 2
of the wizard verifies spawn + handshake + command advertisement against the real
child (each check is one `BackendEvent`-driven step). `CHIBI_BACKEND_BIN` short-
circuits the wizard for dev setups, and `CHIBI_ENV=dev` suppresses the forced
first-run provider-key screen behavior inherited from the TUI conventions.

### 5.5 Settings file and restart

The backend's configuration is the dotenv file `~/chibi-bot/settings`, generated
when missing (vendored template, with the desktop-forced defaults of section 6.3)
and edited by the lossless engine (section 6). After a save, the UI offers a
"Backend restart required?" prompt with Restart now / Later, mirroring the TUI's
`config_restart_when_idle` semantics: a restart never yanks a running turn unless
the user explicitly chooses "now". Restart routes through graceful shutdown (5.3)
plus a fresh `connect_with_bin_dir` (5.2). Disk-conflict detection is the engine's
mtime+length guard: an external edit during an editing session raises the
"settings changed on disk" banner with Reload-from-disk / Keep-my-changes, exactly
the modal proven in the TUI and mocked up in the settings screen.

---

## 6. Settings architecture

Two stores with a hard boundary: the backend dotenv file, and the desktop app's own
configuration. Nothing from one leaks into the other.

### 6.1 App-level settings (Tauri store, never the dotenv file)

Theme (one of six ids), font size (12–18 px), font family, backend binary override
path (the `CHIBI_BACKEND_BIN` analog), window preferences. Stored via a small JSON
file in the app data dir managed by `src-tauri/app_settings.rs` (a
`tauri-plugin-store` equivalent or a plain atomic-write store; either is fine, it is
a handful of keys). The frontend reads and writes these through
`invoke("get_app_settings")` / `invoke("set_app_settings")`, replacing the
mockup's localStorage keys.

### 6.2 Backend dotenv settings (the 102-row editor)

Engine: `backend_settings.rs` from chibi-tui, moved verbatim: lossless
line-preserving parse/render, commented-out keys stay commented until edited,
atomic save (`settings.tmp` → rename, `settings.bak` backup, chmod 0600), redacted
secrets, mtime+length guard, unknown keys tolerated and preserved verbatim.

Registry: the desktop's own `settings_registry.rs`, the 100-key / 10-section set
that is the approved mockup ground truth (Providers 33, Model Routing 14, Behavior
11, Capabilities 10, Memory & Context 11, Storage 5, Search & Web 1, Image
Generation 8, Scheduler 6, Advanced 3), supersets of the TUI's 79-key registry
per the settings-inventory gap list. Two rows inside those sections are app-level
controls that map onto dotenv keys rather than being keys: **Storage mode**
(`local` | `redis`; redis reveals `REDIS` + `REDIS_PASSWORD`) and **ChromaDB
Location** (`local` | `remote`; remote reveals `CHROMA_HOST` + `CHROMA_PORT`).
Conditional rows are hidden, not disabled, and skipped by the search filter, as in
the mockup.

Typed editors per the mockup: Secret (masked input, per-field reveal, auto re-mask
on blur), Bool (switch), Enum (styled select; failover chains expose a custom
chain option), Int/Float (live min/max validation, save-blocking), Path (mono
input + datalist), Csv (comma hint), multiline (`LLM_ROLE`). Per-key metadata
(who/model/timestamp style) is not part of this store; per-section "N keys · X set
· Y default" counts derive live from the draft state.

Excluded from the registry, deliberately: all Telegram §1/§13 keys (no Telegram
surface), DynamoDB keys (being removed), `GOOGLE_SEARCH_API_KEY`/`GOOGLE_SEARCH_CX`
(deprecated API, section 6.3), the telegram-era UI keys `HIDE_MODELS`,
`HIDE_IMAGINE`, `IMAGE_GENERATIONS_WHITELIST`, `PUBLIC_MODE`, and
`MAX_CONVERSATION_AGE_MINUTES` (hidden, pinned). Unknown keys that exist in a
user's file remain visible in a read-only "other keys" affordance and are
preserved on save (engine guarantee), so nothing is silently destroyed.

### 6.3 Defaults policy (owner-fixed)

When the desktop generates `~/chibi-bot/settings` for the first time, and as the
displayed defaults for the corresponding editor rows:

- `FILESYSTEM_ACCESS=true` (forced; a desktop IDE client without filesystem tools
  is useless; the backend's stdio runner also defaults it true at runtime).
- `ENABLE_INFINITE_CONTEXT=true` (forced at generation; diverges from the backend
  template's `false`, same as the TUI's generation path).
- All three MCP transports ON: `ENABLE_MCP_SSE=true`, `ENABLE_MCP_STDIO=true`,
  `ENABLE_MCP_REST=true`. This extends the TUI's generation-time forcing (which set
  only STDIO) with SSE and REST; the backend template's own defaults (SSE true,
  STDIO false, REST false) are overridden for the desktop. Flagged as a deliberate
  divergence in Appendix A.
- `MAX_CONVERSATION_AGE_MINUTES`: not shown in the editor. The written file pins
  it to `99999` (and the settings migration resets any stored value to `99999`,
  as the mockup does), until the backend removes the key (section 10). Rationale:
  the age-based cleanup fights a desktop app whose threads live indefinitely.
- No Google CSE keys anywhere: the Custom Search JSON API is closed to new
  customers and shuts down 2027-01-01 (design/google-cse-status.md). The Search &
  Web section keeps `JINA_API_KEY` only. A future first-class replacement (Brave
  or Serper) is a backend decision, not a desktop one.
- Storage mode dropdown offers `local` (default) / `redis` only; DynamoDB is gone.
- ChromaDB Location defaults to `local` (embedded, `CHROMA_HOST` empty).

### 6.4 Restart and conflict flows

Covered in 5.5: restart prompt after save (never yanking a running turn unless
explicit), disk-conflict banner via the engine's guard.

---

## 7. Theme architecture

Exactly the approved mockup mechanism, ported unchanged in mechanism:

- Palettes live in `themes.css`, one custom-property block per theme, selected by
  `html[data-theme="…"]`; the default (`claude`) is also declared on bare `:root`
  so a failure to apply a theme still renders correctly.
- Six themes: `claude` (default, warm dark), `light`, `tokyo-night`,
  `github-dark`, `dracula`, `monokai`. Every theme sets `color-scheme`
  (dark/light) so native controls (selects, scrollbars) flip with the palette.
- `styles.css` is theme-blind: structural tokens only (spacing, radii, fonts, type
  scale, layout); no component rule contains a color literal. Component styles in
  the Svelte app follow the same rule and consume `var(--…)` only.
- Pre-paint application: a synchronous script in `index.html`'s `<head>` reads the
  persisted theme (via the app-settings store) and sets `data-theme` before first
  paint, so there is no flash of the wrong palette. The Rust side mirrors the
  choice where native surfaces need it (window titlebar color-scheme).
- Persistence: immediate on change, via `set_app_settings` (section 6.1), and the
  quick-switcher popover in the chat sidebar and the swatch grid in settings share
  one code path.
- Syntax highlighting is themed per palette through the `--syn-*` tokens
  (`--syn-kw`, `--syn-str`, `--syn-fn`, `--syn-num`, `--syn-com`, `--syn-type`,
  `--syn-punct`, plus `--inline-code-fg`): the bundled highlighter emits semantic
  token classes and the active theme supplies the colors, so code blocks restyle
  with the chrome. The highlighter is bundled (offline, no CDN) and covers the
  languages the backend emits in fenced blocks (Rust, Python, TS/JS, CSS, JSON,
  shell at minimum).

Adding a theme later is the mockup procedure: copy a block, keep every token name
(including derived tokens like `--accent-dim/-ring/-ink/-text/-shadow`,
`--selection`, `--scrim`, `--syn-*`), add the id to the picker maps.

---

## 8. Subagent panel and master-agent activity line

### 8.1 Subagent panel (existing protocol, v1)

The panel is fed by `agent_event` frames only: `started`/`finished` per named
subagent, with `active` and `total` counters per request. Client-side state per
request: a row list keyed by name; `started` creates/marks a row running;
`finished` for a name marks it done; the zero-active `finished` is the
authoritative retire signal (the backend seals counters per request, so no stale
counters cross requests). The summary row derives counts the way the mockup shows
them:

- running = `active`;
- done = finished rows seen;
- queued = `total` minus started rows seen.

Two mockup states are not representable in protocol v1 and are dropped rather than
faked: per-subagent **error** (no error variant exists in `agent_event`) and
per-row **Retry**. A per-request terminal `backend://error` greys the whole panel
for that request. Extending `agent_event` with an error state belongs to the
same future protocol-revision batch as section 8.2.

### 8.2 Master-agent activity line and tool-call visibility (shipped contract)

The mockup's Claude Code-style "● Running tool: …" line docked above the composer
is fed by the **shipped** `tool_event` frame plus the existing status/delta
signals. The backend emits a foreground tool call's lifecycle; the activity line
renders the latest open `tool_event` (falling back to the generic
status/delta-derived "Generating…" state when no tool is running), and the
tool-call blocks in the conversation render the same frames. It is not fed fake
tool names.

Shipped contract (backend PR + this desktop PR pair; protocol_version stays `1`,
additive capability family):

- New capability flag in `initialize.capabilities`: `"tool_events": true`
  (declared by the desktop bridge; absent/false means the server never emits the
  frame, the same opt-in mechanism as `subagents`/`streaming`). The opt-in is
  independent of `subagents`: the owning request id resolves from the
  transport's own active-request bookkeeping, so a client that declares
  `tool_events` without `subagents` still receives its frames.
- New server→client frame (non-terminal):

```json
{"type": "tool_event", "request_id": "…", "phase": "start" | "end",
 "name": "read_file", "args": {"file_path": "…"},
 "ok": true, "result_preview": "…"}
```

- `start` carries `name` plus `args` (the model-supplied arguments, capped at
  2000 characters; an oversized mapping is replaced by `{"_truncated": true}`).
  `end` carries `name`, a boolean `ok` and a `result_preview` sliced to its first
  2000 characters (omitted when there is nothing to preview). Background tool
  runs (`run_in_background`) and interface-less (sub-agent-internal) calls emit
  nothing at all — there is no request context to attribute them to.
- `agent_event` gains an optional `id` (unique per subagent instance, minted by
  the backend) so two same-named concurrent subagents stay distinguishable; it
  is the grouping key for the subagent panel and, later, for grouping tool calls
  by subagent. An older backend omits it; an older client ignores it.
- Client: a `ToolEvent` variant in `chibi-protocol`'s `ServerMessage` (+ the
  `tool_events` capability flag), broadcast-routed in the pipeline
  (`subscribe_tool_events`), forwarded by the bridge as `backend://tool_event`
  with the wire thread id resolved to the local thread uuid (unroutable frames
  drop with a diagnostics event). The frontend renders the activity line and the
  tool-call blocks from it.

`master_activity` remains a **deferred candidate**: with `tool_event` in place it
is not needed for v1 and is revisited only if phases without tool calls
(thinking, provider retries) prove invisible in the derived activity line.

Deferred proposal (not shipped; kept for a possible future revision):

- New capability flag in `initialize.capabilities`:
  `"master_activity": true`. Absent/false means the server never emits the frame,
  so old clients and old servers coexist (the same opt-in mechanism as
  `subagents`/`streaming`).
- New server→client frame:

```json
{"type": "master_activity", "request_id": "…",
 "state": "start" | "end",
 "activity": "Running tool: Bash(cargo test)",
 "detail": "optional short status text"}
```

- Emitted by the backend's main agent loop around each tool call and long phase
  (thinking, tool execution, provider retry). `state: "end"` closes the line.
  `protocol_version` stays `1`: this is an additive capability family, not a
  version bump, which is exactly how the existing forward-compatibility rules
  behave (unknown frame types are tolerated by old readers; unknown capability
  flags are treated as false by old servers).
- Client: a `MasterActivity` variant in `chibi-protocol`'s `ServerMessage`,
  broadcast-routed in the pipeline, forwarded as `backend://master_activity`,
  rendered into the existing slot.

The mockup README speculated about enriching `status` frames with a current-
activity field instead; this document chose a dedicated frame family because
`status` is a request-lifecycle state machine (running/queued) and activity is a
high-frequency, overlapping progress signal. `tool_event` is the shipped member
of that family; `master_activity` is the deferred one. Both are flagged in
Appendix A.

### 8.3 Slot in v1

The activity-line element ships wired to the honest signals available: the
shipped `tool_event` start/end frames (the primary source, section 8.2), plus
`backend://status`/delta activity and the `agent_event` subagent summary as
fallbacks so the layout stays stable when no tool is running. The tool-call
blocks in the conversation consume the same `tool_event` frames. `master_activity`
stays a deferred candidate (section 8.2) and lands as a data change, not a layout
change, if it is ever needed.

### 8.4 Thread renames (`thread_renamed`)

The backend supports `thread_renamed` frames behind the `thread_renames`
capability; the TUI never declares it and `chibi-protocol` had no variant for
it. The desktop declares the capability in its ready handshake and delivers the
frame end to end:

- `chibi-protocol` carries the `ServerMessage::ThreadRenamed { thread_id, name }`
  variant and the `thread_renames` capability flag; the `valid_thread_renamed_*`
  fixture pair from the chibi repo ships with the desktop crate and its tests
  run unconditionally.
- `chibi-client` routes the variant on a broadcast channel in the same style as
  `cwd_update`.
- The bridge subscribes with its own pump and resolves the frame's wire thread
  id to the local thread uuid via the reverse wire map at emission time; frames
  with an unknown wire id are dropped with a diagnostics event (never forwarded
  with a null `threadId`, unlike `cwd_update`). Renames only arrive for the
  current in-session thread, which is the backend's own contract for
  `rename_thread`.
- The frontend keeps the backend-provided name as a title override on the chat
  state: the `title` getter prefers it over the first-user-message derivation,
  `openThread` restores it from the stored snapshot (renames survive
  reload/restart), `newThread`/`clearConversation` reset it, and `thread_save`
  persists it. The sidebar list entry is patched in place on the event, so the
  list never shows a stale title while waiting for a save.

---

## 9. Protocol gaps addressed client-side in v1

All high-priority gaps from the synthesis are client-side; none require backend
changes before the desktop ships.

### 9.1 Per-request timeout and stall detection

The pipeline has no request deadline (the `backend_client.rs` doc claim of
request-level timeouts is stale, per the research). Desktop additions in
`chibi-client`:

- Wrap the per-request oneshot await in `tokio::time::timeout` with a configurable
  hard deadline (default: none, opt-in), because legitimate long tool runs make a
  fixed deadline dangerous.
- A stall detector: if no `status`/`delta`/`agent_event` frame arrives for N
  seconds (default 30) while a request is running, the bridge emits a "stalled"
  UI state. It only warns; the user's actions remain cancel or wait, because
  silence is legal (a long tool call with no streaming output). No auto-cancel.

### 9.2 No-resume mitigation

In-flight work is lost on backend death; the protocol has no request-resume
notion and persisted DB state survives. Desktop policy: on
`backend://connection{state: "disconnected"}`, requests that were pending are
marked lost with a clear notice; the UI offers re-submit of the last prompt as an
explicit user action. Auto-resubmit is ruled out (already-run tools could double
their side effects). This matches the synthesis recommendation.

### 9.3 Reconnect behavior

App-level fresh connect (the TUI's pattern), not the pipeline-level
`reconnect()`: graceful shutdown of the old handle, fresh `LiveBackend` via
`connect_with_bin_dir` (preserving the PATH prepend, section 5.2), re-handshake,
refresh advertised commands, re-establish session pumps. Manual reconnect button
plus a bounded auto-retry (a few attempts with backoff) on unexpected death; the
connection state machine (3.4) drives the UI. In-flight requests were already
resolved as lost by the broken-pipe path.

### 9.4 Global error frames

Adaptation in `chibi-client` (section 2.2): global `error` frames
(`request_id: null`) are forwarded on a broadcast instead of dropped, surfacing
backend-level warnings in the UI (`backend://backend_error`). Also part of this
item: the bridge emits the link-lost signal (the `Disconnected` variant that
chibi-tui defines but never emits).

### 9.5 Auth: not needed in v1

The transport is a parent-spawned child's pipes; only the parent can write to
them, which is the security model the current design relies on. No auth work in
v1. This is a hard gate before any socket/pipe/remote transport (section 11): a
handshake auth token must exist first. The desktop never exposes the stdio server
beyond the child process.

### 9.6 Inherited, no new work

Unbounded line lengths (the pipeline's `BufReader::read_line` already handles
them), client-side `thread_id` minting (`wire_thread_id`'s deterministic masked
hash is reused so UUID → wire id mapping is stable), capability-gated frame
families, unknown-frame tolerance.

---

## 10. Backend cleanup candidates (chibi repo, separate work)

Listed for the owner's chibi-repo backlog; none are desktop implementation items.
The desktop editor's shape assumes these go through.

- `GOOGLE_SEARCH_API_KEY` / `GOOGLE_SEARCH_CX`: Custom Search JSON API is closed to
  new customers and discontinued 2027-01-01 (design/google-cse-status.md); keys
  already removed from the desktop editor.
- `MAX_CONVERSATION_AGE_MINUTES`: desktop pins 99999; backend removal planned.
- DynamoDB storage backend: `AWS_REGION`, `AWS_ACCESS_KEY_ID`,
  `AWS_SECRET_ACCESS_KEY`, `DDB_USERS_TABLE`, `DDB_MESSAGES_TABLE` (removal PR
  planned by the owner).
- Telegram-era UI keys: `HIDE_MODELS`, `HIDE_IMAGINE`,
  `IMAGE_GENERATIONS_WHITELIST`, `PUBLIC_MODE`.
- `TELEGRAM_*` keys stay (Telegram is a supported deployment mode); they are
  merely not edited by the desktop app.

Related but separate: a `--desktop` client flag for `chibi stdio` (informational
telemetry), and the v1.1 protocol extension batch of section 8.

---

## 11. Web version note

Planned after the desktop ships, same UI, different transport:

- The frontend is transport-agnostic by construction (section 4.2): components see
  `ChibiTransport` and stores, never Tauri APIs.
- The web deployment replaces `TauriTransport` with `HttpTransport` backed by a
  Rust sidecar: the same `chibi-client` stack behind a thin HTTP/WebSocket layer
  that exposes the identical event stream and command surface (WebSocket for
  events, HTTP POST for commands, or a single WebSocket for both).
- The sidecar hosts the backend child process exactly as the Tauri shell does,
  using the same bridge code with a WebSocket emitter instead of a Tauri emitter,
  which is why the bridge (3.1) is kept as a transport-neutral forwarding layer.
- Hard gate: any non-localhost exposure requires the auth-token handshake first
  (section 9.5). v1 does not build any of this; it only preserves the boundary.

---

## 12. Testing strategy

Layered, reusing the proven assets:

1. **chibi-protocol (unit + fixture conformance).** The moved serde unit tests
   (round-trips, newline escaping, partial-capability round-trip, version
   rejection) plus the JSONL fixture suite over the 14-file union set from the
   chibi repo (chibi-tui's 12 lack the `thread_renamed` pair). Fixtures stay
   byte-frozen; with the declared `thread_renames` capability (section 8.4) the
   `thread_renamed` tests run unconditionally.
2. **chibi-client (integration via fake backend).** `tests/fake_backend.py`
   (stdlib-only protocol-v1 peer with its behavior flags:
   `--garbage-on-start`, `--crash-after-running`, `--with-usage`,
   `--with-thoughts`, `--with-subagents`, `--late-finish`, `--with-unknown-frame`,
   `--with-deltas`, `--with-md-deltas`, `--result-without-model`) plus the
   `CHIBI_FAKE_BACKEND=<script>` spawn seam, both moved from chibi-tui. The
   request-pipeline integration tests (pending-map, terminal-only resolution,
   targeted cancel, broken-pipe, reconnect) move with them. New tests cover the v1
   adaptations: global-error forwarding, stall detector, timeout wrapper.
3. **Settings engine.** The moved lossless-engine tests (atomic save, mtime guard,
   commented-key preservation, secret redaction) plus registry tests for the
   desktop 100-key set against the vendored template.
4. **Frontend with MockBackend.** `MockBackend` plugs into the bridge in mock
   mode; UI tests drive screens through the event stream with no backend
   installed. This is the payoff of the "UI consumes events only" rule.
5. **Headless Tauri e2e (later, not v1-blocking).** tauri-driver/WebDriver against
   a packaged app running the fake backend, covering onboarding, a streamed
   conversation, and a settings save/restart cycle. Deferred until the UI is
   stable; the lower layers already carry the protocol risk.

Fixture ownership: the 14-file set should live canonically in one place (the chibi
repo, as today) and be copied into `chibi-protocol`'s test suite; drift is caught
by comparing bytes in CI, which both repos can run.

---

## Appendix A: deliberate divergences and flagged discrepancies

- **MCP defaults divergence:** backend template defaults are SSE true, STDIO false,
  REST false; the desktop generation path forces all three true (owner decision).
  The TUI's generation path forces only STDIO true. Explicit and intended.
- **Master-activity mechanism:** the mockup README suggested a status-frame
  enrichment ("current activity" field). The shipped answer (section 8.2) is the
  opt-in `tool_event` frame family, which the desktop declares and renders end
  to end; a dedicated `master_activity` frame remains a deferred candidate,
  revisited only if phases without tool calls prove invisible.
- **`tool_events`:** backend-gated capability that the desktop declares; the
  backend emits foreground `tool_event` start/end frames (section 8.2) and the
  bridge delivers them end to end as `backend://tool_event`, resolving the wire
  thread id and dropping unroutable frames. Paired with the opt-in `agent_event.id`
  field (unique per subagent instance) for same-named subagent disambiguation.
  The fixture union set gains the `valid_tool_events_*` pair (17 files in the
  desktop crate).
- **`thread_renames`:** backend-gated capability that chibi-tui never declares;
  the desktop declares it and delivers the rename end to end (section 8.4),
  which is why the desktop crate carries the wider fixture set (the
  `thread_renamed` and `tool_events` pairs that the TUI's 12-file set lacks).
- **`server.version` in the `ready` frame** is a hardcoded `"1.0.0"` literal; the
  desktop uses `capabilities.commands` for feature detection and never trusts it
  (research gap #7).
- **Subagent error/Retry rows and queued counts** in the mockup exceed what
  `agent_event` frames can express; v1 renders only honest states (section 8.1).
- **chibi-tui's stale doc claim** of request-level timeouts in the pipeline: the
  desktop implements them for real (9.1) and the extracted crate's docs state the
  truth.

## Appendix B: open questions for the owner

1. **TUI history import.** v1 desktop writes its own persistence and does not read
   chibi-tui's `history.rs` snapshots (section 2.4). If users switching from the
   TUI should keep conversations, say so and v1 will instead reuse
   `model.rs`-shaped persistence for backward compatibility. This is a shipping
   decision, not an implementation detail.
2. **Shared or separate `backend.json` store.** Current design: desktop-scoped
   store with a first-run fallback probe of the TUI's store (section 2.2). If both
   apps should share one install record permanently, the fallback becomes a shared
   location instead.
3. **The frontend stack call** (Svelte 5, section 4) is this document's
   recommendation, listed as an open item because the plan deferred it here.
