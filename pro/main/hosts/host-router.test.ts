import { describe, expect, it, vi } from 'vitest';
import type { HostSpawnRequest, TerminalSummary } from '../../../src/main/pty-host';
import type { BackendEvent, TerminalBackend } from '../../../src/main/terminal-backend';
import { HostRouter } from './host-router';

/**
 * The router over fake backends:
 * per-host readiness, routing by id, unreachable → reachable → replay, and
 * never `lost` or a local spawn for a remote host that is merely away.
 */
type FakeBackend = TerminalBackend & {
  emit: (ev: BackendEvent) => void;
  spawned: HostSpawnRequest[];
  inputs: Array<[string, string]>;
  killed: string[];
  live: string[];
  resolveReady: () => void;
  shutdowns: Array<{ stopSessions: boolean }>;
};

const summary = (id: string): TerminalSummary => ({
  id,
  cols: 80,
  rows: 24,
  markerDriven: false,
  agentStatus: 'idle',
});

function fakeBackend(opts: { ready?: boolean } = {}): FakeBackend {
  const listeners = new Set<(ev: BackendEvent) => void>();
  let resolveReady = (): void => undefined;
  const ready =
    opts.ready === false
      ? new Promise<void>((r) => {
          resolveReady = r;
        })
      : Promise.resolve();
  const b: FakeBackend = {
    spawned: [],
    inputs: [],
    killed: [],
    live: [],
    shutdowns: [],
    resolveReady: () => resolveReady(),
    emit: (ev) => {
      for (const l of listeners) l(ev);
    },
    ready: () => ready,
    onEvent: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    spawn: vi.fn(async (req: HostSpawnRequest) => {
      b.spawned.push(req);
      if (b.live.includes(req.id)) return 'existing' as const;
      b.live.push(req.id);
      return true;
    }),
    list: async () => b.live.map(summary),
    adopt: async (id) => (b.live.includes(id) ? { data: `ring:${id}`, cols: 80, rows: 24 } : null),
    input: (id, data) => {
      b.inputs.push([id, data]);
    },
    resize: () => undefined,
    pause: () => undefined,
    resume: () => undefined,
    kill: (id) => {
      b.killed.push(id);
      b.live = b.live.filter((x) => x !== id);
    },
    setTone: () => undefined,
    noteLine: () => undefined,
    size: async () => ({ cols: 80, rows: 24 }),
    foregroundBusy: async () => true,
    markerDriven: async (ids) => ids,
    agentStatus: async (ids) => ids.map((id) => ({ id, status: 'idle' as const })),
    inputList: async () => [],
    killAll: vi.fn(async () => undefined),
    shutdown: async (o) => {
      b.shutdowns.push(o);
    },
  };
  return b;
}

const req = (id: string, cwd = '/home/emmaw/acme'): HostSpawnRequest => ({
  id,
  file: '',
  args: [],
  cwd,
  env: {},
  name: 'xterm-256color',
  cols: 80,
  rows: 24,
  markerDriven: false,
  hostShell: true,
});

function setup() {
  const local = fakeBackend();
  const router = new HostRouter(local);
  const events: BackendEvent[] = [];
  router.onEvent((ev) => events.push(ev));
  return { local, router, events };
}

describe('local terminals', () => {
  it('go to the local backend exactly as before, its events passed through', async () => {
    const { local, router, events } = setup();
    expect(await router.spawn({ ...req('local-1'), hostId: null })).toBe(true);
    expect(local.spawned.map((r) => r.id)).toEqual(['local-1']);
    // The router's own field never reaches a backend.
    expect(local.spawned[0]).not.toHaveProperty('hostId');
    router.input('local-1', 'ls\r');
    expect(local.inputs).toEqual([['local-1', 'ls\r']]);
    local.emit({ type: 'data', id: 'local-1', data: 'hi' });
    expect(events).toEqual([{ type: 'data', id: 'local-1', data: 'hi' }]);
    expect(router.hostOf('local-1')).toBeNull();
  });

  it('are ready when the local backend is - a host that never answers delays nothing', async () => {
    const { router } = setup();
    const host = fakeBackend({ ready: false });
    router.attachHost('build-box', host);
    await expect(router.ready()).resolves.toBeUndefined();
  });

  it('waits for the gate too (main reads the remote roots before the first create)', async () => {
    let open = (): void => undefined;
    const gate = new Promise<void>((r) => {
      open = r;
    });
    const router = new HostRouter(fakeBackend(), () => undefined, gate);
    let ready = false;
    void router.ready().then(() => {
      ready = true;
    });
    await Promise.resolve();
    expect(ready).toBe(false);
    open();
    await vi.waitFor(() => expect(ready).toBe(true));
  });
});

