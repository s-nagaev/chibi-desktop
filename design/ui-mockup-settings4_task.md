# Task: ui-mockup-settings4 (Iteration 4 — owner feedback polish)

## Status
IN_PROGRESS

## Description
This is iteration 4 of the HTML mockup work. Apply the owner's feedback to the settings mockup and the iteration-3 review nits. Work ONLY in `/Users/sergio/Develop/personal/chibi-desktop/design/ui-mockup/` and update `design/ui-mockup-html_report.md` (overwrite with iteration-4 content, following the executor report template).

Read first:
- `design/backend-settings-inventory.md` (ground truth for keys)
- `design/google-cse-status.md` (Google CSE legacy rationale)
- `design/ui-mockup-settings3_task.md` (conventions used so far)
- Current mockup files in `design/ui-mockup/`

### Change set (owner decisions, MANDATORY)
1. **Remove keys entirely** from settings.html: `HIDE_MODELS`, `HIDE_IMAGINE`, `IMAGE_GENERATIONS_WHITELIST`, `PUBLIC_MODE` (telegram-paid-bot history; irrelevant for desktop).
2. **MCP defaults**: `ENABLE_MCP_SSE=true`, `ENABLE_MCP_STDIO=true`, `ENABLE_MCP_REST=true` — all three transports default-ON (overrides the previous `false` default).
3. **Memory & Context section rework**:
   - `ENABLE_INFINITE_CONTEXT` stays default ON.
   - New dropdown row **"ChromaDB Location"** (app-level control): `local` (default) / `remote`. When `local` — hide ALL remote-DB fields entirely (do not just disable). When `remote` — show the ChromaDB host/port/auth fields (map to the CHROMA_* keys from the inventory). Conditional reveal, not disable.
   - `MAX_HISTORY_TOKENS` moved to the TOP of the Memory & Context section (first row).
   - `MAX_CONVERSATION_AGE_MINUTES`: remove from the UI completely; when persisting to localStorage, write its default value `99999` (it will be removed from the backend soon).
4. **Storage section**: single dropdown `STORAGE_MODE` with ONLY `local` (default) / `redis`. NO DynamoDB option (being removed from the backend). Redis connection fields (host/port/password etc.) shown ONLY when `redis` is selected. Same conditional-reveal pattern.
5. ~~**Google Search legacy annotation**~~ — **SUPERSEDED by owner at 20:20 (see item 5b)**: annotation no longer wanted.
   **5b (FINAL, owner decision): REMOVE the Google Search fields entirely.** Delete `GOOGLE_SEARCH_API_KEY` and `GOOGLE_SEARCH_CX` rows from the Search & Web section (owner's keys were invalidated by Google ~2 months ago; API closed to new customers). Search & Web section then contains only the Jina key. Update section key-counts accordingly (108 → 106). Do NOT add Brave/Serper fields (backend does not support them yet).
6. **Preserve everything else** from iteration 3: 112-key structure minus the 4 removed keys (→ 108 keys), typed editors, per-section counters (update to 108), save bar, restart prompt, disk-conflict banner, versioned localStorage (bump version, migrate gracefully), Providers filter, themes.

### Iteration-3 review nits (fix too)
- Replace the `rgba(0,0,0,0.45)` modal scrim literal with a theme token (add `--scrim` to all 6 themes).
- Remove the dead class `path-input` (settings.html ~line 609).

## Dependencies
- `/Users/sergio/Develop/personal/chibi-desktop/design/` artifacts listed above
- Do NOT touch anything outside `design/`.

## Definition of Done
- [ ] The 4 telegram-era keys removed; grep proves zero occurrences in mockup files
- [ ] All 3 MCP toggles default ON
- [ ] ChromaDB Location dropdown with conditional reveal: remote fields fully hidden (display:none, not disabled) on local; visible on remote
- [ ] MAX_HISTORY_TOKENS is the first row of Memory & Context; MAX_CONVERSATION_AGE_MINUTES absent from UI but written as 99999 into saved settings
- [ ] Storage dropdown has exactly local/redis; Redis fields conditionally revealed
- [ ] Google keys carry Legacy badge + shutdown annotation text
- [ ] Section key-counters updated (108 total) and consistent
- [ ] Scrim tokenized across 6 themes; dead class removed
- [ ] localStorage version bumped + migration from v3 works (removed keys dropped, MAX_CONVERSATION_AGE_MINUTES=99999 injected)
- [ ] Self-contained: zero external network refs; all 6 themes still render without overflow
- [ ] Report written to `design/ui-mockup-html_report.md` (iteration-4 content, honest counts — no miscounted evidence)
