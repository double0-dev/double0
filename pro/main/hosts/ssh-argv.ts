import { SOCKET_PATH_MAX, hashOf, sanitizeBuildId } from '../../../src/main/daemon/daemon-paths';
import { isValidPort, isValidTarget } from './ssh-target';

/**
 * How double0 runs the user's `ssh` against a host.
 * Pure - the argv builders, the
 * target guard, the stderr classifier and the ControlPath layout; the
 * children themselves are ssh-bridge.ts's and runtime-install.ts's.
 *
 * Authentication is ssh's: keys, agents, passwords, MFA and host keys go
 * through the user's own `ssh` and `~/.ssh/config`. The one exception is a
 * host added with its own private key (host-keys.ts), which only adds `-i`
 * for that host. The app never answers a prompt - a run that would prompt is
 * `BatchMode` and fails into the `auth` class, which opens the login tab.
 */

export { TARGET_RE, isValidPort, isValidTarget } from './ssh-target';

/** One argument for a POSIX shell, single-quoted. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Where a host's runtime lives, as the remote shell spells it (DOUBLE0_HOME overrides). */
export const REMOTE_HOME_EXPR = '"${DOUBLE0_HOME:-$HOME/.double0}"';

export type SshTarget = {
  target: string;
  port: number | null;
  /**
   * The host's own key (host-keys.ts), or null / absent for the user's ssh
   * setup. With one, ssh offers ONLY that key: an agent holding many keys
   * would spend the server's MaxAuthTries first ("Too many authentication
   * failures"), and `IdentityAgent=none` also keeps a `Host *` agent line in
   * the user's config from answering instead. No password fallback either.
   */
  identityFile?: string | null;
};

/** The options a host's own key adds to every run (login, bridge, installer). */
export function identityOptions(host: SshTarget): string[] {
  const file = host.identityFile ?? null;
  if (file === null) return [];
  if (!isUsableKeyPath(file)) throw new Error('invalid identity file');
  // ssh expands %-tokens in an identity path (ssh_config(5) TOKENS).
  return [
    '-i',
    file.replace(/%/g, '%%'),
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'IdentityAgent=none',
    // A refused key is the answer, not a cue for a password prompt: the user
    // chose this key, and a password asked after it reads as "the key was
    // fine, type the root password" (2026-11-01). A passphrase still asks -
    // that is publickey.
    '-o',
    'PasswordAuthentication=no',
    '-o',
    'KbdInteractiveAuthentication=no',
  ];
}

/** An absolute path ssh reads as one argument (spaces fine - argv, quoted in the login line). */
function isUsableKeyPath(path: string): boolean {
  return (
    (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)) &&
    path.length < 1024 &&
    !/[\0\n\r]/.test(path)
  );
}

/**
 * The master socket's folder and path, or null on Windows (its
 * OpenSSH has no ControlMaster). `%C` is a 40-hex hash of the local host,
 * remote host, port and user - one master per target. ssh binds the master
 * at `<path>.<16 random chars>` first and renames it, so that longer name is
 * what must fit the kernel's socket path cap; when `<userData>/ssh` is too
 * long (most Macs) the folder moves to `/tmp/double0-ssh-<hash of userData>`,
 * created and checked like the daemon's (`ensureSocketDir`).
 */
export function controlPathLayout(input: {
  userData: string;
  platform: NodeJS.Platform;
  shortTmpDir: string;
  join: (...parts: string[]) => string;
}): { dir: string; path: string } | null {
  if (input.platform === 'win32') return null;
  const preferred = input.join(input.userData, 'ssh');
  // `%C` expands to 40 characters, the temporary suffix adds 17.
  const longest = Buffer.byteLength(input.join(preferred, 'x'.repeat(40))) + 17;
  const dir =
    longest <= SOCKET_PATH_MAX
      ? preferred
      : input.join(input.shortTmpDir, `double0-ssh-${hashOf(input.userData)}`);
  return { dir, path: input.join(dir, '%C') };
}

/** Options every non-interactive run shares (the bridge, the probe, the installer). */
export function batchOptions(opts: { forwarding?: boolean } = {}): string[] {
  const forwards = opts.forwarding
    ? // The agent forward's run: ClearAllForwardings would clear
      // our own `-R` too (ssh_config(5)), so it goes - and a refused `-R` must
      // fail the run (classified `forward-refused`) rather than pass silently.
      ['-o', 'ExitOnForwardFailure=yes']
    : // A `LocalForward` in the user's config for this host must never
      // collide with ours.
      ['-o', 'ClearAllForwardings=yes'];
  return [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=20',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    ...forwards,
  ];
}

/** One end of the agent forward: absolute, and nothing ssh's `-R a:b` grammar would split. */
export function isForwardPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.startsWith('/') &&
    path.length < 1024 &&
    !/[:\0\n\r]/.test(path)
  );
}

export type AgentForward = { remoteSock: string; localSock: string };

