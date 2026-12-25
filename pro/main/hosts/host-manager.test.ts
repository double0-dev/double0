import { describe, expect, it, vi } from 'vitest';
import type { ChildProcess, spawn } from 'node:child_process';
import type { HostEvent, HostSpawnRequest, TerminalSummary } from '../../../src/main/pty-host';
import type { TerminalBackend } from '../../../src/main/terminal-backend';
import type { DaemonClient } from '../../../src/main/daemon/daemon-client';
import { HostRouter } from './host-router';
import { HostManager, type HostOps } from './host-manager';
import { HostRunError, type InstallResult } from './runtime-install';
import { BridgeError, type Bridge } from './ssh-bridge';
import type { HostConfig, HostStatus } from './host-config';

/**
 * The manager over a real router and real patient DaemonBackends, with the
 * ssh-facing steps (runtime check, daemon start, bridge) faked: which state a
 * host lands in, when it retries, asks for a login, wakes up again, and that a
 * refused ControlPath folder is never used.
 */

const CP = '/tmp/double0-ssh-abc/%C';
const BUILD = '0.6.4-abcdef123456';
const OWN_SOCKET = `daemon-v1-${BUILD}.sock`;

const host = (over: Partial<HostConfig> = {}): HostConfig => ({
  id: 'h1',
  label: 'Build box',
  target: 'emmaw@build-box',
  port: null,
  forwardAgent: false,
  useInstalledNode: false,
  addedAt: 1,
  ...over,
});

const installed: InstallResult = {
  build: BUILD,
  installed: false,
  nodeSource: 'managed',
  nodeVersion: 'v24.22.2',
  probe: {
    os: 'Linux',
    machine: 'x86_64',
    libc: 'glibc',
    glibcVersion: '2.35',
    home: '/home/emmaw',
    shell: '/bin/bash',
    noexecHome: false,
    node: null,
    nodeAbi: null,
    nodePath: null,
    nodeArch: null,
    managedNodes: ['v24.22.2'],
    tar: true,
    xz: true,
    gzip: true,
    downloader: 'curl',
    sha256: 'sha256sum',
    runtimes: [BUILD],
  },
};

type FakeClient = Pick<
  DaemonClient,
  'call' | 'cast' | 'onEvent' | 'onClose' | 'close' | 'closed' | 'buildId' | 'stale' | 'socketPath'
> & {
  welcome: { terminals: TerminalSummary[]; caps: string[]; peers?: { own: number; other: number } };
  drop: () => void;
  /** A chat event from the daemon. */
  chat: (ev: unknown) => void;
};

function fakeClient(socketPath: string, terminals: string[] = []): FakeClient {
  const closes = new Set<() => void>();
  const chats = new Set<(ev: unknown) => void>();
  const c = {
    socketPath,
    buildId: BUILD,
    stale: false,
    closed: false,
    welcome: {
      terminals: terminals.map((id) => ({
        id,
        cols: 80,
        rows: 24,
        markerDriven: false,
        agentStatus: 'idle' as const,
      })),
      caps: ['ping'],
    },
    call: vi.fn(async (op: string) => (op === 'list' ? c.welcome.terminals : true)),
    cast: vi.fn(),
    onEvent: vi.fn<(cb: (ev: HostEvent) => void) => () => void>(() => () => undefined),
    onClose: (cb: () => void) => {
      closes.add(cb);
      return () => closes.delete(cb);
    },
    close: () => {
      c.closed = true;
    },
    drop: () => {
      c.closed = true;
      for (const cb of closes) cb();
    },
    onExtensionEvent: (cb: (ev: unknown) => void) => {
      chats.add(cb);
      return () => chats.delete(cb);
    },
    chat: (ev: unknown) => {
      for (const cb of chats) cb(ev);
    },
  };
  return c as unknown as FakeClient;
}

function localStub(): TerminalBackend {
  return {
    ready: async () => undefined,
    onEvent: () => () => undefined,
    spawn: async () => true,
    list: async () => [],
    adopt: async () => null,
    input: () => undefined,
    resize: () => undefined,
    pause: () => undefined,
    resume: () => undefined,
    kill: () => undefined,
    setTone: () => undefined,
    noteLine: () => undefined,
    size: async () => null,
    foregroundBusy: async () => false,
    markerDriven: async () => [],
    agentStatus: async () => [],
    inputList: async () => [],
    killAll: async () => undefined,
    shutdown: async () => undefined,
  };
}

