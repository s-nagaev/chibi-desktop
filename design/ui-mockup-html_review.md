# Review: ui-mockup-settings3 (iteration 3 — settings rebuilt on the real backend inventory)

## Model
deepseek-v4.1-flash (reviewer sub-agent)

## Verdict
APPROVED

## Summary
Verified against the task's Definition of Done on the real files, not on the report: `settings.html`
was driven in headless Chrome (Chrome 157, `file://`, `--allow-file-access-from-files`) by two
independent harnesses of my own (64 + 18 scripted assertions), plus static key-registry extraction,
token-coverage analysis, contrast math and cross-theme pixel differencing. All 11 DoD items hold:
112 dotenv keys in 10 sections matching `backend-settings-inventory.md` key-for-key and
type-for-type, the full typed-editor set (secret/bool/enum/failover/int/float/path/csv/multiline),
working search + per-section "N keys · X set · Y default" indicators, save/reset/persistence with
restart-prompt and disk-conflict mocks, both owner-forced defaults ON with `ENABLE_MCP_STDIO` at the
backend default, zero Telegram keys, all six themes restyling every new control, the three
iteration-2 nits fixed, and no regression to chat or onboarding. Remaining findings are
report-precision nits and one dead class; none breaks a DoD item.

## Verification performed (evidence)

Method: my own harnesses, separate from the executor's, live against the artifacts; no design file was
modified (temporary probe/screenshot files were created and removed, `design/ui-mockup/` is back to
its 7 files).

### DoD 1 — 10 dotenv sections + Backend runtime + Appearance, keys/types/examples per inventory — PASS
- Registry parsed from the live DOM: 112 rows, 112 unique `data-rowkey`, in exactly 10 sections —
  providers 33, routing 14, behavior 12, capabilities 10, memory 11, storage 9, search 3, imagegen 8,
  scheduler 6, advanced 6.
- Spot-checks against the inventory all match: providers word-for-word with §2+§3 (`OPENAI`…`ENTRIM`
  = 27, `CLOUDFLARE_API_KEY` + `CLOUDFLARE_ACCOUNT_ID`, `CUSTOMOPENAI_API_KEY`, `CUSTOMOPENAI_URL`,
  `SUNO_API_ORG_API_KEY`, `ELEVEN_LABS_API_KEY`); routing carries `DEFAULT_PROVIDER/MODEL`,
  `FAILOVER_CHAIN_MASTER/SUBAGENT`, STT/TTS/VISION/OCR/MODERATION rows; imagegen exactly the 8 §9
  keys with the inventory defaults (`0`, `1`, `auto`, `16:9`, `1536x1024`, `2K`, `2K`, `1664*928`);
  scheduler all 6 §18 keys with §18 defaults (`true/false/false/900/3600/true`).
- Defaults cross-checked against §4/§4.1/§5/§6/§8/§11: `TEMPERATURE 1.0`, `MAX_TOKENS 32000`,
  `RETRIES 3`, `TIMEOUT 180`, `BACKOFF_FACTOR 0.5`, `CHROMA_PORT 8000`, `MEMORY_SEARCH_LIMIT 5`,
  `BATCH_TOKEN_LIMIT 30000`, `MAX_HISTORY_TOKENS 200000`, `MAX_CONVERSATION_AGE_MINUTES 360`,
  `DELEGATE_TASK_TIMEOUT 600`, `FILE_STORAGE telegram`, `EMBEDDING_FUNCTION LOCAL`,
  `~chibi-bot/{data,home,skills}` paths. No invented keys, no renamed keys.
- App-level cards present and visually distinguished: Backend runtime, Appearance, About — each with
  an `app-level` `lvl-tag` and `border-style: dashed` via `.card.app-card`; 13 sidebar nav targets,
  all resolving.

