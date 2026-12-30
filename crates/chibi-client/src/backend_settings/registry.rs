use super::doc::{SettingsDoc, ValueState};
use super::{Group, KeyDef, Kind, ValidationError};

// Key registry

const S2: &str = "2. LLM PROVIDERS";
const S3: &str = "3. MEDIA PROVIDERS";
const S4: &str = "4. STORAGE CONFIGURATION";
const S5: &str = "5. AGENT CAPABILITIES";
const S6: &str = "6. MCP CONFIGURATION";
const S7: &str = "7. WHITELISTS AND RESTRICTIONS";
const S8: &str = "8. BEHAVIOR SETTINGS";
const S10: &str = "10. PROVIDER SELECTION";
const S11: &str = "11. CONVERSATION SETTINGS";
pub(super) const S12: &str = "12. SEARCH CAPABILITIES";
const S13: &str = "13. TELEGRAM ADVANCED";
const S15: &str = "15. INFLUXDB METRICS";
const S16: &str = "16. LOGGING AND DEBUGGING";
const S17: &str = "17. GENERAL SETTINGS";
const S18: &str = "18. SCHEDULER";
const S41: &str = "4.1 INFINITE CONTEXT (ChromaDB)";

/// The static key registry (owner-approved stripped slice, plan.md v2;
/// reworked 2026-10-10 with the Integrations and Service groups). Explicitly
/// excluded: `CLIENT` (force-set by the backend CLI, inert in the file),
/// telegram keys and telegram-access whitelists, memory group, heartbeat.
/// Unknown file keys are tolerated and never rewritten.
pub const REGISTRY: &[KeyDef] = &[
    // ---- Group 1: LLM Providers (31 rows) ----
    secret(
        "OPENAI_API_KEY",
        Group::ProviderKeys,
        S2,
        "OpenAI API key (GPT, Whisper, DALL-E)",
    ),
    secret(
        "ANTHROPIC_API_KEY",
        Group::ProviderKeys,
        S2,
        "Anthropic API key (Claude models)",
    ),
    secret(
        "GEMINI_API_KEY",
        Group::ProviderKeys,
        S2,
        "Google Gemini API key (Gemini, Imagen)",
    ),
    secret(
        "GROK_API_KEY",
        Group::ProviderKeys,
        S2,
        "xAI API key (Grok models)",
    ),
    secret(
        "MISTRALAI_API_KEY",
        Group::ProviderKeys,
        S2,
        "Mistral API key (Mistral, Codestral)",
    ),
    secret(
        "ALIBABA_API_KEY",
        Group::ProviderKeys,
        S2,
        "Alibaba Cloud API key (Qwen, Wan)",
    ),
    secret(
        "DEEPSEEK_API_KEY",
        Group::ProviderKeys,
        S2,
        "DeepSeek API key",
    ),
    secret(
        "MINIMAX_API_KEY",
        Group::ProviderKeys,
        S2,
        "MiniMax API key",
    ),
    secret(
        "MOONSHOTAI_API_KEY",
        Group::ProviderKeys,
        S2,
        "Moonshot AI API key (Kimi)",
    ),
    secret(
        "ZHIPUAI_API_KEY",
        Group::ProviderKeys,
        S2,
        "Zhipu AI API key (GLM)",
    ),
    secret(
        "OPENROUTER_API_KEY",
        Group::ProviderKeys,
        S2,
        "OpenRouter API key",
    ),
    secret(
        "MELIOUS_API_KEY",
        Group::ProviderKeys,
        S2,
        "Melious API key",
    ),
    secret(
        "LYCEUM_API_KEY",
        Group::ProviderKeys,
        S2,
        "Lyceum API key (open models, EU)",
    ),
    secret(
        "GREENPT_API_KEY",
        Group::ProviderKeys,
        S2,
        "GreenPT API key (open models, EU)",
    ),
    secret(
        "NOVITA_AI_API_KEY",
        Group::ProviderKeys,
        S2,
        "Novita AI API key",
    ),
    secret(
        "MIMO_API_KEY",
        Group::ProviderKeys,
        S2,
        "Xiaomi MiMo API key",
    ),
    secret(
        "CHEAPERINFERENCE_API_KEY",
        Group::ProviderKeys,
        S2,
        "Cheaper Inference API key",
    ),
    secret(
        "DEEPINFRA_API_KEY",
        Group::ProviderKeys,
        S2,
        "DeepInfra API key",
    ),
    secret(
        "TOGETHER_API_KEY",
        Group::ProviderKeys,
        S2,
        "Together AI API key",
    ),
    secret(
        "FIREWORKS_API_KEY",
        Group::ProviderKeys,
        S2,
        "Fireworks AI API key",
    ),
    secret(
        "NEBIUS_API_KEY",
        Group::ProviderKeys,
        S2,
        "Nebius Token Factory API key",
    ),
    secret(
        "BASETEN_API_KEY",
        Group::ProviderKeys,
        S2,
        "Baseten API key",
    ),
    secret(
        "SAMBANOVA_API_KEY",
        Group::ProviderKeys,
        S2,
        "SambaNova API key",
    ),
    secret(
        "SILICONFLOW_API_KEY",
        Group::ProviderKeys,
        S2,
        "SiliconFlow API key",
    ),
    secret(
        "PARASAIL_API_KEY",
        Group::ProviderKeys,
        S2,
        "Parasail API key",
    ),
    secret(
        "FEATHERLESS_API_KEY",
        Group::ProviderKeys,
        S2,
        "Featherless API key",
    ),
    secret("ENTRIM_API_KEY", Group::ProviderKeys, S2, "Entrim API key"),
    secret(
        "CLOUDFLARE_API_KEY",
        Group::ProviderKeys,
        S2,
        "Cloudflare API key (chat-only)",
    ),
    secret(
        "CLOUDFLARE_ACCOUNT_ID",
        Group::ProviderKeys,
        S2,
        "Cloudflare account ID (required with the key)",
    ),
    secret(
        "CUSTOMOPENAI_API_KEY",
        Group::ProviderKeys,
        S2,
        "Custom OpenAI-compatible endpoint key",
    ),
    KeyDef {
        key: "CUSTOMOPENAI_URL",
        group: Group::ProviderKeys,
        kind: Kind::PlainStr,
        default: "http://localhost:1234/v1",
        description: "Custom OpenAI-compatible endpoint URL",
        secret: false,
        commented: false,
        section: S2,
    },
    // ---- Group 2: Media providers (2 rows) ----
    secret(
        "SUNO_API_ORG_API_KEY",
        Group::MediaProviders,
        S3,
        "Suno API key (music generation)",
    ),
    secret(
        "ELEVEN_LABS_API_KEY",
        Group::MediaProviders,
        S3,
        "ElevenLabs API key (text-to-speech)",
    ),
    // ---- Group 3: Integrations (3 rows) ----
    secret(
        "JINA_API_KEY",
        Group::Integrations,
        S12,
        "Jina AI API key (web reading and search)",
    ),
    secret_commented(
        "GOOGLE_SEARCH_API_KEY",
        Group::Integrations,
        S12,
        "Google Custom Search API key",
    ),
    KeyDef {
        key: "GOOGLE_SEARCH_CX",
        group: Group::Integrations,
        kind: Kind::PlainStr,
        default: "",
        description: "Google Custom Search Engine ID",
        secret: false,
        commented: true,
        section: S12,
    },
    // ---- Group 4: Model Routing (14 rows) ----
    KeyDef {
        key: "DEFAULT_PROVIDER",
        group: Group::ModelRouting,
        kind: Kind::PlainStr,
        default: "",
        description: "Default LLM provider when not specified",
        secret: false,
        commented: false,
        section: S8,
    },
    KeyDef {
        key: "DEFAULT_MODEL",
        group: Group::ModelRouting,
        kind: Kind::PlainStr,
        default: "",
        description: "Default LLM model when not specified",
        secret: false,
        commented: false,
        section: S8,
    },
    plain_commented("STT_PROVIDER", S10, "Default speech-to-text provider"),
    plain_commented("STT_MODEL", S10, "Default speech-to-text model"),
    plain_commented("TTS_PROVIDER", S10, "Default text-to-speech provider"),
    plain_commented("TTS_MODEL", S10, "Default text-to-speech model"),
    plain_commented("TTS_VOICE", S10, "Default text-to-speech voice"),
    plain_commented("VISION_PROVIDER", S10, "Default vision provider"),
    plain_commented("VISION_MODEL", S10, "Default vision model"),
    plain_commented("OCR_PROVIDER", S10, "Default OCR provider"),
    plain_commented(
        "MODERATION_PROVIDER",
        S10,
        "Default content moderation provider",
    ),
    plain_commented("MODERATION_MODEL", S10, "Default content moderation model"),
    KeyDef {
        key: "FAILOVER_CHAIN_MASTER",
        group: Group::ModelRouting,
        kind: Kind::PlainStr,
        default: "auto",
        description: "Failover chain for main chat requests (auto, disabled, or provider/model pairs)",
        secret: false,
        commented: true,
        section: S11,
    },
    KeyDef {
        key: "FAILOVER_CHAIN_SUBAGENT",
        group: Group::ModelRouting,
        kind: Kind::PlainStr,
        default: "auto",
        description: "Failover chain for sub-agent requests (auto, disabled, or provider/model pairs)",
        secret: false,
        commented: true,
        section: S11,
    },
    // ---- Group 4: Core behaviour (18 rows) ----
    KeyDef {
        key: "FILESYSTEM_ACCESS",
        group: Group::CoreBehaviour,
        kind: Kind::Bool,
        default: "false",
        description: "Allow the agent to access the filesystem",
        secret: false,
        commented: false,
        section: S5,
    },
    KeyDef {
        key: "ENABLE_MCP_STDIO",
        group: Group::CoreBehaviour,
        kind: Kind::Bool,
        default: "false",
        description: "Enable MCP stdio connections",
        secret: false,
        commented: false,
        section: S6,
    },
    KeyDef {
        key: "ENABLE_MCP_SSE",
        group: Group::CoreBehaviour,
        kind: Kind::Bool,
        default: "true",
        description: "Enable MCP SSE connections",
        secret: false,
        commented: false,
        section: S6,
    },
    KeyDef {
        key: "ALLOW_DELEGATION",
        group: Group::CoreBehaviour,
        kind: Kind::Bool,
        default: "true",
        description: "Allow the agent to delegate tasks to sub-agents",
        secret: false,
        commented: false,
        section: S5,
    },
    KeyDef {
        key: "TEMPERATURE",
        group: Group::CoreBehaviour,
        kind: Kind::Float { min: 0.0, max: 2.0 },
        default: "1.0",
        description: "Sampling temperature (0.0-2.0)",
        secret: false,
        commented: false,
        section: S8,
    },
    KeyDef {
        key: "MAX_TOKENS",
        group: Group::CoreBehaviour,
        kind: Kind::Int {
            min: 1,
            max: 1_000_000,
        },
        default: "32000",
        description: "Maximum number of tokens in LLM responses",
        secret: false,
        commented: false,
        section: S8,
    },
    KeyDef {
        key: "RETRIES",
        group: Group::CoreBehaviour,
        kind: Kind::Int { min: 0, max: 100 },
        default: "3",
        description: "Retry attempts for failed API calls",
        secret: false,
        commented: false,
        section: S8,
    },
    KeyDef {
        key: "TIMEOUT",
        group: Group::CoreBehaviour,
        kind: Kind::Int {
            min: 1,
            max: 86_400,
        },
        default: "180",
        description: "API call timeout in seconds",
        secret: false,
        commented: false,
        section: S8,
    },
    KeyDef {
        key: "SHOW_LLM_THOUGHTS",
        group: Group::CoreBehaviour,
        kind: Kind::Bool,
        default: "false",
        description: "Show LLM reasoning/thought process",
        secret: false,
        commented: false,
        section: S16,
    },
    KeyDef {
        key: "LOG_PROMPT_DATA",
        group: Group::CoreBehaviour,
        kind: Kind::Bool,
        default: "false",
        description: "Log prompt data for debugging",
        secret: false,
        commented: false,
        section: S16,
    },
    KeyDef {
        key: "PUBLIC_MODE",
        group: Group::CoreBehaviour,
        kind: Kind::Bool,
        default: "false",
        description: "Enable public mode",
        secret: false,
        commented: false,
        section: S17,
    },
    KeyDef {
        key: "PROXY",
        group: Group::CoreBehaviour,
        kind: Kind::PlainStr,
        default: "",
        description: "General proxy URL for all API calls",
        secret: false,
        commented: true,
        section: S17,
    },
    KeyDef {
        key: "ENABLE_INFINITE_CONTEXT",
        group: Group::CoreBehaviour,
        kind: Kind::Bool,
        default: "true",
        description: "Enable infinite context via ChromaDB vector storage",
        secret: false,
        commented: false,
        section: S41,
    },
    KeyDef {
        key: "SCHEDULER_NOTIFY_ENABLED",
        group: Group::CoreBehaviour,
        kind: Kind::Bool,
        default: "false",
        description: "Allow scheduled jobs to send static notify messages without waking the agent",
        secret: false,
        commented: false,
        section: S18,
    },
    KeyDef {
        key: "MAX_CONVERSATION_AGE_MINUTES",
        group: Group::CoreBehaviour,
        kind: Kind::Int {
            min: 1,
            max: 525_600,
        },
        default: "360",
        description: "Conversation age in minutes before it is cleaned up",
        secret: false,
        commented: false,
        section: S11,
    },
    KeyDef {
        key: "BOT_NAME",
        group: Group::CoreBehaviour,
        kind: Kind::PlainStr,
        default: "Chibi",
        description: "Display name for the bot",
        secret: false,
        commented: false,
        section: S13,
    },
    KeyDef {
        key: "SHOW_USAGE",
        group: Group::CoreBehaviour,
        kind: Kind::Bool,
        default: "false",
        description: "Show token usage under responses",
        secret: false,
        commented: false,
        section: S17,
    },
    KeyDef {
        key: "LLM_ROLE",
        group: Group::CoreBehaviour,
        kind: Kind::PlainStr,
        default: "",
        description: "Custom LLM role/persona text injected into the agent prompt",
        secret: false,
        commented: true,
        section: S8,
    },
    // ---- Group 5: Model Restrictions (3 rows, owner 2026-10-03) ----
    csv("MODELS_WHITELIST", "Comma-separated list of allowed models"),
    csv(
        "MODELS_BLACKLIST",
        "Comma-separated list of disallowed models",
    ),
    csv("TOOLS_WHITELIST", "Comma-separated list of allowed tools"),
    // ---- Group 6: Agent paths (3 rows) ----
    path("HOME_DIR", "Agent home directory"),
    path("WORKING_DIR", "Agent working directory"),
    path("SKILLS_DIR", "Directory with user custom skills"),
    // ---- Group 7: Service (5 rows, storage & metrics) ----
    KeyDef {
        key: "REDIS",
        group: Group::Service,
        kind: Kind::Secret,
        default: "",
        description: "Redis connection URL (overrides local storage)",
        secret: true,
        commented: true,
        section: S4,
    },
    KeyDef {
        key: "INFLUXDB_URL",
        group: Group::Service,
        kind: Kind::PlainStr,
        default: "",
        description: "InfluxDB URL for metrics collection",
        secret: false,
        commented: true,
        section: S15,
    },
    secret_commented(
        "INFLUXDB_TOKEN",
        Group::Service,
        S15,
        "InfluxDB token for authentication",
    ),
    KeyDef {
        key: "INFLUXDB_ORG",
        group: Group::Service,
        kind: Kind::PlainStr,
        default: "",
        description: "InfluxDB organization",
        secret: false,
        commented: true,
        section: S15,
    },
    KeyDef {
        key: "INFLUXDB_BUCKET",
        group: Group::Service,
        kind: Kind::PlainStr,
        default: "",
        description: "InfluxDB bucket for metrics",
        secret: false,
        commented: true,
        section: S15,
    },
];

