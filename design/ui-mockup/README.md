# chibi desktop — UI Mockup

Self-contained interactive HTML/CSS mockup of the chibi desktop app. Plain HTML/CSS
with a little vanilla JS: no build step, no frameworks, no CDNs, no network requests.
Opens straight from `file://` and doubles as the visual foundation for the future
Tauri webview UI.

## How to open

```sh
open /Users/sergio/Develop/personal/chibi-desktop/design/ui-mockup/index.html
```

Or open any of the three screens directly — they cross-link to each other:

| File | Screen |
|---|---|
| `index.html` | Main chat |
| `settings.html` | Settings |
| `onboarding.html` | First-run wizard |

> **Note (Nov 2026):** updated to match the app. The sidebar no longer has a
> brand block (logo + "chibi desktop" title); the sidebar header's top inset
> equals its left inset; the topbar title and cwd chip are left-aligned again;
> the topbar is a quarter shorter than the original 52px.

## Theme system

### Architecture

- **Palettes live in `themes.css`**, one CSS custom-property block per theme, selected
  by an attribute on `<html>`: `html[data-theme="tokyo-night"] { … }`. The default
  (`claude`) is also declared on bare `:root`, so pages render correctly even if
  `theme.js` fails to load.
- **`theme.js`** (loaded in `<head>`, synchronous) reads the persisted choice from
  `localStorage["chibi-theme"]` and sets `data-theme` before first paint — no flash
  of the wrong palette. It exposes `window.chibiTheme` (`THEMES`, `get()`, `apply()`)
  to the pickers. Every theme also sets `color-scheme` (`dark`/`light`), which flips
  native control rendering.
- **`styles.css` is theme-blind**: it holds only structural tokens (spacing, radii,
  fonts, type scale, layout) and components, all consuming `var(--…)`. No component
  rule contains a color literal (the only exception is the gray chevron inside the
  `<select>` data-URI arrow, which reads fine on every palette).
- **Syntax highlighting is themed per palette** via the same `--syn-*` tokens, so
  code blocks restyle together with the chrome.
- **Persistence**: theme changes apply immediately and write to
  `localStorage["chibi-theme"]`; other settings values use a separate
  `localStorage["chibi-settings"]` key (see Settings below).

### Shipped themes

| id | Palette basis | Accent |
|---|---|---|
| `claude` (default) | warm dark, gruvbox-material adjacent syntax | clay `#d97757` |
| `light` | warm light (chrome darker than content, code darker still) | clay darkened to `#bd5d3a` for AA on light |
| `tokyo-night` | Tokyo Night (`#1a1b26`, fg `#c0caf5`) | blue `#7aa2f7` |
| `github-dark` | GitHub Primer dark (`#0d1117`) | blue `#58a6ff` |
| `dracula` | Dracula (`#282a36`) | purple `#bd93f9` |
| `monokai` | Monokai (`#272822`) | orange `#fd971f` (pink `#f92672` reserved for danger) |

Brand colors (bg, fg, accent, status, all `--syn-*` values) are the canonical
palette values; intermediate surface/border/text neutrals are derived per theme to
keep the elevation rule (chrome darker than content, code darker still) and WCAG AA
on 11px metadata (measured ≥ 4.5:1 on `--bg-app` and `--bg-sidebar` in all six
themes).

### How to add a theme

1. Copy any block in `themes.css`, rename the `html[data-theme="…"]` selector.
2. Replace the values with the new palette; keep every token name. Mind the derived
   tokens too (`--accent-dim/-ring/-ink/-text/-shadow`, `--selection`, `--app-glow`,
   `--scrim`, `--shadow-active`, `--shadow-pop`, status dim variants, `--inline-code-fg`,
   `--check-ink`).
3. Add the id to `THEMES` in `theme.js` and to the picker maps in `index.html`
   (`THEME_SWATCH`), `settings.html` (`THEME_STRIP`) and the README table above.

## Screen inventory

### `index.html` — main chat

- **Sidebar** (`--bg-sidebar`): app title + version, dashed "New chat" button,
  thread list grouped by day (Today / Yesterday), active thread highlighted in the
  accent color; footer shows live backend status dot, a **theme quick-switcher**
  (palette icon → popover with all six themes and swatch previews), and links to
  onboarding/settings. Collapses via the chevron in the header (a floating » button
  restores it).
