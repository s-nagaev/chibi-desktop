#!/usr/bin/env python3
"""Deterministic fake Chibi IDE backend (stdlib only) for pipeline tests.

Speaks IDE protocol v1 over JSONL on stdin/stdout, mirroring the canonical
fixtures in tests/fixtures/ide_protocol/:

* ``initialize`` -> ``ready`` (canonical fixture shape)
* ``request``    -> status queued -> status running -> result (after a short,
  cancel-able delay)
* ``cancel``     -> per fixture: status running + error cancelled for
  in-flight ids, error unknown_request otherwise
* ``shutdown``   -> clean exit 0

Optional behaviour flags (used by the integration tests):

``--garbage-on-start``   emit one non-JSON line right after ``ready``
``--crash-after-running`` emit ``status running`` for a request, then hard-exit
                         with code 69 via ``os._exit`` (broken-pipe scenario)
``--result-without-model`` omit the optional ``model``/``provider`` fields on
                         result frames (feat_agent_model_label fallback: old
                         backend / fieldless variant)

Wave-2 behaviour flags (frames added alongside the base behaviour; thoughts
and subagent frames additionally require the matching client capability
declared in the handshake):

``--with-usage``         result frames gain ``usage`` {input_tokens,
                         output_tokens, context_window: 131072}
``--usage-windowless``   like ``--with-usage`` but ``context_window: null``
                         (implies ``--with-usage``)
``--with-thoughts``      result frames gain a ``thoughts`` string when the
                         handshake declared ``capabilities.thoughts``
``--thoughts-huge``      the thoughts payload is a >64KB trace capped to 64KB
                         with the backend truncation marker (implies
                         ``--with-thoughts``)
``--with-subagents``     each request emits a mid-turn ``agent_event``
                         sequence (started → started → finished → finished,
                         active back to 0) when the handshake declared
                         ``capabilities.subagents``
``--late-finish``        background-subagent variant (implies
                         ``--with-subagents``): the two ``finished`` frames
                         move AFTER the result frame (subagents outliving
                         their turn), guarded on the result having actually
                         been emitted
``--with-unknown-frame`` one unknown-type frame is emitted mid-turn (drives
                         the client's diag-warning path while the request
                         still completes)
``--with-deltas``        several ``delta`` frames are emitted for the running
                         request before its ``result`` (streaming partial
                         text) when the handshake declared
                         ``capabilities.streaming``; one LATE delta is
                         additionally emitted AFTER the result (racing the
                         authoritative text) so clients can prove the
                         late-delta drop rule
``--with-md-deltas``     like ``--with-deltas`` but the chunks compose a
                         MARKDOWN document: a complete fenced code block
                         early, then an open fence as the in-progress tail
                         (drives the incremental md stream renderer)

Desktop-bridge behaviour flags (frames added alongside the base behaviour;
cwd_update and show_file additionally require the matching client capability
declared in the handshake):

``--with-cwd-update``    after the result frame, emit one ``cwd_update``
                         frame for the request's thread (thread-scoped,
                         no request id) when the handshake declared
                         ``capabilities.cwd_updates``; drives the desktop
                         bridge's cwd event mapping
``--show-file-path PATH`` mid-turn, emit one ``show_file`` frame carrying the
                         request's thread and request id (request-scoped,
                         drained before the result like ``attachment``) when
                         the handshake declared ``capabilities.file_viewer``;
                         drives the desktop bridge's show_file event mapping

A ``get_cwd`` request is always answered with a ``cwd_update`` frame for its
thread when the handshake declared ``capabilities.cwd_updates`` (no flag
needed: that is the protocol's catch-up path), and with the global
``unknown_message`` error otherwise.

A ``models`` request is likewise always answered with a ``models_result``
frame (the structured catalog the bare ``/model`` command renders as text)
when the handshake declared ``capabilities.models``, and with the global
``unknown_message`` error otherwise; a ``models`` frame without a
``request_id`` is rejected as ``malformed_request``. The catalog is
deterministic: three entries, exactly one of them ``active``.
``--without-models-capability``  withhold ``capabilities.models`` from the
                         ready frame, so the capability gate (client side) is
                         provable against a backend that lacks the feature
``--models-listing-fails``  answer every ``models`` request with a request-scoped
                         ``error`` frame (``request_failed``, carrying the
                         request's own ``request_id``), mirroring the real
                         backend's total-listing-outage answer, so a client's
                         error correlation can be proven against the wire
``--result-delay`` seconds between a request's status running and its result

``--with-global-error``  one ``error`` frame with ``request_id: null``
                         (global backend-level error, no capability gate)
                         is emitted mid-turn after the statuses; drives the
                         desktop bridge's ``backend://backend_error``
                         mapping (design-doc section 9.4)

Flaky-start flags (bridge auto-retry tests, design-doc section 9.3):

``--crash-on-prompt TEXT``  hard-exit with code 69 right after ``status
                         running`` when the request prompt contains TEXT, and
                         behave normally for every other prompt. A restarted
                         process is healthy again, so a test can prove that a
                         bounded auto-retry lands on a working session
``--fail-start-once-marker PATH``  on startup, create PATH and continue when
                         it is absent; when PATH already exists, exit with
                         code 69 BEFORE the handshake ``ready`` frame, so the
                         client's connect fails. Combined with
                         ``--crash-after-running`` this proves the retry
                         budget is bounded and exhaustion is reported
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time

PRINT_LOCK = threading.Lock()

RESULT_CONTENT = "This function `foo` returns the integer `42`."

# Wave-2 thoughts contract: the backend caps reasoning at 64KB (UTF-8-safe)
# and appends a truncation marker when the cap bites.
MAX_THOUGHTS_BYTES = 64 * 1024
THOUGHTS_TRUNCATION_MARKER = "\n[... LLM reasoning truncated: 64 KB limit reached ...]"

THOUGHTS_TRACE = "\n".join(
    [
        "Weighing the request against protocol v1 constraints.",
        "Checking protocol constraints: usage and thoughts ride on the result.",
        "Drafting the answer: one sentence, deterministic.",
    ]
)

# Usage payload riding on --with-usage result frames (deterministic values
# chosen so the TUI's ctx segment maths is checkable in render assertions).
# Streaming contract (--with-deltas): chunks streamed while the request is
# still running, plus one late chunk emitted AFTER the result frame — the
# client must drop it (the result text stays authoritative).
DELTA_CHUNKS = (
    "Streaming chunk one. ",
    "Streaming chunk two. ",
    "Streaming chunk three. ",
)
LATE_DELTA_TEXT = " LATE-DELTA-AFTER-RESULT"
# Markdown streaming contract (--with-md-deltas): the chunks compose a
# document with a COMPLETE fenced code block early and an OPEN fence as the
# in-progress tail — the incremental stream renderer must paint the
# completed block as a markdown panel while the tail stays plain text.
# NOTE: chunk 1 appends the start of a follow-up paragraph because the
# anchor is deferred by one event (a completed TRAILING block is promoted
# only when a next event proves it was followed by content).
MD_DELTA_CHUNKS = (
    # A COMPLETE fenced code block + the start of the next paragraph.
    "```rust\nlet answer = 42;\n```\n\nNext paragraph",
    # The paragraph grows and an OPEN fence begins the trailing block.
    " growing\n\n```python\n",
    "def greet():\n    return \"hi\"\n",
)
# Out-of-band continuation answer (--with-background-message): the text the
# model produces AFTER a background tool result came back, delivered on a
# request-less message frame.
BACKGROUND_MESSAGE_CONTENT = "Subagents finished: all three reports are in."
BACKGROUND_MESSAGE_THOUGHTS = (
    "Continuation reasoning trace: aggregating the background tool results."
)

USAGE_INPUT_TOKENS = 18432
USAGE_OUTPUT_TOKENS = 512
USAGE_CONTEXT_WINDOW = 131072


# Effective cwd reported by --with-cwd-update frames (deterministic).
CWD_UPDATE_VALUE = "/home/dev/chibi"
# Structured model catalog answered by a `models` request (deterministic
# shape: three entries, exactly the first one active, one image model, plus
# the account-level default the real backend reports).
MODELS_CATALOG = (
    {
        "name": "gpt-example",
        "provider": "openai",
        "display_name": "GPT Example",
        "active": True,
        "image_generation": False,
    },
    {
        "name": "claude-example",
        "provider": "anthropic",
        "display_name": "Claude Example",
        "active": False,
        "image_generation": False,
    },
    {
        "name": "image-example",
        "provider": "openai",
        "display_name": "Image Example",
        "active": False,
        "image_generation": True,
    },
)
MODELS_DEFAULT = {"provider": "openai", "model": "gpt-example"}
# Global error payload emitted by --with-global-error mid-turn.
GLOBAL_ERROR_CODE = "backend_error"
GLOBAL_ERROR_MESSAGE = "overloaded"

# Media attachment payloads (--with-attachments / --with-background-attachment
# and the `get_attachments` history answer). Deterministic shapes mirroring
# the real backend's attachment wire contract: live pushes carry the owning
# request id (or `null` for background), history entries carry the integer
# `message_id` (`Message.id: int`)/`role`.
ATTACHMENT_LIVE_PAYLOAD = {
    "kind": "image",
    "mime_type": "image/png",
    "filename": "cover.png",
    "size": 123456,
    "source": "file",
    "payload": "/home/dev/chibi-bot/data/media/1/42/uuid.png",
    "caption": None,
}
ATTACHMENT_BACKGROUND_PAYLOAD = {
    "kind": "audio",
    "mime_type": "audio/mpeg",
    "filename": "song.mp3",
    "size": 654321,
    "source": "url",
    "payload": "https://example.com/song.mp3",
    "caption": "Made for you",
}
ATTACHMENTS_HISTORY = [
    {
        "message_id": 1,
        "role": "assistant",
        "kind": "image",
        "mime_type": "image/png",
        "filename": "cover.png",
        "size": 123456,
        "source": "file",
        "payload": "/home/dev/chibi-bot/data/media/1/42/uuid.png",
        "caption": None,
    },
    {
        "message_id": 2,
        "role": "user",
        "kind": "file",
        "mime_type": "application/pdf",
        "filename": "report.pdf",
        "size": 4096,
        "source": "file",
        "payload": "/home/dev/chibi-bot/data/uploads/1/42/uuid",
        "caption": "the report",
    },
]


def cap_thoughts(thoughts: str) -> str:
    """Cap reasoning text at MAX_THOUGHTS_BYTES with a truncation marker.

    UTF-8-safe: the byte cut never splits a code point, so the capped
    payload stays a valid string on the wire.

    Args:
        thoughts: Full reasoning text produced for a request.

    Returns:
        The reasoning text, capped at the byte budget with the marker.
    """
    encoded = thoughts.encode("utf-8")
    if len(encoded) <= MAX_THOUGHTS_BYTES:
        return thoughts
    budget = MAX_THOUGHTS_BYTES - len(THOUGHTS_TRUNCATION_MARKER.encode("utf-8"))
    return encoded[:budget].decode("utf-8", errors="ignore") + THOUGHTS_TRUNCATION_MARKER


def huge_thoughts_trace() -> str:
    """Build a deterministic multi-line reasoning trace larger than 64KB.

    Returns:
        An ASCII trace of roughly 71KB, one numbered line per step.
    """
    return "\n".join(f"step {i:04d}: " + "d" * 60 for i in range(1000))


def emit(obj):
    """Print one protocol frame; always line-buffered and flushed."""
    with PRINT_LOCK:
        print(json.dumps(obj), flush=True)


def ready_frame(with_models_capability: bool = True, with_media_capability: bool = True):
    capabilities = {
        "commands": [
            "/reset",
            "/stop",
            "/new_thread_with_current_context",
            "/model",
            "/imagine",
            "/info",
            "/help",
            "/quit",
            "/exit",
        ]
    }
    if with_models_capability:
        capabilities["models"] = True
    if with_media_capability:
        capabilities["media"] = True
    return {
        "type": "ready",
        "protocol_version": 1,
        "server": {"name": "chibi", "version": "1.0.0"},
        "capabilities": capabilities,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Fake chibi stdio --tui backend.")
    parser.add_argument("--workspace", default=".", help="accepted for parity, ignored")
    parser.add_argument(
        "--garbage-on-start",
        action="store_true",
        help="emit one non-JSON line right after ready",
    )
    parser.add_argument(
        "--result-delay",
        type=float,
        default=0.25,
        help="seconds between a request's status running and its result timer",
    )
    parser.add_argument(
        "--crash-after-running",
        action="store_true",
        help="hard-exit with code 69 right after emitting status running",
    )
    parser.add_argument(
        "--crash-on-prompt",
        default=None,
        metavar="TEXT",
        help="hard-exit with code 69 right after status running for a request "
        "whose prompt contains TEXT (flaky backend for auto-retry tests)",
    )
    parser.add_argument(
        "--fail-start-once-marker",
        default=None,
        metavar="PATH",
        help="create PATH on the first start; exit 69 before ready when it "
        "already exists (retry-exhaustion scenario)",
    )
    parser.add_argument(
        "--result-without-model",
        action="store_true",
        help="omit model/provider on result frames (fieldless fallback)",
    )
    parser.add_argument(
        "--with-usage",
        action="store_true",
        help="result frames carry usage {input_tokens, output_tokens, context_window}",
    )
    parser.add_argument(
        "--usage-windowless",
        action="store_true",
        help="report context_window: null on result usage (implies --with-usage)",
    )
    parser.add_argument(
        "--with-thoughts",
        action="store_true",
        help="result frames carry thoughts when the client opted in at handshake",
    )
    parser.add_argument(
        "--thoughts-huge",
        action="store_true",
        help="thoughts payload exceeds 64KB and is capped with the truncation marker",
    )
    parser.add_argument(
        "--with-subagents",
        action="store_true",
        help="mid-turn agent_event sequence when the client opted in at handshake",
    )
    parser.add_argument(
        "--late-finish",
        action="store_true",
        help="move the finished agent_event frames after the result frame "
        "(implies --with-subagents)",
    )
    parser.add_argument(
        "--with-unknown-frame",
        action="store_true",
        help="emit one unknown-type frame mid-turn",
    )
    parser.add_argument(
        "--with-background-message",
        action="store_true",
        help="after the result frame, emit one out-of-band background "
        "message frame (continuation answer) when the client opted in "
        "via capabilities.background_messages",
    )
    parser.add_argument(
        "--with-deltas",
        action="store_true",
        help="emit several delta frames before the result frame (and one "
        "late delta after it) when the client opted in via "
        "capabilities.streaming",
    )
    parser.add_argument(
        "--with-md-deltas",
        action="store_true",
        help="like --with-deltas but the chunks carry MARKDOWN: a complete "
        "fenced code block early, then an OPEN fence as the in-progress "
        "tail (exercises incremental md rendering of completed blocks)",
    )
    parser.add_argument(
        "--with-cwd-update",
        action="store_true",
        help="after the result frame, emit one cwd_update frame for the "
        "request's thread when the client opted in via "
        "capabilities.cwd_updates (desktop bridge cwd event mapping)",
    )
    parser.add_argument(
        "--show-file-path",
        default=None,
        metavar="PATH",
        help="mid-turn, emit one show_file frame carrying PATH (request-scoped, "
        "drained before the result frame) when the client opted in via "
        "capabilities.file_viewer",
    )
    parser.add_argument(
        "--with-global-error",
        action="store_true",
        help="emit one global error frame (request_id: null) mid-turn, "
        "after the statuses (desktop bridge backend_error event mapping)",
    )
    parser.add_argument(
        "--with-attachments",
        action="store_true",
        help="emit one live attachment frame mid-turn when the client opted "
        "in via capabilities.media (request-scoped, drained before the "
        "result frame, like the real backend)",
    )
    parser.add_argument(
        "--with-background-attachment",
        action="store_true",
        help="after the result frame, emit one attachment frame with "
        "request_id: null (scheduled/background shape) when the client "
        "opted in via capabilities.media",
    )
    parser.add_argument(
        "--without-media-capability",
        action="store_true",
        help="withhold capabilities.media from the ready frame, so a "
        "client's capability gate (no get_attachments frame on the wire) "
        "is exercised against a backend that lacks the feature",
    )
    parser.add_argument(
        "--without-models-capability",
        action="store_true",
        help="withhold capabilities.models from the ready frame, so a "
        "client's capability gate (no `models` frame on the wire) is "
        "exercised against a backend that lacks the feature",
    )
    parser.add_argument(
        "--models-listing-fails",
        action="store_true",
        help="answer every `models` request with a request-scoped error "
        "frame (request_failed, carrying the request's own request_id), "
        "mirroring the real backend's total listing outage",
    )
    args = parser.parse_args()
    if args.usage_windowless:
        args.with_usage = True
    if args.thoughts_huge:
        args.with_thoughts = True
    if args.late_finish:
        args.with_subagents = True

    # Retry-exhaustion seam (design-doc section 9.3): the first start claims
    # the marker and runs normally; every later start exits before reaching
    # `ready`, so the client's reconnect/retry attempt fails deterministically.
    if args.fail_start_once_marker:
        if os.path.exists(args.fail_start_once_marker):
            sys.stderr.write(
                "fake backend: start marker present, exiting before ready\n"
            )
            sys.stderr.flush()
            return 69
        marker_dir = os.path.dirname(args.fail_start_once_marker)
        if marker_dir:
            os.makedirs(marker_dir, exist_ok=True)
        with open(args.fail_start_once_marker, "w", encoding="utf-8") as marker:
            marker.write("started\n")

    thoughts_payload = ""
    if args.with_thoughts:
        trace = huge_thoughts_trace() if args.thoughts_huge else THOUGHTS_TRACE
        thoughts_payload = cap_thoughts(trace)

    initialized = False
    caps_thoughts = False
    caps_subagents = False
    caps_background_messages = False
    caps_streaming = False
    caps_cwd_updates = False
    caps_models = False
    caps_media = False
    caps_file_viewer = False
    # request id -> model the client selected for that request: the result
    # frame names the model that answered, so a test can prove an override
    # travelled the whole way (the real backend reports the same way).
    selected_models = {}
    # thread id of the latest request, used by the --with-background-message
    # continuation timer (the frame carries no request id, only the thread)
    last_request_thread = None
    # request ids believed to be in flight (result timers may still fire)
    inflight = set()
    # request ids whose result frame actually went out on the wire; the
    # --late-finish timers fire only for these (cancelled requests never
    # get a result, so their late finishes must stay silent too)
    results_emitted = set()
    finish_timers = []

    def emit_result(request_id: str) -> None:
        if request_id not in inflight:
            return  # cancelled (or crash raced): never answer twice
        inflight.discard(request_id)
        results_emitted.add(request_id)
        result = {
            "type": "result",
            "request_id": request_id,
            "content": RESULT_CONTENT,
        }
        if not args.result_without_model:
            result["model"] = selected_models.get(request_id) or "gpt-example"
            result["provider"] = "openai"
        if args.with_usage:
            result["usage"] = {
                "input_tokens": USAGE_INPUT_TOKENS,
                "output_tokens": USAGE_OUTPUT_TOKENS,
                "context_window": None if args.usage_windowless else USAGE_CONTEXT_WINDOW,
            }
        if args.with_thoughts and caps_thoughts:
            result["thoughts"] = thoughts_payload
        emit(result)

    def schedule_result(request_id: str) -> None:
        delay = args.result_delay
        timer = threading.Timer(delay, emit_result, args=(request_id,))
        timer.daemon = True
        finish_timers.append(timer)
        timer.start()

    def schedule_late_finishes(request_id: str) -> None:
        """Schedule the two finished frames strictly AFTER the result timer.

        Delays guarantee wire order result → finished(1,2) → finished(0,2);
        each timer is a no-op unless the result was actually emitted (a
        cancelled request produces neither result nor late finishes).

        Args:
            request_id: The request whose background subagents outlive it.
        """

        def emit_late(active: int) -> None:
            if request_id not in results_emitted:
                return
            emit(
                {
                    "type": "agent_event",
                    "request_id": request_id,
                    "event": "finished",
                    "active": active,
                    "total": 2,
                }
            )

        for delay, active in ((0.40, 1), (0.55, 0)):
            timer = threading.Timer(delay, emit_late, args=(active,))
            timer.daemon = True
            finish_timers.append(timer)
            timer.start()

    def emit_background_message() -> None:
        if last_request_thread is None:
            return
        if not caps_background_messages:
            return
        frame = {
            "type": "message",
            "thread_id": last_request_thread,
            "content": BACKGROUND_MESSAGE_CONTENT,
            "model": "gpt-example",
            "provider": "openai",
        }
        if caps_thoughts:
            frame["thoughts"] = BACKGROUND_MESSAGE_THOUGHTS
        emit(frame)

    def emit_cwd_update_for(thread_id) -> None:
        emit(
            {
                "type": "cwd_update",
                "thread_id": thread_id,
                "cwd": CWD_UPDATE_VALUE,
            }
        )

    def emit_cwd_update() -> None:
        if last_request_thread is None:
            return
        if not caps_cwd_updates:
            return
        emit_cwd_update_for(last_request_thread)

    def handle_get_cwd(obj) -> None:
        """Protocol v1 ``get_cwd``: re-emit one thread's working directory.

        Gated on ``capabilities.cwd_updates`` from the handshake, like the real
        backend: a client that did not opt in gets the same global
        ``unknown_message`` error (which the reader tolerates) instead of a
        frame it never asked for.
        """
        if not caps_cwd_updates:
            emit(
                {
                    "type": "error",
                    "request_id": None,
                    "code": "unknown_message",
                    "message": "Unknown message type: get_cwd.",
                }
            )
            return
        thread_id = obj.get("thread_id")
        if isinstance(thread_id, int):
            emit_cwd_update_for(thread_id)

    def handle_models(obj) -> None:
        """Protocol v1 ``models``: the structured model catalog.

        Mirrors the real backend's contract: the answer is correlated by the
        mandatory ``request_id`` (a frame without one is rejected as
        ``malformed_request``), the optional ``thread_id`` picks the thread the
        ``active`` flag describes (absent -> the backend's default thread 0),
        and the whole message is gated on ``capabilities.models``: a client
        that never saw the flag gets the global ``unknown_message`` error
        instead of a frame it did not ask for.
        """
        if not caps_models:
            emit(
                {
                    "type": "error",
                    "request_id": None,
                    "code": "unknown_message",
                    "message": "Unknown message type: models.",
                }
            )
            return
        request_id = obj.get("request_id")
        if not isinstance(request_id, str) or not request_id:
            emit(
                {
                    "type": "error",
                    "request_id": None,
                    "code": "malformed_request",
                    "message": "Missing required request_id.",
                }
            )
            return
        if args.models_listing_fails:
            # A total listing outage: the real backend answers the request's
            # own request_id with a request_failed error frame (see
            # `_emit_models_result` in chibi/interfaces/stdio_runner.py).
            emit(
                {
                    "type": "error",
                    "request_id": request_id,
                    "code": "request_failed",
                    "message": "The model listing is not available right now.",
                }
            )
            return
        emit(
            {
                "type": "models_result",
                "request_id": request_id,
                "models": [dict(entry) for entry in MODELS_CATALOG],
                "default": dict(MODELS_DEFAULT),
            }
        )

    def handle_get_attachments(obj) -> None:
        """Protocol ``get_attachments``: one thread's attachment history.

        Mirrors the real backend's contract: gated on ``capabilities.media``
        (a client that never opted in gets the global ``unknown_message``
        error), the mandatory ``request_id`` correlates the
        ``attachments_result`` answer, and a non-negative integer
        ``thread_id`` is validated as ``malformed_request``.
        """
        if not caps_media:
            emit(
                {
                    "type": "error",
                    "request_id": None,
                    "code": "unknown_message",
                    "message": "Unknown message type: get_attachments.",
                }
            )
            return
        request_id = obj.get("request_id")
        if not isinstance(request_id, str) or not request_id:
            emit(
                {
                    "type": "error",
                    "request_id": None,
                    "code": "malformed_request",
                    "message": "Missing required request_id.",
                }
            )
            return
        thread_id = obj.get("thread_id")
        if not isinstance(thread_id, int) or thread_id < 0:
            emit(
                {
                    "type": "error",
                    "request_id": None,
                    "code": "malformed_request",
                    "message": "get_attachments requires a non-negative integer thread_id.",
                }
            )
            return
        emit(
            {
                "type": "attachments_result",
                "request_id": request_id,
                "thread_id": thread_id,
                "attachments": [dict(entry) for entry in ATTACHMENTS_HISTORY],
            }
        )

    def handle_initialize(obj) -> None:
        nonlocal initialized, caps_thoughts, caps_subagents
        nonlocal caps_background_messages, caps_streaming, caps_cwd_updates
        nonlocal caps_models, caps_media, caps_file_viewer
        version = obj.get("protocol_version")
        if version != 1:
            emit(
                {
                    "type": "error",
                    "request_id": None,
                    "code": "unsupported_protocol_version",
                    "server_protocol_version": 1,
                    "message": f"Unsupported protocol version: {version}.",
                }
            )
            sys.stdout.flush()
            os._exit(42)

        # Wave-2 gating: each capability turns on only via an explicit true,
        # mirroring the real backend (absent/false fields mean "off").
        caps = obj.get("capabilities") or {}
        caps_thoughts = caps.get("thoughts") is True
        caps_subagents = caps.get("subagents") is True
        caps_background_messages = caps.get("background_messages") is True
        caps_streaming = caps.get("streaming") is True
        caps_cwd_updates = caps.get("cwd_updates") is True
        caps_file_viewer = caps.get("file_viewer") is True
        # Server-side capability, not a client opt-in: the ready frame
        # advertises it and a `models` frame is only answered when it did
        # (--without-models-capability withholds it, so the client-side gate
        # is provable).
        caps_models = not args.without_models_capability
        caps_media = not args.without_media_capability

        emit(ready_frame(caps_models, caps_media))
        if args.garbage_on_start:
            print("this is not json", flush=True)
        initialized = True

    def emit_late_delta(request_id: str) -> None:
        """Emit one delta frame AFTER the result frame.

        A no-op unless the result actually went out (a cancelled request
        produces neither result nor late delta). Clients must drop it: the
        result text stays authoritative.

        Args:
            request_id: The request whose stream already ended.
        """
        if request_id not in results_emitted:
            return
        if not caps_streaming:
            return
        emit(
            {
                "type": "delta",
                "request_id": request_id,
                "thread_id": last_request_thread,
                "text": LATE_DELTA_TEXT,
            }
        )

    def schedule_late_delta(request_id: str) -> None:
        timer = threading.Timer(0.45, emit_late_delta, args=(request_id,))
        timer.daemon = True
        finish_timers.append(timer)
        timer.start()

    def handle_request(obj) -> None:
        nonlocal last_request_thread
        if not initialized:
            emit(
                {
                    "type": "error",
                    "request_id": obj.get("request_id"),
                    "code": "not_initialized",
                    "message": "Not initialized.",
                }
            )
            return

        required = ("request_id", "thread_id", "prompt", "workspace_root")
        if any(obj.get(field) is None for field in required):
            emit(
                {
                    "type": "error",
                    "request_id": obj.get("request_id"),
                    "code": "malformed_request",
                    "message": "Missing required request fields.",
                }
            )
            return

        request_id = obj["request_id"]
        prompt = obj.get("prompt") or ""

        # ctrl_l_stop_reset_hotkeys: deterministic /stop and /reset semantics.
        # Both kill the thread's in-flight request (the canonical cancelled
        # error) and answer their own request, mirroring the real backend's
        # telegram-handler reuse; a /reset kill-flush emits the authoritative
        # zero-active agent_event for the killed request's counters.
        if prompt in ("/stop", "/reset"):
            emit({"type": "status", "request_id": request_id, "state": "queued"})
            emit({"type": "status", "request_id": request_id, "state": "running"})
            killed = [rid for rid in inflight if rid != request_id]
            for rid in killed:
                inflight.discard(rid)
                emit(
                    {
                        "type": "error",
                        "request_id": rid,
                        "code": "cancelled",
                        "message": "Request cancelled.",
                    }
                )
                if prompt == "/reset":
                    emit(
                        {
                            "type": "agent_event",
                            "request_id": rid,
                            "event": "finished",
                            "active": 0,
                            "total": 0,
                        }
                    )
            emit(
                {
                    "type": "result",
                    "request_id": request_id,
                    "content": "Everything stopped." if prompt == "/stop" else "Done!",
                }
            )
            return

        # feat_thread_clone: deterministic ack for the clone command. The ack
        # text repeats the received frame (destination thread id + raw args)
        # so tests can assert the wire shape end to end. Missing args answer
        # the same invalid_request code the real backend uses.
        if prompt.startswith("/new_thread_with_current_context"):
            parts = prompt.split(maxsplit=1)
            clone_args = parts[1] if len(parts) > 1 else ""
            emit({"type": "status", "request_id": request_id, "state": "queued"})
            emit({"type": "status", "request_id": request_id, "state": "running"})
            if clone_args:
                emit(
                    {
                        "type": "result",
                        "request_id": request_id,
                        "content": (
                            "Thread cloned. "
                            f"dest={obj['thread_id']} args={clone_args}"
                        ),
                    }
                )
            else:
                emit(
                    {
                        "type": "error",
                        "request_id": request_id,
                        "code": "invalid_request",
                        "message": (
                            "Invalid source thread id: ''. Usage: "
                            "/new_thread_with_current_context <source_thread_id> [name]"
                        ),
                    }
                )
            return

        inflight.add(request_id)
        # Optional per-request model override: remembered so the result frame
        # can name the model that answered (wire proof for the selection).
        requested_model = obj.get("model")
        if isinstance(requested_model, str) and requested_model:
            selected_models[request_id] = requested_model
        time.sleep(0.05)
        emit({"type": "status", "request_id": request_id, "state": "queued"})
        time.sleep(0.10)
        emit({"type": "status", "request_id": request_id, "state": "running"})
        if args.crash_after_running or (
            args.crash_on_prompt is not None and args.crash_on_prompt in prompt
        ):
            sys.stdout.flush()
            os._exit(69)
        if args.with_global_error:
            # Global backend-level error (request_id: null): must fan out to
            # the desktop bridge's backend_error surface without resolving
            # the request (design-doc section 9.4).
            emit(
                {
                    "type": "error",
                    "request_id": None,
                    "code": GLOBAL_ERROR_CODE,
                    "message": GLOBAL_ERROR_MESSAGE,
                }
            )
        if args.with_unknown_frame:
            emit(
                {
                    "type": "holo_deck",
                    "request_id": request_id,
                    "payload": "beams",
                }
            )
        if args.with_subagents and caps_subagents:
            # --late-finish: the finishes ride post-result timers instead of
            # the inline mid-turn sequence (background subagents outlive the
            # turn), so the inline run emits only the two started frames.
            events = (
                (("started", 1, 1, "scout"), ("started", 2, 2, "indexer"))
                if args.late_finish
                else (
                    ("started", 1, 1, "scout"),
                    ("started", 2, 2, "indexer"),
                    ("finished", 1, 2, None),
                    ("finished", 0, 2, None),
                )
            )
            for event, active, total, name in events:
                frame = {
                    "type": "agent_event",
                    "request_id": request_id,
                    "event": event,
                    "active": active,
                    "total": total,
                }
                if name is not None:
                    frame["name"] = name
                emit(frame)
                time.sleep(0.05)
        last_request_thread = obj["thread_id"]
        if (args.with_deltas or args.with_md_deltas) and caps_streaming:
            # Streaming partial text while the turn is still running; the
            # terminal result stays authoritative and overwrites the chunks.
            chunks = MD_DELTA_CHUNKS if args.with_md_deltas else DELTA_CHUNKS
            for text in chunks:
                emit(
                    {
                        "type": "delta",
                        "request_id": request_id,
                        "thread_id": obj["thread_id"],
                        "text": text,
                    }
                )
                time.sleep(0.05)
        if args.with_attachments and caps_media:
            # Live media push: request-scoped like tool_event, drained before
            # the terminal result frame (the backend's drain order).
            frame = {"type": "attachment", "request_id": request_id, "thread_id": obj["thread_id"], "message_id": None}
            frame.update(ATTACHMENT_LIVE_PAYLOAD)
            emit(frame)
        if args.show_file_path is not None and caps_file_viewer:
            # File display request: request-scoped like attachment, drained
            # before the terminal result frame. The path travels verbatim.
            emit(
                {
                    "type": "show_file",
                    "request_id": request_id,
                    "thread_id": obj["thread_id"],
                    "path": args.show_file_path,
                }
            )
        schedule_result(request_id)
        if args.with_deltas and caps_streaming:
            schedule_late_delta(request_id)
        if args.with_background_attachment and caps_media:
            def emit_background_attachment() -> None:
                frame = {
                    "type": "attachment",
                    "request_id": None,
                    "thread_id": last_request_thread,
                    "message_id": None,
                }
                frame.update(ATTACHMENT_BACKGROUND_PAYLOAD)
                emit(frame)

            timer = threading.Timer(0.45, emit_background_attachment)
            timer.daemon = True
            finish_timers.append(timer)
            timer.start()
        if args.with_background_message and caps_background_messages:
            timer = threading.Timer(0.40, emit_background_message)
            timer.daemon = True
            finish_timers.append(timer)
            timer.start()
        if args.with_cwd_update and caps_cwd_updates:
            timer = threading.Timer(0.45, emit_cwd_update)
            timer.daemon = True
            finish_timers.append(timer)
            timer.start()
        if args.late_finish and caps_subagents:
            schedule_late_finishes(request_id)

    def handle_cancel(obj) -> None:
        request_id = obj.get("request_id")
        if request_id in inflight:
            inflight.discard(request_id)
            emit({"type": "status", "request_id": request_id, "state": "running"})
            emit(
                {
                    "type": "error",
                    "request_id": request_id,
                    "code": "cancelled",
                    "message": "Request cancelled.",
                }
            )
        else:
            emit(
                {
                    "type": "error",
                    "request_id": request_id,
                    "code": "unknown_request",
                    "message": "Unknown request id.",
                }
            )

    try:
        for raw_line in sys.stdin:
            raw_line = raw_line.strip()
            if not raw_line:
                continue
            try:
                obj = json.loads(raw_line)
            except json.JSONDecodeError:
                emit(
                    {
                        "type": "error",
                        "request_id": None,
                        "code": "malformed_request",
                        "message": "Malformed request.",
                    }
                )
                continue

            message_type = obj.get("type")
            if message_type == "initialize":
                handle_initialize(obj)
            elif message_type == "request":
                handle_request(obj)
            elif message_type == "cancel":
                handle_cancel(obj)
            elif message_type == "get_cwd":
                handle_get_cwd(obj)
            elif message_type == "models":
                handle_models(obj)
            elif message_type == "get_attachments":
                handle_get_attachments(obj)
            elif message_type == "shutdown":
                sys.stdout.flush()
                return 0
            else:
                emit(
                    {
                        "type": "error",
                        "request_id": obj.get("request_id"),
                        "code": "unknown_message",
                        "message": f"Unknown message type: {message_type}.",
                    }
                )
    except BrokenPipeError:
        return 0
    finally:
        for timer in finish_timers:
            timer.cancel()

    return 0


if __name__ == "__main__":
    sys.exit(main())
