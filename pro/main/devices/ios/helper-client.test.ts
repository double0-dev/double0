import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceError } from '../device-backend';
import { HelperClient, type SpawnHelper } from './helper-client';

/** A stand-in for the helper process: stdio as streams, `exit` emitted by hand. */
class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 4242;
  kill = vi.fn(() => true);
  /** Every request the client wrote, parsed. */
  requests: { id: number; method: string; params: Record<string, unknown> }[] = [];

  constructor() {
    super();
    let buf = '';
    this.stdin.setEncoding('utf8');
    this.stdin.on('data', (t: string) => {
      buf += t;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        this.requests.push(JSON.parse(buf.slice(0, nl)));
        buf = buf.slice(nl + 1);
      }
    });
  }

  say(text: string): void {
    this.stdout.write(text);
  }

  reply(id: number, body: { result?: unknown; error?: { code?: number; message?: string } }) {
    this.say(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
  }
}

function start(onStderr?: (t: string) => void) {
  const child = new FakeChild();
  const spawnHelper = vi.fn(
    () => child as unknown as ReturnType<SpawnHelper>,
  ) as unknown as SpawnHelper;
  const client = new HelperClient('/fake/helper', ['--socket', '/tmp/x.sock'], {
    spawnHelper,
    onStderr,
  });
  return { child, client, spawnHelper };
}

/** Lets stream 'data' events run. */
const flush = () => new Promise<void>((r) => setImmediate(r));

afterEach(() => {
  vi.useRealTimers();
});

describe('HelperClient', () => {
  it('spawns the helper with the given command and arguments', () => {
    const { spawnHelper, client } = start();
    expect(spawnHelper).toHaveBeenCalledWith('/fake/helper', ['--socket', '/tmp/x.sock']);
    expect(client.pid).toBe(4242);
    expect(client.alive).toBe(true);
  });

  it('is ready once the helper sends its ready notification', async () => {
    const { child, client } = start();
    let ready = false;
    void client.ready().then(() => (ready = true));
    await flush();
    expect(ready).toBe(false);
    child.say('{"jsonrpc":"2.0","method":"ready","params":{}}\n');
    await client.ready();
    expect(ready).toBe(true);
  });

  it('fails ready when the helper never says it is', async () => {
    vi.useFakeTimers();
    const { client } = start();
    const r = client.ready();
    vi.advanceTimersByTime(20_000);
    await expect(r).rejects.toMatchObject({ code: 'ETIMEDOUT' });
  });

  it('resolves a call on its reply, even when the reply is split across chunks', async () => {
    const { child, client } = start();
    const p = client.call<{ width: number }>('display-info', { udid: 'X' });
    await flush();
    expect(child.requests).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'display-info', params: { udid: 'X' } },
    ]);
    const line = `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { width: 1206 } })}\n`;
    child.say(line.slice(0, 7));
    await flush();
    child.say(line.slice(7, 20));
    await flush();
    child.say(line.slice(20));
    await expect(p).resolves.toEqual({ width: 1206 });
  });

  it('matches replies to calls by id, in any order', async () => {
    const { child, client } = start();
    const a = client.call('a');
    const b = client.call('b');
    await flush();
    child.say(
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, result: 'B' })}\n${JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'A' })}\n`,
    );
    await expect(a).resolves.toBe('A');
    await expect(b).resolves.toBe('B');
  });

  it('skips lines it cannot read without losing the next reply', async () => {
    // Stray output on stdout must not wedge the channel.
    const { child, client } = start();
    const p = client.call('x');
    await flush();
    child.say('not json\n\n{"jsonrpc":"2.0","method":"log"}\n');
    child.reply(1, { result: 'ok' });
    await expect(p).resolves.toBe('ok');
  });

  it('rejects a call whose reply is an error, with code EHELPER', async () => {
    const { child, client } = start();
    const p = client.call('tap');
    await flush();
    child.reply(1, { error: { code: -32000, message: 'No display for this device' } });
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeviceError);
    expect(err).toMatchObject({ code: 'EHELPER', message: 'No display for this device' });
  });

  it('rejects a call past its deadline and drops the late reply', async () => {
    vi.useFakeTimers();
    const { child, client } = start();
    const p = client.call('describe-ui', {}, 1_000);
    const settled = p.catch((e: unknown) => e);
    vi.advanceTimersByTime(1_000);
    expect(await settled).toMatchObject({ code: 'ETIMEDOUT' });
    // A reply that comes after the deadline must not throw or resolve anything.
    vi.useRealTimers();
    child.reply(1, { result: 'late' });
    await flush();
    // The channel still works for the next call.
    const next = client.call('ping');
    await flush();
    child.reply(2, { result: 'pong' });
    await expect(next).resolves.toBe('pong');
  });

  it('rejects every pending call when the helper exits, and every later call', async () => {
    const { child, client } = start();
    const a = client.call('a').catch((e: unknown) => e);
    const b = client.call('b').catch((e: unknown) => e);
    const ready = client.ready().catch((e: unknown) => e);
    child.emit('exit', null, 'SIGKILL');
    expect(await a).toMatchObject({ code: 'EHELPER', message: expect.stringMatching(/SIGKILL/) });
    expect(await b).toMatchObject({ code: 'EHELPER' });
    expect(await ready).toMatchObject({ code: 'EHELPER' });
    expect(client.alive).toBe(false);
    await expect(client.call('c')).rejects.toMatchObject({
      code: 'EHELPER',
      message: expect.stringMatching(/not running/),
    });
  });

  it('tells exit listeners why, until they unsubscribe', () => {
    const { child, client } = start();
    const kept = vi.fn();
    const gone = vi.fn();
    client.exited$(kept);
    const off = client.exited$(gone);
    off();
    child.emit('exit', 3, null);
    expect(kept).toHaveBeenCalledWith('exit code 3');
    expect(gone).not.toHaveBeenCalled();
  });

  it('settles exit listeners on a spawn error that has no exit after it', () => {
    const { child, client } = start();
    const why = vi.fn();
    client.exited$(why);
    child.emit('error', new Error('ENOENT'));
    expect(why).toHaveBeenCalledWith('spawn error');
    expect(client.alive).toBe(false);
  });

  // Product bug: the 'error' handler marks the client exited and tells the
  // exit listeners, but leaves the calls already in flight pending - they
  // settle only at their deadline (ETIMEDOUT, 15 s by default) instead of
  // failing at once with the bridge's own error.
  it('rejects calls in flight on a spawn error that has no exit after it', async () => {
    const { child, client } = start();
    const p = client.call('ping', {}, 200).catch((e: unknown) => e);
    child.emit('error', new Error('ENOENT'));
    expect(await p).toMatchObject({ code: 'EHELPER' });
  });

  it('passes stderr on as diagnostics', async () => {
    const lines: string[] = [];
    const { child } = start((t) => lines.push(t));
    child.stderr.write('CoreSimulator is starting\n');
    await flush();
    expect(lines.join('')).toBe('CoreSimulator is starting\n');
  });

  it('ends stdin and sends SIGTERM on kill, once', () => {
    const { child, client } = start();
    client.kill();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(child.stdin.writableEnded).toBe(true);
    child.emit('exit', null, 'SIGTERM');
    client.kill();
    expect(child.kill).toHaveBeenCalledTimes(1);
  });
});
