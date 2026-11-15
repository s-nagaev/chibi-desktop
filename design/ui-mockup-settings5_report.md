# Report: ui-mockup-settings5 (iteration 5 — Providers: configured keys on top)

## Model
gpt-6.1-terra (executor sub-agent)

## Actions Taken
- Read the task file, the iteration-4 report, and the current mockup sources
  (`settings.html`, `README.md`).
- Implemented the configured-first Providers grouping in `settings.html`
  (registry-driven, same design tokens, no schema change).
- Fixed the CHROMA_HOST set-chip nit (plus the identical latent bug on the
  REDIS/REDIS_PASSWORD rows, see Notes).
- Updated `README.md` (grouping behavior, seeded-count correction, interaction
  inventory).
- Verified with a 43-assertion headless-Chrome self-test (two phases plus
  regression smoke) — ALL PASS — and static scans.

## Files Created / Modified
- `design/ui-mockup/settings.html` — grouping implementation + CHROMA nit fix
- `design/ui-mockup/README.md` — settings section updated for iteration 5
- `design/ui-mockup-settings5_report.md` — this report (new file; the
  iteration-4 report `ui-mockup-html_report.md` is left untouched as history)
- `/tmp/chibi-mock-test/iter5.js` — verification harness (outside the design
  tree, mockup dir untouched by it)

## Design decisions (as required by the task)

### Ordering reacts to state: recomputed on Save (documented choice)
Group membership is recomputed **on Save** and on full rebuilds (initial load,
Reset, Reload from disk) — not on every keystroke. Live reordering while
typing would yank the row out from under the caret mid-edit. The set/default
chips *do* update live either way, so the user sees state change immediately;
only the row position settles at Save. The filter always respects the current
DOM order (rows are moved, never rebuilt), so a filtered view keeps the same
configured-first grouping — verified by assertions.

### No localStorage schema change (and why)
`STATE_VERSION` stays `4`. The feature is purely a **view order**: the set of
persisted keys and their values are untouched; the grouping is recomputed from
state on every render. Bumping the version would needlessly invalidate every
existing owner profile. Verified: persisted state after Save has the identical
key set (101 backend incl. the hidden age-limit key) and app keys as v4.

### Grouping affordance
Two quiet dividers inside the Providers card — `Configured · N` and
`Available · N` — styled from existing tokens only (`--bg-elevated`,
`--border`, `--text-faint`, `--font-mono`; no new color literals). Dividers
render only while **both** groups have rows (state) **and** both still have
visible rows (filter): a filtered view that empties one group drops the
labels instead of showing an empty group, and a section where nothing (or
everything) is configured shows a plain unpartitioned list. Border logic
handles the hidden-divider case (`.group-divider.off + .krow` restores the
separator) and the first-child case (no doubled top border under the card
edge). The section description now states the behavior.

### CHROMA_HOST set-chip nit (item 5)
`onAppEnumChanged` synced the input value but never refreshed the row, so the
row's "set" chip stayed stale after the remote prefill / local clear. Fixed by
calling `refreshRow("CHROMA_HOST")` after the sync. The same latent bug
existed for the Storage mode pair (`REDIS`, `REDIS_PASSWORD` — e.g. type a
Redis URL, switch back to local: value cleared but chip stayed "set"); both
rows are now refreshed too. All asserted in the self-test.

### Mock data
`DEEPSEEK_API_KEY` added to `SEED_BACKEND` (now 5 configured of 33 providers —
OpenAI, Anthropic, Gemini, DeepSeek, Melious — majority default), so the
grouping is visible on open. Honest caveat: because `loadState()` keeps an
existing v4 `localStorage["chibi-settings"]` as-is (and the mockup has no
"restore defaults" button), the new seed only appears on a fresh browser
profile or after clearing that storage key; on the owner's machine the
grouping works identically off whatever keys are actually set. This is
pre-existing seeding semantics, not a schema change.

## DoD Compliance
- [x] **Set provider rows render strictly above default/empty ones; each group
      alphabetically stable** — `orderedProviderKeys()` partitions on
      `isSet()` and sorts each group by key name; asserted on fresh state,
      after Save, after clear+Save, after reload, after Reset, and over a
      pre-existing v4 profile.
