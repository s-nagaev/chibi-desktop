# Backend Settings Inventory (chibi backend generator vs chibi-tui exposure)

Research date: 2026-11-15. Read-only survey; no code modified.

## Section A: complete backend settings key inventory

**Generator:** `/Users/sergio/Develop/personal/chibi/chibi/config_generator.py` — the `DEFAULT_CONFIG` f-string (lines 13–547) is written verbatim to `~/chibi-bot/settings` by `generate_default_config()` (line 550), invoked from the CLI (`chibi/cli.py:9`). The runtime backend reads the same file with `dotenv_values()` at startup (`chibi/service.py:78`) and also via pydantic-settings (`chibi/config/gpt.py:11-12`).

Path constants (config_generator.py:3-7): `CHIBI_BOT_DIR = ~/chibi-bot`, `CONFIG_PATH = ~/chibi-bot/settings`; sibling dirs `data/`, `skills/`, `home/`.

Template section line anchors: §1:35, §2:51, §3:150, §4:161, §4.1:189, §5:218, §6:243, §7:257, §8:284, §9:324, §10:353, §11:397, §12:424, §13:444, §14:470, §15:487, §16:504, §17:515, §18:526.

Commented-out keys in the template are marked "(commented)" — they must be uncommented to take effect.

### §1 Getting started (required)
| Key | Example | Purpose |
|---|---|---|
| TELEGRAM_BOT_TOKEN | (empty) | Telegram bot token from @BotFather (required for bot mode) |
| USERS_WHITELIST | `123456789,987654321,@FooBar` | Telegram user IDs/nicknames allowed to interact |
| GROUPS_WHITELIST | `-1001234567890,...` | Telegram group IDs where the bot may operate |

### §2 LLM providers (at least one required)
API keys: OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, GROK_API_KEY, MISTRALAI_API_KEY, ALIBABA_API_KEY, DEEPSEEK_API_KEY, MINIMAX_API_KEY, MOONSHOTAI_API_KEY, ZHIPUAI_API_KEY, OPENROUTER_API_KEY, MELIOUS_API_KEY, LYCEUM_API_KEY, GREENPT_API_KEY, NOVITA_AI_API_KEY, MIMO_API_KEY, CHEAPERINFERENCE_API_KEY, DEEPINFRA_API_KEY, TOGETHER_API_KEY, FIREWORKS_API_KEY, NEBIUS_API_KEY, BASETEN_API_KEY, SAMBANOVA_API_KEY, SILICONFLOW_API_KEY, PARASAIL_API_KEY, FEATHERLESS_API_KEY, ENTRIM_API_KEY, CLOUDFLARE_API_KEY (+ CLOUDFLARE_ACCOUNT_ID, required if the key is set), CUSTOMOPENAI_API_KEY.

Non-key rows: CUSTOMOPENAI_URL = `http://localhost:1234/v1` (base URL for self-hosted OpenAI-compatible backends).

### §3 Media providers
| SUNO_API_ORG_API_KEY | (empty) | Suno music generation (unofficial API, sunoapi.org) |
| ELEVEN_LABS_API_KEY | (empty) | ElevenLabs text-to-speech |

### §4 Storage configuration
| LOCAL_DATA_PATH | `{DATA_DIR}` = `~/chibi-bot/data` | Local storage root (interpolated at generation time) |
| REDIS | (commented) | Redis URL; overrides local storage when set |
| REDIS_PASSWORD | (commented) | Separate Redis auth password |
| FILE_STORAGE | `telegram` | Uploaded-file backend: `local` or `telegram` |
| AWS_REGION / AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY | (empty) | DynamoDB storage (overrides local+Redis) |
| DDB_USERS_TABLE / DDB_MESSAGES_TABLE | (empty) | DynamoDB table names for users / messages |

### §4.1 Infinite context (ChromaDB)
| ENABLE_INFINITE_CONTEXT | `false` | Vector-memory via ChromaDB |
| CHROMA_HOST | (empty) | Chroma host (empty = embedded) |
| CHROMA_PORT | `8000` | Chroma port |
| CHROMA_HISTORY_RETENTION_DAYS | `180` | History retention in days |
| MEMORY_SEARCH_LIMIT | `5` | Memories retrieved per search |
| EMBEDDING_FUNCTION | `LOCAL` | Embedding provider: LOCAL, OPENAI, GEMINI, MISTRALAI, JINA |
| EMBEDDING_MODEL | (commented) | Provider-specific embedding model |
| BATCH_TOKEN_LIMIT | `30000` | Batch token limit for context retrieval |

