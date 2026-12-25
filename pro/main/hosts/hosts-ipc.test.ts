import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '../../../src/main/ipc-util';
import type { HostConfig, HostStatus } from './host-config';
import type { SessionManifest } from './session-manifests';
import type { AgentAuthRow } from './agent-sign-in';
import { ipcMain as electronIpcMain } from 'electron';

/** The mocked `ipcMain`: a registrar's shape (pro-ipc.ts), ungated here. */
const testIpc = electronIpcMain;

/**
 * The `hosts:*` handlers through the real ipcMain registration (the
 * commands.test.ts pattern) over a recording manager: what reaches it, and
 * everything that must not - an untrusted sender, a bad payload, an
 * option-shaped id or target that would otherwise end up in an ssh argv.
 */
const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

const {
  registerHostsIpc,
  pushHostStatuses,
  pushLoginNeeded,
  pushForwardsChanged,
  forwardRows,
  forwardHolder,
} = await import('./hosts-ipc');

const mainFrame = { url: `${APP_ORIGIN}/index.html` };
const trusted = { senderFrame: mainFrame, sender: { mainFrame } };
const untrusted = { senderFrame: { url: 'https://evil.example' }, sender: { mainFrame: {} } };

const host = (over: Partial<HostConfig> = {}): HostConfig => ({
  id: '3f2b6c1e-8d4a-4f6e-9b1a-2c3d4e5f6a7b',
  label: 'Build box',
  target: 'emmaw@build-box',
  port: null,
  forwardAgent: false,
  useInstalledNode: false,
  addedAt: 1,
  ...over,
});

const status: HostStatus = {
  id: host().id,
  state: 'connected',
  message: null,
  details: null,
  facts: null,
  since: null,
};

const manager = {
  sync: vi.fn<(configs: HostConfig[]) => void>(),
  statuses: vi.fn(() => [status]),
  connect: vi.fn(async () => status),
  disconnect: vi.fn<(hostId: string) => Promise<void>>(async () => undefined),
  remove: vi.fn(async () => undefined),
  readDir: vi.fn(async () => ({ path: '/home/emmaw', entries: [{ name: 'acme', isDir: true }] })),
  loginCommand: vi.fn(() => 'ssh -- build-box'),
  loginClosed: vi.fn(),
  claimLogin: vi.fn(() => true),
  removeRuntime: vi.fn<(hostId: string) => Promise<void>>(async () => undefined),
  removeEverything: vi.fn<(hostId: string) => Promise<void>>(async () => undefined),
  remoteSessions: vi.fn<(hostId: string) => Promise<SessionManifest[]>>(async () => []),
  forgetSession: vi.fn<(hostId: string, sid: string) => Promise<boolean>>(async () => true),
};
const afterSync = vi.fn();
const openForward = vi.fn(async (_wc: number, _pty: string, port: number) => ({
  url: `http://127.0.0.1:4${port}`,
}));

const call = (channel: string, event: unknown, ...args: unknown[]): unknown =>
  handlers.get(channel)!(event, ...args);

let dispose: () => void;

beforeEach(() => {
  for (const fn of Object.values(manager)) fn.mockClear();
  afterSync.mockClear();
  openForward.mockClear();
  dispose = registerHostsIpc({ manager, afterSync, openForward }, testIpc);
});

afterEach(() => dispose());

describe('hosts:sync', () => {
  it('passes valid hosts on and connects the project hosts after', async () => {
    expect(await call('hosts:sync', trusted, [host()])).toBe(true);
    expect(manager.sync).toHaveBeenCalledWith([host()]);
    expect(afterSync).toHaveBeenCalledTimes(1);
  });

  it('drops a host whose target reads as an ssh option, or a bad port, keeping the rest', async () => {
    await call('hosts:sync', trusted, [
      host({ id: 'a', target: '-oProxyCommand=touch /tmp/pwned' }),
      host({ id: 'b', port: 70000 }),
      host({ id: 'c', target: 'build box' }),
      host({ id: '-x' }),
      host({ id: 'ok' }),
      host({ id: 'ok', label: 'duplicate id' }),
    ]);
    expect(manager.sync.mock.calls[0][0].map((h) => h.id)).toEqual(['ok']);
  });

  it('refuses an untrusted sender and a payload that is not a list', async () => {
    expect(await call('hosts:sync', untrusted, [host()])).toBe(false);
    expect(await call('hosts:sync', trusted, { hosts: [host()] })).toBe(false);
    expect(await call('hosts:sync', trusted, new Array(65).fill(host()))).toBe(false);
    expect(manager.sync).not.toHaveBeenCalled();
  });
});

