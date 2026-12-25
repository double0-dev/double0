/**
 * The slash commands a terminal's Claude takes, for the chat's `/` menu.
 * An ACP agent
 * announces its commands; the CLI does not, so they are gathered here: the
 * built-ins, plus the user's and the project's own commands
 * (`.claude/commands/**.md`, `/<path:with:colons>`) and skills
 * (`.claude/skills/<name>/SKILL.md`), described by their front matter.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

export type ClaudeCommand = { name: string; description: string };

/** Claude Code's built-ins (2.1.x) - the ones worth offering from a chat. */
export const BUILTIN_COMMANDS: ClaudeCommand[] = [
  { name: 'add-dir', description: 'Add a working directory' },
  { name: 'agents', description: 'Manage subagents' },
  { name: 'clear', description: 'Start a new conversation' },
  { name: 'compact', description: 'Summarize the conversation to free context' },
  { name: 'config', description: 'Open the settings' },
  { name: 'context', description: 'Show what fills the context window' },
  { name: 'cost', description: 'Show the cost of this session' },
  { name: 'doctor', description: 'Check the installation' },
  { name: 'export', description: 'Export the conversation' },
  { name: 'help', description: 'Show help' },
  { name: 'hooks', description: 'Manage hooks' },
  { name: 'init', description: 'Write a CLAUDE.md for this project' },
  { name: 'mcp', description: 'Manage MCP servers' },
  { name: 'memory', description: 'Edit memory files' },
  { name: 'model', description: 'Choose the model' },
  { name: 'permissions', description: 'Manage tool permissions' },
  { name: 'release-notes', description: 'Show the release notes' },
  { name: 'resume', description: 'Resume an earlier conversation' },
  { name: 'review', description: 'Review a pull request' },
  { name: 'rewind', description: 'Go back to an earlier point' },
  { name: 'skills', description: 'List the skills' },
  { name: 'status', description: 'Show version, model and account' },
  { name: 'todos', description: 'Show the todo list' },
  { name: 'usage', description: 'Show plan usage limits' },
];

/** The `description:` of a markdown file's front matter, '' when it has none. */
export function frontMatterDescription(text: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return '';
  const line = /^description:\s*(.*)$/m.exec(m[1]);
  return (line?.[1] ?? '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .slice(0, 200);
}

async function walk(dir: string, depth = 0): Promise<string[]> {
  if (depth > 3) return [];
  let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(path, depth + 1)));
    else if (e.isFile() && e.name.endsWith('.md')) out.push(path);
  }
  return out;
}

async function commandsIn(root: string): Promise<ClaudeCommand[]> {
  const files = await walk(join(root, 'commands'));
  return Promise.all(
    files.map(async (file) => ({
      name: relative(join(root, 'commands'), file).replace(/\.md$/, '').split(/[\\/]/).join(':'),
      description: frontMatterDescription(await readFile(file, 'utf8').catch(() => '')),
    })),
  );
}

async function skillsIn(root: string): Promise<ClaudeCommand[]> {
  let names: string[];
  try {
    names = await readdir(join(root, 'skills'));
  } catch {
    return [];
  }
  const out: ClaudeCommand[] = [];
  for (const name of names) {
    const text = await readFile(join(root, 'skills', name, 'SKILL.md'), 'utf8').catch(() => null);
    if (text !== null) out.push({ name, description: frontMatterDescription(text) });
  }
  return out;
}

/**
 * Every command for a Claude running in `cwd` under `configDir`: the project's
 * own first, then the user's, then the built-ins; a name appears once.
 */
export async function claudeCommands(
  cwd: string | null,
  configDir: string,
): Promise<ClaudeCommand[]> {
  const roots = [...(cwd ? [join(cwd, '.claude')] : []), configDir];
  const found: ClaudeCommand[] = [];
  for (const root of roots) {
    const own = [...(await commandsIn(root)), ...(await skillsIn(root))];
    found.push(...own.sort((a, b) => a.name.localeCompare(b.name)));
  }
  const seen = new Set<string>();
  return [...found, ...BUILTIN_COMMANDS].filter((c) => {
    if (!c.name || seen.has(c.name)) return false;
    seen.add(c.name);
    return true;
  });
}
