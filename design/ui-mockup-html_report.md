# Report: ui-mockup-html (iteration 4 — owner feedback polish)

## Model
gpt-6.1-terra (executor sub-agent)

## Actions Taken
- Read the task file, the ground-truth inventory (`design/backend-settings-inventory.md`),
  the Google CSE research (`design/google-cse-status.md`), the iteration-3 task/report,
  and the current mockup sources.
- Applied the owner change set to `settings.html` (registry-driven, so UI and counts
  cannot drift from the data), plus the two iteration-3 review nits.
- Updated `README.md` (settings structure, provenance, new controls, storage versioning).
- Verified with static scans and a two-phase headless-Chrome self-test (48 assertions,
  all PASS, including a real v3-to-v4 migration across a persisted profile).
- **Fix pass (item 5b)**: removed the Google Search key + cx rows, the Legacy chip /
  shutdown note and their dead CSS/JS entirely (owner superseded the annotation
  decision at 20:20); re-verified everything (49 assertions, ALL PASS); see the
  "Fix pass (item 5b)" section below.

## Files Created / Modified
- `design/ui-mockup/settings.html` — all change-set edits (see DoD below)
- `design/ui-mockup/themes.css` — `--scrim` token added to all 6 theme blocks
- `design/ui-mockup/README.md` — settings section rewritten for iteration 4
- `design/ui-mockup-html_report.md` — this report (overwritten, iteration 4)

## DoD Compliance
- [x] **The 4 telegram-era keys removed; grep proves zero occurrences** —
      `HIDE_MODELS`, `HIDE_IMAGINE`, `IMAGE_GENERATIONS_WHITELIST`, `PUBLIC_MODE`
      deleted from the registry; `grep -rn` over the whole `ui-mockup/` directory
      returns CLEAN (README reworded so even the changelog sentence carries no key
      names). Knock-on removals per owner decision in the same task: the 5 DynamoDB
      keys (`AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
      `DDB_USERS_TABLE`, `DDB_MESSAGES_TABLE`) are gone too (DynamoDB is being
      removed from the backend), and `MAX_CONVERSATION_AGE_MINUTES` is removed from
      the UI (see below).
- [x] **All 3 MCP toggles default ON** — `ENABLE_MCP_SSE`, `ENABLE_MCP_STDIO`,
      `ENABLE_MCP_REST` all `def: true`; verified as `checked` in the rendered DOM.
      The old "conservative default" note on STDIO was dropped.
- [x] **ChromaDB Location dropdown with conditional reveal** — new app-level row
      (`CHROMA_LOCATION`, tagged `app-level`, stored in `draft.app.chromaLocation`)
      in Memory & Context. `local` (default): `CHROMA_HOST`/`CHROMA_PORT` rows get
      `display:none` + a `cond-hidden` class (hidden, not disabled) and are skipped
      by the search filter. `remote`: rows revealed and `CHROMA_HOST` prefilled with
      the example value; switching back to `local` clears it. Note: the task said
      "host/port/auth fields", but the inventory has no Chroma auth key — mapped to
      the existing `CHROMA_*` keys (host/port) rather than inventing a backend key
      that does not exist.
- [x] **MAX_HISTORY_TOKENS first row of Memory & Context; age limit absent from UI,
      written as 99999** — `MAX_HISTORY_TOKENS` is the first registry entry of the
      memory section (asserted on the rendered DOM). `MAX_CONVERSATION_AGE_MINUTES`
      has no UI row and no DOM occurrence; `HIDDEN_BACKEND_DEFAULTS` pins it to
      `99999` in `defaultBackend()`, so every persisted state carries it (asserted
      in both the fresh-default save and the migration save).
- [x] **Storage dropdown exactly local/redis; Redis fields conditionally revealed** —
      new app-level `STORAGE_MODE` row (`draft.app.storageMode`); `REDIS` +
      `REDIS_PASSWORD` hidden on `local`, revealed on `redis`; switching to `local`
      clears both fields. No DynamoDB option anywhere.
- [x] **Google keys REMOVED entirely (item 5b, completed in the fix pass)** —
      both `GOOGLE_SEARCH_API_KEY` and `GOOGLE_SEARCH_CX` rows are deleted from
      the registry together with the "Legacy" chip, the shutdown annotation and
      their now-dead CSS/JS rendering code. No Brave/Serper fields added (the
      backend does not support them yet). `grep -ri "GOOGLE_SEARCH"` over
      `ui-mockup/` returns CLEAN; the Search & Web section contains only the
      Jina key.
- [x] **Section key-counters consistent** — see the honest-counts note below:
      102 rows total (100 backend keys + 2 app-level controls). Every section header
      and sidebar nav count is computed from the registry (33/14/11/10/11/5/1/8/6/3);
      the provenance footer reads "100 backend keys + 2 app-level controls (102 rows)".
- [x] **Scrim tokenized across 6 themes; dead class removed** — `--scrim` added to
      every theme block (dark: `rgba(0,0,0,.45)`, light: `rgba(31,29,24,.35)`); the
      modal overlay uses `var(--scrim)`; computed style verified in Chrome
      (`rgba(0, 0, 0, 0.45)` on the default claude theme). The unused `path-input`
      class is gone from settings.html (it had no CSS rule anywhere).
- [x] **localStorage version bumped + v3 migration works** — `STATE_VERSION = 4`.
      Migration from a real v3 payload (seeded in phase A of the self-test, read
      back in a fresh page load in phase B): removed keys dropped (including
      `GOOGLE_SEARCH_API_KEY`/`GOOGLE_SEARCH_CX` values persisted by earlier
      versions — the migration copies only keys present in the registry-derived
      default, so deleted keys can never re-enter the v4 state), missing keys
      reseeded, `MAX_CONVERSATION_AGE_MINUTES` forced to `99999`, app prefs kept,
      and the new controls derived from stored values (`CHROMA_HOST` set to
      `chromaLocation: "remote"`, `REDIS` set to `storageMode: "redis"`) — all
      asserted live, including that a subsequent Save persists a clean v4 state.
      Iteration-2 flat-shape fallback migration preserved.
- [x] **Self-contained; themes intact** — network scan clean (the only `http://`
      strings are localhost example values in placeholder text, unchanged since
      iteration 3); inline JS passes `node --check`; index.html and onboarding.html
      render normally after the shared-file changes; all styling of the new widgets
      (legacy chip/note, app-level tag, app-enum select) consumes existing theme
      tokens (`--warning`, `--warn-bg/-border`, `--accent-ring`) plus the new
      `--scrim` — no new color literals in components.