describe('remote terminals', () => {
  it('go to their host once it is online, and its events come back stamped by id', async () => {
    const { local, router, events } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    router.setHostOnline('build-box', true);
    expect(await router.spawn({ ...req('r1'), hostId: 'build-box' })).toBe(true);
    expect(host.spawned.map((r) => r.id)).toEqual(['r1']);
    expect(local.spawned).toEqual([]);
    expect(router.hostOf('r1')).toBe('build-box');
    router.input('r1', 'x');
    expect(host.inputs).toEqual([['r1', 'x']]);
    host.emit({ type: 'data', id: 'r1', data: 'out' });
    // An event for an id the host does not hold is dropped.
    host.emit({ type: 'data', id: 'local-1', data: 'stray' });
    expect(events).toEqual([{ type: 'data', id: 'r1', data: 'out' }]);
  });

  it('parks a spawn quietly while its host is only connecting (no overlay flash at launch)', async () => {
    const { router, events } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    const parked: string[] = [];
    router.onParked((h) => parked.push(h));
    const spawning = router.spawn({ ...req('r1'), hostId: 'build-box' });
    await Promise.resolve();
    // Its manager hears of it (a stopped host wakes up), the window sees nothing.
    expect(parked).toEqual(['build-box']);
    expect(events).toEqual([]);
    router.setHostOnline('build-box', true);
    expect(await spawning).toBe(true);
    // Never reported unreachable, so no reachable either (no xterm rebuild).
    expect(events).toEqual([]);
  });

  it('starts a parked spawn on the last size its window asked for', async () => {
    const { router } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    const spawning = router.spawn({ ...req('r1'), hostId: 'build-box' });
    // The window laid out while the host was away: dropped, the shell came up
    // at the create's 80x24 and nothing ever refit it.
    router.resize('r1', 140, 40);
    router.resize('r1', 150, 45);
    router.setHostOnline('build-box', true);
    await spawning;
    expect(host.spawned[0]).toMatchObject({ cols: 150, rows: 45 });
  });

  it('never spawns for a host that is away - the tab waits unreachable, then spawns there', async () => {
    const { local, router, events } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    const spawning = router.spawn({ ...req('r1'), hostId: 'build-box' });
    await Promise.resolve();
    expect(events).toEqual([]);
    // The manager's attempt failed: now the parked tab says so, once.
    router.markHostDown('build-box');
    router.markHostDown('build-box');
    expect(events).toEqual([{ type: 'unreachable', ids: ['r1'], hostId: 'build-box' }]);
    // A further spawn on a host known down says so at once.
    void router.spawn({ ...req('r2'), hostId: 'build-box' });
    await Promise.resolve();
    expect(events[1]).toEqual({ type: 'unreachable', ids: ['r2'], hostId: 'build-box' });
    router.kill('r2');
    events.splice(1);
    expect(host.spawned).toEqual([]);
    expect(local.spawned).toEqual([]);
    router.setHostOnline('build-box', true);
    expect(await spawning).toBe(true);
    expect(host.spawned.map((r) => r.id)).toEqual(['r1']);
    expect(events[1]).toEqual({ type: 'reachable', ids: ['r1'], hostId: 'build-box' });
  });

  it('cancels a parked spawn when its tab closes - nothing spawns later', async () => {
    const { router } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    const spawning = router.spawn({ ...req('r1'), hostId: 'build-box' });
    router.kill('r1');
    expect(await spawning).toBe(false);
    router.setHostOnline('build-box', true);
    await Promise.resolve();
    expect(host.spawned).toEqual([]);
  });

  it('reports a host going away unreachable, never lost, and drops casts meanwhile', async () => {
    const { router, events } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    router.setHostOnline('build-box', true);
    host.emit({ type: 'discovered', terminals: [summary('kept-1'), summary('kept-2')] });
    events.length = 0;
    router.setHostOnline('build-box', false);
    expect(events).toEqual([
      { type: 'unreachable', ids: ['kept-1', 'kept-2'], hostId: 'build-box' },
    ]);
    router.input('kept-1', 'typed while away');
    expect(host.inputs).toEqual([]);
    expect(await router.adopt('kept-1')).toBeNull();
    expect(events.some((e) => e.type === 'lost' || e.type === 'exit')).toBe(false);
  });

  it('settles a fresh backend: reachable for what it holds, lost for what died there', async () => {
    const { router, events } = setup();
    const first = fakeBackend();
    router.attachHost('build-box', first);
    router.setHostOnline('build-box', true);
    first.emit({ type: 'discovered', terminals: [summary('alive'), summary('died')] });
    router.setHostOnline('build-box', false);
    // A manual reconnect builds a new backend; only `alive` is still on the host.
    const second = fakeBackend();
    second.live = ['alive'];
    router.attachHost('build-box', second);
    router.setHostOnline('build-box', true);
    events.length = 0;
    await router.settleHost('build-box');
    expect(events).toEqual([
      { type: 'lost', ids: ['died'] },
      { type: 'reachable', ids: ['alive'], hostId: 'build-box' },
    ]);
    // The old backend speaks for nothing any more.
    first.emit({ type: 'data', id: 'alive', data: 'stale' });
    expect(events).toHaveLength(2);
    // And the replay comes from the new one.
    expect(await router.adopt('alive')).toEqual({ data: 'ring:alive', cols: 80, rows: 24 });
  });

  it("passes the patient backend's unreachable / reachable / lost through for its own ids", () => {
    const { router, events } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    router.setHostOnline('build-box', true);
    host.emit({ type: 'discovered', terminals: [summary('a')] });
    events.length = 0;
    host.emit({ type: 'unreachable', ids: ['a', 'not-mine'] });
    host.emit({ type: 'reachable', ids: ['a'] });
    expect(events).toEqual([
      { type: 'unreachable', ids: ['a'], hostId: 'build-box' },
      { type: 'reachable', ids: ['a'], hostId: 'build-box' },
    ]);
  });

  it('keeps a remote id away from the local backend', async () => {
    const { local, router, events } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    router.setHostOnline('build-box', true);
    await router.spawn({ ...req('r1'), hostId: 'build-box' });
    events.length = 0;
    // Should the local daemon ever hold the same id, it does not speak for the remote tab.
    local.emit({ type: 'exit', id: 'r1', exitCode: 0 });
    expect(events).toEqual([]);
  });

  it('adopts an id the host already holds instead of spawning a duplicate', async () => {
    const { router } = setup();
    const host = fakeBackend();
    host.live = ['conversation:s1'];
    router.attachHost('build-box', host);
    router.setHostOnline('build-box', true);
    expect(await router.spawn({ ...req('conversation:s1'), hostId: 'build-box' })).toBe('existing');
  });
});

