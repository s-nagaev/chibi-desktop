# Task: UI Mockup Iteration 5 — Providers: configured keys on top

## Status
IN_PROGRESS

## Description
Iteration 5 of the mockup in `/Users/sergio/Develop/personal/chibi-desktop/design/ui-mockup/` (ground truth: `backend-settings-inventory.md`, current editor: `settings.html`, v4 localStorage). Owner request: in the **Providers** section, lift **filled (set) provider keys** to the top so the owner sees his active providers first, without scrolling through empty ones.

Requirements:
1. Within the Providers section only: rows whose value is **set** (non-empty, non-default secret/URL present) render **above** rows that are at default/empty. Stable secondary sort (alphabetical by display name) inside each group.
2. Ordering must react to state changes: when a row is filled or cleared via draft edits, its group membership updates (live during editing OR recomputed on Save — executor's choice; pick one, document it, and keep the filter/search behavior consistent: filtered views must respect the same ordering).
3. Persisted state (`localStorage["chibi-settings"]`) stays schema-identical to v4 — this is a **view-order** concern only. Do NOT bump the storage version unless truly required; if no bump, state the reason in the report.
4. Add a small section-level control/hint making the grouping visible (e.g. a subtle "Configured first" chip or group dividers "Configured" / "Available") — keep it native and quiet, matching existing design tokens.
5. Fix the known one-line nit while touching the section: CHROMA_HOST "set" chip must refresh when the live prefill happens (ChromaDB Location → remote).
6. Update `README.md` (structure/behavior notes) and the report (iteration-5 section, honest counts).

Constraints: files under `design/ui-mockup/` only; zero external network references; all 6 themes keep working (no new color literals — reuse tokens); index.html/onboarding.html must not regress; mock data should include a realistic mix (several providers filled, majority default) so the grouping is visible on open.

## Dependencies
- `design/backend-settings-inventory.md` (providers key list)
- `design/ui-mockup/settings.html` (v4 editor), `design/ui-mockup/README.md`
- `design/ui-mockup-html_report.md` (previous iteration state)

## Definition of Done
- [ ] Set provider rows render strictly above default/empty ones; each group alphabetically stable
- [ ] Grouping reacts to fill/clear edits per the documented choice and survives Save→reload
- [ ] Search/filter respects the same ordering; counters (N keys · X set · Y default) remain consistent
- [ ] No localStorage schema change (or a justified, migration-safe one, documented)
- [ ] Visible grouping affordance (chip or dividers) using existing tokens, all 6 themes clean
- [ ] CHROMA_HOST set-chip refresh nit fixed
- [ ] README + report updated; zero external refs; no regressions on index/onboarding