describe('the per-host calls', () => {
  it('connect, remove, loginCommand and loginClosed reach the manager with a real id', async () => {
    const id = host().id;
    expect(await call('hosts:connect', trusted, id)).toEqual(status);
    expect(await call('hosts:remove', trusted, id)).toBe(true);
    expect(await call('hosts:disconnect', trusted, id)).toBe(true);
    expect(manager.disconnect).toHaveBeenCalledWith(id);
    expect(await call('hosts:loginCommand', trusted, id)).toBe('ssh -- build-box');
    expect(await call('hosts:loginClosed', trusted, id)).toBe(true);
    expect(manager.connect).toHaveBeenCalledWith(id);
    expect(manager.remove).toHaveBeenCalledWith(id);
  });

  it("passes the login tab's afterLogin only as a literal true", async () => {
    const id = host().id;
    await call('hosts:connect', trusted, id, { afterLogin: true });
    expect(manager.connect).toHaveBeenLastCalledWith(id, { afterLogin: true });
    for (const odd of [{ afterLogin: 'yes' }, { afterLogin: 1 }, 'afterLogin', null]) {
      manager.connect.mockClear();
      await call('hosts:connect', trusted, id, odd);
      expect(manager.connect).toHaveBeenCalledWith(id);
    }
  });

  it("grants a window the login tab only through the manager's one-per-host claim", async () => {
    expect(await call('hosts:requestLogin', trusted, host().id)).toBe(true);
    manager.claimLogin.mockReturnValueOnce(false);
    expect(await call('hosts:requestLogin', trusted, host().id)).toBe(false);
    expect(await call('hosts:requestLogin', untrusted, host().id)).toBe(false);
    expect(await call('hosts:requestLogin', trusted, '-oProxyCommand=x')).toBe(false);
    expect(manager.claimLogin).toHaveBeenCalledTimes(2);
  });

  it('refuses an option-shaped or non-string id', async () => {
    for (const bad of ['-oProxyCommand=x', '', '../x', 42, null, { id: 'x' }]) {
      expect(await call('hosts:connect', trusted, bad)).toBeNull();
      expect(await call('hosts:remove', trusted, bad)).toBe(false);
      expect(await call('hosts:loginCommand', trusted, bad)).toBeNull();
    }
    expect(manager.connect).not.toHaveBeenCalled();
    expect(manager.remove).not.toHaveBeenCalled();
  });

  it('answers nothing to an untrusted sender', async () => {
    expect(await call('hosts:statuses', untrusted)).toEqual([]);
    expect(await call('hosts:connect', untrusted, host().id)).toBeNull();
    expect(await call('hosts:remove', untrusted, host().id)).toBe(false);
    expect(await call('hosts:loginCommand', untrusted, host().id)).toBeNull();
    expect(await call('hosts:readDir', untrusted, { hostId: host().id, path: '~' })).toEqual({
      error: 'untrusted sender',
    });
    expect(manager.statuses).not.toHaveBeenCalled();
  });

  it('reports a connect that throws as null rather than rejecting', async () => {
    manager.connect.mockRejectedValueOnce(new Error('unknown host'));
    expect(await call('hosts:connect', trusted, 'not-a-known-host')).toBeNull();
  });
});

