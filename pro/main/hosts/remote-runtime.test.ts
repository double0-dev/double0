import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHostOps,
  MAX_TRANSFER_BYTES,
  type HostOps,
  type OpConnection,
} from '../../daemon/host-ops';
import type { CallOp, HostOpEvent } from '../../../src/main/daemon/protocol';
import type { HostWatcher } from '../../../src/main/host-runtime';
import {
  HostDownError,
  MAX_INCOMING_TRANSFER_BYTES,
  createRemoteRuntime,
  envOverlay,
  unreachableRuntime,
  type HostOpsChannel,
} from './remote-runtime';

/**
 * The remote runtime against the host side's real op handler (host-ops.ts)
 * over an in-memory channel: every call takes the protocol's path (args as
 * JSON, events in order, a reply before its streamed body) but no socket or
 * ssh. What crosses the wire is recorded, so the tests can say what never
 * leaves this machine. Fixture host: build-box, user emmaw.
 */
const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

function hostDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'd0rt-'));
  scratch.push(dir);
  return dir;
}

type Wire = {
  channel: HostOpsChannel;
  calls: { op: CallOp; args: Record<string, unknown> }[];
  drop: () => void;
  reconnect: () => void;
  online: { value: boolean };
  ops: HostOps;
};

function wire(home: string): Wire {
  const bus = new EventEmitter();
  const calls: Wire['calls'] = [];
  const online = { value: true };
  let connId = 1;
  const ops = createHostOps({
    home,
    root: join(home, '.double0'),
    env: () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home }),
    // The host is Linux: per-folder watches (a recursive macOS watcher
    // coalesces a loaded run's events into the root's own name).
    watch: { platform: 'linux', maxUserWatches: 100_000 },
  });
  const conn = (): OpConnection => {
    const id = connId;
    return {
      id,
      // Each event is its own turn, as frames off a socket are.
      emit: (ev: HostOpEvent) =>
        new Promise<void>((r) =>
          setImmediate(() => {
            if (id === connId) bus.emit('ev', JSON.parse(JSON.stringify(ev)));
            r();
          }),
        ),
      get closed() {
        return id !== connId;
      },
    };
  };
  const channel: HostOpsChannel = {
    call: async <T>(op: CallOp, args: Record<string, unknown>): Promise<T> => {
      if (!online.value) throw new HostDownError();
      const sent = JSON.parse(JSON.stringify(args)) as Record<string, unknown>;
      calls.push({ op, args: sent });
      const { result, after } = await ops.handle(op, sent, conn());
      if (after) setImmediate(() => void after());
      return JSON.parse(JSON.stringify(result ?? null)) as T;
    },
    onEvent: (l) => {
      bus.on('ev', l);
      return () => bus.off('ev', l);
    },
    onConnected: (l) => {
      bus.on('connected', l);
      return () => bus.off('connected', l);
    },
    onDisconnected: (l) => {
      bus.on('disconnected', l);
      return () => bus.off('disconnected', l);
    },
  };
  return {
    channel,
    calls,
    online,
    ops,
    drop: () => {
      ops.connectionGone(conn());
      connId += 1;
      online.value = false;
      bus.emit('disconnected');
    },
    reconnect: () => {
      online.value = true;
      bus.emit('connected');
    },
  };
}