function setup(
  opts: {
    ensure?: HostOps['ensureRuntime'];
    prepareControlDir?: () => void;
    now?: () => number;
    agentDir?: string | null;
    agentSocket?: string;
    /** Records each host the agent resolver was asked about. */
    agentAsked?: string[];
    refuseForward?: boolean;
    /** The forwarding run cannot log in by itself (a password host). */
    forwardNeedsLogin?: boolean;
    /** What the host's daemon holds (default: one kept terminal). */
    kept?: string[];
    /** The capabilities its welcome lists (default: `ping`). */
    caps?: string[];
    /** Other apps its welcome says are attached. */
    peers?: { own: number; other: number };
    /** The host's own key (host-keys.ts) and whether it has a passphrase. */
    identity?: { file: string; passphrase: boolean };
    /** No ControlMaster on this machine (a Windows client). */
    noMaster?: boolean;
    loginLine?: (file: string, argv: string[]) => string;
  } = {},
) {
  const order: string[] = [];
  const router = new HostRouter(localStub());
  const clients: FakeClient[] = [];
  const bridgeArgvs: string[][] = [];
  const spawned: string[][] = [];
  const loginAsks: string[] = [];
  const states: HostStatus[][] = [];
  const removed: string[] = [];
  const runtimeRemoved: string[] = [];
  const ensure = vi.fn(opts.ensure ?? (async () => installed));
  const ops: HostOps = {
    ensureRuntime: ensure as unknown as HostOps['ensureRuntime'],
    startRemoteDaemon: (async () => ({
      socket: `/home/emmaw/.double0/daemon/${OWN_SOCKET}`,
      pid: 7,
      sockets: [OWN_SOCKET],
      agentDir: opts.agentDir ?? null,
    })) as HostOps['startRemoteDaemon'],
    openBridge: (async (o: { argv: string[]; label: string }) => {
      bridgeArgvs.push(o.argv);
      if (opts.forwardNeedsLogin && o.argv.includes('-R')) {
        throw new BridgeError('denied', 'auth', 'Permission denied (password).', 255);
      }
      if (opts.refuseForward && o.argv.includes('-R')) {
        throw new BridgeError(
          'refused',
          'forward-refused',
          'Error: remote port forwarding failed for listen path',
          255,
        );
      }
      const client = fakeClient(o.label, opts.kept ?? ['kept']);
      if (opts.caps) client.welcome.caps = opts.caps;
      if (opts.peers) client.welcome.peers = opts.peers;
      const call = client.call;
      client.call = vi.fn(async (op: string, args?: unknown) => {
        order.push(`call:${op}`);
        return (call as (op: string, args?: unknown) => Promise<unknown>)(op, args);
      }) as unknown as typeof client.call;
      clients.push(client);
      return { client, child: {} as ChildProcess, stderr: () => '' } as unknown as Bridge;
    }) as HostOps['openBridge'],
    removeRuntimeFiles: (async () => {
      order.push('rm');
      return { code: 0, stdout: '', stderr: '' };
    }) as unknown as HostOps['removeRuntimeFiles'],
    removeAllFiles: (async (_shell: unknown, o: { socketDir: string | null }) => {
      order.push(`rm-all:${o.socketDir}`);
      return { code: 0, stdout: '', stderr: '' };
    }) as unknown as HostOps['removeAllFiles'],
  };
  const manager = new HostManager({
    router,
    appVersion: '0.6.4',
    runtimeDir: () => '/app/out/main/remote',
    sshPath: 'ssh',
    controlPath: opts.noMaster ? null : CP,
    ...(opts.loginLine ? { loginLine: opts.loginLine } : {}),
    prepareControlDir: opts.prepareControlDir ?? (() => undefined),
    onChange: (s) => states.push(s),
    onLoginNeeded: (id) => loginAsks.push(id),
    identityFile: () => opts.identity?.file ?? null,
    identityHasPassphrase: () => opts.identity?.passphrase ?? false,
    log: () => undefined,
    spawnImpl: ((file: string, args: string[]) => {
      spawned.push([file, ...args]);
      return { on: () => undefined } as unknown as ChildProcess;
    }) as unknown as typeof spawn,
    backoffMs: () => 1,
    idleRetryMs: 1000,
    now: opts.now,
    ops,
    agentSocket: async (target) => {
      opts.agentAsked?.push(target.target);
      return opts.agentSocket;
    },
    onHostRemoved: (id) => removed.push(id),
    onHostRuntimeRemoved: (id) => {
      order.push(`runtime-removed:${id}`);
      runtimeRemoved.push(id);
    },
  });
  return {
    router,
    manager,
    clients,
    bridgeArgvs,
    spawned,
    loginAsks,
    ensure,
    states,
    order,
    removed,
    runtimeRemoved,
  };
}

// `runtimeSource` hashes the bundle on disk; give it one.
vi.mock('./runtime-install', async (orig) => {
  const real = await orig<typeof import('./runtime-install')>();
  return {
    ...real,
    runtimeSource: () => ({
      dir: '/app/out/main/remote',
      bundleSha256: 'f'.repeat(64),
      build: BUILD,
    }),
  };
});

const state = (m: HostManager): string | undefined => m.status('h1')?.state;