describe('hosts:readDir', () => {
  it('lists a host folder for the picker', async () => {
    expect(await call('hosts:readDir', trusted, { hostId: host().id, path: '~' })).toEqual({
      path: '/home/emmaw',
      entries: [{ name: 'acme', isDir: true }],
    });
    expect(manager.readDir).toHaveBeenCalledWith(host().id, '~');
  });

  it('refuses a relative path, a NUL byte and a bad host id', async () => {
    for (const path of ['acme', '', 'a\0b', 42, '~user']) {
      expect(await call('hosts:readDir', trusted, { hostId: host().id, path })).toEqual({
        error: 'bad path',
      });
    }
    expect(await call('hosts:readDir', trusted, { hostId: '-x', path: '~' })).toEqual({
      error: 'bad host',
    });
    expect(await call('hosts:readDir', trusted, null)).toEqual({ error: 'bad host' });
    expect(manager.readDir).not.toHaveBeenCalled();
  });

  it('answers an unreachable host with EHOSTDOWN, never a local fallback', async () => {
    manager.readDir.mockRejectedValueOnce(new Error('Host is unreachable'));
    expect(await call('hosts:readDir', trusted, { hostId: host().id, path: '~' })).toEqual({
      error: 'Host is unreachable',
      code: 'EHOSTDOWN',
    });
  });
});

describe('pushes', () => {
  it('sends statuses to every live window and the login ask to one', () => {
    const live = { isDestroyed: () => false, send: vi.fn() };
    const gone = { isDestroyed: () => true, send: vi.fn() };
    pushHostStatuses([live, gone] as never, [status]);
    expect(live.send).toHaveBeenCalledWith('hosts:changed', [status]);
    expect(gone.send).not.toHaveBeenCalled();
    pushLoginNeeded(live as never, 'h1');
    expect(live.send).toHaveBeenCalledWith('hosts:login', { hostId: 'h1' });
    pushLoginNeeded(null, 'h1');
  });
});

describe('hosts:removeRuntime', () => {
  it('removes the runtime of a host for a trusted window, with the refusal codes passed on', async () => {
    expect(await call('hosts:removeRuntime', untrusted, 'h1')).toMatchObject({ code: 'EACCES' });
    expect(await call('hosts:removeRuntime', trusted, '--all')).toMatchObject({ code: 'EINVAL' });
    expect(manager.removeRuntime).not.toHaveBeenCalled();
    expect(await call('hosts:removeRuntime', trusted, 'h1')).toEqual({ ok: true });
    expect(manager.removeRuntime).toHaveBeenCalledWith('h1');
    // Sessions still run there: the manager says so, the dialog words it.
    manager.removeRuntime.mockRejectedValueOnce(
      Object.assign(new Error('Sessions still run there - stop them first'), { code: 'EBUSY' }),
    );
    expect(await call('hosts:removeRuntime', trusted, 'h1')).toEqual({
      error: 'Sessions still run there - stop them first',
      code: 'EBUSY',
    });
  });
});

describe('hosts:removeEverything', () => {
  it('deletes what double0 put on a host for a trusted window only, never the runtime path', async () => {
    expect(await call('hosts:removeEverything', untrusted, 'h1')).toMatchObject({
      code: 'EACCES',
    });
    expect(await call('hosts:removeEverything', trusted, { id: 'h1' })).toMatchObject({
      code: 'EINVAL',
    });
    expect(manager.removeEverything).not.toHaveBeenCalled();
    expect(await call('hosts:removeEverything', trusted, 'h1')).toEqual({ ok: true });
    expect(manager.removeEverything).toHaveBeenCalledWith('h1');
    // The two channels never cross: Remove runtime keeps the records.
    expect(manager.removeRuntime).not.toHaveBeenCalled();
    manager.removeEverything.mockRejectedValueOnce(
      Object.assign(new Error('Another computer is connected to Build box'), { code: 'EBUSY' }),
    );
    expect(await call('hosts:removeEverything', trusted, 'h1')).toEqual({
      error: 'Another computer is connected to Build box',
      code: 'EBUSY',
    });
  });
});

