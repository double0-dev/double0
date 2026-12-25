import { describe, expect, it, vi } from 'vitest';
import type { StreamChunk } from '@tanstack/ai';
import {
  DaemonChatBackend,
  HostChatRouter,
  MAX_PENDING_FORGETS,
  createChatBackend,
  readPagedChatLog,
  withQueuedForget,
  type ChatBackend,
  type ChatChannel,
} from './chat-backend';
import type { ChatHostEvent } from './chat-host';

function fakeChannel() {
  const events = new Set<(ev: ChatHostEvent) => void>();
  const lost = new Set<() => void>();
  const resync = new Set<() => void>();
  const drop = new Set<() => void>();
  const call = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => true);
  const channel: ChatChannel = {
    call: call as unknown as ChatChannel['call'],
    onEvent: (l) => {
      events.add(l);
      return () => events.delete(l);
    },
    onLost: (l) => {
      lost.add(l);
      return () => lost.delete(l);
    },
    onResync: (l) => {
      resync.add(l);
      return () => resync.delete(l);
    },
    onDrop: (l) => {
      drop.add(l);
      return () => drop.delete(l);
    },
  };
  return {
    channel,
    call,
    emit: (ev: ChatHostEvent) => events.forEach((l) => l(ev)),
    lose: () => lost.forEach((l) => l()),
    resync: () => resync.forEach((l) => l()),
    drop: () => drop.forEach((l) => l()),
  };
}

const SID = '6b1f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
const chunk = (type: string, extra: Record<string, unknown> = {}) =>
  ({ type, timestamp: 1, ...extra }) as StreamChunk;

describe('DaemonChatBackend', () => {
  it('relays the daemon events and calls', async () => {
    const f = fakeChannel();
    const backend = new DaemonChatBackend(f.channel);
    const seen: ChatHostEvent[] = [];
    backend.onEvent((ev) => seen.push(ev));
    f.emit({ type: 'chat-status', sessionId: SID, status: 'active' });
    expect(seen).toHaveLength(1);
    await backend.cancel(SID);
    expect(f.call).toHaveBeenCalledWith('chatCancel', { sessionId: SID });
  });

  it('a lost daemon closes each open turn with the reason and sets busy chats idle', () => {
    const f = fakeChannel();
    const backend = new DaemonChatBackend(f.channel);
    const seen: ChatHostEvent[] = [];
    backend.onEvent((ev) => seen.push(ev));
    f.emit({
      type: 'chat-chunks',
      sessionId: SID,
      chunks: [chunk('RUN_STARTED', { runId: 'r1' })],
    });
    f.emit({ type: 'chat-status', sessionId: SID, status: 'active' });
    seen.length = 0;
    f.lose();
    const chunks = seen.flatMap((e) => (e.type === 'chat-chunks' ? e.chunks : []));
    expect(
      chunks.map((c) => (c.type === 'CUSTOM' ? (c as { name: string }).name : c.type)),
    ).toEqual(['double0.error', 'RUN_FINISHED', 'double0.exit']);
    expect(chunks[1]).toMatchObject({ runId: 'r1' });
    expect(seen.at(-1)).toEqual({ type: 'chat-status', sessionId: SID, status: 'idle' });
    // Nothing more to close the second time.
    seen.length = 0;
    f.lose();
    expect(seen).toEqual([]);
  });

  it('after a socket hiccup every followed chat reloads from its log and gets its status re-read', async () => {
    const f = fakeChannel();
    f.call.mockImplementation((async (op: string) =>
      op === 'chatLive' ? [{ sessionId: SID, status: 'active' }] : true) as never);
    const backend = new DaemonChatBackend(f.channel);
    const seen: ChatHostEvent[] = [];
    backend.onEvent((ev) => seen.push(ev));
    f.emit({
      type: 'chat-chunks',
      sessionId: SID,
      chunks: [chunk('RUN_STARTED', { runId: 'r1' })],
    });
    seen.length = 0;
    f.resync();
    await vi.waitFor(() =>
      expect(seen).toEqual([
        { type: 'chat-reset', sessionId: SID },
        { type: 'chat-status', sessionId: SID, status: 'active' },
      ]),
    );
  });

  it('after a hiccup also reloads the terminal chats windows follow, idle ones included', async () => {
    const f = fakeChannel();
    f.call.mockImplementation((async (op: string) => (op === 'chatLive' ? [] : true)) as never);
    const backend = new DaemonChatBackend(
      f.channel,
      () => {},
      () => ['cli:t1'],
    );
    const seen: ChatHostEvent[] = [];
    backend.onEvent((ev) => seen.push(ev));
    f.resync();
    await vi.waitFor(() => expect(seen).toEqual([{ type: 'chat-reset', sessionId: 'cli:t1' }]));
  });

  it('answers sensibly when the daemon call fails', async () => {
    const f = fakeChannel();
    f.call.mockRejectedValue(new Error('daemon connection closed'));
    const backend = new DaemonChatBackend(f.channel);
    expect(await backend.open(SID, { command: 'x', cwd: '/', env: {} })).toBe(false);
    expect(await backend.prompt(SID, { command: 'x', cwd: '/', env: {} }, 'hi', [])).toEqual({
      error: 'The session daemon is not reachable.',
    });
    expect(await backend.live()).toEqual([]);
  });
});