/** Reuse (or start) the shared master connection - POSIX clients only. */
function masterOptions(controlPath: string | null, mode: 'auto' | 'yes'): string[] {
  if (!controlPath) return [];
  return [
    '-o',
    `ControlMaster=${mode}`,
    '-o',
    `ControlPath=${controlPath}`,
    '-o',
    'ControlPersist=10m',
  ];
}

function targetTail(host: SshTarget, remoteCommand: string): string[] {
  if (!isValidTarget(host.target)) throw new Error(`invalid ssh target: ${String(host.target)}`);
  if (host.port !== null && !isValidPort(host.port)) {
    throw new Error(`invalid ssh port: ${String(host.port)}`);
  }
  return [
    ...identityOptions(host),
    ...(host.port !== null ? ['-p', String(host.port)] : []),
    '--',
    host.target,
    remoteCommand,
  ];
}

/**
 * A non-interactive run of `remoteCommand` on the host (stdin / stdout are
 * the caller's, no tty): the bridge, the probe script (`sh -s`), an upload.
 * The remote command is ONE argument: ssh hands it to the user's login shell
 * as a string, so it is built from quoted parts only.
 */
export function batchArgv(
  host: SshTarget,
  remoteCommand: string,
  opts: { controlPath: string | null; agentForward?: AgentForward | null },
): string[] {
  const forward = opts.agentForward ?? null;
  if (forward && !(isForwardPath(forward.remoteSock) && isForwardPath(forward.localSock))) {
    throw new Error('invalid agent forward path');
  }
  return [
    ...batchOptions({ forwarding: forward !== null }),
    // The forwarding run never rides a shared master: a `-R` asked through a
    // mux client is held BY THE MASTER (ControlPersist) - every reconnect
    // would add one and nothing would revoke it. Its own connection makes the
    // forward die with the bridge child. `ControlPath=none` also
    // overrides a ControlMaster the user's own config sets for this host.
    ...(forward
      ? ['-o', 'ControlMaster=no', '-o', 'ControlPath=none']
      : masterOptions(opts.controlPath, 'auto')),
    ...(forward ? ['-R', `${forward.remoteSock}:${forward.localSock}`] : []),
    ...targetTail(host, remoteCommand),
  ];
}

/**
 * `sh -lc 'exec <runtime node> <bundle> <mode> --build <b>'`: a login `sh` so
 * `$HOME` (and the profile's PATH, which the daemon's shells inherit) are the
 * user's even under a restricted sshd; every path we run is absolute.
 */
export function daemonCommand(
  build: string,
  mode: 'connect' | 'start' | 'probe',
  extra: string[] = [],
): string {
  const b = sanitizeBuildId(build);
  const dir = `"$R/runtime/${b}"`;
  const tail = [mode, '--build', b, ...extra.map(shQuote)].join(' ');
  // R is expanded inside the inner script so DOUBLE0_HOME from the profile wins.
  const script = `R=${REMOTE_HOME_EXPR}; exec ${dir}/node ${dir}/daemon-remote.js ${tail}`;
  return `sh -lc ${shQuote(script)}`;
}

/** The bridge: the protocol over stdin / stdout, stderr classified. */
export function bridgeArgv(
  host: SshTarget,
  build: string,
  opts: { controlPath: string | null; socketName?: string; agentForward?: AgentForward | null },
): string[] {
  const extra = opts.socketName ? ['--socket-name', opts.socketName] : [];
  return batchArgv(host, daemonCommand(build, 'connect', extra), opts);
}

/** What the login tab prints once ssh got through - the master socket exists from then on. */
export const LOGIN_OK = 'double0-ok';

/**
 * The first connect / re-login, run in a visible terminal tab:
 * ssh's own prompts reach the user. On POSIX it becomes the master every
 * later run reuses; on Windows it only proves the credentials.
 */
export function interactiveArgv(host: SshTarget, opts: { controlPath: string | null }): string[] {
  return [
    // The keepalives belong to the MASTER this run becomes: every later
    // bridge is a mux client of it, and a master on a dead TCP connection
    // (a password / MFA login, so no silent re-login) would hang them all for
    // hours. Not BatchMode, not -T: the user answers ssh here.
    '-o',
    'ConnectTimeout=20',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    ...(opts.controlPath ? masterOptions(opts.controlPath, 'yes') : ['-o', 'ControlMaster=no']),
    // printf, so the typed line itself never contains the marker the tab
    // waits for (a shell that shows its typed line would match too early).
    ...targetTail(host, `sh -c ${shQuote(`printf 'double0-%s\\n' ok; exec sleep 30`)}`),
  ];
}

/** `ssh -O exit` for "Remove host": ends the master, if any. */
export function masterExitArgv(host: SshTarget, controlPath: string): string[] {
  if (!isValidTarget(host.target)) throw new Error(`invalid ssh target: ${String(host.target)}`);
  return [
    '-o',
    `ControlPath=${controlPath}`,
    ...(host.port !== null && isValidPort(host.port) ? ['-p', String(host.port)] : []),
    '-O',
    'exit',
    '--',
    host.target,
  ];
}