describe("a remote session's manifest (another laptop opens the sessions a host runs)", () => {
  const session = {
    id: '5b0c3a1e-7f2d-4c8e-9a61-2d4f8e0b7c13',
    label: 'Fix the login bug',
    agent: 'Claude Code',
    startCommand: 'claude',
    runOnNewTerminal: true,
    worktreePath: '/home/emmaw/acme/.worktree/fix-login',
    rootPath: null,
    projectPath: '/home/emmaw/acme',
  };

  it('forgets a manifest by a real id only', async () => {
    const sid = '5b0c3a1e-7f2d-4c8e-9a61-2d4f8e0b7c13';
    expect(await call('hosts:forgetSession', trusted, { hostId: 'h1', sessionId: sid })).toBe(true);
    expect(manager.forgetSession).toHaveBeenCalledWith('h1', sid);
    expect(await call('hosts:forgetSession', trusted, { hostId: 'h1', sessionId: '../x' })).toBe(
      false,
    );
    expect(await call('hosts:forgetSession', untrusted, { hostId: 'h1', sessionId: sid })).toBe(
      false,
    );
    expect(manager.forgetSession).toHaveBeenCalledTimes(1);
  });

  it('lists the live sessions, and says why it could not', async () => {
    manager.remoteSessions.mockResolvedValueOnce([{ ...session, v: 1, publishedAt: 1 }]);
    expect(await call('hosts:sessions', trusted, 'h1')).toEqual({
      sessions: [{ ...session, v: 1, publishedAt: 1 }],
    });
    manager.remoteSessions.mockRejectedValueOnce(
      Object.assign(new Error('Host is unreachable'), { code: 'EHOSTDOWN' }),
    );
    expect(await call('hosts:sessions', trusted, 'h1')).toEqual({
      error: 'Host is unreachable',
      code: 'EHOSTDOWN',
    });
    expect(await call('hosts:sessions', untrusted, 'h1')).toMatchObject({ code: 'EACCES' });
    expect(await call('hosts:sessions', trusted, '--x')).toMatchObject({ code: 'EINVAL' });
  });
});

describe('teardown', () => {
  it('removes every handler it registered', () => {
    dispose();
    expect([...handlers.keys()].filter((c) => c.startsWith('hosts:'))).toEqual([]);
    dispose = registerHostsIpc({ manager }, testIpc);
  });
});

describe('forward:open (a remote server is forwarded only when the user opens it)', () => {
  const asWindow = { ...trusted, sender: { ...trusted.sender, id: 7 } };

  it('forwards for the asking window and answers the local URL', async () => {
    expect(await call('forward:open', asWindow, { ptyId: 'conversation:s1', port: 5173 })).toEqual({
      url: 'http://127.0.0.1:45173',
    });
    expect(openForward).toHaveBeenCalledWith(7, 'conversation:s1', 5173);
  });

  it('refuses an untrusted sender, a bad port and a bad terminal id', async () => {
    expect(
      await call('forward:open', { ...untrusted, sender: { id: 7 } }, { ptyId: 'p', port: 5173 }),
    ).toMatchObject({ code: 'EACCES' });
    for (const port of [0, 65536, 1.5, '5173', null]) {
      expect(await call('forward:open', asWindow, { ptyId: 'p', port })).toMatchObject({
        code: 'EINVAL',
      });
    }
    for (const ptyId of ['', 5, 'x'.repeat(201), undefined]) {
      expect(await call('forward:open', asWindow, { ptyId, port: 5173 })).toMatchObject({
        code: 'EINVAL',
      });
    }
    expect(await call('forward:open', asWindow, null)).toMatchObject({ code: 'EINVAL' });
    expect(openForward).not.toHaveBeenCalled();
  });

  it('passes the refusal of the terminal check through', async () => {
    openForward.mockResolvedValueOnce({
      error: 'that server is not running',
      code: 'ENOENT',
    } as never);
    expect(await call('forward:open', asWindow, { ptyId: 'p', port: 6379 })).toEqual({
      error: 'that server is not running',
      code: 'ENOENT',
    });
  });

  it('is torn down with the rest of the hosts IPC', () => {
    dispose();
    expect(handlers.has('forward:open')).toBe(false);
    dispose = registerHostsIpc({ manager, afterSync, openForward }, testIpc);
  });
});