### §5 Agent capabilities
| FILESYSTEM_ACCESS | `false` | Allow agent to touch the filesystem |
| ALLOW_DELEGATION | `true` | Allow sub-agent delegation |
| DELEGATE_TASK_TIMEOUT | `600` (commented) | Sub-agent task timeout, seconds |
| HOME_DIR | `{HOME_DIR}` = `~/chibi-bot/home` | Agent home directory (interpolated) |
| WORKING_DIR | `{HOME_DIR}` (same value) | Agent working directory |
| SKILLS_DIR | `{SKILLS_DIR}` = `~/chibi-bot/skills` | User custom skills directory (interpolated) |

### §6 MCP configuration
| ENABLE_MCP_SSE | `true` | MCP SSE servers |
| ENABLE_MCP_STDIO | `false` | MCP stdio servers |
| ENABLE_MCP_REST | `false` | MCP REST / streamable-HTTP servers |

### §7 Whitelists and restrictions
| MODELS_WHITELIST | (empty) | Allowed models CSV |
| MODELS_BLACKLIST | (empty) | Disallowed models CSV (ignored if whitelist set) |
| TOOLS_WHITELIST | (empty) | Allowed tools CSV |
| IMAGE_GENERATIONS_WHITELIST | (empty) | Users allowed to generate images (CSV) |
| HIDE_MODELS | `false` | Hide model options in UI |
| HIDE_IMAGINE | `false` | Hide imagine commands in UI |

### §8 Behavior settings
| LLM_ROLE | (commented) | Persona text injected into master agent prompt |
| DEFAULT_MODEL | (commented) | Default model when unspecified |
| DEFAULT_PROVIDER | (commented) | Default provider when unspecified |
| TEMPERATURE | `1.0` | Sampling temperature (0.0–2.0) |
| MAX_TOKENS | `32000` | Max response tokens |
| FREQUENCY_PENALTY | `0.0` | Frequency penalty (0.0–2.0) |
| PRESENCE_PENALTY | `0.0` | Presence penalty (0.0–2.0) |
| BACKOFF_FACTOR | `0.5` | API retry exponential backoff factor |
| RETRIES | `3` | API retry attempts |
| TIMEOUT | `180` | API call timeout, seconds |

### §9 Image generation settings
IMAGE_GENERATIONS_LIMIT=`0` (monthly per-user limit), IMAGE_N_CHOICES=`1` (1–4), IMAGE_QUALITY=`auto` (standard/hd/low/medium/high/auto), IMAGE_ASPECT_RATIO=`16:9`, IMAGE_SIZE_OPENAI=`1536x1024`, IMAGE_SIZE_NANO_BANANA=`2K` (1K/2K/4K), IMAGE_SIZE_IMAGEN=`2K` (1K/2K), IMAGE_SIZE_ALIBABA=`1664*928`.

### §10 Provider selection (all commented)
STT_PROVIDER, STT_MODEL (e.g. `whisper-1`), TTS_PROVIDER (`elevenlabs`), TTS_MODEL (`eleven_multilingual_v2`), TTS_VOICE, VISION_PROVIDER (`OpenAI`), VISION_MODEL (`gpt-5-mini`), OCR_PROVIDER (`Gemini`), MODERATION_PROVIDER (`Gemini`), MODERATION_MODEL (`models/gemini-2.5-flash`) — per-capability default provider/model/voice routing.

### §11 Conversation settings
| MAX_CONVERSATION_AGE_MINUTES | `360` | History age before cleanup |
| REACTIVE_CONTEXT_RECOVERY | `true` | Auto-summarize + retry on context overflow |
| MAX_HISTORY_TOKENS | `200000` | Proactive prompt-size threshold for auto-summarization |

### §12 Search capabilities
| GOOGLE_SEARCH_API_KEY | (commented) | Google Custom Search key |
| GOOGLE_SEARCH_CX | (commented) | Google Custom Search engine ID |
| JINA_API_KEY | (commented) | Jina Reader/search: 500 RPM, Jina-first hybrid routing |

### §13 Telegram advanced
TELEGRAM_BASE_URL=`https://api.telegram.org/bot`, TELEGRAM_BASE_FILE_URL=`https://api.telegram.org/file/bot`, ALLOW_BOTS=`false`, WEBAPP_URL (commented, Mini App), ANSWER_DIRECT_MESSAGES_ONLY=`true`, BOT_NAME=`Chibi`, MESSAGE_FOR_DISALLOWED_USERS (default text).

### §14 Heartbeat monitoring
HEARTBEAT_URL (commented), HEARTBEAT_FREQUENCY_CALL=`60` (min 30), HEARTBEAT_RETRY_CALLS=`3`, HEARTBEAT_PROXY (commented).