describe('createChatBackend', () => {
  it('uses the daemon channel when there is one, else the in-process host', async () => {
    const inProcess = vi.fn(() => ({
      onEvent: () => () => {},
      live: async () => [{ sessionId: SID, status: 'idle' as const }],
    }));
    const local = createChatBackend({
      channel: Promise.resolve(null),
      inProcess: inProcess as never,
      log: () => {},
    });
    expect(await local.live()).toEqual([{ sessionId: SID, status: 'idle' }]);
    expect(inProcess).toHaveBeenCalledTimes(1);

    const f = fakeChannel();
    f.call.mockResolvedValue([] as never);
    const daemon = createChatBackend({
      channel: Promise.resolve(f.channel),
      inProcess: inProcess as never,
      log: () => {},
    });
    await daemon.live();
    expect(f.call).toHaveBeenCalledWith('chatLive', {});
    expect(inProcess).toHaveBeenCalledTimes(1);
  });
});

describe('HostChatRouter', () => {
  const HOST_SID = '7c2f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
  const hostLaunch = {
    command: 'npx -y @acme/agent --acp',
    cwd: '/home/emmaw/acme',
    env: {},
    envFrom: 'host' as const,
  };
  const localLaunch = {
    command: 'agent --acp',
    cwd: '/Users/emmaw/acme',
    env: { PATH: '/usr/bin' },
  };

  function setup(opts: { chatHosts?: string[] } = {}) {
    const host = fakeChannel();
    const localCalls: string[] = [];
    const localListeners = new Set<(ev: ChatHostEvent) => void>();
    const local: ChatBackend = {
      onEvent: (l) => {
        localListeners.add(l);
        return () => localListeners.delete(l);
      },
      open: async (id) => (localCalls.push(`open ${id}`), true),
      prompt: async (id) => (localCalls.push(`prompt ${id}`), { ok: true }),
      cancel: async (id) => (localCalls.push(`cancel ${id}`), true),
      respond: async (id) => (localCalls.push(`respond ${id}`), true),
      setMode: async () => ({ ok: true }),
      setConfig: async () => ({ ok: true }),
      stop: async (id) => (localCalls.push(`stop ${id}`), true),
      forget: async (id) => void localCalls.push(`forget ${id}`),
      live: async () => [{ sessionId: SID, status: 'idle' as const }],
      stopAll: async () => void localCalls.push('stopAll'),
    };
    const queued: string[] = [];
    const chatHosts = opts.chatHosts ?? ['h1'];
    const router = new HostChatRouter({
      local,
      hostOfPath: (cwd) => (cwd.startsWith('/home/emmaw') ? 'h1' : null),
      hostOfSession: async (id) => (id === HOST_SID ? 'h1' : null),
      channelFor: (hostId) => (hostId === 'h1' ? host.channel : null),
      label: () => 'build-box',
      chatHosts: () => chatHosts,
      queueForget: (hostId, id) => queued.push(`${hostId} ${id}`),
      log: () => {},
    });
    const seen: ChatHostEvent[] = [];
    router.onEvent((ev) => seen.push(ev));
    return {
      host,
      router,
      localCalls,
      queued,
      seen,
      chatHosts,
      emitLocal: (ev: ChatHostEvent) => localListeners.forEach((l) => l(ev)),
    };
  }

  it("routes a session to its folder's host and keeps every other one here", async () => {
    const t = setup();
    await t.router.open(HOST_SID, hostLaunch);
    await t.router.prompt(HOST_SID, hostLaunch, 'hello', []);
    await t.router.open(SID, localLaunch);
    expect(t.host.call.mock.calls.map((c) => c[0])).toEqual(['chatOpen', 'chatPrompt']);
    expect(t.localCalls).toEqual([`open ${SID}`]);
    // The host frames carry no env of this machine.
    for (const [, args] of t.host.call.mock.calls) {
      const launch = (args as { launch: { env: Record<string, string> } }).launch;
      expect(launch.env).toEqual({});
      for (const key of Object.keys(process.env)) expect(launch.env).not.toHaveProperty(key);
      expect(JSON.stringify(args)).not.toMatch(/TOKEN|SECRET|KEY|PASS/);
    }
  });

  it('a call that names only the session finds its host once (the row) and remembers it', async () => {
    const t = setup();
    await t.router.cancel(HOST_SID);
    await t.router.respond(HOST_SID, 'r1', 'allow');
    await t.router.cancel(SID);
    expect(t.host.call.mock.calls.map((c) => c[0])).toEqual(['chatCancel', 'chatRespond']);
    expect(t.localCalls).toEqual([`cancel ${SID}`]);
    expect(t.router.hostOfSessionNow(HOST_SID)).toBe('h1');
    expect(t.router.hostOfSessionNow(SID)).toBeNull();
  });

  it("merges every machine's events and live lists, remembering where each chat lives", async () => {
    const t = setup();
    t.router.ensureHost('h1');
    t.host.call.mockImplementation((async (op: string) =>
      op === 'chatLive' ? [{ sessionId: HOST_SID, status: 'needs-input' }] : true) as never);
    t.host.emit({ type: 'chat-status', sessionId: HOST_SID, status: 'active' });
    t.emitLocal({ type: 'chat-status', sessionId: SID, status: 'active' });
    expect(t.seen.map((e) => e.sessionId)).toEqual([HOST_SID, SID]);
    expect(await t.router.live()).toEqual([
      { sessionId: SID, status: 'idle' },
      { sessionId: HOST_SID, status: 'needs-input' },
    ]);
    expect(t.router.hostOfSessionNow(HOST_SID)).toBe('h1');
  });

  it('a host drop closes nothing: the open turn hears why, and the reconnect reloads it', async () => {
    const t = setup();
    t.router.ensureHost('h1');
    t.host.emit({
      type: 'chat-chunks',
      sessionId: HOST_SID,
      chunks: [chunk('RUN_STARTED', { runId: 'r1' })],
    });
    t.host.emit({ type: 'chat-status', sessionId: HOST_SID, status: 'active' });
    t.seen.length = 0;
    t.host.drop();
    const dropped = t.seen.flatMap((e) => (e.type === 'chat-chunks' ? e.chunks : []));
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toMatchObject({
      name: 'double0.notice',
      value: { title: 'build-box is unreachable - the agent keeps running there.' },
    });
    // No turn closed, no status changed: the agent runs on.
    expect(t.seen.some((e) => e.type === 'chat-status')).toBe(false);
    t.seen.length = 0;
    t.host.call.mockImplementation((async (op: string) =>
      op === 'chatLive' ? [{ sessionId: HOST_SID, status: 'active' }] : true) as never);
    t.host.resync();
    await vi.waitFor(() =>
      expect(t.seen).toContainEqual({ type: 'chat-status', sessionId: HOST_SID, status: 'active' }),
    );
    expect(t.seen[0]).toEqual({ type: 'chat-reset', sessionId: HOST_SID });
  });

  it("a host daemon gone for good closes the open turn with the host's reason", () => {
    const t = setup();
    t.router.ensureHost('h1');
    t.host.emit({
      type: 'chat-chunks',
      sessionId: HOST_SID,
      chunks: [chunk('RUN_STARTED', { runId: 'r1' })],
    });
    t.seen.length = 0;
    t.host.lose();
    const chunks = t.seen.flatMap((e) => (e.type === 'chat-chunks' ? e.chunks : []));
    expect(chunks[0]).toMatchObject({
      name: 'double0.error',
      value: { message: 'The session daemon on build-box stopped - the agent is gone.' },
    });
  });

  it('a call to a host that is away answers in its words', async () => {
    const t = setup();
    t.host.call.mockRejectedValue(new Error('Host is unreachable'));
    expect(await t.router.prompt(HOST_SID, hostLaunch, 'hi', [])).toEqual({
      error: 'build-box is unreachable - the agent keeps running there.',
    });
  });

  it('a stopping quit stops this machine only; Settings stops the machine it names', async () => {
    const t = setup();
    await t.router.stopAll();
    expect(t.localCalls).toEqual(['stopAll']);
    expect(t.host.call).not.toHaveBeenCalled();
    await t.router.stopAllOn('h1');
    expect(t.host.call.mock.calls.map((c) => c[0])).toEqual(['chatStopAll']);
    await t.router.stopAllOn(null);
    expect(t.localCalls).toEqual(['stopAll', 'stopAll']);
  });

  it('forgets on the host, and queues the forget while it is away or refuses', async () => {
    const t = setup();
    await t.router.forget(HOST_SID);
    expect(t.host.call).toHaveBeenCalledWith('chatForget', { sessionId: HOST_SID });
    expect(t.queued).toEqual([]);
    t.router.noteSession(HOST_SID, 'h1');
    t.host.call.mockRejectedValueOnce(new Error('connection closed'));
    await t.router.forget(HOST_SID);
    expect(t.queued).toEqual([`h1 ${HOST_SID}`]);
    // Away (no chats host listed): queued without a call.
    t.chatHosts.length = 0;
    t.router.noteSession(HOST_SID, 'h1');
    const calls = t.host.call.mock.calls.length;
    await t.router.forget(HOST_SID);
    expect(t.host.call.mock.calls.length).toBe(calls);
    expect(t.queued).toEqual([`h1 ${HOST_SID}`, `h1 ${HOST_SID}`]);
    // A local session's forget stays here.
    await t.router.forget(SID);
    expect(t.localCalls).toEqual([`forget ${SID}`]);
  });

  it('a host that attached reloads every chat known to live on it', () => {
    const t = setup();
    t.router.noteSession(HOST_SID, 'h1');
    t.router.noteSession(SID, null);
    t.router.announceHost('h1');
    expect(t.seen).toEqual([{ type: 'chat-reset', sessionId: HOST_SID }]);
  });

  it("an unknown host's session answers that it is unreachable", async () => {
    const r2 = new HostChatRouter({
      local: { ...({} as ChatBackend), onEvent: () => () => undefined },
      hostOfPath: () => 'gone',
      hostOfSession: async () => 'gone',
      channelFor: () => null,
      label: (h) => h,
      chatHosts: () => [],
      queueForget: () => {},
      log: () => {},
    });
    expect(await r2.prompt(HOST_SID, hostLaunch, 'hi', [])).toEqual({
      error: 'gone is unreachable - the agent keeps running there.',
    });
  });
});

