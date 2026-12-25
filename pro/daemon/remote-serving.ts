import { statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import type { PtyHost } from '../../src/main/pty-host';
import { ChatHost } from '../main/agent-chat/chat-host';
import { REMOTE_CAPS } from '../../src/main/daemon/protocol';
import { chatServerExtension } from './chat-server-extension';
import { PRO_REMOTE_CAPS } from './pro-protocol';
import { proDaemonFlags } from './pro-flags';
import { readDirOnHost } from './remote-fs';
import { hostBaseEnv, hostShellOf, prepareRemoteSpawn, type HostFacts } from './remote-spawn';
import { createHostOps } from './host-ops';
import { mergePaths, resolveLoginPath } from './login-path';
import { forgetHostUsageCapture, prepareHostUsageCapture } from './host-usage';
import { createHostUsage } from './host-usage-watch';
import { usageStatusLine } from '../main/usage/status-line';
import { createLaunchMaterializer } from '../../src/main/launch-materialize';
import { withDirOnPath } from '../../src/main/terminal-env';
import { withAgentBinsOnPath } from '../../src/main/agent-bins';
import { AGENT_INSTRUCTIONS_HOST, D0_AGENT_ALLOW } from '../main/d0/d0-cli';
import { createHostBrowser, type HostBrowser } from './host-browser';
import { createHostLsp } from './host-lsp';
import { installLanguageServerOnHost } from './lsp-install';
import { hostD0Files } from './host-d0';
import { installHostAgent } from './host-chat-install';
import {
  accountShell,
  runConnect,
  runProbe,
  runShutdownIdle,
  runStart,
  type ModeContext,
} from './daemon-modes';
import type {
  DaemonRemote,
  RemoteServerOptions,
  RemoteServingArgs,
} from '../../src/main/daemon/daemon-extension';

/**
 * The daemon on a remote host: what serve
 * mode adds there and the runtime's own modes. The app's - its
 * `@pro/daemon` registers it; the
 * core daemon never runs remote.
 */

/**
 * What a daemon on a remote host adds to serve mode:
 * the folder picker's listing,
 * the host's processes / files / watches (host-ops.ts) and the spawn
 * preparation - a `LaunchPlan` materialised here, on this machine's
 * filesystem, by the same code a local launch runs.
 */
function remoteServing(
  args: RemoteServingArgs,
  host: PtyHost,
  log: (message: string) => void,
): RemoteServerOptions {
  const flags = proDaemonFlags(args.argv);
  const home = process.env.HOME || homedir();
  const root =
    args.remoteRoot ??
    (flags.claudeRecords ? dirname(flags.claudeRecords) : join(home, '.double0'));
  const captures = flags.usageCaptures ?? join(root, 'agent-usage', 'captures');
  const exists = (path: string): boolean => {
    try {
      statSync(path);
      return true;
    } catch {
      return false;
    }
  };
  const isDir = (path: string): boolean => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  // The daemon's login env plus the agent CLIs' install folders, computed at
  // every use - an install lands while the daemon lives (agent-bins.ts).
  const baseEnv = (): Record<string, string> =>
    withAgentBinsOnPath(hostBaseEnv(process.env), home, isDir, process.platform);
  const facts: HostFacts = {
    env: process.env,
    home,
    platform: process.platform,
    accountShell: accountShell(),
    isDir,
    exists,
  };
  // The usage popover's host half: the captures the
  // status line writes here, news only, and this host's own CLIs asked.
  /** The ptys this daemon started (prepared below) - whose captures it may forget. */
  const spawned = new Set<string>();
  const usage = createHostUsage({
    dir: captures,
    home,
    env: () => baseEnv(),
    appVersion: args.appVersion,
    // A killed tab leaves no exit event: its capture goes on the next scan -
    // only for ptys THIS daemon spawned (an older build's daemon shares the
    // folder while it drains its terminals).
    isGone: (ptyId) => spawned.has(ptyId) && !host.has(ptyId),
  });
  const hostOps = createHostOps({
    home,
    root,
    env: () => baseEnv(),
    usage,
  });
  // A Mac host: Homebrew and version managers live in the zsh login / rc
  // files `sh -lc` never reads - ask the account's shell once and lay its
  // PATH over ours, so `exec`s (git and its hooks) find what a terminal
  // finds (login-path.ts). Beside the start, never in its way.
  if (process.platform === 'darwin') {
    void resolveLoginPath({ shell: hostShellOf(facts), env: process.env }).then((path) => {
      if (path) process.env.PATH = mergePaths(path, process.env.PATH);
    });
  }
  // Shells start from the daemon's login env plus, while a client forwards
  // its agent, SSH_AUTH_SOCK - read at each spawn.
  const shellEnv = (): NodeJS.ProcessEnv => ({
    ...baseEnv(),
    ...hostOps.agentEnv(),
  });
  const shellEnvRecord = (): Record<string, string> => ({
    ...baseEnv(),
    ...hostOps.agentEnv(),
  });
  // Chat agents: the host's login env, the agent
  // forward and `d0` for `chat:<session>` - never the laptop's env.
  let chats: ChatHost | null = null;
  // `d0 browser`: the socket beside the daemon's own, the
  // host's own key, the CLI on the runtime's Node. A socket path past the
  // Unix limit leaves the host without it (the cap is not announced).
  const browserSocket = join(dirname(args.socket), `browser-${args.buildId}.sock`);
  const d0 = hostD0Files({ execPath: process.execPath });
  let browser: HostBrowser | null = null;
  if (Buffer.byteLength(browserSocket) <= 100) {
    try {
      browser = createHostBrowser({
        root,
        socketPath: browserSocket,
        holds: (id) => (id.startsWith('chat:') ? !!chats?.has(id.slice(5)) : host.has(id)),
        hostName: hostname(),
        binDir: d0.binDir,
        log,
      });
      browser.listening.catch((err: unknown) => log(`d0 browser socket failed: ${String(err)}`));
    } catch {
      browser = null;
    }
  }
  if (flags.chatRoot) {
    chats = new ChatHost({
      root: flags.chatRoot,
      hostEnv: (sessionId) => {
        const base = { ...baseEnv(), ...hostOps.agentEnv() };
        if (!browser) return base;
        const agent = browser.terminalEnv(`chat:${sessionId}`);
        const env = { ...base, ...agent.env };
        return agent.binDir ? withDirOnPath(env, agent.binDir, process.platform) : env;
      },
    });
  }
  // Language servers: spawned here on the runtime's own
  // node (a plain node - no process.title concern, CLAUDE.md), with the
  // host's login env and the agent forward; installed under
  // `~/.double0/language-servers/`.
  const lsp = createHostLsp({
    root,
    nodePath: process.execPath,
    env: shellEnvRecord,
    install: (a, take, progress) =>
      installLanguageServerOnHost(a, take, progress, { root, env: shellEnvRecord, log }),
    log,
  });
  const materializer = createLaunchMaterializer({
    recordsRoot: () => root,
    // The plan usage popover's status line, its captures in the host's folder.
    statusLine: usageStatusLine((ptyId, cwd) =>
      prepareHostUsageCapture(captures, ptyId, cwd, { home, env: shellEnv() }),
    ),
    // `d0 browser` on the host: the token is made HERE,
    // with the host's key - it never travels in the plan.
    ...(browser
      ? {
          agentTools: {
            instructionsPath: d0.instructionsPath,
            terminalEnv: browser.terminalEnv,
            instructions: AGENT_INSTRUCTIONS_HOST,
            allow: D0_AGENT_ALLOW,
          },
        }
      : {}),
    env: shellEnv,
    platform: process.platform,
    home: () => home,
    shell: () => hostShellOf({ ...facts, env: shellEnv() }),
  });
  // A shell that exited takes its launch script and usage capture with it.
  host.onEvent((ev) => {
    if (ev.type !== 'exit') return;
    materializer.forgetLaunchScript(ev.id);
    forgetHostUsageCapture(captures, ev.id);
  });
  return {
    // A capability is announced only with what answers it.
    extraCaps: [
      ...REMOTE_CAPS,
      ...PRO_REMOTE_CAPS.filter(
        (cap) => (cap !== 'chats' || chats !== null) && (cap !== 'browser' || browser !== null),
      ),
    ],
    extension: chatServerExtension({
      ...(chats ? { chats } : {}),
      chatInstall: (a, take) =>
        installHostAgent(a, take(a.transferId), { binRoot: join(root, 'agents', 'bin') }),
      ...(browser ? { browser } : {}),
    }),
    lsp,
    fsReadDir: (a: { path: string; dirsOnly: boolean }) => readDirOnHost(a, home),
    prepareSpawn: (req) => {
      spawned.add(req.id);
      return prepareRemoteSpawn(
        req,
        { ...facts, env: { ...baseEnv(), ...hostOps.agentEnv() } },
        materializer,
      );
    },
    hostOps,
    hostEvents: usage,
  };
}

/** The modes a remote runtime adds (daemon-modes.ts); anything else is serve mode. */
const MODES: ReadonlySet<string> = new Set(['start', 'connect', 'probe', 'shutdown-idle']);

async function runMode(mode: string, rest: string[]): Promise<number> {
  const ctx: ModeContext = {
    argv: rest,
    env: process.env,
    bundlePath: process.argv[1],
    execPath: process.execPath,
  };
  const print = (value: unknown): void => {
    process.stdout.write(`${JSON.stringify(value)}\n`);
  };
  try {
    switch (mode) {
      case 'start':
        print(await runStart(ctx));
        return 0;
      case 'connect':
        return await runConnect(ctx, {
          stdin: process.stdin,
          stdout: process.stdout,
          stderr: process.stderr,
        });
      case 'probe':
        print(runProbe(ctx));
        return 0;
      default:
        print(await runShutdownIdle(ctx));
        return 0;
    }
  } catch (err) {
    process.stderr.write(
      `double0-remote: ${mode}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 3;
  }
}

/** The remote host runtime, as the daemon entry reaches it. */
export const remoteDaemon: DaemonRemote = {
  modes: MODES,
  runMode,
  serving: remoteServing,
};
