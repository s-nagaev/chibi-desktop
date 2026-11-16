/**
 * Slash commands (design-doc §3.3): commands are ordinary prompts, the
 * reply comes back through the normal request stream. Dispatch semantics
 * per `src-tauri/src/commands.rs` (read-only truth): there is no dedicated
 * command surface, so everything except the local `/clear` goes out through
 * `send_request` verbatim.
 */

export interface SlashCommand {
  name: string;
  desc: string;
  /** Handled entirely in the UI, never sent to the backend. */
  local?: boolean;
}

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { name: '/model', desc: 'Switch the active model for this thread' },
  { name: '/cwd', desc: 'Change the working directory sent with requests' },
  { name: '/clear', desc: 'Clear the current conversation', local: true },
  { name: '/status', desc: 'Show backend status, pid and protocol version' },
  { name: '/install', desc: 'Install or update chibi-bot via pipx' },
  { name: '/help', desc: 'List all available commands' },
];

/** Split `/cmd rest…` into the command name (or null when not a command). */
export function parseSlash(input: string): { name: string; rest: string } | null {
  const match = input.match(/^\/(\S+)(?:\s([\s\S]*))?$/);
  if (!match) return null;
  return { name: `/${match[1].toLowerCase()}`, rest: match[2] ?? '' };
}

/**
 * Popup matches for the current input. The backend's advertised `commands`
 * list gates the offer (detection, not assumption): an empty or missing list
 * means "unknown", and the full catalog is offered.
 */
export function matchSlashCommands(input: string, advertised: readonly string[]): SlashCommand[] {
  if (!input.startsWith('/')) return [];
  const query = input.slice(1).toLowerCase();
  const gated = advertised.length === 0
    ? SLASH_COMMANDS
    : SLASH_COMMANDS.filter((cmd) =>
        advertised.some((a) => a.toLowerCase().replace(/^\//, '') === cmd.name.slice(1)),
      );
  return gated.filter((cmd) => cmd.name.slice(1).startsWith(query));
}

/** Whether this input is dispatched locally (no `send_request`). */
export function isLocalCommand(input: string): boolean {
  const parsed = parseSlash(input);
  if (!parsed) return false;
  return SLASH_COMMANDS.some((cmd) => cmd.name === parsed.name && cmd.local === true);
}
