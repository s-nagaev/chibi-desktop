# Task: design-doc

COMPLETED
- [ ] `design/design-doc.md` exists with all 12 required sections
- [ ] Crate layout: chibi-protocol + chibi-client extraction mapped file-by-file from chibi-tui (verbatim vs adapted justified)
- [ ] Event payload mapping covers every server→client frame type from the protocol spec (request/status/delta/result/error/message/agent_event/cwd_update/thread_renamed omitted-if-absent + get_cwd/cancel/shutdown client commands)
- [ ] Frontend stack recommendation stated with trade-offs, web-version transport-agnosticism addressed
- [ ] Master-activity protocol extension defined as deferred opt-in capability (not in v1 scope)
- [ ] Settings architecture: app-level vs dotenv-file split is explicit; defaults policy matches the owner decisions listed above
- [ ] Protocol gaps (timeouts, resume, reconnect) addressed as client-side v1 work items
- [ ] Backend cleanup list (chibi repo) separate from desktop scope
- [ ] No claims contradicting the approved research reports; any discrepancy flagged explicitly
- [ ] Nothing outside design/ modified