### DoD 2 — all typed-editor kinds — PASS
Live counts in the rendered DOM: 36 secret inputs (all `type=password` at rest), 36 reveal buttons,
36 paste buttons, 17 bool switches, 8 dotenv selects (6 canonical enums + 2 failover) plus the
app-level font select, 4 path editors (all with a populated `datalist`), 4 csv editors, 1 multiline
`LLM_ROLE` textarea. Behaviour: reveal flips to `text` and re-masks on `focusout`; Paste fills the
field (clipboard API with mock fallback on `file://`); int/float reject non-numeric, out-of-range
(`TEMPERATURE=5` → "Maximum is 2", `CHROMA_PORT=99999`, `IMAGE_N_CHOICES=9`) and non-integer input,
and an invalid row blocks Save; the failover select reveals a chain input pre-filled from the
inventory example (`melious/glm-5.3, deepseek/deepseek-chat`) and hides it again on `auto`.

### DoD 3 — Providers search + per-section count indicator — PASS
Filter: `gemini` → exactly 1 visible row (`GEMINI_API_KEY`), nonsense → `.no-match` "No keys match"
state visible, clearing → all 33 rows back. Counters render as
`33 keys · 4 set · 29 default` (providers) and `6 keys · 0 set · 6 default` (advanced), driven from
draft-vs-default; editing `TEMPERATURE` immediately made behavior read `12 keys · 1 set · 11 default`,
and the sidebar mirrors per-section totals.

### DoD 4 — restart prompt + disk-conflict banner — PASS
`#restartModal` opens after Save ("Restart the backend? · Later / Restart now", `Restart now` mocks
the child respawn) and closes on Later; `#mockDiskEditBtn` raises the warn-styled "settings changed on
disk" banner with Reload from disk / Keep my changes; reload applies the mocked external
`TEMPERATURE=0.7`, keep-mine discards the banner and keeps the draft.

### DoD 5 — draft tracking / Save / Reset / persistence — PASS
Clean load → bar hidden, no counter. First edit → bar slides in with `1 changed`, row gains `set`.
Save → modal, `✓ Saved` flash, and `localStorage["chibi-settings"]` written as `{v:3, backend:{112
keys}, app:{…}}`. Reset → restores the last saved value and hides the bar. Full page reload →
edited value still present, state still `v3`, theme choice still honoured. Legacy iteration-2 flat
state migrates (app prefs kept, backend reseeded).

### DoD 6 — forced defaults + no Telegram keys — PASS
`FILESYSTEM_ACCESS` and `ENABLE_INFINITE_CONTEXT` render ON with "Forced ON by desktop onboarding"
notes; `ENABLE_MCP_STDIO` renders OFF with an explicit "backend default false — TUI onboarding forces
it ON" note. `grep -i` for `TELEGRAM|BOT_TOKEN|USERS_WHITELIST|GROUPS_WHITELIST|ALLOW_BOTS|WEBAPP_URL|
BOT_NAME|DISALLOWED` over the whole mockup returns only two innocuous hits: the `FILE_STORAGE` enum
value `telegram` and the phrase "Disallowed models" in the blacklist description. No §13 key exists
anywhere in markup or in the registry.

### DoD 7 — all 6 themes on the new controls — PASS
- Static: every colour token referenced by `styles.css` and by the page-local styles is defined in all
  six `html[data-theme=…]` blocks (43/43 identical token sets; the only "undefined" names are the
  structural tokens in `styles.css :root` and three runtime swatch vars).
- Class coverage: of the 83 classes present in the rendered settings DOM, all but one (`path-input`,
  which rides on the themed `.text-input`) have a CSS rule.
- Live: 13 widget probes (`.kkey`, `.kind-chip`, `.set-chip`, `.section-title/count/desc`,
  `.mini-btn`, `.text-input`, `.select`, `.switch .track`, `.no-match`, `.search-wrap input`,
  `#saveBar`, modal card, `#diskBanner`) were sampled per theme; every probe's computed
  colour/background/border differs across themes, and sampled values track each palette's tokens.
- Pixel level: screenshots of three themes at two scroll positions differ everywhere — 0.0% identical
  pixels in the section region, and the only identical 2.8% at the top is the theme-picker swatch
  chips, which are literal palette previews by design. Light-theme screenshot of both the modal and the
  banner renders correctly (page dimmed, card opaque, warning icon amber).