describe('connecting a host', () => {
  it('ensures the runtime, starts the daemon, bridges and puts the host online', async () => {
    const { manager, router, bridgeArgvs } = setup();
    manager.sync([host()]);
    const st = await manager.connect('h1');
    expect(st.state).toBe('connected');
    expect(st.facts).toMatchObject({ build: BUILD, node: 'v24.22.2', platform: 'linux-x64' });
    expect(router.isOnline('h1')).toBe(true);
    expect(bridgeArgvs[0]).toContain(`ControlPath=${CP}`);
    // The terminal the host kept is routed to it.
    expect(router.hostOf('kept')).toBe('h1');
  });

  it('turns unreachable - never lost - when the bridge drops', async () => {
    const { manager, router, clients } = setup();
    manager.sync([host()]);
    await manager.connect('h1');
    clients[0].drop();
    expect(state(manager)).toBe('unreachable');
    expect(router.isOnline('h1')).toBe(false);
    expect(router.hostOf('kept')).toBe('h1');
    manager.close();
  });

  it('disconnects on request and stays idle until Connect, not for a project', async () => {
    const { manager, router, ensure, spawned } = setup();
    manager.sync([host()]);
    await manager.connect('h1');
    await manager.disconnect('h1');
    expect(state(manager)).toBe('idle');
    expect(router.isOnline('h1')).toBe(false);
    // The terminal keeps running on the host: still routed there, not lost.
    expect(router.hostOf('kept')).toBe('h1');
    // The ssh master is ended too.
    expect(spawned.some((argv) => argv.includes('exit'))).toBe(true);
    // A project listing the host must not connect it again behind the user.
    manager.ensureConnected(['h1']);
    await new Promise((r) => setTimeout(r, 10));
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(state(manager)).toBe('idle');
    // Connect does.
    expect((await manager.connect('h1')).state).toBe('connected');
    expect(ensure).toHaveBeenCalledTimes(2);
  });

  it("never uses a ControlPath folder it could not secure (a symlink, another user's)", async () => {
    // Another local user's master bound there would answer as the host.
    const { manager, bridgeArgvs, spawned } = setup({
      prepareControlDir: () => {
        throw new Error('socket folder /tmp/double0-ssh-abc belongs to uid 502, not 501');
      },
    });
    manager.sync([host()]);
    expect((await manager.connect('h1')).state).toBe('connected');
    expect(bridgeArgvs[0].join(' ')).not.toContain('ControlPath');
    expect(bridgeArgvs[0].join(' ')).not.toContain('ControlMaster');
    expect(manager.loginCommand('h1')).not.toContain('ControlPath');
    await manager.remove('h1');
    expect(spawned).toEqual([]);
  });
});

