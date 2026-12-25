import { createServer } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '../../../src/main/ipc-util';
import type { HostSpawnRequest, TerminalSummary } from '../../../src/main/pty-host';
import type { BackendEvent, TerminalBackend } from '../../../src/main/terminal-backend';
import { HostRouter } from './host-router';
import { hostOfPath } from '../../../src/main/host-of-path';
import { ipcMain as electronIpcMain } from 'electron';

/** The mocked `ipcMain`: a registrar's shape (pro-ipc.ts), ungated here. */
const testIpc = electronIpcMain;

/**
 * terminal.ts over the host router:
 * a tab whose folder lies in a remote project goes to that host's
 * backend - never to this machine's, never ended because the host is away -
 * and comes back with a replay once the host answers. The router itself is
 * hosts/host-router.test.ts; the local paths are terminal.test.ts.
 */

const { onHandlers, invokeHandlers, openExternal } = vi.hoisted(() => ({
  onHandlers: new Map<string, (event: unknown, payload: unknown) => unknown>(),
  invokeHandlers: new Map<string, (event: unknown, payload: unknown) => unknown>(),
  openExternal: vi.fn<(url: string) => Promise<void>>(async () => undefined),
}));

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  app: { getVersion: () => '0.6.4', getPath: () => '/tmp/double0-terminal-remote-test' },
  shell: { openExternal },
  ipcMain: {
    on: (channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      onHandlers.set(channel, fn);
    },
    handle: (channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      invokeHandlers.set(channel, fn);
    },
  },
}));
vi.mock('@homebridge/node-pty-prebuilt-multiarch', () => ({ spawn: () => ({}) }));

const summary = (id: string): TerminalSummary => ({
  id,
  cols: 100,
  rows: 30,
  markerDriven: false,
  agentStatus: 'idle',
});

function scripted(live: string[] = []) {
  const listeners = new Set<(ev: BackendEvent) => void>();
  const spawned: HostSpawnRequest[] = [];
  const adopted: string[] = [];
  const inputs: Array<[string, string]> = [];
  let killedAll = 0;
  const backend: TerminalBackend = {
    ready: () => Promise.resolve(),
    onEvent: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    spawn: async (req) => {
      spawned.push(req);
      live.push(req.id);
      return true;
    },
    list: async () => live.map(summary),
    adopt: async (id) => {
      adopted.push(id);
      return { data: `screen of ${id}`, cols: 100, rows: 30 };
    },
    input: (id, data) => {
      inputs.push([id, data]);
    },
    resize: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    kill: vi.fn(),
    setTone: vi.fn(),
    noteLine: vi.fn(),
    size: async () => ({ cols: 100, rows: 30 }),
    foregroundBusy: async () => false,
    markerDriven: async () => [],
    agentStatus: async () => [],
    inputList: async () => [],
    killAll: async () => {
      killedAll += 1;
    },
    shutdown: async () => undefined,
  };
  return {
    backend,
    spawned,
    adopted,
    inputs,
    killedAll: () => killedAll,
    emit: (ev: BackendEvent) => {
      for (const l of listeners) l(ev);
    },
  };
}

const mainFrame = { url: `${APP_ORIGIN}/index.html` };
const sender = { id: 7, mainFrame, isDestroyed: () => false, send: vi.fn() };
const trusted = { senderFrame: mainFrame, sender };
const ROOTS = [{ hostId: 'build-box', path: '/home/emmaw/acme' }];
const REMOTE = 'conversation:5b0c3a1e-7f2d-4c8e-9a61-2d4f8e0b7c13';
const settle = (): Promise<void> => new Promise((r) => setImmediate(r));

async function setup({ seams: withSeams = true }: { seams?: boolean } = {}) {
  vi.resetModules();
  onHandlers.clear();
  invokeHandlers.clear();
  sender.send.mockClear();
  const local = scripted();
  const host = scripted();
  const router = new HostRouter(local.backend);
  router.attachHost('build-box', host.backend);
  // The host seams main/index.ts registers (remote-terminals.ts) - in this
  // fresh module graph, as the terminal module sees them.
  const seams = await import('../../../src/main/remote-terminals');
  const shell = await import('./remote-shell');
  const signIn = await import('./agent-sign-in');
  if (withSeams)
    seams.setRemoteSpawnPlanner({
      shellRequest: shell.remoteShellRequest,
      launchRequest: shell.remoteLaunchRequest,
    });
  if (withSeams)
    seams.setSignInFlow({
      parse: signIn.parseSignInPtyId,
      startCommand: (kind) => signIn.signInCommand(kind as never),
      startAction: (kind) => signIn.kindAction(kind as never),
      vetUrl: signIn.vetSignInUrl,
      agentCommand: signIn.agentCommand,
    });
  // terminal.ts and what Pro moved out of it: the dev
  // servers and their forwards, the host sign-in pages - one namespace here.
  const terminalCore = await import('../../../src/main/terminal');
  const servers = await import('../browser/servers');
  const signInPages = await import('./sign-in-pages');
  const terminal = { ...terminalCore, ...servers, ...signInPages };
  terminal.setTerminalHostResolver((cwd) => hostOfPath(cwd, ROOTS));
  // The app grants every feature (main/index.ts wires it the same way).
  terminal.registerTerminalIpc(router);
  servers.registerServers(testIpc);
  await settle();
  const create = (id: string, cwd: string, initialCommand?: string): void => {
    onHandlers.get('terminal:create')!(trusted, { id, cwd, cols: 120, rows: 40, initialCommand });
  };
  return { local, host, router, terminal, create };
}

