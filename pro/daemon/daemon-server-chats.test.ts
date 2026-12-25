import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PtyHost, type HostPty, type PtySpawnOptions } from '../../src/main/pty-host';
import { DaemonClient } from '../../src/main/daemon/daemon-client';
import { startDaemonServer, type DaemonServer } from '../../src/main/daemon/daemon-server';
import { registerProtocolExtension } from '../../src/main/daemon/protocol';
import { chatServerExtension, type ChatServerParts } from './chat-server-extension';
import { PRO_PROTOCOL } from './pro-protocol';

// Pro's ops are known to both ends, as in the daemon and in main.
beforeAll(() => registerProtocolExtension(PRO_PROTOCOL));

/**
 * The daemon end to end over a real Unix socket - server, client and protocol
 * together - with a fake pty factory in place of node-pty: the shells are
 * scripted, everything else is the real thing. These are its chat cases (the
 * chat agents and the chat view over a terminal's CLI the daemon hosts - Pro); the rest is
 * core's src/main/daemon/daemon-server.test.ts. The entry (daemon-main.ts)
 * only adds node-pty, the paths and the signals; the built bundle is smoke
 * tested by hand under the Electron binary.
 */

type FakePty = HostPty & {
  emit: (d: string) => void;
  exit: (c: number) => void;
  written: string[];
  paused: number;
  resumed: number;
  killed: number;
  /** Writable here: the tests move the foreground program. */
  process: string;
};

function fakeSpawner(): {
  spawn: (f: string, a: string[], o: PtySpawnOptions) => FakePty;
  ptys: FakePty[];
} {
  const ptys: FakePty[] = [];
  return {
    ptys,
    spawn: (_file, _args, opts) => {
      if (_file === 'nope') throw new Error('cannot start');
      let dataCb: (d: string) => void = () => {};
      const exitCbs: Array<(e: { exitCode: number }) => void> = [];
      const pty: FakePty = {
        cols: opts.cols,
        rows: opts.rows,
        process: 'zsh',
        written: [],
        paused: 0,
        resumed: 0,
        killed: 0,
        onData: (cb) => {
          dataCb = cb;
        },
        onExit: (cb) => {
          exitCbs.push(cb);
        },
        emit: (d) => dataCb(d),
        exit: (code) => {
          for (const cb of exitCbs) cb({ exitCode: code });
        },
        write: (d) => {
          pty.written.push(d);
        },
        resize: (c, r) => {
          (pty as { cols: number }).cols = c;
          (pty as { rows: number }).rows = r;
        },
        kill: () => {
          pty.killed++;
          // The scripted shell dies at once on SIGHUP.
          setImmediate(() => pty.exit(0));
        },
        pause: () => {
          pty.paused++;
        },
        resume: () => {
          pty.resumed++;
        },
      };
      ptys.push(pty);
      return pty;
    },
  };
}

const spawnReq = (id: string, file = '/bin/zsh') => ({
  id,
  file,
  args: ['-i'],
  cwd: '/tmp',
  env: { TERM: 'xterm-256color' },
  name: 'xterm-256color',
  cols: 100,
  rows: 30,
  markerDriven: false,
});

const scratch: string[] = [];
const servers: DaemonServer[] = [];
const clients: DaemonClient[] = [];

function socketIn(): string {
  // Windows listens on a named pipe, as the daemon does there (daemon-paths.ts).
  if (process.platform === 'win32') return `\\\\.\\pipe\\d0d-${randomUUID()}`;
  // Short path: the kernel caps a Unix socket path at ~104 bytes.
  const dir = mkdtempSync(join(tmpdir(), 'd0d-'));
  scratch.push(dir);
  return join(dir, 's.sock');
}

/** The server options, plus what Pro's extension runs beside the terminals. */
type StartOptions = Partial<Parameters<typeof startDaemonServer>[0]> & ChatServerParts;