describe('failures', () => {
  it('asks for the login tab once per failure, again after it closed', async () => {
    const { manager, loginAsks } = setup({
      ensure: async () => {
        throw new HostRunError('probe failed', 'auth', 'Permission denied (publickey).');
      },
    });
    manager.sync([host()]);
    expect((await manager.connect('h1')).state).toBe('needs-login');
    await manager.connect('h1');
    expect(loginAsks).toEqual(['h1']);
    // Another window may not open a second one meanwhile.
    expect(manager.claimLogin('h1')).toBe(false);
    manager.loginClosed('h1');
    expect(manager.claimLogin('h1')).toBe(true);
    manager.loginClosed('h1');
    await manager.connect('h1');
    expect(loginAsks).toEqual(['h1', 'h1']);
  });

  // Windows' ssh has no ControlMaster: what the login tab answered (a
  // password, MFA, a passphrase) is gone for the bridge's BatchMode run, so a
  // second tab would only loop. Only the host key question is settled there.
  it('names the fix once a login without a shared master still cannot get in', async () => {
    const { manager, loginAsks } = setup({
      noMaster: true,
      ensure: async () => {
        throw new HostRunError('probe failed', 'auth', 'Permission denied (password).');
      },
    });
    manager.sync([host()]);
    expect((await manager.connect('h1')).state).toBe('needs-login');
    expect(loginAsks).toEqual(['h1']);
    const st = await manager.connect('h1', { afterLogin: true });
    expect(st.state).toBe('error');
    expect(st.message).toMatch(/needs a key ssh can use without asking/);
    expect(st.details).toMatch(/Permission denied/);
    manager.loginClosed('h1');
    // A later plain retry asks again (the user may have loaded a key since).
    expect((await manager.connect('h1')).state).toBe('needs-login');
    expect(loginAsks).toEqual(['h1', 'h1']);
  });

  it('connects after a login without a master that settled the host key', async () => {
    let accepted = false;
    const { manager } = setup({
      noMaster: true,
      ensure: async () => {
        if (!accepted)
          throw new HostRunError('probe failed', 'auth', 'Host key verification failed.');
        return installed;
      },
    });
    manager.sync([host()]);
    expect((await manager.connect('h1')).state).toBe('needs-login');
    accepted = true;
    expect((await manager.connect('h1', { afterLogin: true })).state).toBe('connected');
  });

  it('keeps asking through the login tab while a master can carry the sign-in', async () => {
    const { manager } = setup({
      ensure: async () => {
        throw new HostRunError('probe failed', 'auth', 'Permission denied (password).');
      },
    });
    manager.sync([host()]);
    await manager.connect('h1');
    expect((await manager.connect('h1', { afterLogin: true })).state).toBe('needs-login');
  });

  it('retries a login that landed while an older attempt was still running', async () => {
    let release: () => void = () => undefined;
    let calls = 0;
    const { manager } = setup({
      noMaster: true,
      ensure: async () => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((r) => (release = r));
          throw new HostRunError('probe failed', 'auth', 'Host key verification failed.');
        }
        return installed;
      },
    });
    manager.sync([host()]);
    const first = manager.connect('h1');
    await vi.waitFor(() => expect(calls).toBe(1));
    const afterLogin = manager.connect('h1', { afterLogin: true });
    release();
    await first;
    expect((await afterLogin).state).toBe('connected');
    expect(calls).toBe(2);
  });

  it('renders the login line for the local shell', () => {
    const { manager } = setup({ loginLine: (file, argv) => `[${file}] ${argv.at(-2)}` });
    manager.sync([host()]);
    expect(manager.loginCommand('h1')).toBe('[ssh] emmaw@build-box');
  });

  it("says the server refused a host's own key instead of opening a login tab", async () => {
    // Password fallback is off for such a host: the tab would only print
    // "Permission denied" again - the user was asked for a root password
    // after pasting the wrong key (2026-11-01).
    const { manager, loginAsks } = setup({
      identity: { file: '/ud/hosts/keys/h1', passphrase: false },
      ensure: async () => {
        throw new HostRunError(
          'probe failed',
          'auth',
          'root@203.0.113.7: Permission denied (publickey).',
        );
      },
    });
    manager.sync([host()]);
    const st = await manager.connect('h1');
    expect(st.state).toBe('error');
    expect(st.message).toMatch(/refused this key/);
    expect(st.details).toMatch(/Permission denied/);
    expect(loginAsks).toEqual([]);
  });

  it("still opens the login tab for a host's own key with a passphrase", async () => {
    const { manager, loginAsks } = setup({
      identity: { file: '/ud/hosts/keys/h1', passphrase: true },
      ensure: async () => {
        throw new HostRunError('probe failed', 'auth', 'Permission denied (publickey).');
      },
    });
    manager.sync([host()]);
    expect((await manager.connect('h1')).state).toBe('needs-login');
    expect(loginAsks).toEqual(['h1']);
    // The tab's ssh offers that key, with no password to fall back to.
    const line = manager.loginCommand('h1')!;
    expect(line).toContain('-i /ud/hosts/keys/h1');
    expect(line).toContain('PasswordAuthentication=no');
  });

  it('stops at an error it cannot retry past (an unsupported server)', async () => {
    const { manager, ensure } = setup({
      ensure: async () => {
        throw new HostRunError('Windows servers are not supported', 'remote', '');
      },
    });
    manager.sync([host()]);
    const st = await manager.connect('h1');
    expect(st).toMatchObject({ state: 'error', message: 'Windows servers are not supported' });
    await new Promise((r) => setTimeout(r, 20));
    expect(ensure).toHaveBeenCalledTimes(1);
  });

  it('retries an unreachable host, and tells its parked tabs only once it failed', async () => {
    let fail = true;
    const { manager, router, ensure } = setup({
      ensure: async () => {
        if (fail) throw new HostRunError('Could not probe', 'unreachable', 'Connection timed out');
        return installed;
      },
    });
    const events: string[] = [];
    router.onEvent((ev) => events.push(ev.type));
    manager.sync([host()]);
    const spawning = router.spawn({ ...req('t1'), hostId: 'h1' });
    await vi.waitFor(() => expect(state(manager)).toBe('unreachable'));
    expect(events).toContain('unreachable');
    await vi.waitFor(() => expect(ensure.mock.calls.length).toBeGreaterThan(2));
    fail = false;
    await vi.waitFor(() => expect(state(manager)).toBe('connected'));
    expect(await spawning).toBe(true);
    manager.close();
  });

  it('stops retrying an idle host after the cut-off, and wakes when a tab needs it', async () => {
    let clock = 0;
    let fail = true;
    const { manager, router, ensure } = setup({
      now: () => clock,
      ensure: async () => {
        if (fail) throw new HostRunError('Could not probe', 'unreachable', 'No route to host');
        return installed;
      },
    });
    manager.sync([host()]);
    await manager.connect('h1');
    clock = 5000; // past idleRetryMs, nothing routed
    await vi.waitFor(() => expect(ensure.mock.calls.length).toBeGreaterThanOrEqual(2));
    await new Promise((r) => setTimeout(r, 20));
    const stoppedAt = ensure.mock.calls.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(ensure.mock.calls.length).toBe(stoppedAt);
    expect(state(manager)).toBe('unreachable');
    // The host is back; opening a session there must not wait forever.
    fail = false;
    const spawning = router.spawn({ ...req('t2'), hostId: 'h1' });
    await vi.waitFor(() => expect(state(manager)).toBe('connected'));
    expect(await spawning).toBe(true);
  });

  it('restarts a stopped unreachable host from ensureConnected (a project needs it)', async () => {
    let clock = 0;
    let fail = true;
    const { manager, ensure } = setup({
      now: () => clock,
      ensure: async () => {
        if (fail) throw new HostRunError('Could not probe', 'unreachable', 'No route to host');
        return installed;
      },
    });
    manager.sync([host()]);
    await manager.connect('h1');
    clock = 5000;
    await new Promise((r) => setTimeout(r, 30));
    const before = ensure.mock.calls.length;
    fail = false;
    manager.ensureConnected(['h1']);
    await vi.waitFor(() => expect(state(manager)).toBe('connected'));
    expect(ensure.mock.calls.length).toBe(before + 1);
  });
});