describe('lost replies and shared grids', () => {
  it('parks a spawn whose reply went down with the bridge, and adopts the shell the host did start', async () => {
    const { router, events } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    router.setHostOnline('build-box', true);
    // The spawn reached the host and the shell started, but the reply was
    // lost: the bridge's close turned the host offline first.
    (host.spawn as ReturnType<typeof vi.fn>).mockImplementationOnce(async (r: HostSpawnRequest) => {
      host.spawned.push(r);
      host.live.push(r.id);
      router.setHostOnline('build-box', false);
      return 'unknown' as const;
    });
    let settled = false;
    const spawning = router.spawn({ ...req('conversation:s1'), hostId: 'build-box' }).then((r) => {
      settled = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 1));
    // Neither a failure (no exit for a shell that may run) nor a retry yet.
    expect(settled).toBe(false);
    expect(host.spawned).toHaveLength(1);
    expect(events.filter((e) => e.type === 'lost')).toEqual([]);
    // Back: asked again by the same id - the host says it holds it.
    router.setHostOnline('build-box', true);
    expect(await spawning).toBe('existing');
    expect(host.spawned.map((r) => r.id)).toEqual(['conversation:s1', 'conversation:s1']);
    expect(router.hostOf('conversation:s1')).toBe('build-box');
  });

  it('starts the shell on the next connection when the lost spawn never reached the host', async () => {
    const { router } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    router.setHostOnline('build-box', true);
    (host.spawn as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      router.setHostOnline('build-box', false);
      return 'unknown' as const;
    });
    const spawning = router.spawn({ ...req('r1'), hostId: 'build-box' });
    await new Promise((r) => setTimeout(r, 1));
    router.setHostOnline('build-box', true);
    expect(await spawning).toBe(true);
    expect(host.live).toEqual(['r1']);
  });

  it('hands a resize its kind and passes a shared grid through for its own ids', async () => {
    const { router, events } = setup();
    const host = fakeBackend();
    const resizes: unknown[] = [];
    host.resize = (...args) => {
      resizes.push(args);
    };
    router.attachHost('build-box', host);
    router.setHostOnline('build-box', true);
    await router.spawn({ ...req('r1'), hostId: 'build-box' });
    router.resize('r1', 100, 30, 'passive');
    expect(resizes).toEqual([['r1', 100, 30, 'passive']]);
    host.emit({ type: 'grid', id: 'r1', cols: 90, rows: 20, own: false });
    host.emit({ type: 'grid', id: 'not-routed', cols: 1, rows: 1, own: false });
    expect(events.filter((e) => e.type === 'grid')).toEqual([
      { type: 'grid', id: 'r1', cols: 90, rows: 20, own: false },
    ]);
  });
});

