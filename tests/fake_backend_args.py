"""Command line flags for the fake Chibi IDE backend (stdlib only).

``build_parser`` declares every behaviour flag the integration tests pass to
``fake_backend.py``; ``parse_args`` parses the command line and turns on the
flags implied by another one.
"""

from __future__ import annotations

import argparse


def build_parser() -> argparse.ArgumentParser:
    """Build the parser holding the fake backend's behaviour flags."""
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
    return parser


def parse_args() -> argparse.Namespace:
    """Parse ``sys.argv`` and apply the implications between the flags."""
    parser = build_parser()
    args = parser.parse_args()
    if args.usage_windowless:
        args.with_usage = True
    if args.thoughts_huge:
        args.with_thoughts = True
    if args.late_finish:
        args.with_subagents = True
    return args