describe('the host list', () => {
  it('reconnects a moved host, not one whose Node switch changed', async () => {
    const { manager, ensure } = setup();
    manager.sync([host()]);
    await manager.connect('h1');
    // "Applies on the next connect": no reconnect for the switch.
    manager.sync([host({ useInstalledNode: true })]);
    await new Promise((r) => setTimeout(r, 10));
    expect(ensure).toHaveBeenCalledTimes(1);
    manager.sync([host({ useInstalledNode: true, target: 'emmaw@build-box-2' })]);
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(state(manager)).toBe('connected'));
    // And the next connect carries the switch.
    expect(ensure.mock.calls[1][0]).toMatchObject({ useInstalledNode: true });
  });

  it('lets a removed host go and ends its master with -O exit', async () => {
    const { manager, router, spawned } = setup();
    manager.sync([host()]);
    await manager.connect('h1');
    manager.sync([]);
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    expect(spawned[0]).toEqual([
      'ssh',
      '-o',
      `ControlPath=${CP}`,
      '-O',
      'exit',
      '--',
      'emmaw@build-box',
    ]);
    expect(manager.status('h1')).toBeNull();
    expect(router.isOnline('h1')).toBe(false);
  });
});

function req(id: string): HostSpawnRequest {
  return {
    id,
    file: '',
    args: [],
    cwd: '~',
    env: {},
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
    markerDriven: false,
    hostShell: true,
  };
}

describe('Forward SSH agent', () => {
  const agentDir = '/home/emmaw/.double0/agent';
  const local = '/private/tmp/com.apple.launchd.x/Listeners';

  it("forwards on this build's bridge with a fresh socket name, and tells the daemon it is live", async () => {
    const { manager, bridgeArgvs, clients } = setup({ agentDir, agentSocket: local });
    manager.sync([host({ forwardAgent: true })]);
    expect((await manager.connect('h1')).state).toBe('connected');
    const argv = bridgeArgvs[0];
    const r = argv.indexOf('-R');
    expect(argv[r + 1]).toMatch(new RegExp(`^${agentDir}/agent-[0-9a-f]{16}\\.sock:${local}$`));
    expect(argv).not.toContain('ClearAllForwardings=yes');
    const name = argv[r + 1].split(':')[0].split('/').pop();
    await vi.waitFor(() =>
      expect(clients[0].call).toHaveBeenCalledWith('forwardAgent', { live: true, name }),
    );
  });

  it('never forwards with the switch off or without a local agent', async () => {
    for (const o of [
      { forwardAgent: false, sock: local },
      { forwardAgent: true, sock: undefined },
    ]) {
      const { manager, bridgeArgvs } = setup({ agentDir, agentSocket: o.sock });
      manager.sync([host({ forwardAgent: o.forwardAgent })]);
      await manager.connect('h1');
      expect(bridgeArgvs[0]).not.toContain('-R');
      expect(bridgeArgvs[0]).toContain('ClearAllForwardings=yes');
    }
  });

  // A Windows agent is a named pipe: building `-R` with one threw on every
  // connect, so a host with the switch on never came up.
  it('connects without a forward when the local agent is no socket path', async () => {
    const { manager, bridgeArgvs } = setup({
      agentDir,
      agentSocket: '\\\\.\\pipe\\openssh-ssh-agent',
    });
    manager.sync([host({ forwardAgent: true })]);
    const st = await manager.connect('h1');
    expect(st.state).toBe('connected');
    expect(st.agentForward).toBe('off');
    expect(bridgeArgvs[0]).not.toContain('-R');
  });

  it('asks which local agent to forward only for a host that forwards, by its own target', async () => {
    const asked: string[] = [];
    const off = setup({ agentDir, agentSocket: local, agentAsked: asked });
    off.manager.sync([host({ forwardAgent: false })]);
    await off.manager.connect('h1');
    expect(asked).toEqual([]);
    const on = setup({ agentDir, agentSocket: local, agentAsked: asked });
    on.manager.sync([host({ forwardAgent: true })]);
    await on.manager.connect('h1');
    expect(asked).toEqual([host().target]);
  });

  it('runs the forwarding bridge on its own connection, never through the shared master', async () => {
    // A -R asked through a mux client is held by the master (ControlPersist)
    // and never revoked; its own connection makes it die with the run.
    const { manager, bridgeArgvs } = setup({ agentDir, agentSocket: local });
    manager.sync([host({ forwardAgent: true })]);
    await manager.connect('h1');
    expect(bridgeArgvs[0]).toEqual(
      expect.arrayContaining(['ControlMaster=no', 'ControlPath=none']),
    );
    expect(bridgeArgvs[0].join(' ')).not.toContain(CP);
  });

  it('applies a switch change at once: OFF tells the daemon first, then reconnects without -R', async () => {
    const { manager, bridgeArgvs, clients, order } = setup({ agentDir, agentSocket: local });
    manager.sync([host({ forwardAgent: true })]);
    await manager.connect('h1');
    expect(bridgeArgvs).toHaveLength(1);
    manager.sync([host({ forwardAgent: false })]);
    await vi.waitFor(() => expect(bridgeArgvs).toHaveLength(2));
    expect(clients[0].call).toHaveBeenCalledWith('forwardAgent', { live: false });
    // Revoked on the old connection BEFORE the new one opened.
    expect(order.indexOf('call:forwardAgent')).toBeLessThan(order.lastIndexOf('call:list'));
    expect(bridgeArgvs[1]).not.toContain('-R');
    await vi.waitFor(() => expect(state(manager)).toBe('connected'));
    // And ON again forwards on the next connection.
    manager.sync([host({ forwardAgent: true })]);
    await vi.waitFor(() => expect(bridgeArgvs).toHaveLength(3));
    expect(bridgeArgvs[2]).toContain('-R');
    manager.close();
  });

  it('falls back to the master without -R when the forwarding run cannot log in by itself', async () => {
    const { manager, bridgeArgvs, loginAsks } = setup({
      agentDir,
      agentSocket: local,
      forwardNeedsLogin: true,
    });
    manager.sync([host({ forwardAgent: true })]);
    await manager.connect('h1');
    await vi.waitFor(() => expect(state(manager)).toBe('connected'));
    expect(bridgeArgvs.at(-1)).not.toContain('-R');
    expect(bridgeArgvs.at(-1)).toContain(`ControlPath=${CP}`);
    // No login tab for a run that only failed because it had no master.
    expect(loginAsks).toEqual([]);
    expect(manager.status('h1')?.agentForward).toBe('refused');
    manager.close();
  });

  it('goes on without the forward once the server refused it, and says so', async () => {
    const { manager, bridgeArgvs } = setup({ agentDir, agentSocket: local, refuseForward: true });
    manager.sync([host({ forwardAgent: true })]);
    await manager.connect('h1');
    // The refused run, then (the patient retry) one without -R that connects.
    await vi.waitFor(() => expect(state(manager)).toBe('connected'));
    expect(bridgeArgvs[0]).toContain('-R');
    expect(bridgeArgvs.at(-1)).not.toContain('-R');
    expect(manager.status('h1')?.agentForward).toBe('refused');
    manager.close();
  });
});

