/**
 * Delegation metadata parsed from the `delegate_task` tool events: the tool
 * name the dock attributes subagent rows to, the unlabeled fallback, the args
 * parser (the delegated model plus the optional subagent label) and the
 * subtitle shorteners for the row's task and failure lines. Pure, no state.
 */
import type { DelegateMeta } from './state.types';

/** The tool whose calls the dock attributes subagent rows to. */
export const DELEGATE_TOOL = 'delegate_task';

/**
 * Parse a delegation call's args: the model from `provider_and_model`
 * (`"provider/model"`, case preserved as sent) with the legacy
 * `provider_name`/`model_name` pair as fallback, plus the frame's optional
 * `subagentName` label. A truncated args marker or absent fields yield nulls
 * (the row then falls back to the `agent_event` model label).
 */
export function parseDelegateArgs(args: unknown, subagentName: string | null | undefined): DelegateMeta {
  let model: string | null = null;
  if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
    const record = args as Record<string, unknown>;
    const merged = typeof record.provider_and_model === 'string' ? record.provider_and_model.trim() : '';
    if (merged !== '') {
      const slash = merged.indexOf('/');
      model = slash === -1 ? merged : merged.slice(slash + 1).trim() || merged;
    } else {
      const legacy = typeof record.model_name === 'string' ? record.model_name.trim() : '';
      if (legacy !== '') model = legacy;
    }
  }
  const name = subagentName?.trim() ?? '';
  return { subagentName: name === '' ? null : name, model };
}

/** First non-empty line of a text, capped for a row subtitle. */
function firstLine(text: string | null | undefined): string | undefined {
  const line = text
    ?.split('\n')
    .map((l) => l.trim())
    .find((l) => l !== '');
  if (line === undefined || line === '') return undefined;
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

/** First non-empty line of a failure preview, capped for a row subtitle. */
export function shortErrorReason(preview: string | null | undefined): string | undefined {
  return firstLine(preview);
}

/**
 * First non-empty line of the delegation call's `prompt` argument, capped for
 * the dock row's task column. Absent or non-string prompts yield undefined.
 */
export function shortTaskLine(args: unknown): string | undefined {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const prompt = (args as Record<string, unknown>).prompt;
  return typeof prompt === 'string' ? firstLine(prompt) : undefined;
}
