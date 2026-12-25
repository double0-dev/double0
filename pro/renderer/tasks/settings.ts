import { useSyncExternalStore } from 'react';

/**
 * Task settings (Settings → Tasks): the defaults that apply to sessions started
 * from a task card - which agent CLI those sessions launch, and the user's own
 * command for a harness double0 has no card for.
 *
 * A localStorage-backed store following the same pattern as
 * `notifications/settings` (module-level state, `storage` listener fanning
 * changes to the other windows). Read with `useTaskSettings()` in React or
 * `getTaskSettings()` outside it; write with `updateTaskSettings(patch)`.
 *
 * Deliberately separate from `session-templates`: a template seeds the New
 * Session dialog's fields for the user to tweak, while this is the unattended
 * choice a task card launches with - no dialog, no chance to adjust.
 */

export type TaskAgentId = 'claude-code' | 'codex' | 'custom';

export type TaskAgent = {
  id: TaskAgentId;
  /** Display name; also stored on the session's `agent` field (label + tab icon). */
  name: string;
  /** The CLI the session's first terminal runs, with the card's prompt appended. */
  command: string;
  description: string;
};

/** The agents a task card can launch. */
export const TASK_AGENTS: readonly TaskAgent[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    command: 'claude',
    description: 'Anthropic’s coding agent.',
  },
  { id: 'codex', name: 'Codex', command: 'codex', description: 'OpenAI’s coding agent.' },
];

/** The id of the "Custom command" choice - its command is `customCommand`. */
export const CUSTOM_TASK_AGENT_ID = 'custom';

/** Where a custom command takes the card's prompt; appended when absent. */
export const PROMPT_PLACEHOLDER = '{prompt}';

/** Long enough for a real launch line, short enough to stay a command. */
export const CUSTOM_COMMAND_MAX = 500;

export type TaskSettings = {
  /** Which agent “Create session” on a card starts. */
  defaultAgentId: TaskAgentId;
  /**
   * The launch line of the "Custom command" choice (any harness), with
   * `{prompt}` where the card's prompt goes - appended as the last argument
   * when it has none. Kept while another agent is picked.
   */
  customCommand: string;
};

export const TASK_SETTINGS_KEY = 'double0-task-settings';

const DEFAULTS: TaskSettings = { defaultAgentId: 'claude-code', customCommand: '' };

/** The agent record for an id, falling back to the default for an unknown one. */
export function resolveTaskAgent(id: string): TaskAgent {
  return TASK_AGENTS.find((a) => a.id === id) ?? TASK_AGENTS[0];
}

/** Quote a prompt as one POSIX shell word. */
function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * A flag directly before the placeholder takes it as its value
 * (`--prompt {prompt}`, `-m {prompt}`, `--prompt={prompt}`), so the plain
 * command drops the flag with it - a bare `--prompt` would fail to parse.
 */
const PLACEHOLDER_WITH_FLAG = /(?:(?:^|\s+)-{1,2}[A-Za-z][\w-]*(?:=|\s+))?(['"]?)\{prompt\}\1/g;

/** The placeholder, with quotes the user put around it (the prompt is quoted already). */
const PLACEHOLDER = /(['"]?)\{prompt\}\1/g;

/**
 * The command a session stores (its "+" terminals and a respawn run it with
 * no prompt): the launch line with the placeholder - and a flag holding it -
 * taken out.
 */
export function plainCommand(command: string): string {
  return command.replace(PLACEHOLDER_WITH_FLAG, '').trim();
}

/**
 * The one-shot line a card's first terminal runs: the prompt quoted as one
 * word where `{prompt}` stands (every occurrence), else after the command.
 */
export function taskLaunchLine(command: string, prompt: string): string {
  // A prompt that opens with `-` would read as an option of the agent's CLI
  // (a card titled after a permission-skipping flag): a leading space keeps
  // it an argument - the agent reads the same text.
  const quoted = shellQuote(/^-/.test(prompt) ? ` ${prompt}` : prompt);
  if (command.includes(PROMPT_PLACEHOLDER)) {
    return command.replace(PLACEHOLDER, () => quoted).trim();
  }
  return `${command.trim()} ${quoted}`;
}

/** The program a command runs - the session's agent label for a custom one. */
function programName(command: string): string {
  const first = plainCommand(command)
    .split(/\s+/)
    .find((word) => word && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word));
  return first ? (first.split('/').pop() ?? first) : '';
}

/** The agent a custom command launches, or null while the command is blank. */
export function customTaskAgent(command: string): TaskAgent | null {
  const trimmed = command.trim();
  if (!trimmed || !plainCommand(trimmed)) return null;
  return {
    id: 'custom',
    name: programName(trimmed) || 'Custom command',
    command: trimmed,
    description: 'Your own command.',
  };
}

function sanitize(raw: unknown): TaskSettings {
  const r = raw as Record<string, unknown> | null;
  const id = r?.defaultAgentId;
  const custom = r?.customCommand;
  return {
    defaultAgentId:
      id === CUSTOM_TASK_AGENT_ID || TASK_AGENTS.some((a) => a.id === id)
        ? (id as TaskAgentId)
        : DEFAULTS.defaultAgentId,
    // One line: a newline would end the typed launch line early.
    customCommand:
      typeof custom === 'string'
        ? custom.replace(/[\r\n]+/g, ' ').slice(0, CUSTOM_COMMAND_MAX)
        : DEFAULTS.customCommand,
  };
}

function load(): TaskSettings {
  if (typeof window === 'undefined') return sanitize(null);
  try {
    const raw = window.localStorage.getItem(TASK_SETTINGS_KEY);
    return sanitize(raw ? JSON.parse(raw) : null);
  } catch {
    return sanitize(null);
  }
}

let settings = load();
const listeners = new Set<(s: TaskSettings) => void>();

if (typeof window !== 'undefined') {
  // Changed in one window, applies in the others (torn-off sessions); a
  // settings-transfer import also writes this key and dispatches `storage`.
  window.addEventListener('storage', (event) => {
    if (event.key !== TASK_SETTINGS_KEY) return;
    settings = load();
    for (const listener of listeners) listener(settings);
  });
}

export function getTaskSettings(): TaskSettings {
  return settings;
}

/**
 * The agent a task card launches right now. `command` is the full launch
 * line - build the card's line with `taskLaunchLine` and store
 * `plainCommand(command)` on the session. A custom choice with a blank
 * command launches the default agent rather than an empty line.
 */
export function getDefaultTaskAgent(): TaskAgent {
  if (settings.defaultAgentId === CUSTOM_TASK_AGENT_ID) {
    return customTaskAgent(settings.customCommand) ?? TASK_AGENTS[0];
  }
  return resolveTaskAgent(settings.defaultAgentId);
}

export function updateTaskSettings(patch: Partial<TaskSettings>): void {
  settings = sanitize({ ...settings, ...patch });
  try {
    window.localStorage.setItem(TASK_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Storage failure - the change still applies for this session.
  }
  for (const listener of listeners) listener(settings);
}

export function subscribeTaskSettings(listener: (s: TaskSettings) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTaskSettings(): TaskSettings {
  return useSyncExternalStore(subscribeTaskSettings, getTaskSettings);
}