describe('fan-out, Stop all and quit', () => {
  it('asks each backend about its own ids only', async () => {
    const { local, router } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    router.setHostOnline('build-box', true);
    host.emit({ type: 'discovered', terminals: [summary('r1')] });
    const spyLocal = vi.spyOn(local, 'agentStatus');
    const spyHost = vi.spyOn(host, 'agentStatus');
    await router.agentStatus(['l1', 'r1']);
    expect(spyLocal).toHaveBeenCalledWith(['l1']);
    expect(spyHost).toHaveBeenCalledWith(['r1']);
  });

  it("stops this machine's terminals only, and quit lets every host go without stopping it", async () => {
    const { local, router } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    router.setHostOnline('build-box', true);
    await router.killAll();
    expect(local.killAll).toHaveBeenCalledTimes(1);
    expect(host.killAll).not.toHaveBeenCalled();
    await router.shutdown({ stopSessions: true });
    expect(local.shutdowns).toEqual([{ stopSessions: true }]);
    expect(host.shutdowns).toEqual([{ stopSessions: false }]);
  });

  it('lets a removed host go: its terminals stay unreachable here, still running there', () => {
    const { router, events } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    router.setHostOnline('build-box', true);
    host.emit({ type: 'discovered', terminals: [summary('r1')] });
    events.length = 0;
    router.detachHost('build-box');
    expect(events).toEqual([{ type: 'unreachable', ids: ['r1'], hostId: 'build-box' }]);
    expect(host.shutdowns).toEqual([{ stopSessions: false }]);
  });
});