describe('readPagedChatLog', () => {
  const page = (chunks: StreamChunk[], next: number | null, size: number) => ({
    chunks,
    next,
    size,
  });

  it('reads page after page until the end', async () => {
    const offsets: number[] = [];
    const pages = [
      page([chunk('RUN_STARTED')], 100, 300),
      page([chunk('TEXT_MESSAGE_CONTENT')], 200, 300),
      page([chunk('RUN_FINISHED')], null, 300),
    ];
    const call = vi.fn(async (_op: string, args: Record<string, unknown>) => {
      offsets.push(args.offset as number);
      return pages.shift();
    });
    const chunks = await readPagedChatLog(call as never, SID, 'build-box');
    expect(chunks.map((c) => c.type)).toEqual([
      'RUN_STARTED',
      'TEXT_MESSAGE_CONTENT',
      'RUN_FINISHED',
    ]);
    expect(offsets).toEqual([0, 100, 200]);
  });

  it('past the cap reads only the newest part, behind a notice', async () => {
    const offsets: number[] = [];
    const call = vi.fn(async (_op: string, args: Record<string, unknown>) => {
      offsets.push(args.offset as number);
      return args.offset === 0
        ? page([chunk('RUN_STARTED')], 50, 1000)
        : page([chunk('RUN_FINISHED')], null, 1000);
    });
    const chunks = await readPagedChatLog(call as never, SID, 'build-box', 400);
    expect(offsets).toEqual([0, 600]);
    expect(chunks[0]).toMatchObject({
      name: 'double0.notice',
      value: { title: 'Earlier messages are on build-box' },
    });
    expect(chunks.slice(1).map((c) => c.type)).toEqual(['RUN_FINISHED']);
  });

  it('stops collecting at twice the cap whatever size the host claims, behind a notice', async () => {
    // A host that says its log is tiny and keeps answering 1 KB pages.
    const big = chunk('TEXT_MESSAGE_CONTENT', { delta: 'x'.repeat(1000) });
    let offset = 0;
    const call = vi.fn(async () => page([big, big], (offset += 10), 10));
    const chunks = await readPagedChatLog(call as never, SID, 'build-box', 10_000);
    // ~2 KB a page against a 20 KB budget: about ten pages, never endless.
    expect(call.mock.calls.length).toBeGreaterThan(5);
    expect(call.mock.calls.length).toBeLessThan(15);
    const bytes = chunks.slice(0, -1).reduce((n, c) => n + JSON.stringify(c).length, 0);
    expect(bytes).toBeLessThanOrEqual(20_000);
    expect(chunks.at(-1)).toMatchObject({
      name: 'double0.notice',
      value: { title: 'The rest of this chat stays on build-box' },
    });
  });

  it('stops on a page that does not move forward', async () => {
    const call = vi.fn(async () => page([chunk('RUN_STARTED')], 0, 10));
    const chunks = await readPagedChatLog(call as never, SID, 'build-box');
    expect(call).toHaveBeenCalledTimes(1);
    expect(chunks).toHaveLength(1);
  });
});

describe('withQueuedForget', () => {
  it('queues each session once and drops the oldest past the cap', () => {
    expect(withQueuedForget(['a', 'b'], 'a')).toEqual(['b', 'a']);
    const full = Array.from({ length: MAX_PENDING_FORGETS }, (_, i) => `s${i}`);
    const next = withQueuedForget(full, 'new');
    expect(next).toHaveLength(MAX_PENDING_FORGETS);
    expect(next[0]).toBe('s1');
    expect(next.at(-1)).toBe('new');
  });
});