describe('the host runtime and Remove runtime', () => {
  it('answers EHOSTDOWN while the host is not connected, for an unknown host too', async () => {
    const { manager } = setup();
    manager.sync([host()]);
    await expect(manager.runtime('h1').fs.stat('/home/emmaw')).rejects.toMatchObject({
      code: 'EHOSTDOWN',
    });
    await expect(manager.runtime('nope').exec('git', [], { cwd: '/' })).rejects.toMatchObject({
      code: 'EHOSTDOWN',
    });
    // One runtime per host, kept across reconnects.
    expect(manager.runtime('h1')).toBe(manager.runtime('h1'));
  });

  /**
   * A relaunch restores the explorer and the editors while the host's first
   * connect is still running: answered EHOSTDOWN at once, they all read "Host
   * is unreachable" for a host that was up seconds later. A call waits for an
   * attempt in flight; a host known down answers at once.
   */
  it('waits for a connect in flight instead of answering EHOSTDOWN', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { manager, clients } = setup({
      ensure: async () => {
        await gate;
        return installed;
      },
    });
    manager.sync([host()]);
    const connecting = manager.connect('h1');
    expect(state(manager)).toBe('connecting');
    const read = manager.runtime('h1').fs.stat('/home/emmaw');
    let settled = false;
    void read.then(
      () => (settled = true),
      () => (settled = true),
    );
    await new Promise((r) => setTimeout(r, 20));
    // Still connecting: the call has not been refused.
    expect(settled).toBe(false);
    release();
    await connecting;
    expect(state(manager)).toBe('connected');
    await read.catch(() => undefined);
    // It went to the daemon the attempt brought up.
    expect(clients[0].call).toHaveBeenCalledWith(
      'fsOp',
      expect.objectContaining({ method: 'stat' }),
    );
    manager.close();
  });

  it('answers EHOSTDOWN at once for a host whose attempt failed', async () => {
    const { manager } = setup({
      ensure: async () => {
        throw new HostRunError('Could not probe', 'unreachable', 'Connection refused');
      },
    });
    manager.sync([host()]);
    await manager.connect('h1');
    expect(state(manager)).not.toBe('connected');
    const t0 = Date.now();
    await expect(manager.runtime('h1').fs.stat('/home/emmaw')).rejects.toMatchObject({
      code: 'EHOSTDOWN',
    });
    expect(Date.now() - t0).toBeLessThan(1000);
    manager.close();
  });

  it('shuts the daemon down through its live connection BEFORE deleting the runtime', async () => {
    const { manager, router, order } = setup({ kept: [] });
    manager.sync([host()]);
    await manager.connect('h1');
    await manager.removeRuntime('h1');
    // The stop reached the daemon (a dropped backend would reach nobody and
    // rm -rf would run under a live daemon).
    expect(order.indexOf('call:shutdown')).toBeGreaterThan(-1);
    expect(order.indexOf('call:shutdown')).toBeLessThan(order.indexOf('rm'));
    expect(state(manager)).toBe('idle');
    expect(router.isOnline('h1')).toBe(false);
  });

  it('names another computer attached to the host, and keeps its runtime while it is there', async () => {
    const { manager, order } = setup({ kept: [], peers: { own: 1, other: 0 } });
    manager.sync([host()]);
    await manager.connect('h1');
    expect(manager.status('h1')?.peers).toBe(1);
    // James's laptop runs from the same runtime folder: nothing is stopped or deleted.
    await expect(manager.removeRuntime('h1')).rejects.toMatchObject({
      code: 'EBUSY',
      message: expect.stringContaining('Another computer'),
    });
    expect(order).not.toContain('call:shutdown');
    expect(order).not.toContain('rm');
    expect(state(manager)).toBe('connected');
  });

  it('removes everything after the daemon stopped, with the socket folder of the resolved root', async () => {
    const { manager, router, order } = setup({ kept: [] });
    manager.sync([host()]);
    await manager.connect('h1');
    // A home long enough that the daemon put its sockets under /tmp.
    const root = `/home/${'e'.repeat(90)}/.double0`;
    vi.spyOn(manager, 'root').mockResolvedValue(root);
    await manager.removeEverything('h1');
    const rm = order.find((o) => o.startsWith('rm-all:'));
    expect(rm).toMatch(/^rm-all:\/tmp\/double0-daemon-[0-9a-f]+$/);
    expect(order.indexOf('call:shutdown')).toBeGreaterThan(-1);
    expect(order.indexOf('call:shutdown')).toBeLessThan(order.indexOf(rm!));
    expect(order).not.toContain('rm');
    expect(state(manager)).toBe('idle');
    expect(router.isOnline('h1')).toBe(false);
  });

  // A "Forward a port…" listener kept listening after Remove everything (e2e,
  // 2026-10-31): the runtime it streams through is gone, so its forwards close.
  it('tells main its forwards go once the daemon stopped, for either removal', async () => {
    for (const scope of ['runtime', 'all'] as const) {
      const { manager, order, runtimeRemoved } = setup({ kept: [] });
      manager.sync([host()]);
      await manager.connect('h1');
      if (scope === 'all') vi.spyOn(manager, 'root').mockResolvedValue('/home/emmaw/.double0');
      await (scope === 'all' ? manager.removeEverything('h1') : manager.removeRuntime('h1'));
      expect(runtimeRemoved).toEqual(['h1']);
      expect(order.indexOf('runtime-removed:h1')).toBeGreaterThan(order.indexOf('call:shutdown'));
      manager.close();
    }
  });

  it('keeps the forwards of a removal it refused', async () => {
    const { manager, runtimeRemoved } = setup();
    manager.sync([host()]);
    await manager.connect('h1');
    await expect(manager.removeEverything('h1')).rejects.toMatchObject({ code: 'EBUSY' });
    expect(runtimeRemoved).toEqual([]);
    manager.close();
  });

  it('removes nothing while a terminal or another computer is there', async () => {
    const busy = setup();
    busy.manager.sync([host()]);
    await busy.manager.connect('h1');
    await expect(busy.manager.removeEverything('h1')).rejects.toMatchObject({ code: 'EBUSY' });
    expect(busy.order.some((o) => o.startsWith('rm-all:'))).toBe(false);

    const shared = setup({ kept: [], peers: { own: 1, other: 0 } });
    shared.manager.sync([host()]);
    await shared.manager.connect('h1');
    await expect(shared.manager.removeEverything('h1')).rejects.toMatchObject({
      code: 'EBUSY',
      message: expect.stringContaining('Another computer'),
    });
    expect(shared.order).not.toContain('call:shutdown');
    expect(shared.order.some((o) => o.startsWith('rm-all:'))).toBe(false);
  });

  it('refuses to remove the runtime while a terminal lives there', async () => {
    const { manager } = setup();
    manager.sync([host()]);
    await manager.connect('h1');
    // The host kept a terminal ('kept'): nothing is deleted.
    await expect(manager.removeRuntime('h1')).rejects.toMatchObject({ code: 'EBUSY' });
    expect(state(manager)).toBe('connected');
  });
});