- **Conversation** (`max-width: 780px`, centered): user messages as soft bubbles,
  assistant messages as full-width markdown. Markdown coverage: headings, ordered and
  unordered lists, blockquote, inline `code`, and fenced code blocks with **hand-rolled
  syntax highlighting** (Rust and CSS token classes — `tk-kw`, `tk-str`, `tk-fn`,
  `tk-com`, `tk-type`, `tk-num`, `tk-pn`; no highlight.js, no CDN) whose colors come
  from the active theme's `--syn-*` tokens. Thread switching swaps between three mock
  conversations.
- **Streaming state**: the last assistant message in thread 1 renders partial text with
  a blinking caret, a pulsing `● streaming` tag in the message meta, and a
  "Generating · 482 tokens · esc to interrupt" pill — mirroring the coalesced
  `BackendEvent::Delta` flow from the stdio research (§4.4).
- **Tool call affordance**: collapsible `<details>` block ("Bash · cargo tree …") with
  exit-status dot and scrollable output — delivered by the shipped `tool_event` frames
  (`start` carries the tool name and args, `end` the exit status and a result preview).
- **Model thoughts**: a quieter collapsible `<details class="thoughts">` sits above the
  tool calls inside an assistant bubble ("Мысли · рассуждение модели"), italic scrollable
  body. Thoughts come free from the existing `thoughts` field of the `result`/`message`
  frames; the tool-call blocks render the shipped `tool_event` frames.
- **Master-agent activity line**: a Claude Code-style "● Running tool: …" line docked
  above the composer, fed from a mock field. **Protocol note**: rendering this live is
  derived from the shipped `tool_event` start/end frames plus `status`/delta activity.
  A dedicated `master_activity` frame remains a deferred candidate and is not needed
  for v1 (see the HTML comment next to `#activityLine`).
- **Subagent status panel**: collapsible strip between the conversation and the
  composer. Summary row ("2 running · 1 queued · 1 done · 1 error"); expanded rows
  show name, role, live state chip (`running` with spinner / `done` / `queued` /
  `error` with a mock Retry), a mini progress bar and elapsed time. Five mock
  subagents cover all four states. Collapsed state hides only the rows. Live rows are
  keyed by the `agent_event` per-instance `id` so same-named subagents stay distinct.
- **Message metadata**: who · model · timestamp, deliberately small and dim
  (`--text-faint`, ≥ 4.5:1 on the app surface in every theme).
- **Composer**: auto-growing textarea (up to 200px, then scrolls), model selector
  (native `<select>` styled), context meter (`23k / 200k context`), send button
  that enables only with content. Typing `/` opens a **slash-command popup**
  (arrow keys + Tab/click to complete; filters as you type): `/model`, `/cwd`,
  `/clear`, `/status`, `/install`, `/help`. Keyboard hints under the box.

### `settings.html` — settings (a working editor, not a mock display)

Two-pane layout: a sticky sidebar nav (Application group + 10 backend sections,
each with its key count) on the left, scrolling content on the right.