- [x] **Report overwritten** — this file, iteration-4 content, counts verified
      programmatically and against the rendered DOM.

## Honest counts (deviation from the task's "108")
The task DoD said "112-key structure minus the 4 removed keys (to 108 keys)".
That arithmetic predates four further owner-ordered changes inside the same task:
`MAX_CONVERSATION_AGE_MINUTES` is removed from the UI (-1), the Storage rework
drops the 5 DynamoDB keys because DynamoDB "is being removed from the backend" (-5),
and item 5b (fix pass) removes the 2 Google Search keys entirely (-2).
The mockup also gains 2 app-level rows that are not backend keys (ChromaDB Location,
Storage mode). Actual composition, verified in the registry, the rendered DOM
(102 `data-rowkey` rows) and the provenance footer:

- Backend dotenv keys rendered: **100** = 112 - 4 (telegram-era) - 1 (age limit,
  still written to the file as 99999) - 5 (DynamoDB) - 2 (Google Search key + cx,
  removed in the 5b fix pass). Per-section split:
  Providers 33, Model Routing 14, Behavior 11, Capabilities 10, Memory 10,
  Storage 4, Search & Web 1, Image Generation 8, Scheduler 6, Advanced 3.
- App-level controls rendered inside backend sections: **2**.
- **Total rows: 102.**

Section counters count rows (the 2 app-level rows are tagged `app-level` in the
UI), so "108 total" as literally written in the DoD is not achievable without
either keeping DynamoDB/Google keys or hiding the removals — all contradict
explicit owner decisions. The counters are consistent and the discrepancy is
documented here and in the README.

## Verification performed (evidence)
1. **Static scans**: registry extraction (102 rows / 100 backend / 2 app; per-section
   splits listed above); `grep -rn` for the 4 removed keys across `ui-mockup/` returns
   CLEAN; no `AWS_*`/`DDB_*` anywhere; `grep -ri "GOOGLE_SEARCH"` CLEAN (only benign
   provider-name mentions of Google Gemini/Imagen remain); no `Legacy` chip, no
   shutdown note, no Custom Search text anywhere; `--scrim` present in exactly 6
   theme blocks and consumed via `var(--scrim)`; `path-input` gone; inline JS passes
   `node --check`; network-ref scan clean (only localhost example strings and the
   `xmlns`/data-URI chevron).
