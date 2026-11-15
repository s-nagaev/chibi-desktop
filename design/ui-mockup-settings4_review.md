# Review: ui-mockup-settings4

## Model
Reviewer sub-agent (runtime does not expose the model name; reviewer context only).

## Verdict
APPROVED

## Summary
Every Definition-of-Done criterion is verified by live inspection of the artifacts, not by the
report's claims: headless-Chrome DOM checks (46 assertions across a fresh-default phase, a real
v3→v4 migration across a page reload, and index.html / onboarding.html regression loads),
`node --check` on all three inline scripts, and directory-wide greps. The task's literal "108 keys"
is unreachable by construction and the executor documents the deviation honestly; the delivered
registry is internally consistent at 102 rendered rows (100 backend + 2 app-level). One cosmetic
defect (a stale section-header counter vs. row "set" chip after a live dropdown prefill) is outside
the DoD and is recorded below for the next iteration.

## Verification performed (live, independent)

### Removed keys / forbidden text
- `grep -rn` over the whole `ui-mockup/` directory: zero occurrences of `HIDE_MODELS`,
  `HIDE_IMAGINE`, `IMAGE_GENERATIONS_WHITELIST`, `PUBLIC_MODE`, `GOOGLE_SEARCH_API_KEY`,
  `GOOGLE_SEARCH_CX`; zero `TELEGRAM*`, `AWS_*`, `DDB_*`; zero `legacy` (case-insensitive) anywhere.
- `MAX_CONVERSATION_AGE_MINUTES`: no `[data-rowkey]`, absent from the rendered body and from
  `body.innerText`. The name survives only inside the inline script that implements the required
  persistence pin (`settings.html:985,988,1033` — a comment, the `HIDDEN_BACKEND_DEFAULTS` entry and
  the migration assignment) plus one README sentence. This is unavoidable: the task requires the app
  to write the key with value `99999`. Zero *user-visible* occurrences.

### Registry / counters
- 102 rows total: 100 backend keys + 2 `app-level` rows, and 102 `data-rowkey` elements in the DOM.
- Per-section headers == sidebar nav counts == DOM rows for all 10 sections; sum = 102:
  Providers 33, Model Routing 14, Behavior 11, Capabilities 10, Memory & Context 11, Storage 5,
  Search & Web 1, Image Generation 8, Scheduler 6, Advanced 3.
- Provenance footer reads "100 backend keys + 2 app-level controls (102 rows) · mirrors chibi
  config_generator.py DEFAULT_CONFIG · DynamoDB removed …". Search & Web renders exactly one row
  (`JINA_API_KEY`), header "1 keys · 0 set · 1 default".

### Owner change set (item by item)
- **MCP**: `ENABLE_MCP_SSE`, `ENABLE_MCP_STDIO`, `ENABLE_MCP_REST` all `checked === true` in the
  rendered DOM (the old STDIO disclaimer text is gone).
- **Memory & Context**: registry order asserted on the DOM;
  `MAX_HISTORY_TOKENS` is the first row (then `ENABLE_INFINITE_CONTEXT` (ON),
  `CHROMA_LOCATION`, `CHROMA_HOST`, `CHROMA_PORT`, `CHROMA_HISTORY_RETENTION_DAYS`,
  `MEMORY_SEARCH_LIMIT`, `EMBEDDING_FUNCTION`, `EMBEDDING_MODEL`, `BATCH_TOKEN_LIMIT`,
  `REACTIVE_CONTEXT_RECOVERY`).
- **ChromaDB Location**: `<select>` with exactly `local`/`remote`, default `local`. On `local`:
  `CHROMA_HOST`/`CHROMA_PORT` `style.display="none"` + `cond-hidden` + `offsetParent === null`
  (hidden, not disabled). On `remote`: both revealed and `CHROMA_HOST` prefilled with
  `http://localhost:8000`. Switching back to `local` re-hides and clears `CHROMA_HOST`.
- **Storage**: `<select>` with exactly `local`/`redis`, default `local` (no DynamoDB option).
  `REDIS`/`REDIS_PASSWORD` hidden on `local`; on `redis` revealed; typing values and switching back
  to `local` clears both inputs (verified live).
- **Item 5b (Google removal)**: both rows deleted, no Legacy chip, no shutdown annotation, no
  Brave/Serper rows, no dead `.legacy-*` CSS, and the `.legacy` flag path is gone from the row
  builder. The section description carries no Google mention.
- **Filter safety**: with the delegated filter handler driven on the Memory section, a query that
  matches a `cond-hidden` row keeps that row at `display:none` (it can never resurface); the
  no-match hint toggles correctly for genuinely empty result sets.

