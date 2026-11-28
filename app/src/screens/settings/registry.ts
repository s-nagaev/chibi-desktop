/**
 * Frontend settings registry (design-doc §6.2): the 10 backend dotenv
 * sections of the approved mockup, key for key (`design/ui-mockup/settings.html`
 * is the spec; provenance: design/backend-settings-inventory.md).
 *
 * Deliberately excluded per owner decisions (design-doc §6.3): every Telegram
 * key, the DynamoDB keys, GOOGLE_SEARCH_API_KEY/GOOGLE_SEARCH_CX, the
 * telegram-era UI keys, and MAX_CONVERSATION_AGE_MINUTES (hidden; the Rust
 * save path pins it to 99999, so the editor never sees it).
 *
 * Two rows inside those sections are app-level controls that map onto dotenv
 * keys rather than being keys: ChromaDB Location (remote reveals CHROMA_HOST +
 * CHROMA_PORT) and Storage mode (redis reveals REDIS + REDIS_PASSWORD). Their
 * dotenv value is derived from the connection fields they control.
 */

export type KeyKind =
  | 'secret'
  | 'str'
  | 'bool'
  | 'enum'
  | 'enum-failover'
  | 'int'
  | 'float'
  | 'path'
  | 'csv'
  | 'text'
  | 'app-enum'
  | 'provider-combo'
  | 'compat-instances';

export type AppEnumKey = 'chromaLocation' | 'storageMode';

export interface KeyDef {
  k: string;
  kind: KeyKind;
  /** Shipped default; empty string = unset (key not written to the file). */
  def: string | boolean;
  /** Example value surfaced in the placeholder. */
  ex?: string;
  desc: string;
  /** Enum options (kind `enum`, `enum-failover` ignores it). */
  opts?: readonly string[];
  min?: number;
  max?: number;
  /** App-level control (kind `app-enum`): not a dotenv key itself. */
  app?: boolean;
  appKey?: AppEnumKey;
  /** Dotenv rows revealed when this app-enum is not `local`. */
  conditional?: readonly string[];
}

export interface SectionDef {
  id: string;
  title: string;
  desc: string;
  searchable?: boolean;
  keys: KeyDef[];
}

/**
 * The "Compatible providers" repeatable-group row (compatible-providers/plan.md,
 * task 2): the instances are derived from OPENAICOMPATIBLE_/ANTHROPICCOMPATIBLE_
 * env keys (see compat.ts) and rendered as cards by CompatProviders.svelte, so
 * this row is a group placeholder, not a scalar dotenv key. The `compat`
 * section in SECTIONS below stays empty (`keys: []`) so the provenance counts
 * (TOTAL_ROWS/APP_ROWS/BACKEND_ROWS, mirroring the mockup's 108/2/106) exclude
 * it; SettingsScreen.svelte references this export directly for the section's
 * search haystack.
 */
export const compatInstancesDef: KeyDef = {
  k: 'COMPATIBLE_INSTANCES',
  kind: 'compat-instances',
  def: '',
  desc: 'Dynamic provider instances derived from OPENAICOMPATIBLE_/ANTHROPICCOMPATIBLE_ env keys; edited as instance cards, not as this placeholder row.',
};