describe('exec on the host', () => {
  it('collects a run - exit code, output, stderr - with only the added env on the wire', async () => {
    if (process.platform === 'win32') return;
    const home = hostDir();
    const w = wire(home);
    const rt = createRemoteRuntime('build-box', w.channel);
    const r = await rt.exec(
      'sh',
      ['-c', 'printf "$GIT_TERMINAL_PROMPT-$PWD"; echo bad >&2; exit 2'],
      {
        cwd: home,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
    );
    expect(r.code).toBe(2);
    expect(r.stdout).toContain('0-');
    expect(r.stderr).toBe('bad\n');
    // This machine's PATH / HOME never travel - only what the caller added.
    const sent = w.calls.find((c) => c.op === 'exec')!.args;
    expect(sent.env).toEqual({ GIT_TERMINAL_PROMPT: '0' });
  });

  it('keeps a binary stdout byte-exact and feeds stdin', async () => {
    if (process.platform === 'win32') return;
    const home = hostDir();
    const blob = Buffer.from([0, 1, 2, 255, 254, 10, 0]);
    writeFileSync(join(home, 'blob'), blob);
    const rt = createRemoteRuntime('build-box', wire(home).channel);
    const b = await rt.execBinary('cat', ['blob'], { cwd: home });
    expect(Buffer.compare(b.stdout, blob)).toBe(0);
    const t = await rt.exec('cat', [], { cwd: home, input: 'from the laptop' });
    expect(t.stdout).toBe('from the laptop');
  });

  it('rejects with node codes when it cannot run, and on its timeout', async () => {
    if (process.platform === 'win32') return;
    const home = hostDir();
    const rt = createRemoteRuntime('build-box', wire(home).channel);
    // git.ts maps ENOENT to "git is not installed": the code must survive the trip.
    await expect(rt.exec('no-such-binary-d0', [], { cwd: home })).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      rt.exec('sleep', ['5'], { cwd: home, timeoutMs: 100, timeoutMessage: 'git timed out' }),
    ).rejects.toThrow('git timed out');
  });

  it('fails a run in flight when the connection drops - outcome unknown, never re-sent', async () => {
    if (process.platform === 'win32') return;
    const home = hostDir();
    const w = wire(home);
    const rt = createRemoteRuntime('build-box', w.channel);
    const run = rt.exec('sleep', ['1'], { cwd: home });
    await vi.waitFor(() => expect(w.calls.some((c) => c.op === 'exec')).toBe(true));
    w.drop();
    await expect(run).rejects.toMatchObject({ code: 'EHOSTDOWN' });
    expect(w.calls.filter((c) => c.op === 'exec')).toHaveLength(1);
  });
});

