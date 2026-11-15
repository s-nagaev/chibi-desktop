# Task: ui-mockup-settings-iteration3

## Status
COMPLETED

## Description
Iteration 3 on the approved mockup at `/Users/sergio/Develop/personal/chibi-desktop/design/ui-mockup/`.
Goal: rebuild the Settings screen so it mirrors the REAL backend settings structure (per the
owner-approved composition), keeping the native, developer-tool feel.

**Ground truth:** `/Users/sergio/Develop/personal/chibi-desktop/design/backend-settings-inventory.md`
(read it first — it maps every key with example values, types and semantics). The TUI's typed-editor
conventions are the UX reference: Secret (masked, reveal-on-edit), PlainStr, Bool, Enum, Int/Float
(min/max), Path, Csv.

**Owner decisions (2026-11-15):**
- NO Telegram section: do not include TELEGRAM_BOT_TOKEN, whitelists, or any §13 keys.
- Default set when generating settings: force `FILESYSTEM_ACCESS=true` and
  `ENABLE_INFINITE_CONTEXT=true` (like TUI onboarding) — reflect these as ON defaults in the mock.
  (ENABLE_MCP_STDIO is a TUI-generation force, not approved as a desktop default — keep backend
  default `false` in the mock.)

**Rebuild `settings.html` into these sections (sidebar nav of sections, same two-pane pattern):**
1. **Providers** — all 29 LLM API keys (OPENAI…ENTRIM, CLOUDFLARE_API_KEY + CLOUDFLARE_ACCOUNT_ID,
   CUSTOMOPENAI_API_KEY), secrets masked with reveal-on-edit; CUSTOMOPENAI_URL (PlainStr/URL);
   media: SUNO_API_ORG_API_KEY, ELEVEN_LABS_API_KEY. Search/filter field for keys.
2. **Model Routing** — DEFAULT_PROVIDER, DEFAULT_MODEL, FAILOVER_CHAIN_MASTER,
   FAILOVER_CHAIN_SUBAGENT (enum: auto/disabled/custom chain), then per-capability routing:
   STT_PROVIDER/STT_MODEL, TTS_PROVIDER/TTS_MODEL/TTS_VOICE, VISION_PROVIDER/VISION_MODEL,
   OCR_PROVIDER, MODERATION_PROVIDER/MODERATION_MODEL.
3. **Behavior** — TEMPERATURE (float 0.0–2.0), MAX_TOKENS (int), FREQUENCY_PENALTY,
   PRESENCE_PENALTY (float 0.0–2.0), RETRIES (int), TIMEOUT (int sec), BACKOFF_FACTOR (float),
   LLM_ROLE (multiline), SHOW_LLM_THOUGHTS, LOG_PROMPT_DATA, PUBLIC_MODE, PROXY (PlainStr).
4. **Capabilities** — FILESYSTEM_ACCESS (default ON per owner), ALLOW_DELEGATION,
   DELEGATE_TASK_TIMEOUT (int sec), ENABLE_MCP_SSE / ENABLE_MCP_STDIO / ENABLE_MCP_REST,
   HOME_DIR / WORKING_DIR / SKILLS_DIR (Path editors), SHOW_USAGE.
5. **Memory & Context** — ENABLE_INFINITE_CONTEXT (default ON per owner), CHROMA_HOST, CHROMA_PORT,
   CHROMA_HISTORY_RETENTION_DAYS, MEMORY_SEARCH_LIMIT, EMBEDDING_FUNCTION (enum:
   LOCAL/OPENAI/GEMINI/MISTRALAI/JINA), EMBEDDING_MODEL, BATCH_TOKEN_LIMIT,
   REACTIVE_CONTEXT_RECOVERY, MAX_HISTORY_TOKENS, MAX_CONVERSATION_AGE_MINUTES.
6. **Storage** — LOCAL_DATA_PATH (Path), REDIS, REDIS_PASSWORD (secret), FILE_STORAGE
   (enum local/telegram), AWS_REGION/AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY (secrets),
   DDB_USERS_TABLE, DDB_MESSAGES_TABLE.