**Key provenance**: the backend sections mirror the real backend dotenv template
(100 keys, plus 2 app-level controls = 102 rows). Types, example values and
semantics come from
[`../backend-settings-inventory.md`](../backend-settings-inventory.md), the
owner-approved survey of `chibi/config_generator.py` `DEFAULT_CONFIG` vs the
chibi-tui settings registry. Telegram keys (§13, token + whitelists) are
deliberately excluded per owner decision. Iteration-4 owner decisions applied:
the four telegram-era UI keys (model/command hiding flags and per-user image
whitelist, plus the public-deployment toggle) are removed, all three MCP
transports default ON, DynamoDB storage keys are dropped (being removed from the
backend), the Google Custom Search key and cx are removed entirely (Google
invalidated the owner's keys and the API is closed to new customers), and the
conversation-age limit is retired from the UI (the app
pins it to `99999` in the saved file until the backend drops it).

**App-level cards** (dashed border + `app-level` tag — these are desktop-app
preferences, never written to the backend dotenv file):

- **Backend runtime**: binary path input (the `CHIBI_BACKEND_BIN` analog; env var
  wins, noted), live status row (running/stopped dot with pid + protocol version,
  **Restart** and **Stop** buttons), **Install chibi-bot** with a mock pipx flow
  (indeterminate progress → 55% → 100%), settings-file path bar
  (`/Users/sergio/chibi-bot/settings`) with Copy, and a **Simulate external edit**
  mock button that previews the mtime-guard conflict banner.
- **Appearance**: theme picker (six swatch cards; applies immediately via
  `chibiTheme`, same `chibi-theme` key as the chat quick-switcher), font-size
  stepper (12–18 px) with live preview, font-family select (System / Serif /
  Monospace).
- **About**: app version, protocol version, backend version, placeholder links.

**Backend dotenv sections** (one card each, per-key typed editors following the
TUI conventions: Secret / PlainStr / Bool / Enum / Int / Float / Path / Csv /
multiline):

| Section | Keys | Notable content |
|---|---|---|
| Providers | 33 | all 29 LLM provider secrets (+ `CLOUDFLARE_ACCOUNT_ID`, `CUSTOMOPENAI_URL`), Suno/ElevenLabs media keys, live filter field, **configured-first grouping** (see below) |
| Model Routing | 14 | `DEFAULT_PROVIDER/MODEL`, failover chains (`auto`/`disabled`/custom chain input), per-capability STT/TTS/Vision/OCR/Moderation routing |
| Behavior | 11 | temperature/penalties (validated 0.0–2.0), retries/timeout/backoff, `LLM_ROLE` multiline persona, logging toggles, proxy |
| Capabilities | 10 | `FILESYSTEM_ACCESS` (default ON — forced by desktop onboarding), delegation + `DELEGATE_TASK_TIMEOUT`, all three MCP transports default ON, path editors with datalist suggestions |
| Memory & Context | 11 | `MAX_HISTORY_TOKENS` first row, `ENABLE_INFINITE_CONTEXT` (default ON), app-level **ChromaDB Location** dropdown (`local` embedded / `remote`) that reveals `CHROMA_HOST`/`CHROMA_PORT` only on remote, embedding enum (`LOCAL/OPENAI/GEMINI/MISTRALAI/JINA`), reactive recovery |
| Storage | 5 | app-level **Storage mode** dropdown (`local` / `redis`, no DynamoDB — being removed from the backend) that reveals `REDIS` + `REDIS_PASSWORD` only on redis, `LOCAL_DATA_PATH`, `FILE_STORAGE` enum |
| Search & Web | 1 | Jina key |
| Image Generation | 8 | per-user limit, choices (1–4), quality/aspect enums, per-provider size settings |
| Scheduler | 6 | tool/notify/agent-command toggles, command timeout max, misfire grace, failure notify |
| Advanced | 3 | model/tool whitelists + blacklist (Csv) |

The two app-level dropdowns (ChromaDB Location, Storage mode) live inside their
backend sections but carry the `app-level` tag: they are desktop-app controls
that map onto dotenv keys (`CHROMA_HOST`, `REDIS`) rather than keys themselves.
Their conditional rows are hidden with `display:none` (not disabled) and are
skipped by the search filter; switching back to `local` clears the connection
fields and their rows' "set" chips refresh together with the values (the
remote prefill of `CHROMA_HOST` marks the row as set the same way).

**Typed editors**: secrets are masked `password` inputs with a per-field
reveal toggle (auto re-masks on blur) and a Paste affordance (clipboard read,
mock value fallback on `file://`); bools render as switches; enums as styled
selects (failover chains expose a `custom (chain)` option that reveals a
chain-string input); ints/floats are validated live against min/max with an
inline error and save-blocking; paths get mono inputs + datalist suggestions;
Csv keys get a comma-separated hint; `LLM_ROLE` is a multiline textarea.

**Per-section indicator**: every section header shows
`N keys · X set · Y default`, where *set* means the value differs from the
shipped default — detected live from the draft state (seeded mock: 5 provider
keys set).

