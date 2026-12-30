use chibi_protocol::{AgentEventKind, ServerMessage};

use crate::diag_sink::DiagLogSink;

use super::super::dispatch::parse_frame;

/// Reader hardening: a frame with an unknown `type` tag must not vanish
/// silently — a `[client]` diagnostics line names the tag, and the reader
/// (parse_frame) keeps the loop alive by yielding `None` instead of an
/// error. The global diag buffer is process state, so the assertion is
/// delta-based (monotonic total) plus a marker scan, tolerant of
/// parallel appends.
#[test]
fn unknown_frame_type_leaves_diag_trace_and_loop_continues() {
    let (_, before_total) = crate::diag::view();
    let line = r#"{"type":"holo_deck","request_id":"r1"}"#;

    assert!(
        parse_frame(line, &DiagLogSink).is_none(),
        "unknown type must not become a frame"
    );
    assert!(
        parse_frame(
            r#"{"type":"result","request_id":"r2","content":"ok"}"#,
            &DiagLogSink
        )
        .is_some(),
        "known types still parse after an unknown one"
    );

    let (lines, after_total) = crate::diag::view();
    assert_eq!(
        after_total,
        before_total + 1,
        "exactly one diag line for the unknown type"
    );
    let marker = "unknown frame type: holo_deck";
    assert!(
        lines.iter().any(|l| l.text.contains(marker)),
        "diag line must name the unknown tag; got {lines:?}"
    );
}

/// A garbage line (no `type` at all) keeps the pre-hardening behavior:
/// dropped silently, no diag noise.
#[test]
fn garbage_line_still_dropped_silently() {
    let (_, before_total) = crate::diag::view();
    assert!(parse_frame("not json at all", &DiagLogSink).is_none());
    let (_, after_total) = crate::diag::view();
    assert_eq!(after_total, before_total, "no diag line for plain garbage");
}

/// agent_event lines parse through the reader seam into the dedicated
/// variant, tolerant of both wire shapes (with/without `name`).
#[test]
fn agent_event_lines_parse_through_reader() {
    let started = r#"{"type":"agent_event","request_id":"r1","event":"started","active":2,"total":5,"name":"scout"}"#;
    match parse_frame(started, &DiagLogSink).expect("started frame parses") {
        ServerMessage::AgentEvent {
            request_id,
            event,
            active,
            total,
            name,
            ..
        } => {
            assert_eq!(request_id, "r1");
            assert_eq!(event, AgentEventKind::Started);
            assert_eq!(active, 2);
            assert_eq!(total, 5);
            assert_eq!(name.as_deref(), Some("scout"));
        }
        other => panic!("expected AgentEvent, got {other:?}"),
    }

    let finished =
        r#"{"type":"agent_event","request_id":"r1","event":"finished","active":0,"total":5}"#;
    match parse_frame(finished, &DiagLogSink).expect("finished frame parses") {
        ServerMessage::AgentEvent {
            event,
            active,
            name,
            ..
        } => {
            assert_eq!(event, AgentEventKind::Finished);
            assert_eq!(active, 0);
            assert_eq!(name, None);
        }
        other => panic!("expected AgentEvent, got {other:?}"),
    }
}

/// `thread_renamed` lines parse through the reader seam into the
/// dedicated variant: the type tag is a known frame, not an
/// unknown-frame diag drop.
#[test]
fn thread_renamed_lines_parse_through_reader() {
    let line = r#"{"type":"thread_renamed","thread_id":7,"name":"Road trip plan"}"#;
    match parse_frame(line, &DiagLogSink).expect("thread_renamed frame parses") {
        ServerMessage::ThreadRenamed { thread_id, name } => {
            assert_eq!(thread_id, 7);
            assert_eq!(name, "Road trip plan");
        }
        other => panic!("expected ThreadRenamed, got {other:?}"),
    }
}

/// `show_file` lines parse through the reader seam into the dedicated
/// variant in both wire shapes: the owning `request_id` and the explicit
/// `null` the backend writes when no request context exists.
#[test]
fn show_file_lines_parse_through_reader() {
    let line =
        r#"{"type":"show_file","request_id":"r1","thread_id":7,"path":"/Users/dev/notes.md"}"#;
    match parse_frame(line, &DiagLogSink).expect("show_file frame parses") {
        ServerMessage::ShowFile {
            request_id,
            thread_id,
            path,
        } => {
            assert_eq!(request_id.as_deref(), Some("r1"));
            assert_eq!(thread_id, 7);
            assert_eq!(path, "/Users/dev/notes.md");
        }
        other => panic!("expected ShowFile, got {other:?}"),
    }

    let background =
        r#"{"type":"show_file","request_id":null,"thread_id":7,"path":"/Users/dev/notes.md"}"#;
    match parse_frame(background, &DiagLogSink).expect("request-less show_file parses") {
        ServerMessage::ShowFile {
            request_id,
            thread_id,
            ..
        } => {
            assert_eq!(request_id, None);
            assert_eq!(thread_id, 7);
        }
        other => panic!("expected ShowFile, got {other:?}"),
    }
}