/// Keys that the generated template MUST ship with a forced `true` value
/// (owner decision 2026-10-03), regardless of what the vendored template
/// carries. This list is only about template generation: the keys here may
/// (and do) also appear as registered UI rows in [`REGISTRY`]; being listed
/// here does not make them hidden from the config screen.
pub const TEMPLATE_ONLY_FORCED_DEFAULTS: &[(&str, &str)] = &[("ENABLE_INFINITE_CONTEXT", "true")];

const fn secret(
    key: &'static str,
    group: Group,
    section: &'static str,
    description: &'static str,
) -> KeyDef {
    KeyDef {
        key,
        group,
        kind: Kind::Secret,
        default: "",
        description,
        secret: true,
        commented: false,
        section,
    }
}

const fn secret_commented(
    key: &'static str,
    group: Group,
    section: &'static str,
    description: &'static str,
) -> KeyDef {
    KeyDef {
        key,
        group,
        kind: Kind::Secret,
        default: "",
        description,
        secret: true,
        commented: true,
        section,
    }
}

const fn plain_commented(
    key: &'static str,
    section: &'static str,
    description: &'static str,
) -> KeyDef {
    KeyDef {
        key,
        group: Group::ModelRouting,
        kind: Kind::PlainStr,
        default: "",
        description,
        secret: false,
        commented: true,
        section,
    }
}

