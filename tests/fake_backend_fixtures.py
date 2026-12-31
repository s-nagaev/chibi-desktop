"""Deterministic fixture data for the fake Chibi IDE backend (stdlib only).

The result, delta, thoughts, model catalog and attachment payloads the
handlers answer with, plus the lock that serialises their stdout writes.
"""

from __future__ import annotations

import threading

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