### §15 InfluxDB metrics
INFLUXDB_URL, INFLUXDB_TOKEN, INFLUXDB_ORG, INFLUXDB_BUCKET (all empty).

### §16 Logging and debugging
LOG_PROMPT_DATA=`false`, SHOW_LLM_THOUGHTS=`false`.

### §17 General settings
PROXY (commented; general proxy for all API calls), PUBLIC_MODE=`false`.

### §18 Scheduler
SCHEDULER_TOOL_ENABLED=`true`, SCHEDULER_NOTIFY_ENABLED=`false`, SCHEDULER_AGENT_COMMANDS_ENABLED=`false`, SCHEDULER_COMMAND_TIMEOUT_MAX=`900`, SCHEDULER_MISFIRE_GRACE_TIME=`3600`, SCHEDULER_FAILURE_NOTIFY=`true`.

### Backend keys NOT in the generated template (but read by the backend)
- `FAILOVER_CHAIN_MASTER`, `FAILOVER_CHAIN_SUBAGENT` — pydantic settings (`chibi/config/gpt.py:166-173`), consumed by failover logic (`chibi/services/failover.py:373`); values `auto` (default) / `disabled` / ordered `provider/model` chain.
- `CLIENT` — force-set by the backend CLI at spawn, inert in the file (per TUI registry doc comment, backend_settings.rs:936).

## Section B: what chibi-tui exposes/edits today

**Storage location:** the same file the backend uses — `~/chibi-bot/settings` (hardcoded, no XDG; `backend_settings.rs:1662-1671`, `settings_path()`). The TUI also ships a vendored byte-copy of the template (`src/backend_settings_vendored_template`, provenance header names `config_generator.py` at commit a359ccb) used to generate the file when missing, mirroring `generate_default_config()` including path interpolation and forcing `FILESYSTEM_ACCESS=true`, `ENABLE_MCP_STDIO=true`, `ENABLE_INFINITE_CONTEXT=true` in the *generated* output only (`generate_settings_text()`, backend_settings.rs:1685-1712).

**Engine:** `src/backend_settings.rs` is a lossless dotenv engine (line-preserving parse/render, python-dotenv-compatible semantics, redacted Debug, atomic save with `settings.tmp` → `settings.bak` backup → chmod 0600, mtime/len external-change guard).

**Registry:** a static, owner-approved "stripped slice" of the template — `REGISTRY: &[KeyDef]` (backend_settings.rs:938-1472), 79 keys, 8 UI groups. Explicitly excluded per the doc comment: `CLIENT`, telegram auth keys and telegram-access whitelists, memory group, heartbeat. Unknown file keys are tolerated, preserved verbatim, never rewritten.

Registry keys by group:
- **LLM Providers (31):** all §2 keys (OPENAI…ENTRIM, CLOUDFLARE_API_KEY, CLOUDFLARE_ACCOUNT_ID, CUSTOMOPENAI_API_KEY, CUSTOMOPENAI_URL) — secrets, masked with reveal-on-edit.
- **Media providers (2):** SUNO_API_ORG_API_KEY, ELEVEN_LABS_API_KEY.
- **Integrations (3):** GOOGLE_SEARCH_API_KEY, GOOGLE_SEARCH_CX, JINA_API_KEY.
- **Model Routing (14):** DEFAULT_PROVIDER, DEFAULT_MODEL, STT_PROVIDER, STT_MODEL, TTS_PROVIDER, TTS_MODEL, TTS_VOICE, VISION_PROVIDER, VISION_MODEL, OCR_PROVIDER, MODERATION_PROVIDER, MODERATION_MODEL, FAILOVER_CHAIN_MASTER, FAILOVER_CHAIN_SUBAGENT.
- **Core behaviour (18):** FILESYSTEM_ACCESS, ENABLE_MCP_STDIO, ENABLE_MCP_SSE, ALLOW_DELEGATION, TEMPERATURE, MAX_TOKENS, RETRIES, TIMEOUT, SHOW_LLM_THOUGHTS, LOG_PROMPT_DATA, PUBLIC_MODE, PROXY, ENABLE_INFINITE_CONTEXT, SCHEDULER_NOTIFY_ENABLED, MAX_CONVERSATION_AGE_MINUTES, BOT_NAME, SHOW_USAGE, LLM_ROLE. (SHOW_USAGE is a TUI-registry extra; not in the generated template — backend counterpart lives in the IDE/stdio usage-reporting path, `tests/runners/test_ide_usage.py`.)
- **Model Restrictions (3):** MODELS_WHITELIST, MODELS_BLACKLIST, TOOLS_WHITELIST.
- **Agent paths (3):** HOME_DIR, WORKING_DIR, SKILLS_DIR.
- **Service (5):** REDIS, INFLUXDB_URL, INFLUXDB_TOKEN, INFLUXDB_ORG, INFLUXDB_BUCKET.