7. **Search & Web** — GOOGLE_SEARCH_API_KEY (secret), GOOGLE_SEARCH_CX, JINA_API_KEY (secret).
8. **Image Generation** — IMAGE_GENERATIONS_LIMIT, IMAGE_N_CHOICES (int 1–4), IMAGE_QUALITY
   (enum standard/hd/low/medium/high/auto), IMAGE_ASPECT_RATIO, IMAGE_SIZE_OPENAI,
   IMAGE_SIZE_NANO_BANANA (enum 1K/2K/4K), IMAGE_SIZE_IMAGEN (enum 1K/2K), IMAGE_SIZE_ALIBABA.
9. **Scheduler** — all 6 keys (SCHEDULER_TOOL_ENABLED, SCHEDULER_NOTIFY_ENABLED,
   SCHEDULER_AGENT_COMMANDS_ENABLED, SCHEDULER_COMMAND_TIMEOUT_MAX, SCHEDULER_MISFIRE_GRACE_TIME,
   SCHEDULER_FAILURE_NOTIFY).
10. **Advanced** — MODELS_WHITELIST, MODELS_BLACKLIST, TOOLS_WHITELIST, IMAGE_GENERATIONS_WHITELIST
    (Csv editors), HIDE_MODELS, HIDE_IMAGINE (bool).

**UX requirements:**
- Keep and extend the existing machinery: draft tracking, unsaved-changes bar (Save/Reset),
  "✓ Saved" flash, localStorage persistence (`chibi-settings`), mtime-guard/conflict hint is a
  plus (mock-level: a "file changed on disk" banner triggered by a mock button is enough).
- Group description line per section (one sentence, muted).
- Key count indicator per section (e.g. "31 keys · 4 set · 27 default") with set-keys detected
  from the persisted draft state.
- Restart prompt after save ("Backend restart required — Restart now / Later") — mock.
- Secret fields: masked, per-field reveal toggle, "paste" affordance.
- Long lists (Providers) must be searchable/filterable.
- The Backend section (binary path, install, status) from iteration 2 stays — place it as a
  distinct top card "Backend runtime" above the sections (it is app-level, not a dotenv key).
- Appearance (theme picker, font size) also stays as app-level settings — a separate "Appearance"
  card/section clearly separated from backend dotenv keys (different visual treatment: these are
  app preferences, not backend config).

Constraints (unchanged): self-contained, file://, zero network refs, no CDN, vanilla JS,
all 6 themes must keep working (themed controls across every input type), no regressions to
chat screen (themes switcher, subagent panel, activity line) or onboarding. Update README.md
(settings structure, key provenance note pointing to backend-settings-inventory.md).

## Dependencies
- `/Users/sergio/Develop/personal/chibi-desktop/design/backend-settings-inventory.md` (key ground truth)
- Existing mockup: `/Users/sergio/Develop/personal/chibi-desktop/design/ui-mockup/`
- Iteration-2 review nits to fix in passing: thread-1 "18 messages" count, `.thumb` #fff literal,
  light-theme `--text-faint` on `--bg-sidebar` contrast.

## Definition of Done
- [ ] settings.html rebuilt with all 10 dotenv sections + Backend runtime card + Appearance card, keys/types/examples per inventory
- [ ] All typed-editor kinds represented: Secret (masked+reveal), Bool (switch), Enum (select), Int/Float (validated inputs), Path, Csv, multiline (LLM_ROLE)
- [ ] Search/filter in Providers; per-section key count indicator with set/default detection
- [ ] Restart-prompt and disk-conflict banner mocks present
- [ ] Draft tracking / Save / Reset / persistence still work across all sections
- [ ] FILESYSTEM_ACCESS and ENABLE_INFINITE_CONTEXT default ON; no Telegram keys anywhere
- [ ] All 6 themes render correctly on the new settings controls (no unthemed widget)
- [ ] Iteration-2 review nits fixed
- [ ] Still self-contained (zero network refs), chat/onboarding non-regressed
- [ ] README.md updated (settings structure + provenance pointer)
- [ ] Report overwritten at `/Users/sergio/Develop/personal/chibi-desktop/design/ui-mockup-html_report.md` documenting iteration 3
