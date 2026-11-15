# Report: design-doc

## Model
Melious / glm-5.3-flash (executor)

## Actions Taken
- Loaded `executor_workflow_skill.md`; read the task file and all six source artifacts
  in full: `stdio-research-synthesis_report.md`, `tui-stdio-exploration_report.md`,
  `backend-stdio-exploration_report.md`, `ui-mockup/README.md`,
  `backend-settings-inventory.md`, `google-cse-status.md`, plus `design/plan.md`.
- Verified specific chibi-tui claims read-only (allowed by the task): module line
  counts (protocol.rs 966, backend_client.rs 968, request_pipeline.rs 1314,
  backend_store.rs 133, backend_settings.rs 1814, backend_install.rs 1270, diag.rs 583,
  live.rs 1046, backend.rs 186, history.rs 895, model.rs 255 — all match the research),
  `Submitted` public fields (request_id/thread_id/prompt exactly three),
  `BackendEvent` variant shapes, `ClientCapabilities` fields, zero `thread_renames`
  matches in protocol.rs/backend_client.rs, and fixture counts (chibi-tui 12, chibi 14).
- Wrote `/Users/sergio/Develop/personal/chibi-desktop/design/design-doc.md` with all
  12 required sections plus two appendices (flagged divergences; open questions for
  the owner). No other files touched; chibi/chibi-tui untouched.

## Files Created / Modified
- `/Users/sergio/Develop/personal/chibi-desktop/design/design-doc.md` (the deliverable)
- `/Users/sergio/Develop/personal/chibi-desktop/design/design-doc_report.md` (this report)

## DoD Compliance
- [x] `design/design-doc.md` exists with all 12 required sections (Overview; Workspace/crate
  layout; Event flow; Frontend stack; Backend lifecycle; Settings architecture; Theme
  architecture; Subagent panel + master-activity; Protocol gaps; Backend cleanup; Web version;
  Testing strategy)
- [x] Crate layout: chibi-protocol + chibi-client extraction mapped file-by-file with
  verbatim-vs-adapted justification per module, grounded in synthesis §4.1 (section 2)
- [x] Event payload mapping covers every server→client frame: ready, status, delta, result,
  error (request-scoped and global), message, agent_event, cwd_update, thread_renamed
  (documented as not delivered in v1, slot reserved), plus master_activity as the deferred
  proposal; client commands send_request/cancel_request/get_cwd/shutdown_backend map to
  request/cancel/get_cwd/shutdown frames (sections 3.2, 3.3)
- [x] Frontend recommendation: Svelte 5 + TS + Vite, with vanilla-TS and React trade-offs;
  web-version transport-agnosticism via a ChibiTransport interface (section 4)
- [x] Master-activity extension defined as a deferred opt-in capability (`master_activity`
  flag + new frame, protocol stays v1, additive revision), not in v1 scope; UI slot ships
  wired to honest v1 signals (section 8)
- [x] Settings split explicit: app-level (theme, fontSize, font family, binary path) in Tauri
  store vs 100-key dotenv editor over backend_settings.rs engine with the 2 app-level
  dropdown controls; defaults policy matches owner decisions (FILESYSTEM_ACCESS,
  ENABLE_INFINITE_CONTEXT, all three MCP transports ON, MAX_CONVERSATION_AGE_MINUTES
  hidden+99999, no Google CSE keys, Storage local/redis, Chroma local/remote) (section 6)
- [x] Protocol gaps as client-side v1 work items: per-request timeout/stall detection,
  no-resume mitigation with explicit re-submit policy, reconnect via app-level fresh
  connect with PATH-prepend fix, global-error surfacing, auth not needed while child
  process (section 9)
- [x] Backend cleanup list separate from desktop scope (section 10)
- [x] No contradictions with the research; divergences explicitly flagged (Appendix A:
  MCP defaults, master-activity mechanism vs mockup note, thread_renames posture,
  hardcoded server.version, mockup states exceeding protocol, stale TUI timeout doc)
- [x] Nothing outside design/ modified

## Notes
- Two judgment calls surfaced as owner questions rather than silently decided
  (Appendix B): TUI history import (v1 = own persistence, no import) and shared vs
  separate backend.json store (v1 = desktop-scoped with first-run TUI fallback probe).
- The frontend stack recommendation (Svelte 5) is the plan's deferred open question,
  answered in section 4 and echoed in Appendix B for owner visibility.
- All file/line references were taken from the research reports (primary source);
  read-only verification of chibi-tui confirmed every spot-checked claim with no
  discrepancies found.
