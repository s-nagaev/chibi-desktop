# Review: design-doc

## Model
Reviewer sub-agent (owner policy default reviewer class; model not self-reported)

## Verdict
APPROVED

## Summary
`design/design-doc.md` fulfils every Definition of Done item: all 12 required sections are
present, the crate extraction is mapped module by module with a verbatim/adapted verdict and
justification, the event-payload table covers every protocol-v1 frame plus the client command
surface, the frontend recommendation and web-transport boundary are explicit, the
master-activity extension is defined as a deferred opt-in capability outside v1, the settings
split and the owner default policy match the approved artifacts, the client-side gap list and
the separate backend-cleanup list are present, and no claim contradicts the approved research.
Live verification against the source artifacts, the mockup and the two repos confirmed the
document's factual references with no discrepancies; the issues below are wording-level and do
not affect any DoD criterion.

## Verification performed (independent, against sources)

Verified against the approved research: `stdio-research-synthesis_report.md` (protocol spec §2,
gaps §3, recommendations §4), `ui-mockup/README.md`, `backend-settings-inventory.md`,
`google-cse-status.md`, and read-only checks in `chibi-tui`.

- Sections 1–12 + Appendix A/B all present (headings confirmed at lines 12, 51, 155, 258, 333,
  401, 481, 515, 596, 659, 681, 699, 735, 756).
- Frame coverage: `ready`, `status`, `delta`, `result`, `error` (request-scoped and global),
  `message`, `agent_event`, `cwd_update`, `thread_renamed` (explicitly not delivered, slot
  reserved), plus the deferred `master_activity` (doc §3.2); client commands
  `request`/`cancel`/`get_cwd`/`shutdown` plus `initialize` at connect (§3.3). Matches the spec
  in synthesis §2.3/§2.4 exactly (payload fields, `retry_after`/`cause`, `thread_id` on
  `delta`, global `error` with `request_id: null`).
- chibi-tui line counts quoted in the doc verified exactly: protocol.rs 966, backend_client.rs
  968, request_pipeline.rs 1314, backend_store.rs 133, backend_settings.rs 1814,
  backend_install.rs 1270, diag.rs 583, live.rs 1046, backend.rs 186, history.rs 895,
  model.rs 255.
- Fixture counts verified: chibi-tui `tests/fixtures/ide_protocol/` = 12 files, chibi = 14, and
  no `thread_renamed` fixture in chibi-tui (consistent with §2.1 and Appendix A).
- `thread_renames`: zero matches in chibi-tui `src/` (grep) — the doc's "verified: zero
  matches" claim holds. `ClientCapabilities` has exactly five flags (thoughts, subagents,
  background_messages, cwd_updates, streaming), no `thread_renames` (protocol.rs:105).
- `app::Submitted` has exactly the three public fields the doc claims (request_id, thread_id,
  prompt — app.rs:610-617). `BackendEvent` carries numeric `request_id: u64` stand-ins,
  `QueueDrain`, and `MockBackend` as described; `BackendEvent::Disconnected` is only ever
  matched, never constructed, so the "exists but never emitted" claim holds.
- `backend_settings.rs` REGISTRY: group header comments total 79 rows across 8 groups
  (31/2/3/14/18/3/3/5) — matches "the TUI's 79-key REGISTRY".
- `SHUTDOWN_TIMEOUT` = 5 s (backend_client.rs:40), `SPAWN_DEATH_GRACE` = 500 ms (:44),
  `connect_with_bin_dir` present (live.rs:79) — matches §5.
- Mockup: `settings.html` SECTIONS parses to 102 rows = 100 backend keys + 2 app-level rows,
  with per-section row counts providers 33, routing 14, behavior 11, capabilities 10,
  memory 11, storage 5, search 1, imagegen 8, scheduler 6, advanced 3 — matches §6.2. The
  `themes.css` structure matches §7 (`:root` + `html[data-theme="claude"]`, six `data-theme`
  blocks, `color-scheme` per theme), and the `--syn-*` token set matches the README.
- Defaults policy verified against the inventory and synthesis: template MCP defaults are
  SSE true / STDIO false / REST false; the TUI generation path forces STDIO only; the stdio
  runner forces `FILESYSTEM_ACCESS=true` at runtime. §6.3 and Appendix A state this correctly.
- CSE memo facts match §6.3/§10 (closed to new customers, shut down 2027-01-01).
- Constraints: zero em dashes and zero banned AI-tell words in the deliverable; no emoji.
- Scope: `git status` in `chibi` and `chibi-tui` shows no modification of tracked files;
  `chibi-desktop` shows only the untracked `design/` tree, and the only new files inside it
  are `design-doc.md` and `design-doc_report.md`.

## Issues
- (minor, internal consistency) Appendix A states that the mockup's "queued counts" exceed
  what `agent_event` frames can express, but §8.1 derives an aggregate queued count from
  `total` minus started rows. The unrepresentable part is the mockup's per-row `queued` chip,
  not the aggregate count, and that per-row case is not listed in §8.1 alongside
  error/Retry. Wording only; the normative behavior in §8.1 is correct.
- (minor, clarity) §6.1 enumerates the app-level settings (theme, font size, font family,
  binary path, window preferences) without the Storage mode and ChromaDB Location dropdown
  selections, while §6.2 calls those two "app-level controls". The task lists them as
  app-level settings that live in the app config. The split is still explicit and the mockup
  ground truth allows the placement, but the document does not state where the two
  dropdown selection values persist.
- (minor, wording) §6.2 says "the 100-key / 10-section set" and then enumerates per-section
  numbers that sum to 102 (they are row counts including the two app-level rows). The
  accompanying sentence distinguishes keys from controls, so no source is contradicted, but
  the sentence reads as if 100 = the listed sum.
- (minor, omission) §2.2 says `arboard` stays in chibi-tui and does not enter the desktop
  tree, while the mockup requires clipboard actions (code copy, copy path). The desktop's
  clipboard mechanism is not named anywhere.

## Recommendations
None required for approval. If a light polish pass is wanted before the owner signs off:
drop "queued counts" from the Appendix A bullet and instead name the per-row `queued` chip in
§8.1; add one sentence to §6.1 placing the Storage mode and ChromaDB Location selection state
in the app config; restate §6.2's parenthetical as "102 rows across 10 sections (100 backend
keys plus 2 app-level controls)"; mention the clipboard path (Tauri clipboard plugin) in §2.3
or §7.