describe('the port forwarding channel', () => {
  it('carries nothing while the host is away, and nothing for an unknown host', async () => {
    const { manager } = setup({ caps: ['ping', 'forward'] });
    expect(manager.forwardChannel('nope')).toBeNull();
    manager.sync([host()]);
    const channel = manager.forwardChannel('h1')!;
    expect(channel.canForward()).toBe(false);
    expect(channel.cast('forwardData', { streamId: 'fw1', data: '' })).toBe(false);
    await expect(
      channel.call('forwardOpen', { streamId: 'fw1', port: 5173 }),
    ).rejects.toMatchObject({ code: 'EHOSTDOWN' });
  });

  it("forwards only through this build's connected daemon that announces the capability", async () => {
    const plain = setup();
    plain.manager.sync([host()]);
    await plain.manager.connect('h1');
    // An older runtime without `forward`: never asked.
    expect(plain.manager.forwardChannel('h1')!.canForward()).toBe(false);
    expect(
      plain.manager.forwardChannel('h1')!.cast('forwardAck', { streamId: 'fw1', bytes: 1 }),
    ).toBe(false);

    const { manager, clients } = setup({ caps: ['ping', 'forward'] });
    manager.sync([host()]);
    await manager.connect('h1');
    const channel = manager.forwardChannel('h1')!;
    expect(channel.canForward()).toBe(true);
    expect(channel.cast('forwardData', { streamId: 'fw1', data: 'aGk=' })).toBe(true);
    expect(clients[0].cast).toHaveBeenCalledWith('forwardData', { streamId: 'fw1', data: 'aGk=' });
    // The bridge drops: the channel goes quiet at once.
    clients[0].drop();
    expect(channel.canForward()).toBe(false);
    manager.close();
  });

  it('tells the forwards when a host is removed', async () => {
    const { manager, removed } = setup();
    manager.sync([host()]);
    manager.sync([]);
    expect(removed).toEqual(['h1']);
  });
});