**UX of the config screen** (`src/config_screen.rs`): two-pane modal — left pane lists the 8 groups, right pane lists the group's keys; keyboard + mouse navigation (wheel step 3, pane hit-testing). Per-key typed editors (`Kind`: Secret, PlainStr, Bool, Enum, Int{min,max}, Float{min,max}, Path, Csv) with client-side validation on save. Secrets are masked; editing a commented-out key uncomments it in place. Save flow: validate → atomic write with mtime guard → on `ChangedOnDisk` a reload/overwrite/cancel modal → after save an optional backend-restart prompt (now / when-idle / stay). `Flow::Saved` triggers a backend respawn. There is also a pre-loop setup screen (`src/setup_screen.rs`) that installs the backend and generates the settings file if missing; `src/backend_store.rs` persists only the installed backend binary path to `<data>/chibi-tui/backend.json` (one JSON key, `backend_path`) — not settings.

## Section C: gap list — backend settings the TUI does not expose

Deliberate exclusions (probably correct for TUI, need a desktop decision): TELEGRAM_BOT_TOKEN, USERS_WHITELIST, GROUPS_WHITELIST, and the rest of §13 (TELEGRAM_BASE_URL, TELEGRAM_BASE_FILE_URL, ALLOW_BOTS, WEBAPP_URL, ANSWER_DIRECT_MESSAGES_ONLY, MESSAGE_FOR_DISALLOWED_USERS). A desktop build that keeps Telegram connectivity would need at least the token + whitelists.

Missing entirely from the TUI registry (candidates for the desktop settings editor):

1. **Storage (§4):** LOCAL_DATA_PATH, REDIS_PASSWORD, FILE_STORAGE, AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, DDB_USERS_TABLE, DDB_MESSAGES_TABLE. Only REDIS is exposed; a desktop app choosing Redis/local storage needs the rest.
2. **Infinite context / memory (§4.1):** CHROMA_HOST, CHROMA_PORT, CHROMA_HISTORY_RETENTION_DAYS, MEMORY_SEARCH_LIMIT, EMBEDDING_FUNCTION, EMBEDDING_MODEL, BATCH_TOKEN_LIMIT. Only the on/off toggle is exposed.
3. **MCP:** ENABLE_MCP_REST is absent (SSE and STDIO are exposed). Important for desktop integrations.
4. **Sampling/behavior (§8):** FREQUENCY_PENALTY, PRESENCE_PENALTY, BACKOFF_FACTOR.
5. **Sub-agent:** DELEGATE_TASK_TIMEOUT (pairs with the exposed ALLOW_DELEGATION).
6. **Conversation management (§11):** REACTIVE_CONTEXT_RECOVERY, MAX_HISTORY_TOKENS.
7. **Image generation (§9), all 8 keys:** IMAGE_GENERATIONS_LIMIT, IMAGE_N_CHOICES, IMAGE_QUALITY, IMAGE_ASPECT_RATIO, IMAGE_SIZE_OPENAI, IMAGE_SIZE_NANO_BANANA, IMAGE_SIZE_IMAGEN, IMAGE_SIZE_ALIBABA. The desktop app has image generation; none of it is configurable from the TUI.
8. **UI-behavior toggles (§7):** IMAGE_GENERATIONS_WHITELIST, HIDE_MODELS, HIDE_IMAGINE.
9. **Scheduler (§18), 5 of 6 keys missing:** SCHEDULER_TOOL_ENABLED, SCHEDULER_AGENT_COMMANDS_ENABLED, SCHEDULER_COMMAND_TIMEOUT_MAX, SCHEDULER_MISFIRE_GRACE_TIME, SCHEDULER_FAILURE_NOTIFY (only SCHEDULER_NOTIFY_ENABLED exposed). Relevant if the desktop app ships the scheduler tool.
10. **Heartbeat (§14), all 4 keys:** HEARTBEAT_URL, HEARTBEAT_FREQUENCY_CALL, HEARTBEAT_RETRY_CALLS, HEARTBEAT_PROXY (deliberate TUI exclusion; likely irrelevant for desktop too).
11. **Misc:** PUBLIC_MODE is exposed but PROXY only as a plain string; InfluxDB token is exposed but the metrics story for desktop is unconfirmed.

Note on defaults divergence: the TUI's file-generation path forces FILESYSTEM_ACCESS=true, ENABLE_MCP_STDIO=true, ENABLE_INFINITE_CONTEXT=true (template defaults are false/false/false); the desktop settings editor should decide whether to inherit this "TUI onboarding" default set or use the backend's own conservative defaults.
