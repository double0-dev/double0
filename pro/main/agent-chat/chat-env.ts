/**
 * The PATH chat agents run with: the user's
 * login PATH (a GUI app inherits launchd's minimal one, where `npx` and agent
 * binaries are not found) minus double0's own CLI shims - a dev build launched
 * from a double0 terminal inherits them, and an agent run through them would
 * get terminal hooks it can't use.
 */
import { delimiter } from 'node:path';
import { CLAUDE_SHIM_DIR_NAME } from '../../../src/main/claude-shim';
import { setEnvPath } from '../../../src/main/env-path';
import { findOnPathIn, resolveUserPath } from '../../../src/main/user-path';

/** Drop double0's shim folder from a PATH string. Pure, for tests. */
export function withoutShims(path: string): string {
  return path
    .split(delimiter)
    .filter((dir) => dir && !dir.includes(CLAUDE_SHIM_DIR_NAME))
    .join(delimiter);
}

/**
 * The env a chat agent starts with: main's own, minus what double0 put there
 * for its terminals (`DOUBLE0_*`: hook record paths, forge tokens) and
 * Electron's switches (`ELECTRON_RUN_AS_NODE` would change how a node agent
 * runs) - a build launched from a double0 terminal inherits both
 * (review, 2026-10-06). Pure, for tests.
 */
export function agentEnv(
  env: NodeJS.ProcessEnv,
  path: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || /^(DOUBLE0_|ELECTRON_)/.test(k)) continue;
    out[k] = v;
  }
  // Under the spelling the env has (`Path` on Windows): a second variable
  // beside it could leave the agent the PATH with the shims still in it.
  return setEnvPath(out, path, platform);
}

export async function chatPath(): Promise<string> {
  return withoutShims(await resolveUserPath());
}

/** Where `bin` lives on the chat PATH (an installed binary agent), or null. */
export async function findOnChatPath(bin: string): Promise<string | null> {
  return findOnPathIn(bin, await chatPath());
}