const sent = (channel: string): unknown[] =>
  sender.send.mock.calls.filter((c) => c[0] === channel).map((c) => c[1]);

describe.skipIf(process.platform === 'win32')('a terminal on a remote host', () => {
  it('waits for an unreachable host - no local spawn, no exit - then spawns there', async () => {
    const { local, host, router, create } = await setup();
    create(REMOTE, '/home/emmaw/acme/.worktree/fix-login', 'claude');
    await settle();
    expect(local.spawned).toEqual([]);
    expect(host.spawned).toEqual([]);
    // Connecting: nothing alarming yet. The host's attempt fails:
    expect(sent('terminal:unreachable')).toEqual([]);
    router.markHostDown('build-box');
    expect(sent('terminal:unreachable')).toEqual([
      { id: REMOTE, hostId: 'build-box', since: expect.any(Number) },
    ]);
    expect(sent('terminal:exit')).toEqual([]);
    router.setHostOnline('build-box', true);
    await vi.waitFor(() => expect(host.spawned).toHaveLength(1));
    const req = host.spawned[0];
    // A plan the host materialises: nothing of this machine in it - the
    // start command is planned for the host's platform, no agent tools, and the
    // typing is the host's to decide (its launch script).
    expect(req).toMatchObject({
      id: REMOTE,
      file: '',
      hostShell: true,
      cwd: '/home/emmaw/acme/.worktree/fix-login',
      cols: 120,
      rows: 40,
      markerDriven: true,
      plan: {
        id: REMOTE,
        command: 'claude',
        adapter: 'claude',
        agentTools: false,
        cwd: '/home/emmaw/acme/.worktree/fix-login',
      },
    });
    expect(req).not.toHaveProperty('typeWhenReady');
    expect(req.env).not.toHaveProperty('PATH');
    expect(req.plan!.overlayEnv).not.toHaveProperty('PATH');
    expect(req).not.toHaveProperty('hostId');
    expect(sent('terminal:reachable')).toEqual([{ id: REMOTE }]);
    expect(local.spawned).toEqual([]);
  });

  it('keeps a live tab through a drop and replays it after the reconnect', async () => {
    const { host, router, terminal, create } = await setup();
    router.setHostOnline('build-box', true);
    create(REMOTE, '/home/emmaw/acme');
    await vi.waitFor(() => expect(host.spawned).toHaveLength(1));
    sender.send.mockClear();
    // The network goes: the shell runs on there, the tab only dims.
    router.setHostOnline('build-box', false);
    expect(sent('terminal:unreachable')).toEqual([
      { id: REMOTE, hostId: 'build-box', since: expect.any(Number) },
    ]);
    expect(sent('terminal:exit')).toEqual([]);
    expect(terminal.liveTerminalIds()).toContain(REMOTE);
    // Typed while away: dropped, never sent to some other machine.
    onHandlers.get('terminal:input')!(trusted, { id: REMOTE, data: 'ls\r' });
    expect(host.inputs).toEqual([]);
    // Back (the patient backend reconnected and still lists it).
    router.setHostOnline('build-box', true);
    host.emit({ type: 'reachable', ids: [REMOTE] });
    expect(sent('terminal:reachable')).toEqual([{ id: REMOTE }]);
    // The window rebuilds the xterm and creates again: that create replays.
    create(REMOTE, '/home/emmaw/acme');
    await vi.waitFor(() =>
      expect(sent('terminal:data')).toContainEqual({
        id: REMOTE,
        data: `screen of ${REMOTE}`,
        replaySize: { cols: 100, rows: 30 },
      }),
    );
    expect(host.adopted).toEqual([REMOTE]);
    onHandlers.get('terminal:input')!(trusted, { id: REMOTE, data: 'ls\r' });
    expect(host.inputs).toEqual([[REMOTE, 'ls\r']]);
  });

  /**
   * The Inputs list is asked for once per window; that ask is answered empty
   * while the host is away or still connecting (a relaunch), and a rebuilt
   * xterm forgot its list - so every adopt hands the whole list back, or the
   * list read empty after each reconnect and every relaunch.
   */
  it("hands the window the terminal's Inputs list with every adopt", async () => {
    const { host, router, create } = await setup();
    const entry = {
      seq: 1,
      kind: 'line' as const,
      program: 'shell',
      text: 'npm run dev',
      lines: 1,
      truncated: false,
      at: 1_700_000_000_000,
      exitCode: 0,
      gone: false,
      run: 0,
      ref: null,
    };
    host.backend.inputList = async (id) => (id === REMOTE ? [entry] : []);
    // A relaunch: the window asks before the host answers - empty.
    expect(await invokeHandlers.get('terminal:inputList')!(trusted, { id: REMOTE })).toEqual([]);
    router.setHostOnline('build-box', true);
    host.emit({ type: 'discovered', terminals: [summary(REMOTE)] } as unknown as BackendEvent);
    create(REMOTE, '/home/emmaw/acme');
    await vi.waitFor(() =>
      expect(sent('terminal:inputs')).toEqual([{ id: REMOTE, entries: [entry] }]),
    );
  });

  it('shares a terminal with another computer: kind passed on, its grid followed, a snapshot re-adopted', async () => {
    const { host, router, create } = await setup();
    router.setHostOnline('build-box', true);
    create(REMOTE, '/home/emmaw/acme');
    await vi.waitFor(() => expect(host.spawned).toHaveLength(1));
    sender.send.mockClear();
    // The renderer says whether the user asked for the refit; junk is no kind.
    onHandlers.get('terminal:resize')!(trusted, {
      id: REMOTE,
      cols: 90,
      rows: 20,
      kind: 'passive',
    });
    onHandlers.get('terminal:resize')!(trusted, { id: REMOTE, cols: 91, rows: 20, kind: 'grab' });
    expect(host.backend.resize).toHaveBeenCalledWith(REMOTE, 90, 20, 'passive');
    expect(host.backend.resize).toHaveBeenLastCalledWith(REMOTE, 91, 20);
    // The other laptop's claim set the grid: the window follows it.
    host.emit({ type: 'grid', id: REMOTE, cols: 120, rows: 40, own: false });
    expect(sent('terminal:grid')).toEqual([{ id: REMOTE, cols: 120, rows: 40, own: false }]);
    // This app fell 4 MiB behind on a paused tab: rebuild and re-adopt.
    host.emit({ type: 'snapshot-needed', id: REMOTE });
    expect(sent('terminal:reachable')).toEqual([{ id: REMOTE }]);
    create(REMOTE, '/home/emmaw/acme');
    await vi.waitFor(() => expect(host.adopted).toEqual([REMOTE]));
    expect(sent('terminal:exit')).toEqual([]);
  });

  it("never starts a local shell for a remote project's session, whatever folder it names", async () => {
    const { local, host, terminal, create } = await setup();
    const sid = '5b0c3a1e-7f2d-4c8e-9a61-2d4f8e0b7c13';
    const asked: string[] = [];
    terminal.setTerminalSessionHostResolver((id) => {
      asked.push(id);
      return Promise.resolve(id === sid ? 'build-box' : null);
    });
    // A folder outside every remote root - it would resolve to this machine.
    create(`conversation:${sid}`, '/tmp/outside', 'claude');
    await vi.waitFor(() =>
      expect(sent('terminal:exit')).toContainEqual({ id: `conversation:${sid}`, exitCode: -1 }),
    );
    expect(local.spawned).toEqual([]);
    expect(host.spawned).toEqual([]);
    // A local session's shell (and a "+" tab, which names no session) spawn as always.
    const other = '6c1d4b2f-8e3a-4d9f-8b72-3e5a9f1c8d24';
    create(`conversation:${other}`, '/tmp/outside');
    await vi.waitFor(() =>
      expect(local.spawned.map((r) => r.id)).toContain(`conversation:${other}`),
    );
    expect(asked).toEqual([sid, other]);
    expect(terminal.sessionIdOfPty('commands:' + sid + ':dev')).toBe(sid);
    expect(terminal.sessionIdOfPty(sid)).toBeNull();
    terminal.setTerminalSessionHostResolver(null);
  });

  it("ends every shell of a session that moved away - its own ids and its '+' tabs - whichever window owns them", async () => {
    const { host, router, terminal, create } = await setup();
    router.setHostOnline('build-box', true);
    const sid = '8e3f6d4b-0a5c-4f1b-8d94-5a7c1b3e0f46';
    const plus = '7d2e5c3a-9f4b-4e0a-9c83-4f6b0a2d9e35';
    create(`conversation:${sid}`, '/home/emmaw/acme');
    create(`commands:${sid}:dev`, '/home/emmaw/acme');
    create(plus, '/home/emmaw/acme');
    create(REMOTE, '/home/emmaw/acme');
    await vi.waitFor(() => expect(host.spawned).toHaveLength(4));
    const ended = terminal.endSessionTerminals(sid, [plus]);
    expect(ended.sort()).toEqual([`commands:${sid}:dev`, `conversation:${sid}`, plus].sort());
    expect(
      (host.backend.kill as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).sort(),
    ).toEqual(ended.sort());
    expect(terminal.liveTerminalIds()).toContain(REMOTE);
  });

  it('ends a tab only when the reconnected host no longer has its terminal', async () => {
    const { host, router, create } = await setup();
    router.setHostOnline('build-box', true);
    create(REMOTE, '/home/emmaw/acme');
    await vi.waitFor(() => expect(host.spawned).toHaveLength(1));
    router.setHostOnline('build-box', false);
    host.emit({ type: 'lost', ids: [REMOTE] });
    expect(sent('terminal:exit')).toEqual([{ id: REMOTE, exitCode: -1 }]);
  });

  // An app without extensions registers no host seams (remote-terminals.ts): a host's terminal
  // and a host sign-in end at once, and nothing is
  // started - on the host or, worse, on this computer at the host's path.
  it('ends a host terminal and a sign-in at once when the build has no hosts', async () => {
    const { local, host, router, create } = await setup({ seams: false });
    router.setHostOnline('build-box', true);
    create(REMOTE, '/home/emmaw/acme');
    create('host-signin:build-box:claude:n1', '~');
    await settle();
    expect(host.spawned).toEqual([]);
    expect(local.spawned).toEqual([]);
    expect(sent('terminal:exit')).toEqual(
      expect.arrayContaining([
        { id: REMOTE, exitCode: -1 },
        { id: 'host-signin:build-box:claude:n1', exitCode: -1 },
      ]),
    );
  });

  it('closes quietly while it waits for its host', async () => {
    const { host, router, create } = await setup();
    create(REMOTE, '/home/emmaw/acme');
    await settle();
    onHandlers.get('terminal:dispose')!(trusted, { id: REMOTE });
    router.setHostOnline('build-box', true);
    await settle();
    expect(host.spawned).toEqual([]);
    expect(sent('terminal:exit')).toEqual([]);
  });

  it('waits for a roots read in flight before deciding where a create runs', async () => {
    // A remote project added a moment ago: resolved before its root was read,
    // the tab would have opened a LAPTOP shell at the host's path.
    const { local, host, router, terminal } = await setup();
    router.setHostOnline('build-box', true);
    let roots: { hostId: string; path: string }[] = [];
    let finish!: () => void;
    const loading = new Promise<void>((r) => {
      finish = () => {
        roots = [{ hostId: 'build-box', path: '/srv/new-project' }];
        r();
      };
    });
    let pending: Promise<void> | null = loading;
    terminal.setTerminalHostResolver(
      (cwd) => hostOfPath(cwd, roots),
      () => pending,
    );
    onHandlers.get('terminal:create')!(trusted, { id: 'fresh', cwd: '/srv/new-project' });
    await settle();
    expect(local.spawned).toEqual([]);
    finish();
    pending = null;
    await vi.waitFor(() => expect(host.spawned.map((r) => r.id)).toEqual(['fresh']));
    expect(local.spawned).toEqual([]);
  });

  it('leaves local folders on this machine, and Stop all stops only those', async () => {
    const { local, host, router, terminal, create } = await setup();
    router.setHostOnline('build-box', true);
    create('local-tab', '/tmp');
    create(REMOTE, '/home/emmaw/acme');
    await vi.waitFor(() => expect(local.spawned.map((r) => r.id)).toEqual(['local-tab']));
    await vi.waitFor(() => expect(host.spawned.map((r) => r.id)).toEqual([REMOTE]));
    // `/home/emmaw/acme-old` is not under the remote root: local.
    expect(local.spawned[0].hostShell).toBeUndefined();
    await terminal.stopAllTerminals();
    expect(sent('terminal:exit')).toEqual([{ id: 'local-tab', exitCode: 0 }]);
    expect(terminal.liveTerminalIds()).toEqual([REMOTE]);
    expect(local.killedAll()).toBe(1);
    expect(host.killedAll()).toBe(0);
  });

  it("stops a host's terminals only when the kill reached it - an away host's tabs stay", async () => {
    const { local, host, router, terminal, create } = await setup();
    router.setHostOnline('build-box', true);
    create('local-tab', '/tmp');
    create(REMOTE, '/home/emmaw/acme');
    await vi.waitFor(() => expect(host.spawned.map((r) => r.id)).toEqual([REMOTE]));
    sender.send.mockClear();
    // Away: nothing reached, nothing ended - the shell still runs there.
    router.setHostOnline('build-box', false);
    expect(await terminal.stopAllTerminals('build-box')).toBe(false);
    expect(sent('terminal:exit')).toEqual([]);
    expect(terminal.liveTerminalIds()).toContain(REMOTE);
    expect(host.killedAll()).toBe(0);
    // Back: the kill reaches it, and only then does its tab hear the exit.
    router.setHostOnline('build-box', true);
    expect(await terminal.stopAllTerminals('build-box')).toBe(true);
    expect(host.killedAll()).toBe(1);
    expect(sent('terminal:exit')).toEqual([{ id: REMOTE, exitCode: 0 }]);
    expect(terminal.liveTerminalIds()).not.toContain(REMOTE);
    expect(local.killedAll()).toBe(0);
  });

  // A remote terminal's `localhost` is its host's. Its servers
  // are announced as printed and NOTHING listens here until the user opens
  // one (`forward:open`); then the forward is held by main - never by a
  // window - and announced as the local URL.
  function fakeForwarder(remembered: number | null = null) {
    const held: Array<[string, string, number]> = [];
    const wanted: Array<[string, string, number[]]> = [];
    const released: string[] = [];
    const ports = new Map<number, number>();
    const listeners = new Set<() => void>();
    const fixed: Array<[string, string, number]> = [];
    const busy = new Set<number>();
    return {
      held,
      wanted,
      released,
      ports,
      fixed,
      busy,
      fire: () => {
        for (const l of listeners) l();
      },
      forwarder: {
        holdFixed: async (ptyId: string, hostId: string, port: number) => {
          fixed.push([ptyId, hostId, port]);
          return busy.has(port) ? null : port;
        },
        hold: async (ptyId: string, hostId: string, port: number) => {
          held.push([ptyId, hostId, port]);
          if (!ports.has(port)) ports.set(port, 40000 + port);
          return ports.get(port)!;
        },
        setWanted: async (ptyId: string, hostId: string, list: number[]) => {
          // Like the real one: holds what it is given, releases the rest.
          wanted.push([ptyId, hostId, list]);
          for (const p of [...ports.keys()]) if (!list.includes(p)) ports.delete(p);
          for (const p of list) if (!ports.has(p)) ports.set(p, 40000 + p);
        },
        release: (ptyId: string) => {
          released.push(ptyId);
          ports.clear();
        },
        localPort: (_hostId: string, port: number) => ports.get(port) ?? null,
        remembered: () => remembered,
        onChange: (l: () => void) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
      },
    };
  }

  const DONE = '\x1b]6791;done;0\x07';
  const pending = (port: number, remembered: number | null = null) => ({
    url: `http://localhost:${port}`,
    hostId: 'build-box',
    port,
    remote: `localhost:${port}`,
    open: false,
    remembered,
  });

  async function remoteWithServer(fwd = fakeForwarder()) {
    const env = await setup();
    env.terminal.setServerForwarder(fwd.forwarder);
    env.router.setHostOnline('build-box', true);
    env.create(REMOTE, '/home/emmaw/acme');
    await vi.waitFor(() => expect(env.host.spawned).toHaveLength(1));
    sender.send.mockClear();
    env.host.emit({ type: 'data', id: REMOTE, data: '  ➜  Local:   http://localhost:5173/\r\n' });
    return { ...env, fwd };
  }

  it('announces a remote server as printed and binds nothing until the user opens it', async () => {
    const { terminal, fwd } = await remoteWithServer();
    await vi.waitFor(() =>
      expect(sent('terminal:servers')).toContainEqual({
        id: REMOTE,
        urls: ['http://localhost:5173'],
        forwarded: [pending(5173)],
      }),
    );
    // Printed text alone never opens a local listener.
    expect(fwd.held).toEqual([]);
    expect(fwd.ports.size).toBe(0);
    const list = await invokeHandlers.get('terminal:serverList')!(trusted, { ids: [REMOTE] });
    expect(list).toEqual([expect.objectContaining({ urls: ['http://localhost:5173'] })]);
    terminal.setServerForwarder(null);
  });

  it('forwards on forward:open and announces the local URL from then on', async () => {
    const { terminal, fwd, host } = await remoteWithServer();
    expect(await terminal.openServerForward(sender.id, REMOTE, 5173)).toEqual({
      url: 'http://127.0.0.1:45173',
    });
    expect(fwd.held).toEqual([[REMOTE, 'build-box', 5173]]);
    expect(sent('terminal:servers').at(-1)).toEqual({
      id: REMOTE,
      urls: ['http://127.0.0.1:45173'],
      forwarded: [
        {
          url: 'http://127.0.0.1:45173',
          hostId: 'build-box',
          port: 5173,
          remote: 'localhost:5173',
          open: true,
          remembered: null,
        },
      ],
    });
    // The program ended (the shell's done mark): released, and the next start
    // is announced as printed again - a new open is a new user action.
    host.emit({ type: 'data', id: REMOTE, data: DONE });
    await vi.waitFor(() => expect(fwd.wanted.at(-1)).toEqual([REMOTE, 'build-box', []]));
    terminal.setServerForwarder(null);
  });

  it('refuses forward:open for a terminal of another window, a local one, or a port not announced', async () => {
    const { terminal, fwd, local, create } = await remoteWithServer();
    expect(await terminal.openServerForward(99, REMOTE, 5173)).toMatchObject({ code: 'ENOENT' });
    expect(await terminal.openServerForward(sender.id, 'nope', 5173)).toMatchObject({
      code: 'ENOENT',
    });
    expect(await terminal.openServerForward(sender.id, REMOTE, 6379)).toMatchObject({
      code: 'ENOENT',
    });
    create('local-tab', '/tmp');
    await vi.waitFor(() => expect(local.spawned).toHaveLength(1));
    local.emit({ type: 'data', id: 'local-tab', data: 'http://localhost:3000/\r\n' });
    expect(await terminal.openServerForward(sender.id, 'local-tab', 3000)).toMatchObject({
      code: 'EINVAL',
    });
    expect(fwd.held).toEqual([]);
    terminal.setServerForwarder(null);
  });

  it("tells a relayed d0 browser open which ports the session's terminals on that host announce", async () => {
    const { terminal, fwd, local, host, create } = await remoteWithServer();
    const SID = '5b0c3a1e-7f2d-4c8e-9a61-2d4f8e0b7c13';
    // The session's own conversation shell announced 5173 on build-box.
    expect(terminal.sessionAnnouncesPort('build-box', SID, [], 5173)).toBe(true);
    expect(terminal.sessionAnnouncesPort('build-box', SID, [], 4444)).toBe(false);
    // Another host, or another session: not announced there.
    expect(terminal.sessionAnnouncesPort('gpu-box', SID, [], 5173)).toBe(false);
    expect(
      terminal.sessionAnnouncesPort('build-box', '00000000-0000-4000-8000-00000000abcd', [], 5173),
    ).toBe(false);
    // A local "+" tab named by the window printing the same port: not the host's.
    create('local-tab', '/tmp');
    await vi.waitFor(() => expect(local.spawned).toHaveLength(1));
    local.emit({ type: 'data', id: 'local-tab', data: 'http://localhost:4444/\r\n' });
    expect(terminal.sessionAnnouncesPort('build-box', SID, ['local-tab'], 4444)).toBe(false);
    // A "+" tab of the session on build-box (a bare id main cannot tie to
    // the session): counted when the window names it.
    const PLUS = '9a7c1f20-3b4d-4e5f-8a6b-7c8d9e0f1a2b';
    create(PLUS, '/home/emmaw/acme');
    await vi.waitFor(() => expect(host.spawned).toHaveLength(2));
    host.emit({ type: 'data', id: PLUS, data: 'http://localhost:8080/\r\n' });
    expect(terminal.sessionAnnouncesPort('build-box', SID, [], 8080)).toBe(false);
    expect(terminal.sessionAnnouncesPort('build-box', SID, [PLUS], 8080)).toBe(true);
    // Asking binds nothing.
    expect(fwd.held).toEqual([]);
    terminal.setServerForwarder(null);
  });

  it('lets an opened forward go with the server, the tab and the exit', async () => {
    const env = await remoteWithServer();
    const { terminal, fwd } = env;
    await terminal.openServerForward(sender.id, REMOTE, 5173);
    env.host.emit({ type: 'data', id: REMOTE, data: DONE });
    await vi.waitFor(() => expect(fwd.wanted.at(-1)).toEqual([REMOTE, 'build-box', []]));
    // Printed again: announced as printed, NOT forwarded again by itself.
    env.host.emit({ type: 'data', id: REMOTE, data: 'http://localhost:5173/\r\n' });
    await vi.waitFor(() =>
      expect(sent('terminal:servers').at(-1)).toMatchObject({ urls: ['http://localhost:5173'] }),
    );
    expect(fwd.held).toHaveLength(1);
    terminal.setServerForwarder(null);
  });

  // Found live: the router drops a killed terminal's route, so its exit
  // never comes back - the tab close itself must let the forward go.
  it('releases the forwards of a remote tab the moment it is closed', async () => {
    const { terminal, fwd } = await remoteWithServer();
    await terminal.openServerForward(sender.id, REMOTE, 5173);
    onHandlers.get('terminal:dispose')!(trusted, { id: REMOTE });
    expect(fwd.released).toEqual([REMOTE]);
    terminal.setServerForwarder(null);
  });

  // Settings › Hosts › Forwards › Stop: the terminal forgets
  // the port was opened, so its next server change never re-binds it.
  it('never re-binds a forward the user stopped - the next open is the user again', async () => {
    const env = await remoteWithServer();
    const { terminal, fwd } = env;
    await terminal.openServerForward(sender.id, REMOTE, 5173);
    terminal.forgetOpenedPort('build-box', 5173);
    fwd.ports.delete(5173); // what PortForwards.stop did
    expect(sent('terminal:servers').at(-1)).toMatchObject({
      forwarded: [expect.objectContaining({ port: 5173, open: false })],
    });
    // The server prints again (a restart): announced, not forwarded.
    env.host.emit({ type: 'data', id: REMOTE, data: '  ➜  Local:   http://localhost:5173/\r\n' });
    await vi.waitFor(() => expect(fwd.wanted.at(-1)).toEqual([REMOTE, 'build-box', []]));
    expect(fwd.held).toHaveLength(1);
    expect(fwd.ports.size).toBe(0);
    // Another host's same port is not touched.
    terminal.forgetOpenedPort('other-box', 5173);
    terminal.setServerForwarder(null);
  });

  it('forgets the servers of a removed host: its chips drop, even after the forwards close', async () => {
    const { terminal, fwd } = await remoteWithServer();
    await terminal.openServerForward(sender.id, REMOTE, 5173);
    terminal.forgetHostServers('build-box');
    expect(fwd.released).toEqual([REMOTE]);
    expect(sent('terminal:servers').at(-1)).toEqual({ id: REMOTE, urls: [], forwarded: [] });
    fwd.fire();
    expect(sent('terminal:servers').at(-1)).toEqual({ id: REMOTE, urls: [], forwarded: [] });
    terminal.setServerForwarder(null);
  });

  // A restored tab after a relaunch: the daemon kept the terminal, its server
  // line is in the replay. It is announced as printed (no listener), with the
  // local port it had last time so a browser tab restored onto it can re-open.
  it('reads the server of a restored terminal off the replay - announced, remembered, not forwarded', async () => {
    const fwd = fakeForwarder(51234);
    const { host, router, terminal, create } = await setup();
    terminal.setServerForwarder(fwd.forwarder);
    router.setHostOnline('build-box', true);
    create(REMOTE, '/home/emmaw/acme');
    await vi.waitFor(() => expect(host.spawned).toHaveLength(1));
    host.backend.adopt = async () => ({
      data: 'VITE ready\r\n  ➜  Local:   http://localhost:5173/\r\n',
      cols: 100,
      rows: 30,
    });
    sender.send.mockClear();
    // The window rebuilds its xterm (a reload / relaunch): the create adopts.
    host.emit({ type: 'reachable', ids: [REMOTE] });
    create(REMOTE, '/home/emmaw/acme');
    await vi.waitFor(() =>
      expect(sent('terminal:servers')).toContainEqual({
        id: REMOTE,
        urls: ['http://localhost:5173'],
        forwarded: [pending(5173, 51234)],
      }),
    );
    expect(fwd.held).toEqual([]);
    terminal.setServerForwarder(null);
  });

  it('keeps the servers of a local terminal exactly as before', async () => {
    const { local, terminal, create } = await setup();
    // Its own id: another test's tab may still be asking for a port that
    // something on this machine really listens on.
    const id = 'local-servers-tab';
    const serversOf = (tab: string): unknown[] =>
      sent('terminal:servers').filter((m) => (m as { id: string }).id === tab);
    const fwd = fakeForwarder();
    terminal.setServerForwarder(fwd.forwarder);
    create(id, '/tmp');
    await vi.waitFor(() => expect(local.spawned).toHaveLength(1));
    sender.send.mockClear();
    // A local URL is announced once its port answers (browser/server-check.ts).
    const server = createServer((c) => c.destroy());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      local.emit({ type: 'data', id: id, data: `http://localhost:${port}/\r\n` });
      // It runs the machine's own lsof and ps, which take seconds under load.
      await vi.waitFor(
        () => expect(serversOf(id)).toEqual([{ id: id, urls: [`http://localhost:${port}`] }]),
        { timeout: 15_000 },
      );
      expect(fwd.held).toEqual([]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      terminal.setServerForwarder(null);
    }
  });

  it('never announces a local URL nobody listens on', async () => {
    // An agent's reply quoting a dummy loopback host raised "Dev server
    // ready" over a Claude tab (2026-11-13): text is not a server.
    const { local, create } = await setup();
    create('local-tab', '/tmp');
    await vi.waitFor(() => expect(local.spawned).toHaveLength(1));
    sender.send.mockClear();
    local.emit({
      type: 'data',
      id: 'local-tab',
      data: 'launch with VITE_API_URL=http://127.0.0.1:9 so the probe fails\r\n',
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(sent('terminal:servers')).toEqual([]);
  });

  describe('an agent sign-in on a host', () => {
    const CODEX = 'host-signin:build-box:codex:0a1b2c3d';
    const CLAUDE = 'host-signin:build-box:claude:0a1b2c3d';
    const codexPage = `https://auth.openai.com/oauth/authorize?redirect_uri=${encodeURIComponent(
      'http://localhost:1455/auth/callback',
    )}&state=abc`;

    async function signInEnv(known = true) {
      const env = await setup();
      const fwd = fakeForwarder();
      env.terminal.setServerForwarder(fwd.forwarder);
      env.terminal.setTerminalSignInHosts((id) => known && id === 'build-box');
      env.router.setHostOnline('build-box', true);
      openExternal.mockClear();
      return { ...env, fwd };
    }

    it("spawns on the host its id names, a plain shell typing the table's command", async () => {
      const { host, local, terminal, create } = await signInEnv();
      // The renderer's folder and command are ignored: the id decides both.
      create(CLAUDE, '/Users/emmaw', 'rm -rf ~');
      await vi.waitFor(() => expect(host.spawned).toHaveLength(1));
      expect(local.spawned).toEqual([]);
      const req = host.spawned[0];
      expect(req).toMatchObject({ cwd: '~', hostShell: true });
      expect(req.typeWhenReady).toEqual({
        line: 'PATH="$PATH:$HOME/.local/bin:$HOME/.opencode/bin" claude auth login',
        promptMarks: false,
      });
      // No launch plan: the login never runs under double0's hooks or shims.
      expect(req.plan).toBeUndefined();
      terminal.setServerForwarder(null);
    });

    it("types a dialog button's table command and opens that agent's pages only after its login", async () => {
      const { terminal, host, create } = await signInEnv();
      const SHELL = 'host-signin:build-box:shell:0a1b2c3d';
      create(SHELL, '~');
      await vi.waitFor(() => expect(host.spawned).toHaveLength(1));
      expect(host.spawned[0].typeWhenReady).toBeUndefined();
      // A plain terminal opens no page before a login ran in it.
      expect(await terminal.openSignInPage(sender.id, SHELL, codexPage)).toMatchObject({
        code: 'EINVAL',
      });
      expect(terminal.runSignInAction(sender.id, SHELL, 'codex', 'install')).toEqual({ ok: true });
      expect(host.inputs.at(-1)).toEqual([
        SHELL,
        'curl -fsSL https://chatgpt.com/codex/install.sh | sh\r',
      ]);
      // An install opens nothing either.
      expect(await terminal.openSignInPage(sender.id, SHELL, codexPage)).toMatchObject({
        code: 'EINVAL',
      });
      terminal.runSignInAction(sender.id, SHELL, 'codex', 'login');
      expect(host.inputs.at(-1)?.[1]).toMatch(/ codex login\r$/);
      expect(await terminal.openSignInPage(sender.id, SHELL, codexPage)).toMatchObject({
        ok: true,
      });
      // Another window, or a terminal that is not a host agent terminal: nothing typed.
      const typed = host.inputs.length;
      expect(terminal.runSignInAction(99, SHELL, 'codex', 'login')).toMatchObject({
        code: 'ENOENT',
      });
      expect(terminal.runSignInAction(sender.id, REMOTE, 'codex', 'login')).toMatchObject({
        code: 'ENOENT',
      });
      expect(host.inputs).toHaveLength(typed);
      terminal.setServerForwarder(null);
    });

    it('ends a sign-in for a host that is not in the store, spawning nothing', async () => {
      const { host, local, terminal, create } = await signInEnv(false);
      create(CODEX, '~');
      await settle();
      expect(sent('terminal:exit')).toEqual([{ id: CODEX, exitCode: -1 }]);
      expect(host.spawned).toEqual([]);
      expect(local.spawned).toEqual([]);
      terminal.setServerForwarder(null);
    });

    it("forwards Codex's callback port on this computer's same port, then opens the page", async () => {
      const { terminal, fwd, create, host } = await signInEnv();
      create(CODEX, '~');
      await vi.waitFor(() => expect(host.spawned).toHaveLength(1));
      expect(await terminal.openSignInPage(sender.id, CODEX, codexPage)).toEqual({
        ok: true,
        forwarded: 1455,
      });
      expect(fwd.fixed).toEqual([[CODEX, 'build-box', 1455]]);
      expect(openExternal).toHaveBeenCalledWith(codexPage);
      // Closing the sign-in lets the forward go.
      onHandlers.get('terminal:dispose')!(trusted, { id: CODEX });
      expect(fwd.released).toContain(CODEX);
      terminal.setServerForwarder(null);
    });

    it('opens nothing when the port is busy here, the origin is foreign or the window is not the owner', async () => {
      const { terminal, fwd, create, host } = await signInEnv();
      create(CODEX, '~');
      await vi.waitFor(() => expect(host.spawned).toHaveLength(1));
      fwd.busy.add(1455);
      expect(await terminal.openSignInPage(sender.id, CODEX, codexPage)).toMatchObject({
        code: 'EADDRINUSE',
      });
      // Printed by anything on the host: not one of Codex's origins.
      expect(
        await terminal.openSignInPage(sender.id, CODEX, 'https://auth.openai.com.evil.example/x'),
      ).toMatchObject({ code: 'EINVAL' });
      expect(await terminal.openSignInPage(99, CODEX, codexPage)).toMatchObject({
        code: 'ENOENT',
      });
      // Not a sign-in terminal at all.
      expect(await terminal.openSignInPage(sender.id, REMOTE, codexPage)).toMatchObject({
        code: 'ENOENT',
      });
      expect(openExternal).not.toHaveBeenCalled();
      terminal.setServerForwarder(null);
    });
  });
});