/** The login argv as one line a POSIX shell (the login tab) runs. */
export function shellLine(file: string, argv: string[]): string {
  return [file, ...argv].map((a) => (/^[A-Za-z0-9_./=:@%-]+$/.test(a) ? a : shQuote(a))).join(' ');
}

/**
 * The login argv as one line for the login tab's shell on this machine. On
 * Windows that shell is cmd.exe or PowerShell (launch-materialize.ts ›
 * defaultShell), which run the line from `DOUBLE0_START_COMMAND`
 * (startup-typer.ts › windowsLaunch): a POSIX-quoted line was a bare string
 * to PowerShell and garbage to cmd.exe, so no Windows login tab ever ran ssh.
 * Both hand ssh.exe its arguments through the C runtime's rules, where only a
 * `"` needs care - and no argument here can hold one (a Windows file name
 * cannot, the target is checked, the remote command is single-quoted).
 */
export function loginShellLine(
  file: string,
  argv: string[],
  local: { platform: NodeJS.Platform; shell: string },
): string {
  if (local.platform !== 'win32') return shellLine(file, argv);
  const words = [file, ...argv];
  if (words.some((w) => w.includes('"'))) throw new Error('invalid login argument');
  const name =
    local.shell
      .split(/[\\/]/)
      .pop()
      ?.toLowerCase()
      .replace(/\.exe$/, '') ?? '';
  if (name === 'powershell' || name === 'pwsh') {
    // Every word single-quoted: a bare `--` is PowerShell's own end of
    // parameters (Windows PowerShell drops it before ssh sees it).
    return `& ${words.map((w) => `'${w.replace(/'/g, "''")}'`).join(' ')}`;
  }
  // cmd.exe: the variable is expanded once, so `%` stays as written.
  return words.map((w) => (/^[A-Za-z0-9_./\\=:@%-]+$/.test(w) ? w : `"${w}"`)).join(' ');
}

// --- failure classes ----------------------------------------------------

export type SshFailure =
  'auth' | 'unreachable' | 'runtime-missing' | 'forward-refused' | 'remote' | 'unknown';

/** How much of a run's stderr is kept and classified. */
export const STDERR_TAIL_BYTES = 8 * 1024;

/** Keep only the last STDERR_TAIL_BYTES of a growing stderr. */
export function appendTail(tail: string, chunk: string): string {
  const next = tail + chunk;
  return next.length > STDERR_TAIL_BYTES ? next.slice(next.length - STDERR_TAIL_BYTES) : next;
}

const AUTH = [
  /Permission denied/i,
  /Host key verification failed/i,
  /REMOTE HOST IDENTIFICATION HAS CHANGED/,
  /Too many authentication failures/i,
  /Authentication failed/i,
];
const UNREACHABLE = [
  /Could not resolve hostname/i,
  /Connection refused/i,
  /Connection timed out/i,
  /Operation timed out/i,
  /No route to host/i,
  /Network is unreachable/i,
  /Connection closed by/i,
  /Connection reset by/i,
  /kex_exchange_identification/i,
];
const FORWARD = [/remote port forwarding failed/i, /administratively prohibited/i];

/**
 * Which class an ssh run failed with, from its stderr tail and exit code. A
 * `double0-remote:` line is the remote daemon speaking (`daemon.js` modes) and
 * wins; the runtime is missing when the shell could not find our node or
 * bundle under `.double0/runtime` (exit 127 / 126, or the path named).
 */
export function classifyStderr(
  stderr: string,
  opts: { exitCode: number | null; forwarding?: boolean } = { exitCode: null },
): SshFailure {
  if (/^double0-remote:/m.test(stderr)) return 'remote';
  if (AUTH.some((re) => re.test(stderr))) return 'auth';
  if (opts.forwarding && FORWARD.some((re) => re.test(stderr))) return 'forward-refused';
  if (UNREACHABLE.some((re) => re.test(stderr))) return 'unreachable';
  if (
    /\.double0\/runtime/.test(stderr) &&
    /(No such file or directory|not found|Permission denied|cannot execute)/i.test(stderr)
  ) {
    return 'runtime-missing';
  }
  if (opts.exitCode === 127 || opts.exitCode === 126) return 'runtime-missing';
  return 'unknown';
}

/** The `double0-remote:` message itself, for Settings › Hosts. */
export function remoteMessage(stderr: string): string | null {
  const m = /^double0-remote:\s*(.*)$/m.exec(stderr);
  return m ? m[1].trim() : null;
}

/**
 * The ssh binary: `ssh` on PATH; on Windows the system OpenSSH client when
 * it is installed there.
 */
export function resolveSshPath(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
  exists: (path: string) => boolean,
): string {
  if (platform === 'win32') {
    const root = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows';
    const system = `${root}\\System32\\OpenSSH\\ssh.exe`;
    if (exists(system)) return system;
    return 'ssh.exe';
  }
  return 'ssh';
}
