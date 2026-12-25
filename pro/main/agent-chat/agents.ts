/**
 * Built-in ACP agents a chat session can launch.
 *
 * A chat session stores its own launch command (`agent_sessions.start_command`),
 * so these entries only SEED the New Session dialog - the user may edit the
 * command (an env prefix such as `CLAUDE_CONFIG_DIR=$HOME/.claude-personal`, a
 * different version, any other ACP agent). Versions are pinned from the ACP
 * registry (https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json,
 * read 2026-10-04): an unpinned `npx` would silently pick up protocol changes.
 *
 * Pure data, imported by the renderer too - no node imports here.
 */
export type ChatAgentDefinition = {
  /** Stable id; also the registry id where the agent is listed there. */
  id: string;
  /** Display name; the session's `agent` label gets `<name>` with a Chat suffix. */
  name: string;
  /** Shell command that starts the agent speaking ACP on stdio. */
  command: string;
};

export const CHAT_AGENTS: readonly ChatAgentDefinition[] = [
  { id: 'codex-acp', name: 'Codex', command: 'npx -y @agentclientprotocol/codex-acp@2.1.1' },
  { id: 'opencode', name: 'OpenCode', command: 'opencode acp' },
  { id: 'gemini', name: 'Gemini CLI', command: 'npx -y @google/gemini-cli@0.62.0 --acp' },
  { id: 'github-copilot-cli', name: 'Copilot', command: 'npx -y @github/copilot@1.0.91 --acp' },
  { id: 'goose', name: 'Goose', command: 'goose acp' },
  { id: 'cursor', name: 'Cursor', command: 'cursor-agent acp' },
  {
    id: 'qwen-code',
    name: 'Qwen Code',
    command: 'npx -y @qwen-code/qwen-code@0.24.7 --acp --experimental-skills',
  },
];

/**
 * Agents never offered for a new chat: Claude through Anthropic's Agent SDK
 * (`claude-agent-acp`). double0 does not offer a claude.ai login of
 * its own, and the chat over the user's own `claude` CLI covers Claude
 * instead. Matched by registry id and by package (its older name too), so a
 * registry entry under another id stays out as well. A session created with
 * it before keeps its stored command.
 */
const WITHHELD_IDS = new Set(['claude-acp', 'claude-code-acp']);
const WITHHELD_PACKAGE = /(^|\/)claude-(agent|code)-acp(@|$)/;

export function isWithheldAgent(id: string, npxPackage?: string | null): boolean {
  return WITHHELD_IDS.has(id) || (!!npxPackage && WITHHELD_PACKAGE.test(npxPackage));
}

/**
 * Agents whose chat (ACP) mode is a vendor preview, labelled so in the
 * picker: GitHub's Copilot CLI ACP is in public preview.
 */
const PREVIEW_IDS = new Set(['github-copilot-cli']);

export function isPreviewAgent(id: string): boolean {
  return PREVIEW_IDS.has(id);
}

/** The session `runtime` value of a chat session (null = terminal session). */
export const ACP_RUNTIME = 'acp';

/**
 * Why the Codex chat is not offered on a remote host
 * (user decision): it runs on the user's stored OpenAI key, which never
 * leaves this computer - not even in a launch env held in memory.
 */
export function codexOnHostText(label: string): string {
  return `Runs on your OpenAI API key, which stays on this computer - use Codex in a terminal tab on ${label}.`;
}