### Persistence and migration (real Chrome, real localStorage)
- Save writes `chibi-settings` with `v:4`, 101 backend keys, `MAX_CONVERSATION_AGE_MINUTES:"99999"`,
  zero `GOOGLE_*` / `HIDE_*` / `PUBLIC_MODE` / `IMAGE_GENERATIONS_WHITELIST` keys, and
  `app {fontSize, fontFamily, backendBin, chromaLocation, storageMode}`; the restart modal opens.
- v3→v4 across a reload over a seeded v3 payload carrying stale `GOOGLE_SEARCH_API_KEY` /
  `GOOGLE_SEARCH_CX`, `MAX_CONVERSATION_AGE_MINUTES:"30"`, `CHROMA_HOST:"http://chroma.host:9999"`,
  `REDIS:"redis://r.example:6379/2"`, `REDIS_PASSWORD`, `TEMPERATURE:"0.7"`, `fontSize:15`:
  stale keys dropped from both the state and the DOM, age pinned to `99999`, Location/Mode derived
  `remote`/`redis` with those rows revealed and the stored values intact in the inputs, app prefs
  (`15 px`, serif, custom bin) and unrelated backend values preserved, and a subsequent Save writes a
  clean v4 state. Row count stays 102.

### Iteration-3 nits
- `--scrim` defined in exactly 6 theme blocks (light variant differs deliberately) and consumed via
  `var(--scrim)` by the single `.modal-overlay`; computed style resolves per theme; no hardcoded
  scrim literal remains anywhere.
- `path-input` has zero occurrences; no new colour literals were introduced in `settings.html`
  component CSS (`--warning`/`--warn-*` tokens retained and still used by the banner and onboarding).

### Regression / self-containment / scope
- All three inline scripts pass `node --check`.
- Zero external network references: the only absolute URLs are `w3.org` xmlns, a `data:image/svg+xml`
  chevron, and localhost example values inside placeholders/descriptions. All `src`/`href` point at
  sibling files or `#`.
- `index.html` (title "chibi — Refactor stdio transport") and `onboarding.html` ("chibi — Welcome")
  render fully with the shared-file changes, resolve `--scrim`, and have zero horizontal overflow;
  `settings.html` has zero overflow in all six themes.
- No duplicate element ids; `git status` shows only `?? design/` — nothing outside `design/` was
  touched (the whole `design/` tree is still untracked).

## Issues

1. **[cosmetic, outside the DoD] Row "set" chip not refreshed when the app-level dropdown prefills a
   dependent field.** `settings.html` (app-enum branch of the `root` `change` listener, ~line 1660):
   the handler calls `refreshRow(adef.k)` only for the app row, while `onAppEnumChanged` /
   `syncBackendInput` change `CHROMA_HOST` (and clear `REDIS`/`REDIS_PASSWORD`) without refreshing
   those rows. Repro: fresh state → Memory & Context → ChromaDB Location = `remote`: the row shows
   `http://localhost:8000` and the header reads "11 keys · 2 set · 9 default", but only
   `CHROMA_LOCATION` carries the `set` chip. Any edit to the field, or Reset / Reload from disk
   (which rebuilds and refreshes every key), makes it consistent. The reverse direction leaves a
   stale chip on a hidden row (invisible, harmless). Same defect family the report says was found and
   fixed for the app row — the fix was applied to one of the two affected rows.

2. **[report accuracy, non-blocking]** The report's evidence section states there is "no Custom
   Search text anywhere"; `README.md:128` does contain the sentence "the Google Custom Search key and
   cx are removed entirely" (changelog rationale, no key names). Overstated claim; the deliverable is
   unaffected.

3. **[task file staleness, non-blocking]** The DoD line "Section key-counters updated (108 total)"
   and the "Google keys carry Legacy badge + shutdown annotation text" box contradict the owner's
   later decisions (DynamoDB keys dropped, Google rows deleted entirely). The executor's honest-counts
   derivation (112 − 4 telegram-era − 1 age − 5 DynamoDB − 2 Google = 100 backend + 2 app-level = 102)
   matches the delivered artifact and the parent's own expectation; the task file needs updating, not
   the mockup.

## Recommendations

- Next iteration (one-line fix): in the app-enum branch, refresh the dependent rows too, e.g. after
  `applyConditionalVis()` loop `(adef.conditional || []).forEach(refreshRow)`; alternatively make
  `syncBackendInput(key)` call `refreshRow(key)`.
- Correct the report's "no Custom Search text anywhere" sentence to name the single README changelog
  mention.
- PM to update the task file's DoD (108 → 102 / documented composition) and to delete the superseded
  Legacy-annotation box.
- Owner question (not a defect): `FILE_STORAGE` still offers `telegram` as a value with `telegram` as
  its default, faithful to `config_generator.py:175` and `chibi/config/app.py:122`. It is the only
  remaining Telegram-flavoured string in the UI; worth a deliberate confirmation that the desktop
  editor keeps mirroring the backend here.