const fn csv(key: &'static str, description: &'static str) -> KeyDef {
    KeyDef {
        key,
        group: Group::Restrictions,
        kind: Kind::Csv,
        default: "",
        description,
        secret: false,
        commented: false,
        section: S7,
    }
}

const fn path(key: &'static str, description: &'static str) -> KeyDef {
    KeyDef {
        key,
        group: Group::AgentPaths,
        kind: Kind::Path,
        default: "",
        description,
        secret: false,
        commented: false,
        section: S5,
    }
}

pub fn registry_get(key: &str) -> Option<&'static KeyDef> {
    REGISTRY.iter().find(|d| d.key == key)
}

// Validation (client-side; the backend validates nothing at startup)

/// Validate one value against its registry kind.
pub fn validate_value(kind: &Kind, value: &str) -> Result<(), String> {
    match kind {
        Kind::Secret | Kind::PlainStr => Ok(()),
        Kind::Bool => {
            let v = value.trim().to_ascii_lowercase();
            if matches!(v.as_str(), "true" | "false" | "1" | "0" | "yes" | "no") {
                Ok(())
            } else {
                Err(format!(
                    "expected a boolean (true/false/1/0/yes/no), got {:?}",
                    value
                ))
            }
        }
        Kind::Enum(options) => {
            if options.contains(&value.trim()) {
                Ok(())
            } else {
                Err(format!("expected one of {:?}, got {:?}", options, value))
            }
        }
        Kind::Int { min, max } => match value.trim().parse::<i64>() {
            Ok(n) if n >= *min && n <= *max => Ok(()),
            Ok(n) => Err(format!("{} is out of range {}..={}", n, min, max)),
            Err(_) => Err(format!("expected an integer, got {:?}", value)),
        },
        Kind::Float { min, max } => match value.trim().parse::<f64>() {
            Ok(f) if f.is_finite() && f >= *min && f <= *max => Ok(()),
            Ok(f) => Err(format!("{} is out of range {}..={}", f, min, max)),
            Err(_) => Err(format!("expected a number, got {:?}", value)),
        },
        Kind::Csv => {
            let v = value.trim();
            if v.is_empty() {
                return Ok(());
            }
            if v.split(',').any(|item| item.trim().is_empty()) {
                Err("comma-separated list contains an empty item".to_string())
            } else {
                Ok(())
            }
        }
        Kind::Path => {
            let v = value.trim();
            if v.is_empty() {
                return Err("path must not be empty".to_string());
            }
            if v.contains('\0') {
                return Err("path contains a NUL byte".to_string());
            }
            if v.starts_with('~') && dirs::home_dir().is_none() {
                return Err("cannot expand ~: home directory unknown".to_string());
            }
            Ok(())
        }
    }
}

/// Validate all registry keys currently set in the document. Returns one
/// structured error per failing row; empty `Vec` = valid.
pub fn validate_doc(doc: &SettingsDoc) -> Vec<ValidationError> {
    let mut errors = Vec::new();
    for def in REGISTRY {
        if let ValueState::Active { value } = doc.get(def.key) {
            if let Err(message) = validate_value(&def.kind, &value) {
                errors.push(ValidationError {
                    key: def.key,
                    message,
                });
            }
        }
    }
    errors
}
