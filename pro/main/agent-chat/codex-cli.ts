/**
 * What the chat view over a terminal's Codex reads off its TUI or offers on
 * its own: the
 * collaboration mode its footer names and the slash commands for the `/`
 * menu. Pure: lines in, answers out. Read off the 0.160.0 source, NOT yet a
 * live Codex - verify against one before trusting a change here.
 *
 * Codex has two modes, cycled by Shift+Tab (`fixed.cycle_collaboration_mode`,
 * `tui/src/keymap.rs`): Default and Plan. Only Plan shows in the footer -
 * "Plan mode (shift+tab to cycle)" (`tui/src/bottom_pane/footer.rs`); the
 * permission preset (`/permissions`) is not shown and has no default key.
 */
export type CodexMode = 'default' | 'plan';

export const CODEX_MODE_NAMES: Record<CodexMode, string> = {
  default: 'Default',
  plan: 'Plan',
};

/** The screen's rows down to its last one written: an inline TUI leaves blank rows below. */
function written(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end -= 1;
  return lines.slice(0, end);
}

/**
 * The mode the footer names, from the screen's last lines. Plan names
 * itself; a composer (`›` / `>` prompt) with no indicator is Default; null
 * when neither shows (a dialog, a screen not yet painted).
 */
export function parseCodexMode(lines: string[]): CodexMode | null {
  const tail = written(lines).slice(-12);
  // A dialog's highlighted option wears the composer's `›` (`› 1. Yes,
  // proceed`): a picker on screen means no composer (review, 2026-10-06).
  if (tail.some((l) => /^\s*[›>]\s*\d+\.\s/.test(l))) return null;
  if (tail.some((l) => /Plan mode\b.*shift\+tab/i.test(l))) return 'plan';
  return tail.some((l) => /^\s*[›>](?:\s|$)/.test(l)) ? 'default' : null;
}

/**
 * Codex's slash commands worth offering from a chat (0.160.0,
 * `tui/src/slash_command.rs`) - the ones that open a picker or a browser in
 * the TUI still work, the answer shows in the terminal.
 */
export const CODEX_COMMANDS: Array<{ name: string; description: string }> = [
  { name: 'model', description: 'Choose the model and reasoning effort' },
  { name: 'permissions', description: 'Choose what Codex is allowed to do' },
  { name: 'plan', description: 'Switch to Plan mode' },
  { name: 'review', description: 'Review the current changes' },
  { name: 'new', description: 'Start a new chat' },
  { name: 'resume', description: 'Resume a saved chat' },
  { name: 'fork', description: 'Fork the current chat' },
  { name: 'compact', description: 'Summarize the conversation to free context' },
  { name: 'init', description: 'Write an AGENTS.md for this project' },
  { name: 'diff', description: 'Show the git diff' },
  { name: 'mention', description: 'Mention a file' },
  { name: 'status', description: 'Show the session configuration and token usage' },
  { name: 'usage', description: 'Show account usage' },
  { name: 'mcp', description: 'List the MCP tools' },
  { name: 'skills', description: 'Use skills' },
  { name: 'hooks', description: 'View and manage lifecycle hooks' },
  { name: 'rename', description: 'Rename the thread' },
  { name: 'export', description: 'Export the conversation as markdown' },
  { name: 'quit', description: 'Exit Codex' },
];
