import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  PtyHost,
  type HostSpawnRequest,
  type HostPty,
  type PtySpawnOptions,
} from '../../src/main/pty-host';
import { DaemonClient } from '../../src/main/daemon/daemon-client';
import { startDaemonServer, type DaemonServer } from '../../src/main/daemon/daemon-server';
import {
  REMOTE_CAPS,
  registerProtocolExtension,
  type HostOpEvent,
} from '../../src/main/daemon/protocol';
import { chatServerExtension, type ChatServerParts } from './chat-server-extension';
import { PRO_PROTOCOL, PRO_REMOTE_CAPS } from './pro-protocol';

// Pro's ops are known to both ends, as in the daemon and in main.
beforeAll(() => registerProtocolExtension(PRO_PROTOCOL));

/** What a remote daemon of the app announces with chats and the browser relay. */
const PRO_CAPS = [...REMOTE_CAPS, ...PRO_REMOTE_CAPS];
import { createHostOps } from './host-ops';
import { createHostUsage } from './host-usage-watch';
import { USAGE_CAPTURE_HEADER, usageCaptureFileName } from '../main/usage/agent-usage-model';
import { mkdirSync } from 'node:fs';
import { writeFileSync, readFileSync } from 'node:fs';

/**
 * The daemon end to end over a real Unix socket - server, client and protocol
 * together - with a fake pty factory in place of node-pty: the shells are
 * scripted, everything else is the real thing. These are its remote host
 * cases (the host ops, usage, chats, d0 browser and language servers the
 * remote runtime passes in - Pro); the rest is core's
 * src/main/daemon/daemon-server.test.ts. The entry (daemon-main.ts)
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
    // A remote daemon of the app always runs Pro's extension.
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

describe('host ops over the socket', () => {
  const remote = async () => {
    const root = mkdtempSync(join(tmpdir(), 'd0ops-'));
    scratch.push(root);
    const hostOps = createHostOps({
      home: root,
      root: join(root, '.double0'),
      env: () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin' }),
      // The host is Linux: per-folder watches (see host-watch.test.ts).
      watch: { platform: 'linux', maxUserWatches: 100_000 },
    });
    const started = await start({ extraCaps: REMOTE_CAPS, hostOps });
    return { ...started, root };
  };
  const collect = (c: DaemonClient): HostOpEvent[] => {
    const evs: HostOpEvent[] = [];
    c.onHostOpEvent((ev) => evs.push(ev));
    return evs;
  };

  it('streams an exec in order - every output piece before its exit - to the connection that asked', async () => {
    if (process.platform === 'win32') return;
    const { socketPath, root } = await remote();
    const c = await connect(socketPath);
    const other = await connect(socketPath);
    const mine = collect(c);
    const theirs = collect(other);
    // Past one piece (64 KiB), so the output arrives in several events.
    const started = await c.call<{ started: boolean }>('exec', {
      execId: 'x1',
      cwd: root,
      file: 'sh',
      args: ['-c', 'head -c 200000 /dev/zero | tr "\\0" a; echo; echo oops >&2; exit 3'],
    });
    expect(started).toMatchObject({ started: true });
    await vi.waitFor(() => expect(mine.some((e) => e.type === 'exec-exit')).toBe(true));
    const exitAt = mine.findIndex((e) => e.type === 'exec-exit');
    expect(exitAt).toBe(mine.length - 1);
    const out = mine
      .filter((e) => e.type === 'exec-out' && e.stream === 'out')
      .map((e) => (e as { data: string }).data);
    expect(out.length).toBeGreaterThan(1);
    expect(out.join('')).toBe(`${'a'.repeat(200000)}\n`);
    expect(mine[exitAt]).toMatchObject({ type: 'exec-exit', execId: 'x1', code: 3 });
    expect(theirs).toEqual([]);
  });

  it('lets terminal output through while a file transfer streams', async () => {
    const { socketPath, root, ptys } = await remote();
    const c = await connect(socketPath);
    const order: string[] = [];
    c.onHostOpEvent((ev) => order.push(ev.type));
    c.onEvent((ev) => {
      if (ev.type === 'data') order.push('data');
    });
    expect(await c.call('spawn', spawnReq('t1'))).toBe(true);
    const big = join(root, 'big.bin');
    writeFileSync(big, Buffer.alloc(3 * 1024 * 1024, 7));
    const reply = await c.call<{ transfer: { transferId: string; size: number } }>('fsOp', {
      method: 'readFile',
      path: big,
    });
    expect(reply.transfer.size).toBe(3 * 1024 * 1024);
    // The shell speaks while the chunks go out.
    ptys[0].emit('typed');
    await vi.waitFor(() => expect(order).toContain('transfer-end'));
    const firstChunk = order.indexOf('transfer-chunk');
    const end = order.indexOf('transfer-end');
    expect(order.indexOf('data')).toBeGreaterThan(-1);
    // The terminal's chunk did not wait for the whole transfer.
    expect(order.indexOf('data')).toBeLessThan(end);
    expect(order.slice(firstChunk, end).filter((t) => t === 'transfer-chunk')).toHaveLength(12);
  });

  it('refuses every host op to a client of another build', async () => {
    const { socketPath, root } = await remote();
    const old = await connect(socketPath, { buildId: 'build-0' });
    await expect(old.call('fsOp', { method: 'stat', path: root })).rejects.toThrow('stale');
    await expect(
      old.call('exec', { execId: 'x2', cwd: root, file: 'true', args: [] }),
    ).rejects.toThrow('stale');
    // A guard failure is an error reply, never a dropped connection.
    const c = await connect(socketPath);
    await expect(c.call('fsOp', { method: 'stat', path: 'relative' })).rejects.toThrow('bad args');
    expect(await c.call('list')).toEqual([]);
  });

  it('reports a burst of changes under a watched folder as one debounced event', async () => {
    const { socketPath, root } = await remote();
    const c = await connect(socketPath);
    const evs = collect(c);
    const r = await c.call<{ ok: { mode: string } }>('watch', {
      watchId: 'w1',
      root,
      kind: 'tree',
    });
    expect(r.ok.mode).toBe('native');
    // macOS delivers a fresh watcher's first events a moment late.
    await new Promise((res) => setTimeout(res, 150));
    for (let i = 0; i < 20; i++) writeFileSync(join(root, `f${i}.txt`), 'x');
    const paths = (): string[] =>
      evs.filter((e) => e.type === 'fs-changed').flatMap((e) => (e as { paths: string[] }).paths);
    // An event right after the watcher starts can be lost on macOS: until the
    // first change arrives, the last file is written again (never after, so
    // the burst count below stays the burst's).
    let n = 0;
    await vi.waitFor(
      () => {
        if (!evs.some((e) => e.type === 'fs-changed'))
          writeFileSync(join(root, 'f19.txt'), `x${++n}`);
        expect(paths()).toContain('f19.txt');
      },
      { timeout: 15_000, interval: 150 },
    );
    // Twenty writes, gathered: a handful of events at most, not one per write.
    expect(evs.filter((e) => e.type === 'fs-changed').length).toBeLessThan(10);
    expect(readFileSync(join(root, 'f0.txt'), 'utf8')).toBe('x');
  }, 30_000);

  it('stays up while a host run still works - a commit half done is never killed by the idle exit', async () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'd0idle-'));
    scratch.push(root);
    const hostOps = createHostOps({
      home: root,
      root: join(root, '.double0'),
      env: () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin' }),
    });
    const { socketPath, onExit } = await start({
      extraCaps: REMOTE_CAPS,
      hostOps,
      idleGraceMs: 30,
    });
    const c = await connect(socketPath);
    await c.call('exec', { execId: 'x9', cwd: root, file: 'sleep', args: ['0.4'] });
    // The client drops mid-run: nothing else keeps the daemon up.
    c.close();
    await new Promise((r) => setTimeout(r, 200));
    expect(onExit).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onExit).toHaveBeenCalledWith('idle'), { timeout: 3000 });
  });

  it('forwards a loopback port to the connection that opened it, beside a blocked chain', async () => {
    const accepted: import('node:net').Socket[] = [];
    const echo = createServer((sock) => {
      accepted.push(sock);
      sock.pipe(sock);
    });
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()));
    const address = echo.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      // A spawn that takes its time holds the ordered chain...
      let release: () => void = () => {};
      const blocked = new Promise<void>((r) => (release = r));
      const root = mkdtempSync(join(tmpdir(), 'd0fwd-'));
      scratch.push(root);
      const hostOps = createHostOps({
        home: root,
        root: join(root, '.double0'),
        env: () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin' }),
      });
      const { socketPath } = await start({
        extraCaps: REMOTE_CAPS,
        hostOps,
        prepareSpawn: async (req) => {
          await blocked;
          return req;
        },
      });
      const c = await connect(socketPath);
      const other = await connect(socketPath);
      expect(c.supports('forward')).toBe(true);
      const mine = collect(c);
      const theirs = collect(other);
      const spawning = c.call('spawn', spawnReq('t1'));
      // ...and the page's bytes still go through.
      expect(await c.call('forwardOpen', { streamId: 'fw1', port })).toEqual({ ok: true });
      c.cast('forwardData', { streamId: 'fw1', data: Buffer.from('hello').toString('base64') });
      await vi.waitFor(() =>
        expect(mine).toContainEqual({
          type: 'forward-data',
          streamId: 'fw1',
          data: Buffer.from('hello').toString('base64'),
        }),
      );
      expect(theirs).toEqual([]);
      release();
      expect(await spawning).toBe(true);
      // A client of another build forwards nothing - its casts are ignored.
      const old = await connect(socketPath, { buildId: 'build-0' });
      await expect(old.call('forwardOpen', { streamId: 'fw2', port })).rejects.toThrow('stale');
    } finally {
      // A server's close waits for its connections: the stream is still open.
      for (const sock of accepted) sock.destroy();
      await new Promise<void>((r) => echo.close(() => r()));
    }
  });

  it('prepares a spawn only for a new terminal - never over a live one', async () => {
    const prepareSpawn = vi.fn((req: HostSpawnRequest) => ({ ...req, args: ['-l'] }));
    const { socketPath, ptys } = await start({ prepareSpawn });
    const c = await connect(socketPath);
    expect(await c.call('spawn', spawnReq('t1'))).toBe(true);
    expect(prepareSpawn).toHaveBeenCalledTimes(1);
    expect(ptys).toHaveLength(1);
    // A re-adopt asks to spawn the live id again: nothing is prepared (the
    // launch script and the usage capture of the live shell stay).
    expect(await c.call('spawn', spawnReq('t1'))).toBe(false);
    expect(prepareSpawn).toHaveBeenCalledTimes(1);
  });
});

describe('usage and the search index over the socket', () => {
  const remoteWithUsage = async () => {
    const root = mkdtempSync(join(tmpdir(), 'd0use-'));
    scratch.push(root);
    const captures = join(root, '.double0', 'agent-usage', 'captures');
    mkdirSync(captures, { recursive: true });
    const usage = createHostUsage({
      dir: captures,
      home: root,
      env: () => ({ PATH: '/usr/bin' }),
      appVersion: '0.7.0',
      live: false,
    });
    const hostOps = createHostOps({
      home: root,
      root: join(root, '.double0'),
      env: () => ({ PATH: '/usr/bin' }),
      usage,
    });
    const started = await start({ extraCaps: PRO_CAPS, hostOps, hostEvents: usage });
    return { ...started, root, captures, usage };
  };

  it("sends the host's usage news to every client of its build, never to an older one", async () => {
    const { socketPath, captures, usage } = await remoteWithUsage();
    const a = await connect(socketPath);
    const b = await connect(socketPath);
    const old = await connect(socketPath, { buildId: 'build-0' });
    const seen = new Map<DaemonClient, HostOpEvent[]>();
    for (const c of [a, b, old]) {
      const evs: HostOpEvent[] = [];
      c.onHostOpEvent((ev) => evs.push(ev));
      seen.set(c, evs);
    }
    writeFileSync(
      join(captures, usageCaptureFileName('conversation:r1')),
      `${USAGE_CAPTURE_HEADER}\nclaude\n\n/w\n{}`,
    );
    usage.scan();
    await vi.waitFor(() => expect(seen.get(b)).toHaveLength(1));
    expect(seen.get(a)).toEqual([
      expect.objectContaining({ type: 'usage', ptyId: 'conversation:r1' }),
    ]);
    await settle();
    expect(seen.get(old)).toEqual([]);
    // A client attaching later asks for what the host holds.
    expect(await a.call('usageList', {})).toEqual({
      captures: [expect.objectContaining({ ptyId: 'conversation:r1' })],
    });
    // An older app attached to drain runs nothing on the host.
    await expect(old.call('usageList', {})).rejects.toThrow(/stale/);
  });

  it('walks a project for the search index in one call', async () => {
    const { socketPath, root } = await remoteWithUsage();
    mkdirSync(join(root, 'proj', 'src'), { recursive: true });
    writeFileSync(join(root, 'proj', 'src', 'app.ts'), '');
    const c = await connect(socketPath);
    expect(await c.call('fsIndex', { root: join(root, 'proj'), max: 100 })).toEqual({
      files: ['src/app.ts'],
      truncated: false,
    });
    await expect(c.call('fsIndex', { root: 'proj', max: 100 })).rejects.toThrow(/bad args/);
  });

  it('refuses the calls on a daemon that does not announce them (an older host build)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'd0old-'));
    scratch.push(root);
    const hostOps = createHostOps({ home: root, root, env: () => ({}) });
    // The core's caps without `index`, and none of Pro's (no `usage`).
    const before = REMOTE_CAPS.filter((cap) => cap !== 'index');
    const { socketPath } = await start({ extraCaps: before, hostOps });
    const c = await connect(socketPath);
    await expect(c.call('usageList', {})).rejects.toThrow();
    await expect(c.call('fsIndex', { root, max: 5 })).rejects.toThrow();
  });
});

describe('chats and d0 browser on a remote host, over the socket', () => {
  const SID = '6b1f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';

  async function remoteChats() {
    const { ChatHost } = await import('../main/agent-chat/chat-host');
    const { startTestAgent } = await import('../main/agent-chat/test-agent');
    const root = mkdtempSync(join(tmpdir(), 'd0rc-'));
    scratch.push(root);
    const envs: NodeJS.ProcessEnv[] = [];
    const chats = new ChatHost({
      root: join(root, 'agent-chats'),
      hostEnv: () => ({ PATH: '/home/emmaw/.local/bin:/usr/bin', HOME: '/home/emmaw' }),
      connect: (_c, _cwd, env) => {
        envs.push(env);
        return startTestAgent().transport;
      },
    });
    const hostOps = createHostOps({ home: root, root, env: () => ({ PATH: '/usr/bin' }) });
    const started = await start({ extraCaps: PRO_CAPS, chats, hostOps });
    return { ...started, root, chats, envs };
  }

  it('pages a chat log with a 5 MB attachments chunk, every reply under the frame cap', async () => {
    const { socketPath, root } = await remoteChats();
    const dir = join(root, 'agent-chats', SID);
    mkdirSync(dir, { recursive: true });
    const big = JSON.stringify({
      type: 'CUSTOM',
      name: 'double0.attachments',
      value: { images: ['A'.repeat(5_000_000)] },
      timestamp: 1,
    });
    const small = (n: number) =>
      JSON.stringify({ type: 'TEXT_MESSAGE_CONTENT', delta: `m${n}`, timestamp: 1 });
    const lines = [small(0), big, ...Array.from({ length: 2000 }, (_, i) => small(i + 1))];
    writeFileSync(join(dir, 'chunks.jsonl'), `${lines.join('\n')}\n`);
    const c = await connect(socketPath);
    const types: string[] = [];
    let offset = 0;
    let pages = 0;
    for (;;) {
      const page = await c.call<{
        chunks: Array<{ type: string }>;
        next: number | null;
        size: number;
      }>('chatReadLog', { sessionId: SID, offset, maxBytes: 64 * 1024 });
      pages += 1;
      types.push(...page.chunks.map((ch) => ch.type));
      if (page.next === null) break;
      offset = page.next;
    }
    // Everything arrived, in order, in more than one page - and the socket
    // (with every terminal on it) survived the big one.
    expect(types).toHaveLength(lines.length);
    expect(types[1]).toBe('CUSTOM');
    expect(pages).toBeGreaterThan(2);
    expect(c.closed).toBe(false);
    await expect(c.call('chatReadLog', { sessionId: '../x', offset: 0 })).rejects.toThrow(
      'bad args',
    );
  });

  it("runs a host chat on the host's env and refuses a launch that does not ask for it", async () => {
    const { socketPath, envs } = await remoteChats();
    const c = await connect(socketPath);
    const launch = { command: 'test-agent --acp', cwd: '/repo', env: { FOO: 'bar' } };
    await expect(c.call('chatOpen', { sessionId: SID, launch })).rejects.toThrow(
      'host env required',
    );
    expect(envs).toEqual([]);
    expect(
      await c.call('chatOpen', { sessionId: SID, launch: { ...launch, envFrom: 'host' } }),
    ).toBe(true);
    await vi.waitFor(() => expect(envs).toHaveLength(1));
    expect(envs[0]).toEqual({
      PATH: '/home/emmaw/.local/bin:/usr/bin',
      HOME: '/home/emmaw',
      FOO: 'bar',
    });
  });

  it('refuses the chat ops on a daemon with no chat root, and the new ones on one without the cap', async () => {
    const root = mkdtempSync(join(tmpdir(), 'd0nc-'));
    scratch.push(root);
    const hostOps = createHostOps({ home: root, root, env: () => ({}) });
    const { socketPath } = await start({
      // The core's remote caps only: no `chats`, no `browser`.
      extraCaps: REMOTE_CAPS,
      hostOps,
    });
    const c = await connect(socketPath);
    await expect(c.call('chatLive')).rejects.toThrow('no chats');
    await expect(c.call('chatReadLog', { sessionId: SID, offset: 0 })).rejects.toThrow(
      /capability chats/,
    );
    await expect(
      c.call('browserReply', { reqId: 'a1b2c3d4-0000', response: { code: 3 } }),
    ).rejects.toThrow(/capability browser/);
  });

  it('unpacks a relayed agent archive sent with transferPut, never for another build', async () => {
    const root = mkdtempSync(join(tmpdir(), 'd0ci-'));
    scratch.push(root);
    const installs: Array<{ id: string; body: string | null }> = [];
    const hostOps = createHostOps({ home: root, root, env: () => ({}) });
    const { socketPath: sock } = await start({
      extraCaps: PRO_CAPS,
      hostOps,
      chatInstall: async (a, take) => {
        const body = take(a.transferId);
        installs.push({ id: a.agentId, body: body?.toString() ?? null });
        return { command: `/home/emmaw/.double0/agents/bin/${a.agentId}/${a.version}/kimi` };
      },
    });
    const c = await connect(sock);
    await c.call('transferPut', {
      transferId: 'ar1',
      seq: 0,
      data: Buffer.from('archive').toString('base64'),
    });
    const args = {
      agentId: 'kimi',
      version: '1.0',
      transferId: 'ar1',
      archive: 'tar',
      sha256: null,
      cmd: 'kimi',
      args: [],
    };
    expect(await c.call('chatInstall', args)).toEqual({
      command: '/home/emmaw/.double0/agents/bin/kimi/1.0/kimi',
    });
    expect(installs).toEqual([{ id: 'kimi', body: 'archive' }]);
    const old = await connect(sock, { buildId: 'build-0' });
    await expect(old.call('chatInstall', args)).rejects.toThrow('stale');
    await expect(c.call('chatInstall', { ...args, cmd: '../../x' })).rejects.toThrow('bad args');
  });

  it('sends a d0 browser request to every client of its build and takes the first real answer', async () => {
    const { createHostBrowser, hostBrowserKey } = await import('./host-browser');
    const { tokenFor } = await import('../main/browser/agent-token');
    const { connect: netConnect } = await import('node:net');
    const root = mkdtempSync(join(tmpdir(), 'd0hb-'));
    scratch.push(root);
    const browser = createHostBrowser({
      root,
      socketPath: join(root, 'b.sock'),
      holds: (id) => id === 'conversation:a',
      hostName: 'build-box',
      binDir: () => null,
    });
    const hostOps = createHostOps({ home: root, root, env: () => ({}) });
    const { socketPath } = await start({ extraCaps: PRO_CAPS, hostOps, browser });
    await browser.listening;
    const a = await connect(socketPath);
    const b = await connect(socketPath);
    const old = await connect(socketPath, { buildId: 'build-0' });
    const seen = new Map<DaemonClient, HostOpEvent[]>();
    for (const cl of [a, b, old]) {
      const evs: HostOpEvent[] = [];
      cl.onHostOpEvent((ev) => evs.push(ev));
      seen.set(cl, evs);
    }
    const answer = new Promise<{ code: number; out?: string }>((resolve) => {
      const sock = netConnect(join(root, 'b.sock'));
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('connect', () =>
        sock.write(
          `${JSON.stringify({ v: 1, token: tokenFor(hostBrowserKey(root), 'conversation:a'), cmd: 'tabs', args: [], flags: {} })}\n`,
        ),
      );
      sock.on('data', (d: string) => (buf += d));
      sock.on('end', () => resolve(JSON.parse(buf)));
    });
    await vi.waitFor(() => expect(seen.get(b)).toHaveLength(1));
    expect(seen.get(a)).toHaveLength(1);
    await settle();
    // An older app attached to drain is never asked.
    expect(seen.get(old)).toEqual([]);
    const reqId = (seen.get(a)![0] as unknown as { reqId: string }).reqId;
    expect(await a.call('browserReply', { reqId, response: { code: 3 } })).toEqual({ ok: true });
    expect(await b.call('browserReply', { reqId, response: { code: 0, out: 'tab 1' } })).toEqual({
      ok: true,
    });
    expect(await answer).toEqual({ code: 0, out: 'tab 1' });
    await expect(old.call('browserReply', { reqId, response: { code: 0 } })).rejects.toThrow(
      'stale',
    );
    browser.close();
  });
});

describe('language servers on a remote host, over the socket', () => {
  const ID_A = '0f6c2b1e-9b3c-4a55-8f2e-1d3c4b5a6e7f';
  const ID_B = '1a6c2b1e-9b3c-4a55-8f2e-1d3c4b5a6e7f';

  /** A `gopls` on the host's PATH that echoes each message's `seq` back. */
  async function remoteWithLsp(caps: readonly string[] = REMOTE_CAPS) {
    const root = mkdtempSync(join(tmpdir(), 'd0lsp-'));
    scratch.push(root);
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'gopls'),
      `#!${process.execPath}
let buf = Buffer.alloc(0);
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const end = buf.indexOf('\\r\\n\\r\\n');
    if (end < 0) return;
    const len = Number(/Content-Length: (\\d+)/i.exec(buf.subarray(0, end).toString())[1]);
    if (buf.length < end + 4 + len) return;
    const msg = JSON.parse(buf.subarray(end + 4, end + 4 + len).toString());
    buf = buf.subarray(end + 4 + len);
    const out = Buffer.from(JSON.stringify({ seq: msg.seq, pid: process.pid }));
    process.stdout.write('Content-Length: ' + out.length + '\\r\\n\\r\\n');
    process.stdout.write(out);
  }
});
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    const { createHostLsp } = await import('./host-lsp');
    const lsp = createHostLsp({
      root: join(root, '.double0'),
      nodePath: process.execPath,
      env: () => ({ PATH: `${bin}:/usr/bin:/bin`, HOME: root }),
      killGraceMs: 300,
    });
    const hostOps = createHostOps({ home: root, root: join(root, '.double0'), env: () => ({}) });
    const started = await start({ extraCaps: caps, hostOps, lsp });
    return { ...started, root, lsp };
  }

  const open = (root: string, lspId: string) => ({
    lspId,
    kind: 'path',
    languageId: 'go',
    bin: 'gopls',
    args: [],
    root,
  });

  const messagesOf = (c: DaemonClient): Array<{ lspId: string; seq: number; pid: number }> => {
    const out: Array<{ lspId: string; seq: number; pid: number }> = [];
    c.onHostOpEvent((ev) => {
      if (ev.type === 'lsp-message') out.push({ lspId: ev.lspId, ...JSON.parse(ev.message) });
    });
    return out;
  };

  it('keeps lspSend in order and answers only the connection that opened the server', async () => {
    const { socketPath, root } = await remoteWithLsp();
    const a = await connect(socketPath);
    const b = await connect(socketPath);
    const seenA = messagesOf(a);
    const seenB = messagesOf(b);
    expect(await a.call('lspOpen', open(root, ID_A))).toMatchObject({ ok: true });
    // didChange before the completion behind it: 40 casts arrive in order.
    for (let seq = 0; seq < 40; seq++) {
      a.cast('lspSend', { lspId: ID_A, message: JSON.stringify({ seq }) });
    }
    await vi.waitFor(() => expect(seenA).toHaveLength(40), { timeout: 5000 });
    expect(seenA.map((m) => m.seq)).toEqual(Array.from({ length: 40 }, (_, i) => i));
    // Another connection cannot write to it, and hears nothing of it.
    b.cast('lspSend', { lspId: ID_A, message: JSON.stringify({ seq: 99 }) });
    await settle();
    expect(seenA).toHaveLength(40);
    expect(seenB).toEqual([]);
  });

  it("kills a connection's servers when it goes, and only its own", async () => {
    const { socketPath, root, lsp } = await remoteWithLsp();
    const a = await connect(socketPath);
    const b = await connect(socketPath);
    const pidA = ((await a.call('lspOpen', open(root, ID_A))) as { pid: number }).pid;
    const pidB = ((await b.call('lspOpen', open(root, ID_B))) as { pid: number }).pid;
    expect(lsp.count()).toBe(2);
    a.close();
    await vi.waitFor(() => expect(() => process.kill(pidA, 0)).toThrow(), { timeout: 5000 });
    expect(lsp.count()).toBe(1);
    expect(() => process.kill(pidB, 0)).not.toThrow();
  });

  it('runs nothing for a stale client and refuses the calls on a daemon without `lsp`', async () => {
    const { socketPath, root } = await remoteWithLsp();
    const old = await connect(socketPath, { buildId: 'build-0' });
    await expect(old.call('lspOpen', open(root, ID_A))).rejects.toThrow(/stale/);

    const older = await remoteWithLsp(REMOTE_CAPS.filter((cap) => cap !== 'lsp'));
    const c = await connect(older.socketPath);
    await expect(c.call('lspOpen', open(older.root, ID_A))).rejects.toThrow();
    expect(older.lsp.count()).toBe(0);
  });
});