**Providers configured-first grouping**: inside the Providers section, keys
whose value is set render above the still-default ones, alphabetically within
each group, separated by two quiet dividers ("Configured · N" / "Available ·
N") built from the same tokens as the rest of the card. The dividers render
only while both groups exist and both still have visible rows — a filtered
view that empties one group (or a section where nothing is configured / or
everything is) drops the labels instead of showing an empty group. Ordering
is recomputed on **Save** and on full rebuilds (initial load, Reset, Reload
from disk), not on every keystroke: reordering live would yank the row out
from under the caret while typing. The set/default chips update live either
way, and the search filter always respects the current DOM order, so a
filtered view keeps the same configured-first grouping. The persisted
`localStorage["chibi-settings"]` schema is unchanged — this is purely a view
order, so the storage version stays `v:4`.

**Editing model**: theme applies and persists immediately; every other control
edits a draft. Changing anything slides up a fixed **"Unsaved changes" bar**
(changed-key count, **Reset**, **Save**; also `Cmd/Ctrl+S`). **Save** validates
all keys (invalid rows are highlighted and scrolled into view), writes
`localStorage["chibi-settings"]`, flashes a "✓ Saved" indicator, then opens a
**"Backend restart required?"** modal (**Restart now** mocks a child-process
respawn / **Later**). A **"settings changed on disk"** banner (triggered by the
mock button in the Backend runtime card) offers **Reload from disk** (discards
the draft and applies the external change) or **Keep my changes** — previewing
the TUI's `ChangedOnDisk` mtime-guard modal. Values survive reloads.
Persisted state is versioned (`localStorage["chibi-settings"]`, `v:4`): opening
the mockup over a v3 state migrates in place — removed keys are dropped,
`MAX_CONVERSATION_AGE_MINUTES` is reset to `99999`, and the new ChromaDB
Location / Storage mode controls are derived from the stored `CHROMA_HOST` /
`REDIS` values.

### `onboarding.html` — first run

Three steps in a stepper (1 Install backend → 2 Verify → 3 Pick model), rendered in
the persisted theme:

1. **Find your backend** — "chibi-bot not found" warning, `pipx install chibi-bot`
   command block with copy, Install button that fakes the install and advances.
   Plain-words explanation of the process model: the desktop app is the **parent**,
   chibi-bot runs as its **child** over local stdio, the parent supervises and
   restarts it, nothing runs remotely.
2. **Verify** — four checklist items (spawn, protocol v1 handshake, tool sync, model
   list) tick off sequentially with a progress bar; Continue enables only when all
   pass. Notes that each check is a `BackendEvent` from the child.
3. **Pick a default model** — three selectable model cards; "Start chat" links back
   to `index.html`.

Skip-for-now link is available on step 1.

## Design tokens

Color tokens are per theme in `themes.css`; the values below are the **claude**
default (the other five themes follow the same shape). Structural tokens live in
`styles.css`. Reuse these names in the Tauri app — the mockup and the real shell
should share the same vocabulary.

### Surfaces (claude theme)

| Token | Value | Used for |
|---|---|---|
| `--bg-app` | `#1b1917` | main app surface |
| `--bg-sidebar` | `#14120f` | sidebar / chrome (darkest) |
| `--bg-panel` | `#211e1b` | cards, tool calls, subagent panel |
| `--bg-elevated` | `#282420` | hover states, popups |
| `--bg-input` | `#262220` | inputs, composer |
| `--bg-code` | `#131110` | code blocks (near-black) |
| `--bg-user-msg` | `#27231f` | user message bubbles |
| `--border` | `#2e2a25` | hairline borders |
| `--border-strong` | `#443d35` | inputs, interactive borders |

Elevation rule: chrome is darker than content, code is darker still.

### Text

| Token | Value |
|---|---|
| `--text-primary` | `#ede8df` |
| `--text-secondary` | `#b3ab9e` |
| `--text-muted` | `#999182` |
| `--text-faint` | `#8b8377` (≥ 4.5:1 on `--bg-app`, AA at 11px) |

### Accent & status

| Token | Value | Notes |
|---|---|---|
| `--accent` | `#d97757` | clay/terracotta |
| `--accent-hover` / `--accent-press` | `#e28b6d` / `#c2643f` | button states |
| `--accent-dim` | `rgba(217,119,87,.13)` | tints, focus rings |
| `--accent-ring` | `rgba(217,119,87,.30)` | accent-tinted borders (pills) |
| `--accent-text` | `#f0a380` | accent-tinted text on dark |
| `--accent-ink` | `#1b110c` | text/icons on accent backgrounds |
| `--accent-shadow` | `rgba(217,119,87,.25)` | accent-tinted box-shadows |
| `--success` / `--warning` / `--danger` | `#8fb573` / `#d9a55f` / `#e0685c` | status dots |
| `--ok-glow` / `--success-border` | rgba variants of success | dot glow / done borders |
| `--danger-bg` / `--danger-border` | rgba variants of danger | error chips, danger buttons |
| `--warn-bg` / `--warn-border` | rgba variants of warning | onboarding warning banner |
| `--selection` | `rgba(217,119,87,.32)` | `::selection` |
| `--app-glow` | `rgba(217,119,87,.07)` | onboarding backdrop radial |
| `--scrim` | `rgba(0,0,0,.45)` (dark themes; light uses `rgba(31,29,24,.35)`) | modal backdrop |

### Syntax highlighting

| Token | Value | Token class |
|---|---|---|
| `--syn-kw` | `#e78a4e` | `.tk-kw` (keywords) |
| `--syn-str` | `#a9b665` | `.tk-str` (strings) |
| `--syn-fn` | `#7daea3` | `.tk-fn` (functions) |
| `--syn-num` | `#d3869b` | `.tk-num` (numbers) |
| `--syn-com` | `#8a7f72` | `.tk-com` (comments, italic) |
| `--syn-type` | `#d8a657` | `.tk-type` (types) |
| `--syn-punct` | `#a89984` | `.tk-pn` (punctuation) |
| `--inline-code-fg` | `#e3c9a6` | inline code chips |
| `--check-ink` | `#16200f` | check marks on success fills |

Every theme redefines this whole group (e.g. tokyo-night: kw `#bb9af7`, str
`#9ece6a`, fn `#7aa2f7`, num `#ff9e64`, com `#565f89`, type `#2ac3de`, punct
`#89ddff`; github-dark: kw `#ff7b72`, str `#a5d6ff`, fn `#d2a8ff`, num `#79c0ff`,
com `#8b949e`, type `#ffa657`; dracula and monokai use their canonical sets).

### Spacing, radii, typography, layout

- Spacing: `--sp-1: 4px`, `--sp-2: 8px`, `--sp-3: 12px`, `--sp-4: 16px`,
  `--sp-5: 24px`, `--sp-6: 32px`, `--sp-7: 48px`, `--sp-8: 64px`.
- Radii: `--r-sm: 6px`, `--r-md: 10px`, `--r-lg: 14px`, `--r-full: 999px`.
- Fonts:
  `--font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, …`
  `--font-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, …`
- Type scale: `--fs-xs: 11px`, `--fs-sm: 12px`, `--fs-md: 14px`, `--fs-lg: 16px`,
  `--fs-xl: 20px`, `--fs-2xl: 26px`.
- Layout: `--sidebar-w: 268px`, `--topbar-h: 39px`, conversation column 780px.
- Shadow: `--shadow-pop` (per theme) for popups only — the flat design relies on
  borders, not shadows.

## Interaction inventory (vanilla JS, inline per page; `theme.js` shared)

- Theme: quick switcher popover (chat sidebar), swatch grid (settings), applied
  pre-paint on every screen, persisted to `localStorage["chibi-theme"]`.
- Sidebar collapse/expand, thread switching (3 mock threads).
- Auto-growing textarea, send enable/disable, Enter-to-send / Shift+Enter newline.
- Slash-command popup with filtering and keyboard navigation.
- Code copy buttons (clipboard where available, visual feedback always).
- Subagent panel collapse/expand, mock Retry on the error row.
- Settings: two-pane section nav with scroll-spy; draft tracking with
  Unsaved-changes bar (changed-key count, Save / Reset + "✓ Saved" flash,
  `Cmd/Ctrl+S`); typed key editors (secret mask/reveal/paste, validated
  int/float, enum selects incl. custom failover chain, path datalist, Csv,
  multiline); per-section set/default counts; Providers live filter and
  configured-first grouping with Configured/Available dividers (reordered on
  Save); restart-prompt modal after save; disk-conflict banner (Reload / Keep
  mine); mock stop/restart status; mock pipx install with progress; copy path.
- Onboarding: step wizard, mock install, sequential verification checklist with
  progress bar, model card selection.

## Foundation notes for the Tauri app

Per the stdio research (§4.4), the UI must never touch processes — it consumes a
`BackendEvent`-shaped stream. Mockup elements map to events as follows:

| Mockup affordance | BackendEvent |
|---|---|
| Streaming text + caret + "Generating" pill | coalesced `Delta` chunks (~512 chars / 200 ms) |
| Sidebar/topbar status dots, settings status row | `Status` events |
| Tool call `<details>` block + exit dot | `tool_event` frames (start: name + args; end: ok + result preview) |
| Thoughts `<details>` block | `thoughts` field of `result`/`message` frames |
| Onboarding verify checklist | handshake/tool-sync/model-list events |
| "connected · stdio" topbar pill | connection lifecycle |
| Subagent panel rows/states | subagent `agent_event` frames (keyed by the per-instance `id`) |
| Master-agent activity line | derived from `tool_event` start/end + `status`/delta activity; a dedicated `master_activity` frame stays a deferred candidate |

Keep everything dependency-free: relative `themes.css` / `styles.css` / `theme.js`,
inline SVG, inline JS, `data:` URIs only. If markdown rendering is added later, it
must run offline (no CDN).
