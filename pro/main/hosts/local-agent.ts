import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import type { SshTarget } from './ssh-argv';
import { isValidPort, isValidTarget } from './ssh-target';

/**
 * Which of this machine's ssh agents a host's Forward SSH agent reaches:
 * the one ssh itself would use for that host. A user whose
 * keys live in another agent (1Password's, Secretive, a YubiKey agent) points
 * ssh at it with `IdentityAgent` in ~/.ssh/config, and `SSH_AUTH_SOCK` then
 * names an agent with no keys - forwarding that one let the server
 * authenticate with nothing ("Permission denied (publickey)" from GitHub,
 * 2026-11-01). `ssh -G` resolves the config without connecting (Match,
 * Include, `~` expansion all ssh's own).
 */

/**
 * `ssh -G`'s `identityagent` line: the socket, null for `none`, undefined
 * when unset or `SSH_AUTH_SOCK` (the environment's agent).
 */
export function parseIdentityAgent(
  resolved: string,
  env: NodeJS.ProcessEnv,
): string | null | undefined {
  const line = resolved.split('\n').find((l) => /^identityagent\s/i.test(l));
  if (!line) return undefined;
  const value = line.replace(/^identityagent\s+/i, '').trim();
  if (!value || value === 'SSH_AUTH_SOCK') return undefined;
  if (value.toLowerCase() === 'none') return null;
  // ssh expands `~`; an environment variable may still be spelled out.
  const named = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(value);
  if (named) return env[named[1]] || undefined;
  return value.startsWith('/') ? value : undefined;
}

const isSocket = (path: string): boolean => {
  try {
    return statSync(path).isSocket();
  } catch {
    return false;
  }
};

/**
 * The agent socket to forward to `host`: its `IdentityAgent` when that names
 * a live socket, else `SSH_AUTH_SOCK`; undefined = none (no forward). A
 * config that says `IdentityAgent none` forwards nothing. Never throws.
 */
export async function localAgentSocket(
  sshPath: string,
  host: SshTarget,
  env: NodeJS.ProcessEnv = process.env,
  run: (file: string, args: string[]) => Promise<string> = runSsh,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  // Windows agents are named pipes, which `-R` cannot forward as a socket
  // path - and an `SSH_AUTH_SOCK` there is a pipe or a Git Bash `/tmp/…`
  // path ssh.exe cannot open. Nothing is forwarded (the switch reads off).
  if (platform === 'win32') return undefined;
  const fallback = env.SSH_AUTH_SOCK || undefined;
  if (!isValidTarget(host.target) || (host.port !== null && !isValidPort(host.port))) {
    return fallback;
  }
  let resolved: string;
  try {
    resolved = await run(sshPath, [
      '-G',
      ...(host.port !== null ? ['-p', String(host.port)] : []),
      '--',
      host.target,
    ]);
  } catch {
    return fallback;
  }
  const agent = parseIdentityAgent(resolved, env);
  if (agent === null) return undefined;
  if (agent && isSocket(agent)) return agent;
  return fallback;
}

function runSsh(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 5000, maxBuffer: 256 * 1024 }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout)),
    );
  });
}