async function start(options: StartOptions = {}) {
  const { chats, cli, chatInstall, browser, ...overrides } = options;
  const { spawn, ptys } = fakeSpawner();
  const host = new PtyHost(spawn, { adoptJiggleMs: 5, killGraceMs: 200, shellBusy: null });
  const socketPath = socketIn();
  const onExit = vi.fn();
  const server = startDaemonServer({
    socketPath,
    token: 'secret',
    buildId: 'build-1',
    appVersion: '0.4.2',
    host,
    idleGraceMs: 60_000,
    onExit,
    // A daemon of the app always runs Pro's extension - with no
    // chat host in it, a chat call answers 'no chats'.
    extension: chatServerExtension({
      ...(chats ? { chats } : {}),
      ...(cli ? { cli } : {}),
      ...(chatInstall ? { chatInstall } : {}),
      ...(browser ? { browser } : {}),
    }),
    ...overrides,
  });
  servers.push(server);
  await server.listening;
  return { server, host, ptys, socketPath, onExit };
}

const hello = { token: 'secret', appVersion: '0.4.2', buildId: 'build-1' };
async function connect(socketPath: string, h: Partial<typeof hello> = {}): Promise<DaemonClient> {
  const c = await DaemonClient.connect(socketPath, { ...hello, ...h }, { timeoutMs: 2000 });
  clients.push(c);
  return c;
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  for (const s of servers.splice(0)) await s.close();
  // A chat agent may still be writing its log into the folder (ENOTEMPTY
  // under a loaded run - CLAUDE.md › Testing gotchas).
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

describe('chats in the daemon', () => {
  const SID = '6b1f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
  const launch = { command: 'test-agent --acp', cwd: '/repo', env: { PATH: '/usr/bin' } };

  async function startWithChats(overrides: StartOptions = {}) {
    const { ChatHost } = await import('../main/agent-chat/chat-host');
    const { startTestAgent } = await import('../main/agent-chat/test-agent');
    const root = mkdtempSync(join(tmpdir(), 'd0c-'));
    scratch.push(root);
    const agents: ReturnType<typeof startTestAgent>[] = [];
    const envs: NodeJS.ProcessEnv[] = [];
    const chats = new ChatHost({
      root,
      connect: (_c, _cwd, env) => {
        envs.push(env);
        const a = startTestAgent();
        agents.push(a);
        return a.transport;
      },
    });
    const started = await start({ chats, ...overrides });
    return { ...started, chats, agents, envs };
  }

  it('runs a chat turn for a client of its build and streams the chunks to it', async () => {
    const { socketPath, agents, envs } = await startWithChats();
    const c = await connect(socketPath);
    const events: Array<{ type: string }> = [];
    c.onExtensionEvent((ev) => events.push(ev));
    // The log never travels back over the socket (it can outgrow a frame).
    expect(await c.call('chatOpen', { sessionId: SID, launch })).toBe(true);
    expect(
      await c.call('chatPrompt', { sessionId: SID, launch, text: 'hello', images: [] }),
    ).toEqual({
      ok: true,
    });
    await vi.waitFor(() =>
      expect(
        events.some(
          (e) =>
            e.type === 'chat-chunks' &&
            (e as unknown as { chunks: Array<{ type: string }> }).chunks.some(
              (ch) => ch.type === 'RUN_FINISHED',
            ),
        ),
      ).toBe(true),
    );
    expect(events.some((e) => e.type === 'chat-status')).toBe(true);
    expect(agents[0].prompts).toEqual(['hello']);
    // The agent ran with the env main sent - never the daemon's own.
    expect(envs[0]).toEqual({ PATH: '/usr/bin' });
    // The chat is live.
    expect(await c.call('chatLive')).toEqual([{ sessionId: SID, status: 'idle' }]);
    // A client attaching later learns how many agents run here.
    expect(((await connect(socketPath)).welcome as Record<string, unknown>).chats).toBe(1);
  });

  it("refuses to start agents for another build's client, and validates arguments", async () => {
    const { socketPath, agents } = await startWithChats();
    const old = await connect(socketPath, { buildId: 'build-0' });
    await expect(old.call('chatOpen', { sessionId: SID, launch })).rejects.toThrow('stale');
    const c = await connect(socketPath);
    await expect(c.call('chatOpen', { sessionId: '../x', launch })).rejects.toThrow('bad args');
    await expect(c.call('chatOpen', { sessionId: SID, launch: { cwd: '/' } })).rejects.toThrow(
      'bad args',
    );
    expect(agents).toEqual([]);
  });

  it('a daemon without a chat host answers chat calls with an error', async () => {
    const { socketPath } = await start();
    const c = await connect(socketPath);
    await expect(c.call('chatLive')).rejects.toThrow('no chats');
  });

  it('stays up while a chat agent runs, and exits once it is stopped', async () => {
    const { socketPath, onExit, agents } = await startWithChats({ idleGraceMs: 60 });
    const c = await connect(socketPath);
    await c.call('chatOpen', { sessionId: SID, launch });
    await vi.waitFor(() => expect(agents).toHaveLength(1));
    c.close();
    await new Promise((r) => setTimeout(r, 200));
    expect(onExit).not.toHaveBeenCalled();
    // A newer build's app tells it to stop its chats (a cast).
    const newer = await connect(socketPath, { buildId: 'build-2' });
    newer.cast('chatStopAll');
    newer.close();
    await vi.waitFor(() => expect(onExit).toHaveBeenCalledWith('idle'), { timeout: 2000 });
    expect(agents[0].killed()).toBe(true);
  });

  it('a chat call waiting on a slow agent never holds up the terminals', async () => {
    const { ChatHost } = await import('../main/agent-chat/chat-host');
    const root = mkdtempSync(join(tmpdir(), 'd0c-'));
    scratch.push(root);
    // An agent that never answers initialize (an npx download, a hung binary).
    const chats = new ChatHost({
      root,
      connect: () => ({
        stream: {
          // Never yields: the agent never answers.
          readable: new ReadableStream(),
          writable: new WritableStream(),
        } as never,
        exited: new Promise(() => {}),
        kill: () => {},
        stderrTail: () => '',
      }),
    });
    const { socketPath, ptys } = await start({ chats });
    const c = await connect(socketPath);
    expect(await c.call('spawn', spawnReq('t1'))).toBe(true);
    void c.call('chatOpen', { sessionId: SID, launch }).catch(() => undefined);
    await settle();
    // Behind the stuck chat call, terminal traffic still flows.
    c.cast('input', { id: 't1', data: 'ls\r' });
    expect(await c.call('list')).toHaveLength(1);
    await vi.waitFor(() => expect(ptys[0].written).toContain('ls\r'));
  });

  it('killAll stops the chat agents with the terminals', async () => {
    const { socketPath, agents, chats } = await startWithChats();
    const c = await connect(socketPath);
    await c.call('chatOpen', { sessionId: SID, launch });
    await vi.waitFor(() => expect(chats.count).toBe(1));
    await c.call('killAll');
    // Waited for, not read at once: under a loaded run the kill lands a tick
    // after the reply (the full suite failed it now and then).
    await vi.waitFor(() => expect(agents[0]?.killed()).toBe(true));
    await vi.waitFor(() => expect(chats.count).toBe(0));
  });
});

describe('the chat view over a terminal Claude, hosted beside its terminals', () => {
  /** A stand-in for CliChats: records the calls, streams one chunk on open. */
  function fakeCli(history: unknown[] = []) {
    const calls: Array<[string, ...unknown[]]> = [];
    const listeners = new Set<
      (ev: { type: string; sessionId: string; chunks?: unknown[] }) => void
    >();
    const chats = {
      open: async (ptyId: string, viewer?: string) => {
        calls.push(['open', ptyId, viewer]);
        for (const l of listeners)
          l({ type: 'chat-chunks', sessionId: `cli:${ptyId}`, chunks: [] });
        return [...history];
      },
      history: (_ptyId: string, from: number, to: number) => history.slice(from, to),
      release: (ptyId: string, viewer: string) => calls.push(['release', ptyId, viewer]),
      releaseViewers: (match: (v: string) => boolean) =>
        calls.push(['releaseViewers', match('1:7')]),
      prompt: async (ptyId: string, text: string) => {
        calls.push(['prompt', ptyId, text]);
        return { ok: true };
      },
      setMode: async () => ({ ok: true }),
      cancel: async () => true,
      respond: async () => true,
      answer: async () => true,
      disposeAll: async () => {},
    };
    return {
      calls,
      cli: {
        chats,
        onEvent: (l: (ev: { type: string; sessionId: string; chunks?: unknown[] }) => void) => {
          listeners.add(l);
          return () => {
            listeners.delete(l);
          };
        },
      } as unknown as NonNullable<ChatServerParts['cli']>,
    };
  }

  it('says so in its welcome, takes the calls, names viewers per client and streams the chunks', async () => {
    const f = fakeCli();
    const { socketPath } = await start({ cli: f.cli });
    const c = await connect(socketPath);
    expect((c.welcome as Record<string, unknown>).cli).toBe(true);
    const events: Array<{ type: string; sessionId?: string }> = [];
    c.onExtensionEvent((ev) => events.push(ev));
    expect(await c.call('cliOpen', { ptyId: 'pty-1', viewer: '7' })).toEqual({
      chunks: [],
      total: 0,
    });
    expect(await c.call('cliPrompt', { ptyId: 'pty-1', text: 'hi', images: [] })).toEqual({
      ok: true,
    });
    await expect(c.call('cliOpen', { ptyId: 42, viewer: '7' })).rejects.toThrow('bad args');
    await vi.waitFor(() =>
      expect(events).toContainEqual(expect.objectContaining({ sessionId: 'cli:pty-1' })),
    );
    expect(f.calls[0]).toEqual(['open', 'pty-1', '1:7']);
    // The client goes: its windows' viewers go with it.
    c.close();
    await vi.waitFor(() => expect(f.calls).toContainEqual(['releaseViewers', true]));
  });

  it('answers a history past one frame in pages, never as chunk events every window would apply', async () => {
    // ~10 MB against the 8 MB frame cap. Sent as events after the reply, the
    // tail reached every window - and one already showing the chat applied it
    // a second time: the newest prompt doubled in its bubble (2026-11-09).
    const big = 'x'.repeat(500 * 1024);
    const history = Array.from({ length: 20 }, (_, i) => ({ type: 'CUSTOM', name: `c${i}`, big }));
    const f = fakeCli(history);
    const { socketPath } = await start({ cli: f.cli });
    const c = await connect(socketPath);
    const events: Array<{ type: string; chunks?: unknown[] }> = [];
    c.onExtensionEvent((ev) => events.push(ev));
    const first = await c.call<{ chunks: unknown[]; total: number }>('cliOpen', {
      ptyId: 'pty-1',
      viewer: '7',
    });
    expect(first.total).toBe(20);
    expect(first.chunks.length).toBeGreaterThan(0);
    expect(first.chunks.length).toBeLessThan(20);
    const got = [...first.chunks];
    while (got.length < first.total) {
      const page = await c.call<unknown[]>('cliHistory', {
        ptyId: 'pty-1',
        from: got.length,
        to: first.total,
      });
      expect(page.length).toBeGreaterThan(0);
      got.push(...page);
    }
    expect(got).toEqual(history);
    // Only the open's own (empty) live chunk came as an event.
    expect(events.flatMap((e) => e.chunks ?? [])).toEqual([]);
    await expect(c.call('cliHistory', { ptyId: 'pty-1', from: 3, to: 1 })).rejects.toThrow(
      'bad args',
    );
  });

  it('refuses the calls without CLI chats, and from another build', async () => {
    const plain = await start();
    const c = await connect(plain.socketPath);
    expect((c.welcome as Record<string, unknown>).cli).toBe(false);
    await expect(c.call('cliOpen', { ptyId: 'p', viewer: '1' })).rejects.toThrow('no cli chats');
    const f = fakeCli();
    const hosted = await start({ cli: f.cli });
    const old = await connect(hosted.socketPath, { buildId: 'some-other-build' });
    await expect(old.call('cliOpen', { ptyId: 'p', viewer: '1' })).rejects.toThrow('stale');
  });
});