describe('the chat channel', () => {
  it('carries nothing while the host is away, and nothing for an unknown host', async () => {
    const { manager } = setup({ caps: ['ping', 'chats'] });
    expect(manager.extensionChannel('nope')).toBeNull();
    manager.sync([host()]);
    await expect(manager.extensionChannel('h1')!.call('chatLive', {})).rejects.toMatchObject({
      code: 'EHOSTDOWN',
    });
  });

  it("calls this build's daemon, relays its chat events, and says when the bridge drops or comes back", async () => {
    const { manager, clients } = setup({ caps: ['ping', 'chats'] });
    manager.sync([host()]);
    const channel = manager.extensionChannel('h1')!;
    const events: unknown[] = [];
    let resyncs = 0;
    let drops = 0;
    channel.onEvent((ev) => events.push(ev));
    channel.onResync(() => resyncs++);
    channel.onDrop?.(() => drops++);
    await manager.connect('h1');
    expect(resyncs).toBe(1);
    expect(manager.supports('h1', 'chats')).toBe(true);
    await channel.call('chatLive', {});
    expect(clients[0].call).toHaveBeenCalledWith('chatLive', {});
    const ev = {
      type: 'chat-status',
      sessionId: '6b1f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f',
      status: 'active',
    };
    clients[0].chat(ev);
    expect(events).toEqual([ev]);
    clients[0].drop();
    expect(drops).toBe(1);
    manager.close();
  });

  it('sends a body ahead in transfer chunks and answers its id', async () => {
    const { manager, clients } = setup({ caps: ['ping', 'transfer'] });
    manager.sync([host()]);
    await manager.connect('h1');
    const id = await manager.putTransfer('h1', Buffer.alloc(300 * 1024, 1));
    const puts = (clients[0].call as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
      (c) => c[0] === 'transferPut',
    );
    expect(puts.map((c) => (c[1] as { seq: number }).seq)).toEqual([0, 1]);
    expect(puts.every((c) => (c[1] as { transferId: string }).transferId === id)).toBe(true);
    manager.close();
  });
});

describe('language server casts and drops', () => {
  it("casts lspSend only to this build's connected daemon that announces lsp, and says when the bridge drops", async () => {
    const plain = setup();
    plain.manager.sync([host()]);
    await plain.manager.connect('h1');
    // An older runtime without `lsp`: nothing is sent.
    expect(plain.manager.cast('h1', 'lspSend', { lspId: 'x', message: '{}' }, 'lsp')).toBe(false);
    plain.manager.close();

    const { manager, clients } = setup({ caps: ['ping', 'lsp'] });
    expect(manager.cast('nope', 'lspSend', {}, 'lsp')).toBe(false);
    expect(manager.onDisconnected('nope', () => undefined)).toBeTypeOf('function');
    manager.sync([host()]);
    let drops = 0;
    manager.onDisconnected('h1', () => drops++);
    // Not connected yet: nothing is queued for a later connection.
    expect(manager.cast('h1', 'lspSend', { lspId: 'x', message: '{}' }, 'lsp')).toBe(false);
    await manager.connect('h1');
    expect(manager.cast('h1', 'lspSend', { lspId: 'x', message: '{"id":1}' }, 'lsp')).toBe(true);
    expect(clients[0].cast).toHaveBeenCalledWith('lspSend', { lspId: 'x', message: '{"id":1}' });
    clients[0].drop();
    expect(drops).toBe(1);
    expect(manager.cast('h1', 'lspSend', { lspId: 'x', message: '{}' }, 'lsp')).toBe(false);
    manager.close();
  });
});