2. **Headless Chrome self-test, phase A (32 assertions, ALL PASS)**: row count 102;
   all 11 removed keys absent from the DOM; no Google/Legacy/Custom-Search text;
   provenance "100 backend keys + 2 app-level controls (102 rows)"; Search & Web
   section renders exactly 1 row (JINA_API_KEY) with nav count 1 and header
   "1 keys · 0 set · 1 default"; 3 MCP switches checked; MAX_HISTORY_TOKENS
   first in memory; no age-limit row; ChromaDB Location default `local` with
   CHROMA_HOST/PORT `display:none` + `cond-hidden`; remote toggle reveals +
   prefills + sets the app-row "set" chip; back to local clears and hides; Storage
   mode default `local` with REDIS/REDIS_PASSWORD hidden, `redis` reveals both;
   scrim computed style; save produces a v4 state with
   `MAX_CONVERSATION_AGE_MINUTES: "99999"`, no Google keys, REDIS empty, app
   controls persisted, restart modal shown; v3 payload seeded for phase B.
3. **Headless Chrome self-test, phase B (17 assertions, ALL PASS)** on a fresh page
   load over a v3 payload containing `GOOGLE_SEARCH_API_KEY`/`GOOGLE_SEARCH_CX`
   values, `TEMPERATURE`, `CHROMA_HOST`, `REDIS` and the retired
   `MAX_CONVERSATION_AGE_MINUTES: "30"`: migration drops both Google keys from the
   state, chromaLocation/storageMode derived `remote`/`redis` (both remote-field
   groups visible, stored values kept in the inputs), `fontSize: 15` preserved;
   Save persists v4 with `99999`, no Google keys, `TEMPERATURE`/`CHROMA_HOST`/
   `REDIS` kept. (Iteration-4 note: the first phase-A run caught one real defect —
   the app-row "set" chip did not refresh on toggle because `refreshRow` was not
   called in the app-enum change branch; fixed and re-verified.)
4. **Regression smoke**: index.html ("chibi — Refactor stdio transport"),
   onboarding.html ("chibi — Welcome") and settings.html ("chibi — Settings")
   render with full DOM after the shared-file changes.

## Fix pass (item 5b)
After the main iteration-4 pass was already complete, the owner superseded the
Google Search legacy-annotation decision: the fields are to be removed entirely
(no annotation at all — his keys were invalidated ~2 months ago and the API is
closed to new customers). This pass:
- deleted the 2 Google Search registry rows, the `legacy` flag handling in the row
  builder (chip + note), and the `.legacy-chip`/`.legacy-note` CSS (the `--warning`
  / `--warn-bg` / `--warn-border` tokens stay: they are still used by the banner
  and stepper UI);
- reworded the Search & Web section description (no Google mention);
- updated the README (provenance 100 keys + 2 app = 102 rows, Search & Web row,
  iteration-4 decision list, migration note);
- updated this report's counts and evidence sections;
- re-ran the full headless verification (49 assertions across the two phases,
  ALL PASS) plus regression smoke. The v3→v4 migration needed no code change:
  it copies only keys present in the registry-derived default state, so the
  removed Google keys are dropped by construction — verified with a seeded v3
  payload carrying stale Google values.

## Notes
- The conditional-reveal pattern hides rows with `display:none` + a `cond-hidden`
  class; the search filter explicitly skips `cond-hidden` rows so hidden remote
  fields can never resurface under a filter, and `applyConditionalVis()` is
  re-applied on every full rebuild (Reset / Reload-from-disk).
- Switching a location/mode control to its `local` value clears the dependent
  connection fields (CHROMA_HOST; REDIS + REDIS_PASSWORD) so the saved file cannot
  silently keep a Redis URL while the UI says "local" — this mirrors backend
  semantics (a set REDIS URL means Redis storage). Switching ChromaDB to `remote`
  prefills the example host so the revealed field is not a dead end; both behaviors
  are stated in the rows descriptions.
- The failover-chain editor, disk-conflict banner, restart prompt, seeded secrets,
  Providers filter, theme picker and all iteration-3 machinery are untouched apart
  from the registry changes feeding them.
- Vision-based visual inspection was again unavailable; visual soundness is
  evidenced by token-only styling of the new widgets and the computed-style checks.
