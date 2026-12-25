import type { HostSpawnRequest } from '../../src/main/pty-host';
import type { LaunchMaterializer } from '../../src/main/launch-materialize';
import { applyTerminalEnv } from '../../src/main/terminal-env';
import { BASH_LOGIN_ENV } from '../../src/main/shell-integration';

/**
 * A plain shell on a remote host.
 * Pure - the remote daemon resolves on ITS machine what the laptop cannot
 * know: the account's shell, the folder (with `~` against the host's home,
 * the home when the folder is gone) and the base environment (the daemon's
 * own: it is started by `daemon.js start` / `connect`, always under a login
 * `sh -lc`, so it carries the user's profile env - minus what belongs to the
 * ssh session that happened to start it, DAEMON_ONLY). The laptop sends only the
 * app's overlay (TERM, COLORTERM, TERM_PROGRAM, ...) and `hostShell: true`.
 *
 * The laptop's `process.env` never reaches a host (a Mac PATH, HOME and
 * TMPDIR on a Linux server). Agents, hooks and the launch script
 * on the host are `prepareLaunch`'s, so nothing here writes a file.
 */
export type HostFacts = {
  env: Record<string, string | undefined>;
  home: string;
  platform: NodeJS.Platform;
  /** The account's login shell from the passwd entry, when known. */
  accountShell: string | null;
  isDir: (path: string) => boolean;
  exists: (path: string) => boolean;
};

/** The host's shell: `$SHELL`, the passwd entry, then the platform default. */
export function hostShellOf(facts: HostFacts): string {
  const fromEnv = facts.env.SHELL;
  if (fromEnv && fromEnv.startsWith('/') && facts.exists(fromEnv)) return fromEnv;
  if (
    facts.accountShell &&
    facts.accountShell.startsWith('/') &&
    facts.exists(facts.accountShell)
  ) {
    return facts.accountShell;
  }
  if (facts.platform === 'darwin') return '/bin/zsh';
  return facts.exists('/bin/bash') ? '/bin/bash' : '/bin/sh';
}

/** `~` / `~/x` against the host's home; a folder that is not there is the home. */
export function hostCwdOf(cwd: string, facts: HostFacts): string {
  let path = cwd.trim();
  if (path === '~') path = facts.home;
  else if (path.startsWith('~/')) path = `${facts.home}/${path.slice(2)}`;
  if (!path.startsWith('/')) return facts.home;
  return facts.isDir(path) ? path : facts.home;
}

/**
 * Variables of the daemon's own process that are not the user's: its runtime
 * flags, and the ssh session that started it - long gone, and naming the
 * wrong client for every later shell (`SSH_CONNECTION` read as "you are on
 * a remote box via ssh from <old address>").
 */
const DAEMON_ONLY = new Set([
  'ELECTRON_RUN_AS_NODE',
  'NODE_OPTIONS',
  'SSH_CONNECTION',
  'SSH_CLIENT',
  'SSH_TTY',
]);

/**
 * The request a remote daemon spawns for one marked `hostShell`: a login
 * shell in the host's folder over the host's environment plus the app's
 * overlay. Anything else passes unchanged (a request already materialised -
 * `prepareLaunch`).
 */
/** The daemon's env as a shell's base: without its own flags and the old ssh session. */
export function hostBaseEnv(env: Record<string, string | undefined>): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!DAEMON_ONLY.has(key) && typeof value === 'string') base[key] = value;
  }
  return base;
}

export function resolveRemoteSpawn(req: HostSpawnRequest, facts: HostFacts): HostSpawnRequest {
  if (!req.hostShell) return req;
  const base = hostBaseEnv(facts.env);
  const { hostShell: _drop, ...rest } = req;
  void _drop;
  return {
    ...rest,
    file: hostShellOf(facts),
    args: ['-l'],
    cwd: hostCwdOf(req.cwd, facts),
    env: applyTerminalEnv(base, req.env, facts.platform),
  };
}

/**
 * A remote spawn, prepared on this host:
 * a request carrying a `LaunchPlan` is materialised here by the
 * same code a local launch runs (launch-materialize.ts) - the hook script,
 * the Claude settings with the HOST's status line layout, the shims, the
 * shell integration, the launch script, the resume pin against the host's
 * Claude config dir, the usage capture under `~/.double0`. Without a plan it
 * is a plain shell (`hostShell`).
 *
 * The shell is a login shell (`-l`) whenever the launch passes it no
 * arguments - the profile env a user gets from `ssh`. bash with our
 * `--rcfile` cannot be one (a login bash ignores it), so the rc file reads
 * the login files itself (`DOUBLE0_BASH_LOGIN`).
 */
export async function prepareRemoteSpawn(
  req: HostSpawnRequest,
  facts: HostFacts,
  materializer: LaunchMaterializer,
): Promise<HostSpawnRequest> {
  if (!req.plan) return resolveRemoteSpawn(req, facts);
  const { plan } = req;
  const cwd = await materializer.resolveCwd(hostCwdOf(plan.cwd ?? req.cwd, facts));
  const out = materializer.materialize({ ...plan, cols: req.cols, rows: req.rows }, cwd);
  if (out.args.length === 0) return { ...out, args: ['-l'] };
  // bash with our --rcfile cannot be a login shell: the rc file reads the
  // login files itself (shell-integration.ts › BASH_LOGIN_ENV).
  if (out.args[0] === '--rcfile') return { ...out, env: { ...out.env, [BASH_LOGIN_ENV]: '1' } };
  return out;
}
