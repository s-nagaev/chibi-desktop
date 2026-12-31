/**
 * Delegation metadata parsed from the `delegate_task` tool events: the tool
 * name the subagent panel attributes rows to, the unlabeled fallback, the
 * args parser (the delegated model plus the optional subagent label) and the
 * failure-reason shortener for the row subtitle. Pure, no state.
 */
import type { DelegateMeta } from './state.types';

/** The tool whose calls the subagents panel attributes rows to. */
export const DELEGATE_TOOL = 'delegate_task';

/** `DelegateMeta` for a call the backend sent no parsable metadata for. */
export const UNLABELED_DELEGATION: DelegateMeta = { subagentName: null, model: null };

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

/** First non-empty line of a failure preview, capped for a row subtitle. */
export function shortErrorReason(preview: string | null | undefined): string | undefined {
  const line = preview
    ?.split('\n')
    .map((l) => l.trim())
    .find((l) => l !== '');
  if (line === undefined || line === '') return undefined;
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}