describe('Stop all per machine', () => {
  it('stops this machine by default and one host by id - never the other', async () => {
    const { local, router } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    router.setHostOnline('build-box', true);
    await router.spawn({ ...req('r1'), hostId: 'build-box' });
    await router.killAll();
    expect(local.killAll).toHaveBeenCalledTimes(1);
    expect(host.killAll).not.toHaveBeenCalled();
    expect(router.hostOf('r1')).toBe('build-box');
    await router.killAll('build-box');
    expect(host.killAll).toHaveBeenCalledTimes(1);
    expect(local.killAll).toHaveBeenCalledTimes(1);
    expect(router.hostOf('r1')).toBeNull();
  });

  it('reaches nothing on an away host and says so - its parked spawn keeps waiting', async () => {
    const { router } = setup();
    const host = fakeBackend();
    router.attachHost('build-box', host);
    const parked = router.spawn({ ...req('r2'), hostId: 'build-box' });
    // Not connected: nothing was stopped, and the caller must not say so.
    expect(await router.killAll('build-box')).toBe(false);
    expect(host.killAll).not.toHaveBeenCalled();
    expect(router.hostOf('r2')).toBe('build-box');
    router.setHostOnline('build-box', true);
    expect(await parked).toBe(true);
  });

  it('keeps the routes of a host whose daemon refused the kill', async () => {
    const { router } = setup();
    const host = fakeBackend();
    host.killAll = vi.fn(async () => false);
    router.attachHost('build-box', host);
    router.setHostOnline('build-box', true);
    await router.spawn({ ...req('r3'), hostId: 'build-box' });
    expect(await router.killAll('build-box')).toBe(false);
    expect(router.hostOf('r3')).toBe('build-box');
  });
});

describe('the CLI chat of a remote tab', () => {
  it('sends its ops to the host daemon and merges its chunks into the chat stream', async () => {
    const localCalls: string[] = [];
    const local = Object.assign(fakeBackend(), {
      extensionChannel: async () => ({
        call: async <T>(op: string) => {
          localCalls.push(op);
          return true as T;
        },
        onEvent: () => () => undefined,
        onLost: () => () => undefined,
        onResync: () => () => undefined,
      }),
    });
    let hostChat: ((ev: unknown) => void) | null = null;
    const hostCalls: Array<[string, unknown]> = [];
    const host = Object.assign(fakeBackend(), {
      // Its daemon hosts the chat view beside its terminals.
      currentDaemonWelcome: async () => ({ cli: true }),
      callCurrent: async <T>(op: string, args: unknown) => {
        hostCalls.push([op, args]);
        return null as T;
      },
      extensionChannel: async () => ({
        call: async () => null,
        onEvent: (l: (ev: unknown) => void) => {
          hostChat = l;
          return () => undefined;
        },
        onLost: () => () => undefined,
        onResync: () => () => undefined,
      }),
    });
    const router = new HostRouter(local as unknown as TerminalBackend);
    router.attachHost('build-box', host as unknown as TerminalBackend);
    router.setHostOnline('build-box', true);
    await router.spawn({ ...req('r1'), hostId: 'build-box' });
    expect((await router.currentDaemonWelcome('r1'))?.cli).toBe(true);
    const channel = (await router.extensionChannel())!;
    const heard: unknown[] = [];
    channel.onEvent((ev) => heard.push(ev));
    await channel.call('cliOpen', { ptyId: 'r1', viewer: 'main' });
    await channel.call('cliOpen', { ptyId: 'local-1', viewer: 'main' });
    await channel.call('chatLive', {});
    expect(hostCalls).toEqual([['cliOpen', { ptyId: 'r1', viewer: 'main' }]]);
    expect(localCalls).toEqual(['cliOpen', 'chatLive']);
    await vi.waitFor(() => expect(hostChat).not.toBeNull());
    hostChat!({ type: 'chat-chunks', sessionId: 'cli:r1', chunks: [] });
    // A `/clear` there starts the view over here: its reset comes along.
    hostChat!({ type: 'chat-reset', sessionId: 'cli:r1' });
    // An ACP chat event from a host daemon is not this app's (Phase 2).
    hostChat!({ type: 'chat-chunks', sessionId: '5b0c3a1e-7f2d', chunks: [] });
    hostChat!({ type: 'chat-reset', sessionId: '5b0c3a1e-7f2d' });
    expect(heard).toEqual([
      { type: 'chat-chunks', sessionId: 'cli:r1', chunks: [] },
      { type: 'chat-reset', sessionId: 'cli:r1' },
    ]);
    // The host away: its tab's chat is unreachable, never asked of this machine.
    router.setHostOnline('build-box', false);
    await expect(channel.call('cliPrompt', { ptyId: 'r1' })).rejects.toThrow(/unreachable/);
    // Nothing is asked of a host that is away.
    expect(await router.currentDaemonWelcome('r1')).toBeNull();
  });
});