describe('Settings › Hosts › Forwards', () => {
  const forwards = {
    list: vi.fn((hostId: string) =>
      forwardRows(
        [
          {
            hostId: 'build-box',
            port: 5173,
            localPort: 52144,
            streams: 2,
            holders: ['pty:conversation:s1', 'agent:conversation:s1', 'mystery:x'],
          },
          {
            hostId: 'build-box',
            port: 3000,
            localPort: 3000,
            streams: 0,
            holders: ['manual:build-box:3000'],
          },
          {
            hostId: 'other-box',
            port: 8080,
            localPort: 8080,
            streams: 0,
            holders: ['agent:chat:c1'],
          },
        ],
        hostId,
      ),
    ),
    stop: vi.fn<(hostId: string, port: number) => boolean>(() => true),
    open: vi.fn<(hostId: string, port: number) => Promise<{ url: string }>>(async (_h, port) => ({
      url: `http://127.0.0.1:4${port}`,
    })),
  };
  beforeEach(() => {
    for (const fn of Object.values(forwards)) fn.mockClear();
    dispose();
    dispose = registerHostsIpc({ manager, afterSync, openForward, forwards }, testIpc);
  });

  it("lists one host's forwards by port, each holder named", async () => {
    expect(await call('hosts:forwards', trusted, { hostId: 'build-box' })).toEqual({
      forwards: [
        {
          port: 3000,
          localPort: 3000,
          streams: 0,
          holders: [{ kind: 'manual', label: 'Opened by hand' }],
        },
        {
          port: 5173,
          localPort: 52144,
          streams: 2,
          holders: [
            { kind: 'pty', ptyId: 'conversation:s1', label: 'Terminal' },
            { kind: 'agent', ptyId: 'conversation:s1', label: 'Agent (d0 browser)' },
          ],
        },
      ],
    });
    expect(forwardHolder('agent:chat:c1')).toEqual({
      kind: 'agent',
      sessionId: 'c1',
      label: 'Chat agent',
    });
  });

  it('stops a forward and opens one by hand for a real host and port only', async () => {
    expect(await call('hosts:forwardStop', trusted, { hostId: 'build-box', port: 5173 })).toEqual({
      stopped: true,
    });
    expect(forwards.stop).toHaveBeenCalledWith('build-box', 5173);
    expect(await call('hosts:forwardPort', trusted, { hostId: 'build-box', port: 8025 })).toEqual({
      url: 'http://127.0.0.1:48025',
    });
    expect(forwards.open).toHaveBeenCalledWith('build-box', 8025);
  });

  it('refuses an untrusted sender, a bad host, a bad port and a missing payload', async () => {
    for (const channel of ['hosts:forwards', 'hosts:forwardStop', 'hosts:forwardPort']) {
      expect(await call(channel, untrusted, { hostId: 'build-box', port: 5173 })).toMatchObject({
        code: 'EACCES',
      });
      for (const payload of [
        { hostId: '-oProxyCommand=x', port: 5173 },
        { hostId: '', port: 5173 },
        { hostId: 7, port: 5173 },
        null,
      ]) {
        expect(
          await call(channel, trusted, payload),
          `${channel} ${JSON.stringify(payload)}`,
        ).toMatchObject({
          code: 'EINVAL',
        });
      }
    }
    for (const channel of ['hosts:forwardStop', 'hosts:forwardPort']) {
      for (const port of [0, 65536, 22.5, '5173', -1, null]) {
        expect(await call(channel, trusted, { hostId: 'build-box', port })).toMatchObject({
          code: 'EINVAL',
        });
      }
    }
    expect(forwards.list).not.toHaveBeenCalled();
    expect(forwards.stop).not.toHaveBeenCalled();
    expect(forwards.open).not.toHaveBeenCalled();
  });

  it('passes a refused open through, and says forwarding is off without the forwarder', async () => {
    forwards.open.mockResolvedValueOnce({
      error: 'build-box is unreachable',
      code: 'EHOSTDOWN',
    } as never);
    expect(await call('hosts:forwardPort', trusted, { hostId: 'build-box', port: 9000 })).toEqual({
      error: 'build-box is unreachable',
      code: 'EHOSTDOWN',
    });
    dispose();
    dispose = registerHostsIpc({ manager }, testIpc);
    expect(await call('hosts:forwardPort', trusted, { hostId: 'build-box', port: 9000 })).toEqual({
      error: 'forwarding is off',
      code: 'EHOSTDOWN',
    });
    expect(await call('hosts:forwards', trusted, { hostId: 'build-box' })).toEqual({
      forwards: [],
    });
  });

  it('tells every live window when the forwards change', () => {
    const live = { isDestroyed: () => false, send: vi.fn() };
    const gone = { isDestroyed: () => true, send: vi.fn() };
    pushForwardsChanged([live, gone] as never);
    expect(live.send).toHaveBeenCalledWith('hosts:forwardsChanged');
    expect(gone.send).not.toHaveBeenCalled();
  });
});

