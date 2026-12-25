import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PtyHost, type HostPty, type PtySpawnOptions } from '../../src/main/pty-host';
import { DaemonClient } from '../../src/main/daemon/daemon-client';
import { startDaemonServer, type DaemonServer } from '../../src/main/daemon/daemon-server';
import { daemonLayout } from '../../src/main/daemon/daemon-paths';
import {
  BRIDGE_READY,
  BRIDGE_TOKEN,
  runConnect,
  runProbe,
  runShutdownIdle,
  runStart,
  swapHelloToken,
  type ModeContext,
} from './daemon-modes';
import { PROTOCOL_VERSION, REMOTE_CAPS } from '../../src/main/daemon/protocol';
import { resolveRemoteSpawn } from './remote-spawn';
import { readDirOnHost } from './remote-fs';
import { skipUntilReady } from '../main/hosts/ssh-bridge';

/**
 * `daemon.js start | connect | probe | shutdown-idle`
 * over a real Unix socket: the modes are the real ones, the daemon they
 * start is the real server in this process with a scripted pty factory - the
 * shape `start` launches detached on a host.
 */

type Spawned = { file: string; args: string[]; opts: PtySpawnOptions };

function fakePty(spawned: Spawned[]) {
  return (file: string, args: string[], opts: PtySpawnOptions): HostPty => {
    spawned.push({ file, args, opts });
    let exit: (e: { exitCode: number }) => void = () => undefined;
    return {
      cols: opts.cols,
      rows: opts.rows,
      process: 'bash',
      onData: () => undefined,
      onExit: (cb) => {
        exit = cb;
      },
      write: () => undefined,
      resize: () => undefined,
      kill: () => setImmediate(() => exit({ exitCode: 0 })),
      pause: () => undefined,
      resume: () => undefined,
    };
  };
}

let home: string;
let servers: DaemonServer[];
let spawned: Spawned[];

beforeEach(() => {
  // Short, so the socket path fits without the /tmp fallback folder.
  home = mkdtempSync('/tmp/d0m-');
  servers = [];
  spawned = [];
});

