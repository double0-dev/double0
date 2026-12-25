import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import {
  hostBaseEnv,
  hostCwdOf,
  hostShellOf,
  prepareRemoteSpawn,
  resolveRemoteSpawn,
  type HostFacts,
} from './remote-spawn';
import { CLAUDE_SHIM_DIR_NAME } from '../../src/main/claude-shim';
import { createLaunchMaterializer } from '../../src/main/launch-materialize';
import { planLaunch } from '../../src/main/launch-plan';
import { prepareHostUsageCapture } from './host-usage';
import { usageStatusLine } from '../main/usage/status-line';
import type { HostSpawnRequest } from '../../src/main/pty-host';

const facts = (over: Partial<HostFacts> = {}): HostFacts => ({
  env: {
    HOME: '/home/emmaw',
    PATH: '/usr/local/bin:/usr/bin',
    SHELL: '/bin/zsh',
    ELECTRON_RUN_AS_NODE: '1',
    SSH_CONNECTION: '10.0.0.9 51000 10.0.0.4 22',
    SSH_CLIENT: '10.0.0.9 51000 22',
    SSH_TTY: '/dev/pts/3',
  },
  home: '/home/emmaw',
  platform: 'linux',
  accountShell: '/bin/bash',
  isDir: (p) => ['/home/emmaw', '/home/emmaw/acme'].includes(p),
  exists: (p) => ['/bin/zsh', '/bin/bash', '/bin/sh'].includes(p),
  ...over,
});

const req: HostSpawnRequest = {
  id: 'conversation:s1',
  file: '',
  args: [],
  cwd: '/home/emmaw/acme',
  env: { TERM: 'xterm-256color', TERM_PROGRAM: 'double0' },
  name: 'xterm-256color',
  cols: 100,
  rows: 30,
  markerDriven: false,
  hostShell: true,
};