describe("a host's own key", () => {
  const keys = {
    save: vi.fn(async () => ({
      ok: true as const,
      fingerprint: 'SHA256:abc',
      type: 'ED25519',
      encrypted: false,
    })),
    info: vi.fn(async () => ({ fingerprint: 'SHA256:abc', type: 'ED25519', encrypted: false })),
    remove: vi.fn(async () => undefined),
  };

  beforeEach(() => {
    dispose();
    for (const fn of Object.values(keys)) fn.mockClear();
    dispose = registerHostsIpc({ manager, afterSync, openForward, keys }, testIpc);
  });

  it('keeps a key for a real host id and answers only what the store found', async () => {
    const id = host().id;
    expect(await call('hosts:setKey', trusted, { hostId: id, key: 'KEY' })).toEqual({
      ok: true,
      fingerprint: 'SHA256:abc',
      type: 'ED25519',
      encrypted: false,
    });
    expect(keys.save).toHaveBeenCalledWith(id, 'KEY');
    expect(await call('hosts:keyInfo', trusted, id)).toEqual({
      fingerprint: 'SHA256:abc',
      type: 'ED25519',
      encrypted: false,
    });
    expect(await call('hosts:removeKey', trusted, id)).toBe(true);
    expect(keys.remove).toHaveBeenCalledWith(id);
  });

  it('refuses an untrusted sender and an option-shaped id before the store sees the key', async () => {
    // The id names the key file: `../x` must never reach a path join.
    expect(await call('hosts:setKey', untrusted, { hostId: host().id, key: 'KEY' })).toEqual({
      ok: false,
      error: 'untrusted sender',
    });
    for (const bad of ['../x', '-oProxyCommand=x', '', 42]) {
      expect(await call('hosts:setKey', trusted, { hostId: bad, key: 'KEY' })).toEqual({
        ok: false,
        error: 'bad host',
      });
      expect(await call('hosts:keyInfo', trusted, bad)).toBeNull();
      expect(await call('hosts:removeKey', trusted, bad)).toBe(false);
    }
    expect(await call('hosts:keyInfo', untrusted, host().id)).toBeNull();
    expect(await call('hosts:removeKey', untrusted, host().id)).toBe(false);
    expect(keys.save).not.toHaveBeenCalled();
    expect(keys.info).not.toHaveBeenCalled();
    expect(keys.remove).not.toHaveBeenCalled();
  });

  it('answers a store that throws as a refusal rather than rejecting', async () => {
    keys.save.mockRejectedValueOnce(new Error('EACCES: permission denied'));
    expect(await call('hosts:setKey', trusted, { hostId: host().id, key: 'KEY' })).toEqual({
      ok: false,
      error: 'EACCES: permission denied',
    });
  });

  it('Remove host deletes the key with the host', async () => {
    expect(await call('hosts:remove', trusted, host().id)).toBe(true);
    expect(keys.remove).toHaveBeenCalledWith(host().id);
  });
});

