import type { HostSpawnRequest } from '../../../src/main/pty-host';
import { planLaunch } from '../../../src/main/launch-plan';
import { PTY_TERM, terminalOverlay } from '../../../src/main/terminal-env';

/**
 * The spawn request main sends for a terminal on a remote host
 * (a plain shell). Pure. Nothing of
 * this machine goes with it - no shell path, no env but the app's overlay
 * (TERM, COLORTERM, TERM_PROGRAM, ...), no file written here: the host's
 * daemon picks the shell, the folder and the base env on its own machine
 * (daemon/remote-spawn.ts). A start command is typed at the shell's first
 * prompt as it is (no hooks or status markers on a host without
 * `prepareLaunch`).
 */
export function remoteShellRequest(input: {
  id: string;
  cwd: string | null | undefined;
  cols?: number;
  rows?: number;
  initialCommand?: string;
  appVersion: string;
}): HostSpawnRequest {
  const command = input.initialCommand?.trim();
  return {
    id: input.id,
    file: '',
    args: [],
    cwd: input.cwd || '~',
    env: terminalOverlay(input.appVersion),
    name: PTY_TERM,
    cols: input.cols && input.cols > 0 ? input.cols : 80,
    rows: input.rows && input.rows > 0 ? input.rows : 24,
    markerDriven: false,
    hostShell: true,
    ...(command ? { typeWhenReady: { line: command, promptMarks: false } } : {}),
  };
}

/**
 * The spawn main sends for a remote terminal: the plain request plus the
 * launch PLAN, which the host's daemon materialises on its own machine - the
 * agent's hooks and status markers, the shims, the shell integration, the
 * launch script and the resume pin all live on the host. Main decides only
 * what to run. `d0 browser` rides as a flag only (the host
 * mints the token with its own key), and nothing of this machine - its
 * paths, its env, its tokens - is in the plan.
 */
export function remoteLaunchRequest(input: {
  id: string;
  cwd: string | null | undefined;
  cols?: number;
  rows?: number;
  initialCommand?: string;
  shellIntegration?: boolean;
  appVersion: string;
  /** The host's OS (`linux` / `darwin`) - the adapter is chosen for it. */
  platform: NodeJS.Platform;
  /**
   * The host's daemon runs a `d0 browser` socket (`browser` cap): the host adds `d0`, its token
   * and the agent instructions. The
   * token is made THERE - never in this plan.
   */
  agentTools?: boolean;
}): HostSpawnRequest {
  const base = remoteShellRequest(input);
  const plan = planLaunch(
    {
      id: input.id,
      cwd: base.cwd,
      cols: base.cols,
      rows: base.rows,
      initialCommand: input.initialCommand,
      shellIntegration: input.shellIntegration,
    },
    {
      platform: input.platform,
      appVersion: input.appVersion,
      agentTools: input.agentTools === true,
    },
  );
  const { typeWhenReady: _typed, ...rest } = base;
  void _typed;
  return { ...rest, markerDriven: plan.markerDriven, plan };
}