- [x] **Grouping reacts to fill/clear edits per the documented choice and
      survives Save→reload** — chips live, order on Save; Save→reload and
      Reset (full rebuild) both keep the grouped order (asserted).
- [x] **Search/filter respects the same ordering; counters consistent** —
      filter operates on current DOM order; dividers drop when a group is
      filtered empty and return when the filter clears (asserted with
      "gemini", "cloudflare", broad "e", and empty queries); the section
      header counter stays `33 keys · 5 set · 28 default` and divider counts
      update live (6/27 observed while typing).
- [x] **No localStorage schema change** — version stays 4, key set verified
      identical; reason stated above.
- [x] **Visible grouping affordance using existing tokens, all 6 themes
      clean** — Configured/Available dividers, token-only styling; no
      horizontal overflow in any of the 6 themes (asserted).
- [x] **CHROMA_HOST set-chip refresh nit fixed** — chip toggles with the
      remote prefill and the local clear (asserted both directions).
- [x] **README + report updated; zero external refs; no regressions on
      index/onboarding** — README updated; harness asserts zero non-file
      requests (only `file://` and inline `data:` URIs) and both other pages
      render with full DOM.

## Verification performed (evidence)
Self-test: `/tmp/chibi-mock-test/iter5.js` (puppeteer-core + system Chrome,
headless) — **43 assertions, 43 PASS, 0 FAIL**:
- **Phase A (fresh state, 11)**: 33 provider rows; dividers visible with
  counts 5/28; both groups alphabetical; set rows strictly contiguous at top;
  expected seed keys; ZHIPUAI chip appears live while typing but the row does
  **not** move before Save; divider counts update live (6/27).
- **Phase B (Save-time reordering, filter, schema, nit, 22)**: after Save
  ZHIPUAI lands in the configured group at its alphabetical position and both
  groups stay sorted; clearing GEMINI + Save drops it to the Available group
  (5/28, both sorted); filter views keep configured-above-default order and
  divider visibility follows the both-groups-visible rule; clearing the filter
  restores dividers; persisted state is still v4 with the identical key set;
  CHROMA_HOST chip ON after remote prefill / OFF after local; REDIS chip
  tracks typed value and clears on mode switch.
- **Phase C (persistence, 5)**: after Save→reload the grouping is reproduced
  from the saved state; Reset (full rebuild) keeps it; header counter
  consistent.
- **Phase D (pre-existing v4 profile, 3)**: a seeded v4 state with 6
  configured providers renders grouped and sorted on first paint, divider
  counts 6/27, and a set key outside Providers (JINA, Search & Web) still
  carries its chip.
- **Phase E (regression, 2)**: index.html and onboarding.html render; no
  horizontal overflow across all 6 themes on settings; zero page/console
  errors and zero non-file requests.

Static scans: inline JS passes `node --check`; the new CSS block contains no
color literals (only `var(--…)` tokens — the hex values elsewhere in the file
are the pre-existing theme swatch map); zero `http(s)://` references beyond
the pre-existing localhost example strings in placeholder text; the
`GOOGLE_SEARCH` grep stays clean.

Honest note on the self-test itself: three initial failures were harness
defects, not component defects, and were fixed in the harness only — a wrong
"strictly above" predicate, clicks on the save bar mid-transition (replaced
with DOM-dispatched clicks), and a phase-B fixture that (a) filled
enum/boolean keys with empty strings and (b) assumed `JINA_API_KEY` is a
Providers key when it lives in Search & Web. The one real defect the first
run exposed was the divider staleness during the initial build
(`updateProviderGrouping` read the not-yet-applied `is-set` class); fixed in
the component by deriving group membership from `isSet(state)` instead of the
rendered class.

## Notes
- `reorderProviders()` moves existing row nodes (insertBefore/appendChild) —
  input focus, secret reveal state, and per-row filter visibility survive the
  reorder; no re-render, no event-listener churn (delegated listeners anyway).
- The save-bar sits at the viewport bottom with a 0.2s transform transition;
  reordering happens within the section card only, so the Save → modal flow
  is visually unaffected.
- Divider counts are state counts (configured/available totals), not
  filtered-view counts — they describe the data, while divider *visibility*
  tracks the filtered view; this is stated in the README.
- vision-based visual inspection unavailable again; visual soundness is
  evidenced by token-only styling and the theme overflow assertions.