afterEach(async () => {
  for (const s of servers) await s.close().catch(() => undefined);
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

/** What `start` launches detached on a host, run in this process. */
function serveInProcess(args: string[]): void {
  const get = (f: string): string => args[args.indexOf(f) + 1];
  const server = startDaemonServer({
    socketPath: get('--socket'),
    token: readFileSync(get('--token-file'), 'utf8').trim(),
    buildId: get('--build-id'),
    appVersion: get('--app-version'),
    host: new PtyHost(fakePty(spawned)),
    extraCaps: args.includes('--remote') ? REMOTE_CAPS : [],
    fsReadDir: (a) => readDirOnHost(a, home),
    prepareSpawn: (req) =>
      resolveRemoteSpawn(req, {
        env: { HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/sh' },
        home,
        platform: 'linux',
        accountShell: null,
        isDir: (p) => {
          try {
            return statSync(p).isDirectory();
          } catch {
            return false;
          }
        },
        exists: (p) => p === '/bin/sh',
      }),
    idleGraceMs: 60_000,
    onExit: () => undefined,
  });
  servers.push(server);
}

const ctx = (argv: string[], over: Partial<ModeContext> = {}): ModeContext => ({
  argv,
  env: {},
  home,
  bundlePath: join(home, '.double0', 'runtime', 'b', 'daemon-remote.js'),
  execPath: process.execPath,
  spawnServe: serveInProcess,
  startTimeoutMs: 3000,
  pollMs: 10,
  ...over,
});

describe('start', () => {
  it('starts the daemon of its build once, in private folders, and finds it the second time', async () => {
    const first = await runStart(ctx(['--build', '0.6.4-abc', '--app-version', '0.6.4']));
    expect(first).toMatchObject({ ok: true, build: '0.6.4-abc', started: true });
    expect(first.socket).toBe(join(home, '.double0', 'daemon', 'daemon-v1-0.6.4-abc.sock'));
    expect(first.sockets).toEqual(['daemon-v1-0.6.4-abc.sock']);
    // The token never leaves the host, and nobody else on it may read it.
    expect(statSync(join(home, '.double0')).mode & 0o077).toBe(0);
    expect(statSync(join(home, '.double0', 'daemon')).mode & 0o077).toBe(0);
    expect(statSync(join(home, '.double0', 'daemon', 'token')).mode & 0o777).toBe(0o600);
    const again = await runStart(ctx(['--build', '0.6.4-abc']));
    expect(again).toMatchObject({ started: false, pid: first.pid });
    expect(servers).toHaveLength(1);
  });

  it('starts the daemon with a chat root under ~/.double0', async () => {
    const seen: string[][] = [];
    await runStart(
      ctx(['--build', 'b'], {
        spawnServe: (args) => {
          seen.push(args);
          serveInProcess(args);
        },
      }),
    );
    const args = seen[0];
    expect(args[args.indexOf('--chat-root') + 1]).toBe(join(home, '.double0', 'agent-chats'));
  });

  it('honours DOUBLE0_HOME', async () => {
    const elsewhere = join(home, 'state');
    const r = await runStart(ctx(['--build', 'b'], { env: { DOUBLE0_HOME: elsewhere } }));
    expect(r.socket.startsWith(join(elsewhere, 'daemon'))).toBe(true);
  });

  it('refuses a ~/.double0 that is a symlink (another user could own the target)', async () => {
    mkdirSync(join(home, 'other'));
    symlinkSync(join(home, 'other'), join(home, '.double0'));
    await expect(runStart(ctx(['--build', 'b']))).rejects.toThrow(/symlink/);
    expect(servers).toHaveLength(0);
  });

  it('closes a group- or other-readable ~/.double0 before writing the token', async () => {
    mkdirSync(join(home, '.double0'), { mode: 0o755 });
    await runStart(ctx(['--build', 'b']));
    expect(lstatSync(join(home, '.double0')).mode & 0o077).toBe(0);
  });

  it('replaces a dead socket file its build left behind', async () => {
    await runStart(ctx(['--build', 'b']));
    await servers[0].close();
    servers.length = 0;
    // A crashed daemon's file: nobody listens behind it.
    const dead = createServer();
    const path = join(home, '.double0', 'daemon', 'daemon-v1-b.sock');
    rmSync(path, { force: true });
    await new Promise<void>((r) => dead.listen(path, r));
    await new Promise<void>((r) => {
      // Close without unlinking, as a killed process leaves it.
      (dead as unknown as { _handle: { close: () => void } })._handle.close();
      r();
    });
    const r = await runStart(ctx(['--build', 'b']));
    expect(r.started).toBe(true);
  });

  it("removes any build's dead socket, so no drain bridge fails on it at every connect", async () => {
    await runStart(ctx(['--build', 'b']));
    const dir = join(home, '.double0', 'daemon');
    // An older build's daemon that was killed: its file stays, nobody listens
    // (a clean close would unlink it - a SIGKILLed process cannot).
    const path = join(dir, 'daemon-v1-old-build.sock');
    spawnSync(process.execPath, [
      '-e',
      `require('net').createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, 'SIGKILL'))`,
    ]);
    expect(existsSync(path)).toBe(true);
    const r = await runStart(ctx(['--build', 'b']));
    expect(existsSync(path)).toBe(false);
    expect(r.sockets).toEqual(['daemon-v1-b.sock']);
    // The live daemon of this build kept its socket.
    expect(r.started).toBe(false);
  });

  it('sweeps an old runtime with no socket but never the current build', async () => {
    const runtime = join(home, '.double0', 'runtime');
    for (const b of ['b', 'ancient']) {
      mkdirSync(join(runtime, b), { recursive: true });
      writeFileSync(
        join(runtime, b, 'manifest.json'),
        JSON.stringify({
          build: b,
          appVersion: '0.6.4',
          platform: 'linux-x64',
          libc: 'glibc',
          nodeVersion: 'v24.22.2',
          nodeSource: 'managed',
          bundleSha256: 'f'.repeat(64),
          installedAt: 0,
        }),
      );
    }
    const later = Date.now() + 4 * 24 * 60 * 60 * 1000;
    await runStart(
      ctx(['--build', 'b'], { now: () => later, startTimeoutMs: Number.MAX_SAFE_INTEGER }),
    );
    expect(() => statSync(join(runtime, 'ancient'))).toThrow();
    expect(statSync(join(runtime, 'b')).isDirectory()).toBe(true);
  });
});

/** A client over `connect`'s stdio, as the laptop's ssh bridge sees it. */
function bridgeStreams() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let err = '';
  stderr.on('data', (c) => {
    err += c.toString();
  });
  let raw = '';
  stdout.on('data', (c) => {
    raw += c.toString();
  });
  const stream = Duplex.from({ readable: stdout.pipe(skipUntilReady()), writable: stdin });
  return { io: { stdin, stdout, stderr }, stream, stderr: () => err, raw: () => raw };
}

describe('connect', () => {
  it('bridges to the daemon with the host token swapped into the hello', async () => {
    const b = bridgeStreams();
    const exit = runConnect(ctx(['--build', 'b', '--app-version', '0.6.4']), b.io);
    const client = await DaemonClient.connectOver(
      b.stream,
      { token: BRIDGE_TOKEN, appVersion: '0.6.4', buildId: 'b' },
      { timeoutMs: 3000 },
    );
    // The placeholder got through: the host's token stood in for it.
    expect(client.welcome.ok).toBe(true);
    expect(client.welcome.caps).toEqual(expect.arrayContaining(['ping', 'remote', 'fs']));
    expect(b.raw().startsWith(BRIDGE_READY)).toBe(true);
    // A plain shell is resolved on the host: its shell, its folder.
    expect(
      await client.call('spawn', {
        id: 't1',
        file: '',
        args: [],
        cwd: '~',
        env: { TERM_PROGRAM: 'double0' },
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        markerDriven: false,
        hostShell: true,
      }),
    ).toBe(true);
    expect(spawned[0].file).toBe('/bin/sh');
    expect(spawned[0].args).toEqual(['-l']);
    expect(spawned[0].opts.cwd).toBe(home);
    expect(spawned[0].opts.env.TERM_PROGRAM).toBe('double0');
    expect(await client.call('fsReadDir', { path: '~', dirsOnly: true })).toMatchObject({
      path: expect.stringContaining('d0m-'),
    });
    // stdin EOF (ssh going away) ends the bridge cleanly.
    b.io.stdin.end();
    expect(await exit).toBe(0);
  });

  it('cannot authenticate without the host token: a wrong placeholder still gets swapped, a missing hello does not', async () => {
    const b = bridgeStreams();
    void runConnect(ctx(['--build', 'b']), b.io);
    // A hello's token is ALWAYS the host's after the bridge - ssh authenticated.
    await expect(
      DaemonClient.connectOver(
        b.stream,
        { token: 'guess', appVersion: '0.6.4', buildId: 'b' },
        { timeoutMs: 3000 },
      ),
    ).resolves.toBeDefined();
    const c = bridgeStreams();
    const exit = runConnect(ctx(['--build', 'b']), c.io);
    await new Promise((r) => setTimeout(r, 50));
    // Not a hello: forwarded as is and refused by the daemon (first frame must be hello).
    c.io.stdin.write('{"t":"call","req":1,"op":"list","args":{}}\n');
    expect(await exit).toBe(0);
    expect(c.raw()).toContain('"ok":false');
  });

  it("exits 2 with a double0-remote line when another build's socket is dead", async () => {
    await runStart(ctx(['--build', 'b']));
    const b = bridgeStreams();
    const code = await runConnect(
      ctx(['--build', 'b', '--socket-name', 'daemon-v1-gone.sock']),
      b.io,
    );
    expect(code).toBe(2);
    expect(b.stderr()).toMatch(/^double0-remote: socket: .*ENOENT/m);
  });

  it('refuses a socket name that is not a daemon socket', async () => {
    const b = bridgeStreams();
    const code = await runConnect(ctx(['--build', 'b', '--socket-name', '../token']), b.io);
    expect(code).toBe(3);
    expect(b.stderr()).toMatch(/^double0-remote: start: not a daemon socket/m);
  });
});

describe('probe and shutdown-idle', () => {
  it("reports the facts of the runtime's own Node", () => {
    const p = runProbe({ env: { SHELL: '/bin/bash' }, home: '/home/emmaw' });
    expect(p).toMatchObject({ home: '/home/emmaw', shell: '/bin/bash', node: process.version });
    expect(typeof p.nodeAbi).toBe('number');
  });

  it("asks an older build's empty daemon to exit and leaves one with terminals", async () => {
    const layout = daemonLayout({
      userData: join(home, '.double0'),
      platform: process.platform,
      shortTmpDir: '/tmp',
      join,
    });
    await runStart(ctx(['--build', 'new']));
    await runStart(ctx(['--build', 'old-empty']));
    await runStart(ctx(['--build', 'old-busy']));
    const busy = await DaemonClient.connect(layout.socketPath(PROTOCOL_VERSION, 'old-busy'), {
      token: readFileSync(layout.tokenPath, 'utf8').trim(),
      appVersion: '0.6.4',
      buildId: 'old-busy',
    });
    await busy.call('spawn', {
      id: 'kept',
      file: '/bin/sh',
      args: [],
      cwd: home,
      env: {},
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      markerDriven: false,
    });
    busy.close();
    const r = await runShutdownIdle(ctx(['--build', 'new']));
    expect(r.stopped).toEqual(['daemon-v1-old-empty.sock']);
  });

  it('leaves an empty older daemon alone while another laptop of that build is attached', async () => {
    const layout = daemonLayout({
      userData: join(home, '.double0'),
      platform: process.platform,
      shortTmpDir: '/tmp',
      join,
    });
    await runStart(ctx(['--build', 'new']));
    await runStart(ctx(['--build', 'old-attached']));
    // James's laptop still runs the older build: its daemon is its own, with
    // no terminal right now.
    const laptop = await DaemonClient.connect(layout.socketPath(PROTOCOL_VERSION, 'old-attached'), {
      token: readFileSync(layout.tokenPath, 'utf8').trim(),
      appVersion: '0.6.3',
      buildId: 'old-attached',
    });
    try {
      const r = await runShutdownIdle(ctx(['--build', 'new']));
      expect(r.stopped).toEqual([]);
    } finally {
      laptop.close();
    }
    await vi.waitFor(async () => {
      const r = await runShutdownIdle(ctx(['--build', 'new']));
      expect(r.stopped).toEqual(['daemon-v1-old-attached.sock']);
    });
  });

  it("swaps only a hello's token", () => {
    expect(
      JSON.parse(swapHelloToken('{"t":"hello","token":"bridge","buildId":"b"}', 'secret')),
    ).toEqual({
      t: 'hello',
      token: 'secret',
      buildId: 'b',
    });
    expect(swapHelloToken('{"t":"call"}', 'secret')).toBe('{"t":"call"}');
    expect(swapHelloToken('not json', 'secret')).toBe('not json');
  });
});

describe('the Reword temp sweep', () => {
  it('removes this user s day-old Reword folders and keeps fresh ones and others', async () => {
    const {
      mkdtempSync: mk,
      mkdirSync: md,
      utimesSync,
      existsSync: ex,
      rmSync: rm,
    } = await import('node:fs');
    const { join: j } = await import('node:path');
    const { tmpdir: td } = await import('node:os');
    const { sweepRewordTemps } = await import('./daemon-modes');
    const dir = mk(j(td(), 'd0rw-'));
    try {
      md(j(dir, 'double0-reword-old'));
      md(j(dir, 'double0-reword-new'));
      md(j(dir, 'unrelated'));
      const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      utimesSync(j(dir, 'double0-reword-old'), old, old);
      expect(sweepRewordTemps(Date.now, dir)).toEqual(['double0-reword-old']);
      expect(ex(j(dir, 'double0-reword-new'))).toBe(true);
      expect(ex(j(dir, 'unrelated'))).toBe(true);
    } finally {
      rm(dir, { recursive: true, force: true });
    }
  });
});