### DoD 8 — iteration-2 nits fixed — PASS
- Thread 1 label now reads `4 messages · claude-opus-4-6`, matching the 4 `.msg` blocks in that thread
  (3 threads, 8 messages total, labels 4/2/2 — internally consistent; `18 messages` is gone).
- `.switch input:checked ~ .thumb` now uses `var(--accent-ink)`; no `#fff`/hex literal remains in
  `styles.css`.
- Light `--text-faint` is now `#6b675c`: measured contrast 4.86:1 on `--bg-sidebar` and 5.36:1 on
  `--bg-app` (previously below the 4.5:1 AA floor on the sidebar), clearing the nit.

### DoD 9 — self-contained, chat/onboarding non-regressed — PASS
No `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` or `sendBeacon` anywhere; no CDN/`<script
src>` other than the local `theme.js`; the only `http://` strings are inventory example values
(`CUSTOMOPENAI_URL`, `PROXY`, `CHROMA_HOST`) and the pre-existing `xmlns` data-URI. All three inline
scripts pass `node --check`. Chat: renders, `.theme-pop` offers exactly 6 options and switching applies
tokyo-night, subagent panel and activity line still present, 8 messages across 3 threads. Onboarding:
three wizard steps, backend affordance intact, theme applied, no external refs.

### DoD 10 — README updated — PASS
`README.md` gains a settings section describing the two-pane layout, the app-level vs dotenv split, a
per-section key table (33/14/12/10/11/9/3/8/6/6), typed-editor semantics, the editing model (draft →
bar → validate → save → restart modal → conflict banner) and an explicit provenance pointer to
`../backend-settings-inventory.md`, plus the "Telegram keys deliberately excluded per owner decision"
note.

### DoD 11 — report overwritten — PASS
`design/ui-mockup-html_report.md` documents the iteration-3 rebuild, the files touched, a DoD
checklist, the verification evidence and a notes section (dataset-selector bug caught, failover
semantics, migration, mock devices, deliberately dropped iteration-2 sections).

## Issues
- Report evidence inaccuracies (same class the iteration-2 review asked to tighten):
  * "37 reveal buttons", "36 paste buttons" — live query is 36/36; the 37th `data-act="reveal"`
    occurrence is the selector string inside the page's own inline JS, so the number was string-counted,
    not measured.
  * "112 data-rowkey rows (103 two-column + 5 full-width)" — the split is 107 two-column (103 plain
    `.krow` + 4 `.krow is-set`) + 5 full-width; neither the sum nor the label matches the DOM.
  * "≥ 5.5:1 on the lighter `--bg-app`" for light `--text-faint` — measured 5.36:1 on `--bg-app`
    (5.65:1 on `--bg-panel`, 4.86:1 on `--bg-sidebar`). The nit is genuinely fixed; only the quoted
    per-surface figure is optimistic.
- "no new color literals introduced" is not literally true for `settings.html`: the modal scrim is
  `background: rgba(0, 0, 0, 0.45)` in the page-local style block (the only literal there; `styles.css`
  stays literal-free). Cosmetic only: a neutral scrim reads correctly on all six palettes (checked in
  the light and claude modal captures) and the modal card itself is fully tokenized. The `THEME_STRIP`
  hex arrays are intentional swatch data, not styling.
- Dead class: `path-input` on the Backend runtime binary-path input (`settings.html:609`) has no CSS
  rule and no other use; the input also carries the themed `.text-input`, so it renders fine.
- Vision analysis was unavailable in this session (the executor hit the same limitation), so visual
  quality rests on computed-style probing, token coverage, contrast math and cross-theme pixel
  differencing rather than on a vision pass. No visual defect surfaced through those.

## Recommendations
None required for approval. If a later pass touches these files: correct the three report figures,
quote contrast per surface, either tokenize the modal scrim (e.g. a `--scrim` token) or drop the
"no color literals" wording, and delete the unused `path-input` class.