describe('streamed stderr and cancel (a clone on the host)', () => {
  it('hands each stderr piece over as it lands and still collects it', async () => {
    if (process.platform === 'win32') return;
    const home = hostDir();
    const rt = createRemoteRuntime('build-box', wire(home).channel);
    const pieces: string[] = [];
    const r = await rt.exec('sh', ['-c', 'echo one >&2; sleep 0.05; echo two >&2'], {
      cwd: home,
      onStderr: (d) => pieces.push(d),
    });
    expect(pieces.join('')).toBe('one\ntwo\n');
    expect(pieces.length).toBeGreaterThanOrEqual(2);
    expect(r.stderr).toBe('one\ntwo\n');
  });

  it('cancels a run on the host when aborted - its exit answers the call', async () => {
    if (process.platform === 'win32') return;
    const home = hostDir();
    const w = wire(home);
    const rt = createRemoteRuntime('build-box', w.channel);
    const abort = new AbortController();
    const started = Date.now();
    const run = rt.exec('sleep', ['5'], { cwd: home, signal: abort.signal });
    await vi.waitFor(() => expect(w.calls.some((c) => c.op === 'exec')).toBe(true));
    abort.abort();
    const r = await run;
    expect(r.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(4000);
    const cancel = w.calls.find((c) => c.op === 'execCancel');
    expect(cancel?.args.execId).toBe(w.calls.find((c) => c.op === 'exec')!.args.execId);
  });
});

describe('files on the host', () => {
  it('stats, lists and reads with node shapes and errno codes', async () => {
    const home = hostDir();
    writeFileSync(join(home, 'a.ts'), 'export {}\n');
    const rt = createRemoteRuntime('build-box', wire(home).channel);
    const st = await rt.fs.stat(join(home, 'a.ts'));
    expect(st.isFile()).toBe(true);
    expect(st.isDirectory()).toBe(false);
    expect(st.size).toBe(10);
    const list = await rt.fs.readdir(home, { withFileTypes: true });
    expect(list.map((d) => [d.name, d.isFile()])).toEqual([['a.ts', true]]);
    expect(await rt.fs.readFile(join(home, 'a.ts'), 'utf8')).toBe('export {}\n');
    await expect(rt.fs.stat(join(home, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
    await rt.fs.writeFile(join(home, 'b.txt'), '', { encoding: 'utf8', flag: 'wx' });
    // The explorer's "already exists" rides on EEXIST.
    await expect(
      rt.fs.writeFile(join(home, 'b.txt'), '', { encoding: 'utf8', flag: 'wx' }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
  });

  it('moves a large file both ways in transfer chunks, byte-exact, no frame near the cap', async () => {
    const home = hostDir();
    const w = wire(home);
    const rt = createRemoteRuntime('build-box', w.channel);
    const body = Buffer.alloc(5 * 1024 * 1024 + 7);
    for (let i = 0; i < body.length; i++) body[i] = (i * 31) % 251;
    await rt.fs.writeFile(join(home, 'big.bin'), body);
    expect(Buffer.compare(readFileSync(join(home, 'big.bin')), body)).toBe(0);
    const puts = w.calls.filter((c) => c.op === 'transferPut');
    expect(puts.length).toBe(21);
    for (const p of puts) expect(JSON.stringify(p.args).length).toBeLessThan(400 * 1024);
    const back = (await rt.fs.readFile(join(home, 'big.bin'))) as Buffer;
    expect(Buffer.compare(back, body)).toBe(0);
  });

  // An upload hashes the whole body, and the daemon checks it
  // before writing anything; Cancel stops after the chunk in flight.
  it('sends a large body with its sha256, reports each chunk and stops on abort', async () => {
    const home = hostDir();
    const w = wire(home);
    const rt = createRemoteRuntime('build-box', w.channel);
    const body = Buffer.alloc(1024 * 1024 + 5, 7);
    const seen: number[] = [];
    await rt.fs.writeFile(join(home, 'up.bin'), body, {
      onProgress: (n: number) => seen.push(n),
    } as never);
    expect(seen.reduce((a, b) => a + b, 0)).toBe(body.length);
    expect(seen.length).toBe(5);
    const write = w.calls.find((c) => c.op === 'fsOp' && c.args.method === 'writeFile')!;
    expect(write.args.sha256).toBe(createHash('sha256').update(body).digest('hex'));
    // Aborted after the first chunk: nothing written, the transfer dropped there.
    const controller = new AbortController();
    const target = join(home, 'cut.bin');
    await expect(
      rt.fs.writeFile(target, body, {
        signal: controller.signal,
        onProgress: () => controller.abort(),
      } as never),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(existsSync(target)).toBe(false);
    expect(w.calls.at(-1)!.op).toBe('transferCancel');
  });

  it('refuses a body whose sha256 does not match - nothing is written', async () => {
    const home = hostDir();
    const w = wire(home);
    const conn = { id: 1, emit: async () => undefined, closed: false };
    const put = await w.ops.handle(
      'transferPut',
      { transferId: 'tbad1', seq: 0, data: Buffer.from('hello').toString('base64') },
      conn,
    );
    expect(put.result).toEqual({ ok: 5 });
    const res = await w.ops.handle(
      'fsOp',
      {
        method: 'writeFile',
        path: join(home, 'bad.txt'),
        transferId: 'tbad1',
        exclusive: false,
        sha256: 'a'.repeat(64),
      },
      conn,
    );
    expect(res.result).toMatchObject({ err: { code: 'EIO' } });
    expect(existsSync(join(home, 'bad.txt'))).toBe(false);
  });

  it("deletes into the host's own trash, never for good", async () => {
    const home = hostDir();
    writeFileSync(join(home, 'gone.txt'), 'keep me');
    const rt = createRemoteRuntime('build-box', wire(home).channel);
    await rt.trash!(join(home, 'gone.txt'));
    expect(existsSync(join(home, 'gone.txt'))).toBe(false);
    const trash = join(home, '.double0', 'trash');
    const [day] = readdirSync(trash);
    expect(readFileSync(join(trash, day, 'gone.txt'), 'utf8')).toBe('keep me');
  });

  it('answers EHOSTDOWN while the host is away - never a local file under the same path', async () => {
    const home = hostDir();
    writeFileSync(join(home, 'a.ts'), 'local copy');
    const w = wire(home);
    const rt = createRemoteRuntime('build-box', w.channel);
    w.online.value = false;
    await expect(rt.fs.readFile(join(home, 'a.ts'))).rejects.toMatchObject({ code: 'EHOSTDOWN' });
    const none = unreachableRuntime('build-box');
    await expect(none.fs.stat(home)).rejects.toMatchObject({ code: 'EHOSTDOWN' });
    await expect(none.exec('git', [], { cwd: home })).rejects.toMatchObject({ code: 'EHOSTDOWN' });
    expect(none.remote).toEqual({ hostId: 'build-box' });
  });
});

/**
 * Write `file` until the watch reports it: the OS watcher of a loaded test
 * machine may miss or coalesce an event, and what is tested here is the
 * runtime's plumbing, not the kernel's delivery.
 */
async function touchUntilSeen(file: string, seen: () => boolean): Promise<void> {
  const end = Date.now() + 20_000;
  for (let n = 0; Date.now() < end; n++) {
    writeFileSync(file, String(n));
    for (let i = 0; i < 10; i++) {
      if (seen()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw new Error(`the watch never reported ${file}`);
}

describe('watches on the host', () => {
  it('reports changes relative to the root and re-arms after a reconnect', async () => {
    const home = hostDir();
    const w = wire(home);
    const rt = createRemoteRuntime('build-box', w.channel);
    const watcher = rt.watch(home, { recursive: true, kind: 'tree' });
    const seen: string[] = [];
    watcher.on('change', (_t, name) => seen.push(String(name)));
    expect(await (watcher as unknown as HostWatcher).ready).toBe('native');
    // macOS delivers a fresh watcher's first events a moment late.
    await new Promise((r) => setTimeout(r, 150));
    await touchUntilSeen(join(home, 'one.txt'), () => seen.includes('one.txt'));
    w.drop();
    w.reconnect();
    // The new connection's watch: armed again, and a root change asks for a re-read.
    await vi.waitFor(() => expect(w.calls.filter((c) => c.op === 'watch')).toHaveLength(2));
    await vi.waitFor(() => expect(seen).toContain(''), { timeout: 15_000 });
    await new Promise((r) => setTimeout(r, 150));
    await touchUntilSeen(join(home, 'two.txt'), () => seen.includes('two.txt'));
    watcher.close();
    expect(w.calls.at(-1)).toMatchObject({ op: 'unwatch' });
    // Its stages retry for up to 20 + 15 + 20 s; a 30 s cap ran out first on
    // the loaded release Mac (v0.7.3's check).
  }, 60_000);
});

describe('envOverlay', () => {
  it('keeps only what differs from this process', () => {
    expect(
      envOverlay(
        { PATH: '/laptop', HOME: '/Users/emmaw', GIT_OPTIONAL_LOCKS: '0' },
        {
          PATH: '/laptop',
          HOME: '/Users/emmaw',
        },
      ),
    ).toEqual({ GIT_OPTIONAL_LOCKS: '0' });
    expect(envOverlay(undefined)).toEqual({});
  });
});

describe('what crosses the wire, checked (review 2026-10-31)', () => {
  /** A channel whose answers the test scripts. */
  function scripted(answer: (op: CallOp, args: Record<string, unknown>) => unknown) {
    const bus = new EventEmitter();
    const sent: Array<{ op: CallOp; args: Record<string, unknown> }> = [];
    const channel: HostOpsChannel = {
      call: async <T>(op: CallOp, args: Record<string, unknown>) => {
        sent.push({ op, args });
        return answer(op, args) as T;
      },
      onEvent: (l) => {
        bus.on('ev', l);
        return () => bus.off('ev', l);
      },
      onConnected: () => () => undefined,
      onDisconnected: () => () => undefined,
    };
    return { channel, sent, emit: (ev: HostOpEvent) => bus.emit('ev', ev) };
  }

  it("sends git's switches verbatim even when this machine's env holds the same value", async () => {
    const w = scripted(() => ({ err: { message: 'stop here', code: 'EX' } }));
    const rt = createRemoteRuntime('build-box', w.channel, { base: { GIT_OPTIONAL_LOCKS: '0' } });
    await rt
      .exec('git', ['status'], {
        cwd: '/home/emmaw/acme',
        env: { GIT_OPTIONAL_LOCKS: '0' },
        overlayEnv: { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      })
      .catch(() => undefined);
    // envOverlay alone would drop it (equal to the laptop's) - git on the
    // host would then take optional locks.
    expect(w.sent[0].args.env).toEqual({ GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' });
  });

  const body = Buffer.from('0123456789abcdef');
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

  it('rejects a transfer with a missing chunk, a wrong size or a wrong sha256', async () => {
    for (const bad of ['hole', 'size', 'sha'] as const) {
      const w = scripted(() => ({ transfer: { transferId: 't1', size: body.length } }));
      const rt = createRemoteRuntime('build-box', w.channel);
      const read = rt.fs.readFile('/home/emmaw/big.bin');
      await new Promise((r) => setImmediate(r));
      if (bad !== 'hole')
        w.emit({
          type: 'transfer-chunk',
          transferId: 't1',
          seq: 0,
          data: body.subarray(0, 8).toString('base64'),
        });
      w.emit({
        type: 'transfer-chunk',
        transferId: 't1',
        seq: 1,
        data: body.subarray(8).toString('base64'),
      });
      w.emit({
        type: 'transfer-end',
        transferId: 't1',
        size: bad === 'size' ? body.length + 1 : body.length,
        sha256: bad === 'sha' ? sha(Buffer.from('other')) : sha(body),
      });
      await expect(read).rejects.toMatchObject({ code: 'EIO' });
    }
  });

  it('refuses a transfer the moment it passes its announced size, and drops the rest', async () => {
    const w = scripted(() => ({ transfer: { transferId: 't3', size: body.length } }));
    const rt = createRemoteRuntime('build-box', w.channel);
    const read = rt.fs.readFile('/home/emmaw/big.bin');
    let settledWith: unknown = null;
    read.catch((err: unknown) => (settledWith = err));
    await new Promise((r) => setImmediate(r));
    w.emit({ type: 'transfer-chunk', transferId: 't3', seq: 0, data: body.toString('base64') });
    await new Promise((r) => setImmediate(r));
    expect(settledWith).toBeNull();
    // One byte past what the reply announced: refused there, no end awaited.
    w.emit({ type: 'transfer-chunk', transferId: 't3', seq: 1, data: 'AA==' });
    await expect(read).rejects.toMatchObject({ code: 'EFBIG' });
    // A host that keeps sending: dropped, and its end changes nothing.
    w.emit({ type: 'transfer-chunk', transferId: 't3', seq: 2, data: body.toString('base64') });
    w.emit({ type: 'transfer-end', transferId: 't3', size: body.length + 1 });
    // The next transfer is read as usual.
    const w2 = scripted(() => ({ transfer: { transferId: 't4', size: body.length } }));
    const rt2 = createRemoteRuntime('build-box', w2.channel);
    const ok = rt2.fs.readFile('/home/emmaw/big.bin', 'utf8');
    await new Promise((r) => setImmediate(r));
    w2.emit({ type: 'transfer-chunk', transferId: 't4', seq: 0, data: body.toString('base64') });
    w2.emit({ type: 'transfer-end', transferId: 't4', size: body.length, sha256: sha(body) });
    await expect(ok).resolves.toBe(body.toString());
  });

  it('refuses a transfer announced past the ceiling before any chunk, or with no valid size', async () => {
    // The host's own read cap: an honest host never announces more.
    expect(MAX_INCOMING_TRANSFER_BYTES).toBe(MAX_TRANSFER_BYTES);
    for (const size of [MAX_INCOMING_TRANSFER_BYTES + 1, -1, 1.5, Number.NaN]) {
      const w = scripted(() => ({ transfer: { transferId: 't5', size } }));
      const rt = createRemoteRuntime('build-box', w.channel);
      await expect(rt.fs.readFile('/home/emmaw/huge.bin')).rejects.toMatchObject({
        code: 'EFBIG',
      });
    }
  });

  it('accepts a whole, matching transfer', async () => {
    const w = scripted(() => ({ transfer: { transferId: 't2', size: body.length } }));
    const rt = createRemoteRuntime('build-box', w.channel);
    const read = rt.fs.readFile('/home/emmaw/big.bin', 'utf8');
    await new Promise((r) => setImmediate(r));
    w.emit({ type: 'transfer-chunk', transferId: 't2', seq: 0, data: body.toString('base64') });
    w.emit({ type: 'transfer-end', transferId: 't2', size: body.length, sha256: sha(body) });
    await expect(read).resolves.toBe(body.toString());
  });

  it('rejects the first arming of a watch the host refused - never a quiet native', async () => {
    const w = scripted(() => ({ err: { message: 'no such folder', code: 'ENOENT' } }));
    const rt = createRemoteRuntime('build-box', w.channel);
    const watcher = rt.watch('/home/emmaw/gone', { kind: 'tree' });
    await expect((watcher as unknown as HostWatcher).ready).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('marks a folder listing the host cut', async () => {
    const w = scripted(() => ({ ok: [{ name: 'a', kind: 'file' }], truncated: true }));
    const rt = createRemoteRuntime('build-box', w.channel);
    const list = await rt.fs.readdir('/home/emmaw/huge');
    expect((list as unknown as { truncated?: boolean }).truncated).toBe(true);
  });
});