export const SECTIONS: SectionDef[] = [
  {
    id: 'providers',
    title: 'Providers',
    desc: 'API keys for LLM providers, media generation and self-hosted OpenAI-compatible backends. Secrets stay masked and are written only to the local file. Configured providers are pinned to the top of the list; ordering refreshes on Save.',
    searchable: true,
    keys: [
      { k: 'OPENAI_API_KEY', kind: 'secret', def: '', ex: 'sk-proj-…', desc: 'OpenAI platform API key.' },
      { k: 'ANTHROPIC_API_KEY', kind: 'secret', def: '', ex: 'sk-ant-api03-…', desc: 'Anthropic API key.' },
      { k: 'GEMINI_API_KEY', kind: 'secret', def: '', ex: 'AIzaSy…', desc: 'Google Gemini API key.' },
      { k: 'GROK_API_KEY', kind: 'secret', def: '', ex: 'xai-…', desc: 'xAI Grok API key.' },
      { k: 'MISTRALAI_API_KEY', kind: 'secret', def: '', desc: 'Mistral AI API key.' },
      { k: 'ALIBABA_API_KEY', kind: 'secret', def: '', desc: 'Alibaba Cloud (DashScope) API key.' },
      { k: 'DEEPSEEK_API_KEY', kind: 'secret', def: '', desc: 'DeepSeek API key.' },
      { k: 'MINIMAX_API_KEY', kind: 'secret', def: '', desc: 'MiniMax API key.' },
      { k: 'MOONSHOTAI_API_KEY', kind: 'secret', def: '', desc: 'Moonshot AI (Kimi) API key.' },
      { k: 'ZHIPUAI_API_KEY', kind: 'secret', def: '', desc: 'Zhipu AI (GLM) API key.' },
      { k: 'OPENROUTER_API_KEY', kind: 'secret', def: '', desc: 'OpenRouter API key.' },
      { k: 'MELIOUS_API_KEY', kind: 'secret', def: '', desc: 'Melious API key.' },
      { k: 'LYCEUM_API_KEY', kind: 'secret', def: '', desc: 'Lyceum API key.' },
      { k: 'GREENPT_API_KEY', kind: 'secret', def: '', desc: 'GreenPT API key.' },
      { k: 'NOVITA_AI_API_KEY', kind: 'secret', def: '', desc: 'Novita AI API key.' },
      { k: 'MIMO_API_KEY', kind: 'secret', def: '', desc: 'Mimo API key.' },
      { k: 'CHEAPERINFERENCE_API_KEY', kind: 'secret', def: '', desc: 'CheaperInference API key.' },
      { k: 'DEEPINFRA_API_KEY', kind: 'secret', def: '', desc: 'DeepInfra API key.' },
      { k: 'TOGETHER_API_KEY', kind: 'secret', def: '', desc: 'Together AI API key.' },
      { k: 'FIREWORKS_API_KEY', kind: 'secret', def: '', desc: 'Fireworks AI API key.' },
      { k: 'NEBIUS_API_KEY', kind: 'secret', def: '', desc: 'Nebius AI API key.' },
      { k: 'BASETEN_API_KEY', kind: 'secret', def: '', desc: 'Baseten API key.' },
      { k: 'SAMBANOVA_API_KEY', kind: 'secret', def: '', desc: 'SambaNova API key.' },
      { k: 'SILICONFLOW_API_KEY', kind: 'secret', def: '', desc: 'SiliconFlow API key.' },
      { k: 'PARASAIL_API_KEY', kind: 'secret', def: '', desc: 'Parasail API key.' },
      { k: 'FEATHERLESS_API_KEY', kind: 'secret', def: '', desc: 'Featherless API key.' },
      { k: 'ENTRIM_API_KEY', kind: 'secret', def: '', desc: 'Entrim API key.' },
      { k: 'STEPFUN_API_KEY', kind: 'secret', def: '', desc: 'StepFun (Step model series) API key.' },
      { k: 'CLOUDFLARE_API_KEY', kind: 'secret', def: '', desc: 'Cloudflare Workers AI key. Setting it requires CLOUDFLARE_ACCOUNT_ID.' },
      { k: 'CLOUDFLARE_ACCOUNT_ID', kind: 'str', def: '', ex: 'a1b2c3d4…', desc: 'Cloudflare account ID, required when the API key is set.' },
      { k: 'CUSTOMOPENAI_API_KEY', kind: 'secret', def: '', desc: 'API key for the self-hosted OpenAI-compatible endpoint below.' },
      { k: 'CUSTOMOPENAI_URL', kind: 'str', def: '', ex: 'http://localhost:1234/v1', desc: 'Base URL of the OpenAI-compatible backend (LM Studio, vLLM, llama.cpp server…).' },
      { k: 'SUNO_API_ORG_API_KEY', kind: 'secret', def: '', desc: 'Suno music generation via sunoapi.org (unofficial API).' },
      { k: 'ELEVEN_LABS_API_KEY', kind: 'secret', def: '', desc: 'ElevenLabs text-to-speech.' },
    ],
  },
  {
    id: 'compat',
    title: 'Compatible providers',
    desc: 'Self-hosted or gateway instances registered from environment variables: OPENAICOMPATIBLE_<NAME>_API_KEY / _URL (chat, speech-to-text and text-to-speech) and ANTHROPICCOMPATIBLE_<NAME>_API_KEY / _URL (chat only). An instance is registered only while its API key is set. A name colliding with a built-in provider is silently skipped by the backend on startup.',
    keys: [],
  },
  {
    id: 'routing',
    title: 'Model Routing',
    searchable: true,
    desc: 'Which provider and model serve each capability, and how requests fail over when a provider is unavailable.',
    keys: [
      { k: 'DEFAULT_PROVIDER', kind: 'provider-combo', def: '', ex: 'Melious', desc: 'Provider used when a request doesn\'t specify one.' },
      { k: 'DEFAULT_MODEL', kind: 'str', def: '', ex: 'glm-5.3', desc: 'Model used when a request doesn\'t specify one.' },
      { k: 'FAILOVER_CHAIN_MASTER', kind: 'enum-failover', def: 'auto', desc: 'Fallback chain for the master agent.', opts: ['auto', 'disabled'], ex: 'melious/glm-5.3, deepseek/deepseek-chat' },
      { k: 'FAILOVER_CHAIN_SUBAGENT', kind: 'enum-failover', def: 'auto', desc: 'Fallback chain for sub-agents.', opts: ['auto', 'disabled'], ex: 'deepseek/deepseek-chat' },
      { k: 'STT_PROVIDER', kind: 'provider-combo', def: '', ex: 'OpenAI', desc: 'Provider for speech-to-text.' },
      { k: 'STT_MODEL', kind: 'str', def: '', ex: 'whisper-1', desc: 'Model for speech-to-text.' },
      { k: 'TTS_PROVIDER', kind: 'provider-combo', def: '', ex: 'elevenlabs', desc: 'Provider for text-to-speech.' },
      { k: 'TTS_MODEL', kind: 'str', def: '', ex: 'eleven_multilingual_v2', desc: 'Model for text-to-speech.' },
      { k: 'TTS_VOICE', kind: 'str', def: '', ex: 'Rachel', desc: 'Voice used for text-to-speech.' },
      { k: 'VISION_PROVIDER', kind: 'str', def: '', ex: 'OpenAI', desc: 'Provider for image understanding.' },
      { k: 'VISION_MODEL', kind: 'str', def: '', ex: 'gpt-5-mini', desc: 'Model for image understanding.' },
      { k: 'OCR_PROVIDER', kind: 'str', def: '', ex: 'Gemini', desc: 'Provider for OCR.' },
      { k: 'MODERATION_PROVIDER', kind: 'str', def: '', ex: 'Gemini', desc: 'Provider for content moderation.' },
      { k: 'MODERATION_MODEL', kind: 'str', def: '', ex: 'models/gemini-2.5-flash', desc: 'Model for content moderation.' },
    ],
  },
  {
    id: 'behavior',
    title: 'Behavior',
    searchable: true,
    desc: 'Sampling, retry and persona knobs applied to every LLM call.',
    keys: [
      { k: 'TEMPERATURE', kind: 'float', def: '1.0', min: 0, max: 2, desc: 'Sampling temperature; higher is more random.' },
      { k: 'MAX_TOKENS', kind: 'int', def: '32000', min: 1, desc: 'Maximum response tokens.' },
      { k: 'FREQUENCY_PENALTY', kind: 'float', def: '0.0', min: 0, max: 2, desc: 'Frequency penalty.' },
      { k: 'PRESENCE_PENALTY', kind: 'float', def: '0.0', min: 0, max: 2, desc: 'Presence penalty.' },
      { k: 'RETRIES', kind: 'int', def: '3', min: 0, max: 10, desc: 'API retry attempts.' },
      { k: 'TIMEOUT', kind: 'int', def: '180', min: 1, desc: 'API call timeout, seconds.' },
      { k: 'BACKOFF_FACTOR', kind: 'float', def: '0.5', min: 0, desc: 'Exponential backoff factor between API retries.' },
      { k: 'LLM_ROLE', kind: 'text', def: '', ex: 'You are a precise senior Rust engineer…', desc: 'Persona text injected into the master agent prompt.' },
      { k: 'SHOW_LLM_THOUGHTS', kind: 'bool', def: false, desc: 'Render the model\'s reasoning stream in the chat.' },
      { k: 'LOG_PROMPT_DATA', kind: 'bool', def: false, desc: 'Log full prompts and responses to disk (debugging).' },
      { k: 'PROXY', kind: 'str', def: '', ex: 'http://127.0.0.1:7890', desc: 'HTTP(S) proxy for all API calls.' },
    ],
  },
  {
    id: 'capabilities',
    title: 'Capabilities',
    searchable: true,
    desc: 'What the agent may do on this machine and which MCP transports are enabled.',
    keys: [
      { k: 'FILESYSTEM_ACCESS', kind: 'bool', def: true, desc: 'Let the agent read and write the filesystem. Forced ON by desktop onboarding (mirrors TUI generation).' },
      { k: 'ALLOW_DELEGATION', kind: 'bool', def: true, desc: 'Allow the master agent to spawn sub-agents.' },
      { k: 'DELEGATE_TASK_TIMEOUT', kind: 'int', def: '600', min: 1, desc: 'Sub-agent task timeout, seconds.' },
      { k: 'ENABLE_MCP_SSE', kind: 'bool', def: true, desc: 'Enable MCP servers over SSE.' },
      { k: 'ENABLE_MCP_STDIO', kind: 'bool', def: true, desc: 'Enable MCP servers over stdio (local tool servers).' },
      { k: 'ENABLE_MCP_REST', kind: 'bool', def: true, desc: 'Enable MCP servers over REST / streamable HTTP.' },
      { k: 'HOME_DIR', kind: 'path', def: '~/chibi-bot/home', desc: 'Agent home directory.' },
      { k: 'WORKING_DIR', kind: 'path', def: '~/chibi-bot/home', desc: 'Default working directory for tool calls.' },
      { k: 'SKILLS_DIR', kind: 'path', def: '~/chibi-bot/skills', desc: 'Directory of user-defined skills.' },
      { k: 'SHOW_USAGE', kind: 'bool', def: false, desc: 'Report token usage in the UI (usage-reporting path).' },
    ],
  },
  {
    id: 'memory',
    title: 'Memory & Context',
    searchable: true,
    desc: 'Long-term vector memory and conversation-context management. ChromaDB runs embedded (local) by default; switch its location to remote to expose the server connection fields.',
    keys: [
      { k: 'MAX_HISTORY_TOKENS', kind: 'int', def: '200000', min: 1, desc: 'Prompt-size threshold that triggers proactive summarization.' },
      { k: 'ENABLE_INFINITE_CONTEXT', kind: 'bool', def: true, desc: 'ChromaDB-backed long-term memory. Forced ON by desktop onboarding (mirrors TUI generation).' },
      {
        k: 'CHROMA_LOCATION', kind: 'app-enum', app: true, appKey: 'chromaLocation', def: 'local', opts: ['local', 'remote'],
        desc: 'Where ChromaDB runs. local = embedded instance, no connection settings. remote reveals the server fields below; switching back to local clears CHROMA_HOST.',
        conditional: ['CHROMA_HOST', 'CHROMA_PORT'],
      },
      { k: 'CHROMA_HOST', kind: 'str', def: '', ex: 'http://localhost:8000', desc: 'Chroma server URL. Empty means the embedded local instance.' },
      { k: 'CHROMA_PORT', kind: 'int', def: '8000', min: 1, max: 65535, desc: 'Chroma server port.' },
      { k: 'CHROMA_HISTORY_RETENTION_DAYS', kind: 'int', def: '180', min: 1, desc: 'Days to keep vectorized history.' },
      { k: 'MEMORY_SEARCH_LIMIT', kind: 'int', def: '5', min: 1, desc: 'Memories retrieved per search.' },
      { k: 'EMBEDDING_FUNCTION', kind: 'enum', def: 'LOCAL', opts: ['LOCAL', 'OPENAI', 'GEMINI', 'MISTRALAI', 'JINA'], desc: 'Embedding provider for vector memory.' },
      { k: 'EMBEDDING_MODEL', kind: 'str', def: '', ex: 'text-embedding-3-small', desc: 'Embedding model; depends on the embedding provider.' },
      { k: 'BATCH_TOKEN_LIMIT', kind: 'int', def: '30000', min: 1, desc: 'Batch token limit for context retrieval.' },
      { k: 'REACTIVE_CONTEXT_RECOVERY', kind: 'bool', def: true, desc: 'Auto-summarize and retry when the context overflows.' },
      { k: 'CONTEXT_FORCED_COMPACTION_ENABLED', kind: 'bool', def: true, desc: 'Re-measure every thread after each answer and compact it in the background once the context reaches the threshold.' },
      { k: 'CONTEXT_SIZE_WARNING_THRESHOLD', kind: 'int', def: '50', min: 0, max: 100, desc: 'Context percentage above which the per-turn context note fires.' },
    ],
  },
  {
    id: 'storage',
    title: 'Storage',
    searchable: true,
    desc: 'Where conversations, uploaded files and vector data live. Pick local file storage or Redis; DynamoDB support is being removed from the backend.',
    keys: [
      {
        k: 'STORAGE_MODE', kind: 'app-enum', app: true, appKey: 'storageMode', def: 'local', opts: ['local', 'redis'],
        desc: 'Backend storage engine. local = files under LOCAL_DATA_PATH. redis reveals the connection fields below; switching back to local clears them.',
        conditional: ['REDIS', 'REDIS_PASSWORD'],
      },
      { k: 'LOCAL_DATA_PATH', kind: 'path', def: '~/chibi-bot/data', desc: 'Local storage root.' },
      { k: 'FILE_STORAGE', kind: 'enum', def: 'telegram', opts: ['local', 'telegram'], desc: 'Where uploaded files are stored.' },
      { k: 'REDIS', kind: 'str', def: '', ex: 'redis://localhost:6379/0', desc: 'Redis URL; used as the storage backend when Storage mode is redis.' },
      { k: 'REDIS_PASSWORD', kind: 'secret', def: '', desc: 'Redis auth password.' },
    ],
  },
  {
    id: 'search',
    title: 'Search & Web',
    searchable: true,
    desc: 'Credentials for tool-backed web search and reader access.',
    keys: [
      { k: 'JINA_API_KEY', kind: 'secret', def: '', desc: 'Jina Reader/search; enables Jina-first hybrid web routing (500 RPM free tier).' },
    ],
  },
  {
    id: 'imagegen',
    title: 'Image Generation',
    searchable: true,
    desc: 'Defaults for the image-generation tools and per-provider sizing.',
    keys: [
      { k: 'IMAGE_GENERATIONS_LIMIT', kind: 'int', def: '0', min: 0, desc: 'Monthly image limit per user; 0 = unlimited.' },
      { k: 'VIDEO_GENERATIONS_LIMIT', kind: 'int', def: '0', min: 0, desc: 'Monthly video limit per user; 0 = unlimited.' },
      { k: 'VIDEO_GENERATIONS_WHITELIST', kind: 'csv', def: '', ex: '123456789, @foobar', desc: 'User IDs exempt from the monthly video limit.' },
      { k: 'IMAGE_N_CHOICES', kind: 'int', def: '1', min: 1, max: 4, desc: 'Number of image choices per generation (1–4).' },
      { k: 'IMAGE_QUALITY', kind: 'enum', def: 'auto', opts: ['auto', 'standard', 'hd', 'low', 'medium', 'high'], desc: 'Requested image quality.' },
      { k: 'IMAGE_ASPECT_RATIO', kind: 'enum', def: '16:9', opts: ['1:1', '4:3', '3:2', '16:9', '9:16', '21:9'], desc: 'Default aspect ratio.' },
      { k: 'IMAGE_SIZE_OPENAI', kind: 'str', def: '1536x1024', ex: '1536x1024', desc: 'OpenAI image size (WxH).' },
      { k: 'IMAGE_SIZE_NANO_BANANA', kind: 'enum', def: '2K', opts: ['1K', '2K', '4K'], desc: 'Nano Banana Pro (Gemini) output resolution.' },
      { k: 'IMAGE_SIZE_IMAGEN', kind: 'enum', def: '2K', opts: ['1K', '2K'], desc: 'Google Imagen output resolution.' },
      { k: 'IMAGE_SIZE_ALIBABA', kind: 'str', def: '1664*928', ex: '1664*928', desc: 'Alibaba (Wan) image size (W*H, asterisk-separated).' },
    ],
  },
  {
    id: 'scheduler',
    title: 'Scheduler',
    searchable: true,
    desc: 'Background scheduled tasks: what they may do and how failures are reported.',
    keys: [
      { k: 'SCHEDULER_TOOL_ENABLED', kind: 'bool', def: true, desc: 'Expose the scheduler tool to the agent.' },
      { k: 'SCHEDULER_NOTIFY_ENABLED', kind: 'bool', def: false, desc: 'Allow scheduled tasks to send notifications.' },
      { k: 'SCHEDULER_AGENT_COMMANDS_ENABLED', kind: 'bool', def: false, desc: 'Allow scheduled tasks to run agent commands.' },
      { k: 'SCHEDULER_COMMAND_TIMEOUT_MAX', kind: 'int', def: '900', min: 1, desc: 'Max runtime for a scheduled command, seconds.' },
      { k: 'SCHEDULER_MISFIRE_GRACE_TIME', kind: 'int', def: '3600', min: 0, desc: 'Grace period for missed runs, seconds.' },
      { k: 'SCHEDULER_FAILURE_NOTIFY', kind: 'bool', def: true, desc: 'Notify the user when a scheduled task fails.' },
    ],
  },
  {
    id: 'advanced',
    title: 'Advanced',
    searchable: true,
    desc: 'Model and tool restrictions. Leave empty to allow everything.',
    keys: [
      { k: 'MODELS_WHITELIST', kind: 'csv', def: '', ex: 'glm-5.3, deepseek-chat', desc: 'Allowed models; when set, the blacklist is ignored.' },
      { k: 'MODELS_BLACKLIST', kind: 'csv', def: '', ex: 'some-experimental-model', desc: 'Disallowed models.' },
      { k: 'IMAGE_MODELS_WHITELIST', kind: 'csv', def: '', ex: 'qwen-vl-max, gemini-3-pro-image', desc: 'Allowed image models; when set, the model whitelists do not apply to image models.' },
      { k: 'TOOLS_WHITELIST', kind: 'csv', def: '', ex: 'web_search, run_command', desc: 'Allowed tools; empty = all tools.' },
    ],
  },
];

export const TOTAL_ROWS = SECTIONS.reduce((n, s) => n + s.keys.length, 0);
export const APP_ROWS = SECTIONS.reduce((n, s) => n + s.keys.filter((d) => d.app).length, 0);
export const BACKEND_ROWS = TOTAL_ROWS - APP_ROWS;

/** Chip label per editor kind (bool and app-enum rows carry no kind chip). */
export const KIND_LABEL: Partial<Record<KeyKind, string>> = {
  secret: 'secret',
  str: 'string',
  'provider-combo': 'string',
  enum: 'enum',
  'enum-failover': 'enum',
  int: 'int',
  float: 'float',
  path: 'path',
  csv: 'csv',
  text: 'text',
};

const BY_KEY = new Map<string, KeyDef>();
for (const s of SECTIONS) for (const d of s.keys) BY_KEY.set(d.k, d);

export function defOf(key: string): KeyDef | undefined {
  return BY_KEY.get(key);
}

export function sectionById(id: string): SectionDef | undefined {
  return SECTIONS.find((s) => s.id === id);
}

/** Full-width rows (multiline content needs the whole card width). */
export function isFullWidth(d: KeyDef): boolean {
  return d.kind === 'csv' || d.kind === 'text';
}