describe('agent sign-in on a host', () => {
  it("names a sign-in's callback forward in Settings › Hosts › Forwards", () => {
    expect(forwardHolder('signin:host-signin:build-box:codex:0a1b2c3d')).toEqual({
      kind: 'pty',
      ptyId: 'host-signin:build-box:codex:0a1b2c3d',
      label: 'Agent sign-in',
    });
  });

  const HOST = host().id;
  const signIn = {
    auth: vi.fn<(hostId: string) => Promise<{ agents: AgentAuthRow[] }>>(async () => ({
      agents: [
        {
          id: 'claude' as const,
          label: 'Claude Code',
          account: '~/.claude',
          auth: { state: 'signed-out' as const },
        },
      ],
    })),
    open: vi.fn<
      (wc: number, pty: string, url: string) => Promise<{ ok: true; forwarded: number | null }>
    >(async () => ({ ok: true, forwarded: null })),
    action: vi.fn<(wc: number, pty: string, agent: string, action: string) => { ok: true }>(() => ({
      ok: true,
    })),
  };
  const asWindow = { ...trusted, sender: { ...trusted.sender, id: 7 } };

  beforeEach(() => {
    signIn.auth.mockClear();
    signIn.open.mockClear();
    signIn.action.mockClear();
    dispose();
    dispose = registerHostsIpc({ manager, signIn }, testIpc);
  });

  it('reads a real host id and opens a page for the asking window', async () => {
    expect(await call('hosts:agentAuth', trusted, HOST)).toMatchObject({
      agents: [{ id: 'claude', auth: { state: 'signed-out' } }],
    });
    expect(signIn.auth).toHaveBeenCalledWith(HOST);
    const ptyId = `host-signin:${HOST.slice(0, 8)}:claude:0a1b2c3d`;
    expect(
      await call('hosts:signInOpen', asWindow, { ptyId, url: 'https://claude.com/x' }),
    ).toEqual({ ok: true, forwarded: null });
    expect(signIn.open).toHaveBeenCalledWith(7, ptyId, 'https://claude.com/x');
  });

  it('refuses an untrusted sender, an option-shaped host and a bad payload', async () => {
    expect(await call('hosts:agentAuth', untrusted, HOST)).toMatchObject({ code: 'EACCES' });
    expect(await call('hosts:agentAuth', trusted, '-oProxyCommand=x')).toMatchObject({
      code: 'EINVAL',
    });
    expect(
      await call('hosts:signInOpen', untrusted, { ptyId: 'p', url: 'https://claude.com' }),
    ).toMatchObject({ code: 'EACCES' });
    for (const payload of [
      undefined,
      { ptyId: 'p' },
      { ptyId: '', url: 'https://claude.com' },
      { ptyId: 'p', url: 42 },
      { ptyId: 'p', url: `https://claude.com/${'a'.repeat(9000)}` },
    ]) {
      expect(await call('hosts:signInOpen', asWindow, payload)).toMatchObject({ code: 'EINVAL' });
    }
    expect(signIn.auth).not.toHaveBeenCalled();
    expect(signIn.open).not.toHaveBeenCalled();
  });

  it('passes a dialog button on only for a known agent and action', async () => {
    const ptyId = 'host-signin:build-box:shell:0a1b2c3d';
    expect(
      await call('hosts:signInAction', asWindow, { ptyId, agent: 'claude', action: 'install' }),
    ).toEqual({ ok: true });
    expect(signIn.action).toHaveBeenCalledWith(7, ptyId, 'claude', 'install');
    for (const payload of [
      { ptyId, agent: 'claude', action: 'run' },
      { ptyId, agent: 'rm -rf ~', action: 'login' },
      { ptyId, agent: 'gemini', action: 'install' },
      { ptyId: '', agent: 'claude', action: 'login' },
      undefined,
    ]) {
      expect(await call('hosts:signInAction', asWindow, payload)).toMatchObject({
        code: 'EINVAL',
      });
    }
    expect(
      await call('hosts:signInAction', untrusted, { ptyId, agent: 'claude', action: 'login' }),
    ).toMatchObject({ code: 'EACCES' });
    expect(signIn.action).toHaveBeenCalledTimes(1);
  });

  it('answers a read that throws as an error, and says not available without the deps', async () => {
    signIn.auth.mockRejectedValueOnce(new Error('Host is unreachable'));
    expect(await call('hosts:agentAuth', trusted, HOST)).toEqual({
      error: 'Host is unreachable',
    });
    dispose();
    dispose = registerHostsIpc({ manager }, testIpc);
    expect(await call('hosts:agentAuth', trusted, HOST)).toMatchObject({ code: 'ENOTSUP' });
  });

  it('is torn down with the rest of the hosts IPC', () => {
    dispose();
    expect(handlers.has('hosts:agentAuth')).toBe(false);
    expect(handlers.has('hosts:signInOpen')).toBe(false);
    expect(handlers.has('hosts:signInAction')).toBe(false);
    dispose = registerHostsIpc({ manager, signIn }, testIpc);
  });
});