describe('a plain shell on the host', () => {
  it("runs the host's login shell in the host's folder over the host env plus the overlay", () => {
    const out = resolveRemoteSpawn(req, facts());
    expect(out.file).toBe('/bin/zsh');
    expect(out.args).toEqual(['-l']);
    expect(out.cwd).toBe('/home/emmaw/acme');
    expect(out.env.PATH).toBe('/usr/local/bin:/usr/bin');
    expect(out.env.TERM_PROGRAM).toBe('double0');
    // A minimal Linux has C.UTF-8 only (terminal-env.ts).
    expect(out.env.LANG).toBe('C.UTF-8');
    expect(out).not.toHaveProperty('hostShell');
  });

  it("never hands the daemon's own variables to a shell", () => {
    const env = resolveRemoteSpawn(req, facts()).env;
    expect(env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
    // Nor the ssh session that happened to start the daemon (long gone).
    for (const key of ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY'])
      expect(env).not.toHaveProperty(key);
  });

  it('passes a request that is not a host shell unchanged', () => {
    const local = { ...req, hostShell: undefined, file: '/bin/bash' };
    expect(resolveRemoteSpawn(local, facts())).toBe(local);
  });

  it('falls back through the passwd shell and the platform default', () => {
    expect(hostShellOf(facts({ env: {} }))).toBe('/bin/bash');
    expect(hostShellOf(facts({ env: {}, accountShell: null }))).toBe('/bin/bash');
    expect(
      hostShellOf(facts({ env: {}, accountShell: null, exists: (p) => p === '/bin/sh' })),
    ).toBe('/bin/sh');
    expect(hostShellOf(facts({ env: {}, accountShell: null, platform: 'darwin' }))).toBe(
      '/bin/zsh',
    );
    // A SHELL that is not there (a laptop path leaking through) is skipped.
    expect(hostShellOf(facts({ env: { SHELL: '/opt/homebrew/bin/fish' } }))).toBe('/bin/bash');
  });

  it('expands ~ against the host home and falls back to it for a gone folder', () => {
    expect(hostCwdOf('~', facts())).toBe('/home/emmaw');
    expect(hostCwdOf('~/acme', facts())).toBe('/home/emmaw/acme');
    expect(hostCwdOf('/home/emmaw/gone', facts())).toBe('/home/emmaw');
    expect(hostCwdOf('relative/path', facts())).toBe('/home/emmaw');
  });
});

describe('a planned spawn materialised on the host (prepareLaunch)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('writes the hooks and launch script on the host, pins the resume there, and gives no d0', async () => {
    const home = mkdtempSync(join(tmpdir(), 'd0rs-'));
    dirs.push(home);
    const root = join(home, '.double0');
    const agents = join(home, 'agent-files');
    const repo = join(home, 'acme');
    mkdirSync(agents, { recursive: true });
    mkdirSync(repo);
    const env = { HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/sh', SSH_TTY: '/dev/pts/9' };
    const captures = join(root, 'agent-usage', 'captures');
    const materializer = createLaunchMaterializer({
      recordsRoot: () => root,
      statusLine: usageStatusLine((ptyId, cwd) =>
        prepareHostUsageCapture(captures, ptyId, cwd, { home, env }),
      ),
      env: () => hostBaseEnv(env),
      platform: 'linux',
      home: () => home,
      agentRoot: () => agents,
      shell: () => '/bin/sh',
    });
    const id = 'conversation:5b0c3a1e-7f2d-4c8e-9a61-2d4f8e0b7c13';
    const plan = planLaunch(
      { id, cwd: repo, initialCommand: 'claude', cols: 100, rows: 30 },
      { platform: 'linux', appVersion: '0.6.4', agentTools: false },
    );
    const req = await prepareRemoteSpawn(
      {
        id,
        file: '',
        args: [],
        cwd: repo,
        env: plan.overlayEnv,
        name: 'xterm-256color',
        cols: 100,
        rows: 30,
        markerDriven: true,
        hostShell: true,
        plan,
      },
      facts({ env, home, isDir: () => true, exists: () => true }),
      materializer,
    );
    expect(req.file).toBe('/bin/sh');
    // No integration arguments: a login shell, as `ssh` would give.
    expect(req.args).toEqual(['-l']);
    expect(req.cwd).toBe(repo);
    expect(req.markerDriven).toBe(true);
    expect(req.hostShell).toBeUndefined();
    // The launch script lives in the host's agent folder and runs claude
    // with our hooks and this tab's conversation pinned under ~/.double0.
    const script = readFileSync(req.env.DOUBLE0_LAUNCH, 'utf8');
    expect(req.env.DOUBLE0_LAUNCH.startsWith(agents)).toBe(true);
    // The settings are named by their contents (launch-materialize.ts › contentFileName).
    const hooks = req.env.DOUBLE0_CLAUDE_HOOKS;
    expect(hooks).toMatch(/double0-claude-status-hooks-[0-9a-f]{12}\.json$/);
    expect(hooks.startsWith(`${agents}/`)).toBe(true);
    expect(script).toContain(`--settings '${hooks}'`);
    expect(script).toContain('--session-id 5b0c3a1e-7f2d-4c8e-9a61-2d4f8e0b7c13');
    expect(script).toContain(join(root, 'claude-sessions'));
    expect(script).toContain(join(captures, ''));
    // No d0 on a host, no ssh session leftovers, the app overlay on top.
    expect(req.env).not.toHaveProperty('DOUBLE0_BROWSER_SOCKET');
    expect(req.env).not.toHaveProperty('SSH_TTY');
    expect(req.env.TERM).toBe('xterm-256color');
    expect(req.env.HOME).toBe(home);
    expect(req.typeWhenReady).toMatchObject({ promptMarks: false });
    // The Claude settings written on the host carry no `d0` instructions
    // hook: the agent gets no instructions it cannot follow.
    const settings = readFileSync(hooks, 'utf8');
    expect(settings).not.toContain('d0-instructions');
    expect(settings).not.toContain('d0 browser');
  });

  it("gives d0 when the plan asks: the host's socket, a token from the host's key, the host instructions", async () => {
    const { createHostBrowser, hostBrowserKey } = await import('./host-browser');
    const { hostD0Files } = await import('./host-d0');
    const { verifyToken } = await import('../main/browser/agent-token');
    const { AGENT_INSTRUCTIONS_HOST, D0_AGENT_ALLOW } = await import('../main/d0/d0-cli');
    const home = mkdtempSync(join(tmpdir(), 'd0rd-'));
    dirs.push(home);
    const root = join(home, '.double0');
    const agents = join(home, 'agent-files');
    const repo = join(home, 'acme');
    mkdirSync(agents, { recursive: true });
    mkdirSync(repo);
    const env = { HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/sh' };
    const d0 = hostD0Files({
      execPath: '/home/emmaw/.double0/node/v24/bin/node',
      agentRoot: () => agents,
    });
    const browser = createHostBrowser({
      root,
      socketPath: join(home, 'b.sock'),
      holds: () => true,
      hostName: 'build-box',
      binDir: d0.binDir,
    });
    try {
      const materializer = createLaunchMaterializer({
        recordsRoot: () => root,
        agentTools: {
          instructionsPath: d0.instructionsPath,
          terminalEnv: browser.terminalEnv,
          instructions: AGENT_INSTRUCTIONS_HOST,
          allow: D0_AGENT_ALLOW,
        },
        env: () => hostBaseEnv(env),
        platform: 'linux',
        home: () => home,
        agentRoot: () => agents,
        shell: () => '/bin/sh',
      });
      const id = 'conversation:5b0c3a1e-7f2d-4c8e-9a61-2d4f8e0b7c13';
      // Main's plan carries the flag only - no token, no socket.
      const plan = planLaunch(
        { id, cwd: repo, initialCommand: 'claude', cols: 100, rows: 30 },
        { platform: 'linux', appVersion: '0.6.4', agentTools: true },
      );
      expect(JSON.stringify(plan)).not.toContain('DOUBLE0_BROWSER');
      const req = await prepareRemoteSpawn(
        {
          id,
          file: '',
          args: [],
          cwd: repo,
          env: plan.overlayEnv,
          name: 'xterm-256color',
          cols: 100,
          rows: 30,
          markerDriven: true,
          hostShell: true,
          plan,
        },
        facts({ env, home, isDir: () => true, exists: () => true }),
        materializer,
      );
      expect(req.env.DOUBLE0_BROWSER_SOCKET).toBe(join(home, 'b.sock'));
      // Made with the HOST's key: it proves this pty to its own daemon only.
      expect(verifyToken(hostBrowserKey(root), req.env.DOUBLE0_BROWSER_TOKEN)).toBe(id);
      // This build's launcher folder, inside the shared `double0-bin` (d0-files.ts).
      const binDir = d0.binDir() ?? '';
      expect(binDir.startsWith(join(agents, 'double0-bin', 'build-'))).toBe(true);
      // First after the agent shims, which lead every shell's PATH
      // (claude-shim.ts › shellAgentEnv) - a host's too.
      expect(req.env.PATH.split(':').slice(0, 2)).toEqual([
        join(agents, CLAUDE_SHIM_DIR_NAME),
        binDir,
      ]);
      // The launcher runs the client on the runtime's Node.
      expect(readFileSync(join(binDir, 'd0'), 'utf8')).toContain(
        "'/home/emmaw/.double0/node/v24/bin/node'",
      );
      // The agent is told about the browser - the host's words.
      // Named by its contents, in the same folder.
      const instructions = d0.instructionsPath();
      expect(instructions?.startsWith(join(agents, 'double0-bin', 'd0-instructions-'))).toBe(true);
      expect(readFileSync(instructions ?? '', 'utf8')).toContain(
        'dev server running on this machine',
      );
      expect(readFileSync(instructions ?? '', 'utf8')).toContain('d0 commands');
      const settings = readFileSync(req.env.DOUBLE0_CLAUDE_HOOKS, 'utf8');
      expect(settings).toContain('d0-instructions');
    } finally {
      browser.close();
    }
  });

  it("makes a bash user's rc file read the login files (a login bash ignores --rcfile)", async () => {
    const home = mkdtempSync(join(tmpdir(), 'd0rsb-'));
    dirs.push(home);
    const agents = join(home, 'agent-files');
    mkdirSync(agents, { recursive: true });
    const env = { HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/bash' };
    const materializer = createLaunchMaterializer({
      recordsRoot: () => join(home, '.double0'),
      env: () => env,
      platform: 'linux',
      home: () => home,
      agentRoot: () => agents,
      shell: () => '/bin/bash',
    });
    const plan = planLaunch(
      { id: 't-bash', cwd: home },
      { platform: 'linux', appVersion: '0.6.4', agentTools: false },
    );
    const req = await prepareRemoteSpawn(
      {
        id: 't-bash',
        file: '',
        args: [],
        cwd: home,
        env: plan.overlayEnv,
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        markerDriven: false,
        plan,
      },
      facts({ env, home, isDir: () => true, exists: () => true }),
      materializer,
    );
    expect(req.file).toBe('/bin/bash');
    expect(req.args[0]).toBe('--rcfile');
    expect(req.args).not.toContain('-l');
    expect(req.env.DOUBLE0_BASH_LOGIN).toBe('1');
    expect(readFileSync(req.args[1], 'utf8')).toContain('~/.bash_profile');
  });

  it('keeps plain shells when no plan rides along', async () => {
    const materializer = createLaunchMaterializer({
      recordsRoot: () => '/x',
    });
    const req = await prepareRemoteSpawn(
      {
        id: 't',
        file: '',
        args: [],
        cwd: '~',
        env: {},
        name: 'xterm',
        cols: 80,
        rows: 24,
        markerDriven: false,
        hostShell: true,
      },
      facts(),
      materializer,
    );
    expect(req).toMatchObject({ file: '/bin/zsh', args: ['-l'], cwd: '/home/emmaw' });
  });
});
