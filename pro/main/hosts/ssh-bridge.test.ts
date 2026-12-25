import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_READY } from '../../daemon/daemon-modes';
import { PROTOCOL_VERSION } from '../../../src/main/daemon/protocol';
import { BridgeError, openBridge, skipUntilReady, startPing } from './ssh-bridge';

/**
 * The ssh bridge's own pieces:
 * the profile-noise filter, the app-level ping and the failure classes - and
 * the whole bridge over a `sh` child standing in for `ssh`.
 */

async function through(chunks: string[]): Promise<string> {
  const out: string[] = [];
  const t = skipUntilReady();
  t.on('data', (c: Buffer) => out.push(c.toString()));
  await new Promise<void>((resolve) => {
    t.on('end', () => resolve());
    Readable.from(chunks).pipe(t);
  });
  return out.join('');
}

describe('skipUntilReady', () => {
  it("drops a login profile's output before the ready line, even split across chunks", async () => {
    const half = Math.floor(BRIDGE_READY.length / 2);
    expect(
      await through([
        'Welcome to build-box\nLast login: Thu\n',
        BRIDGE_READY.slice(0, half),
        BRIDGE_READY.slice(half) + '{"t":"welcome"}\n',
        '{"t":"event"}\n',
      ]),
    ).toBe('{"t":"welcome"}\n{"t":"event"}\n');
  });

  it('passes nothing at all without the ready line', async () => {
    expect(await through(['{"t":"welcome"} from a profile, not the daemon\n'])).toBe('');
  });
});

describe('startPing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const client = (call: () => Promise<unknown>, caps = ['ping']) => {
    const closes: Array<() => void> = [];
    return {
      call: vi.fn(call),
      onClose: (cb: () => void) => {
        closes.push(cb);
        return () => undefined;
      },
      closed: false,
      welcome: { caps } as never,
    };
  };

  it('declares the bridge dead after two missed pongs - once', async () => {
    vi.useFakeTimers();
    const c = client(() => new Promise(() => undefined));
    const dead = vi.fn();
    startPing(c as never, 100, dead);
    await vi.advanceTimersByTimeAsync(150);
    expect(dead).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(dead).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(dead).toHaveBeenCalledTimes(1);
  });

  it('keeps a bridge whose pongs come back', async () => {
    vi.useFakeTimers();
    const c = client(() => Promise.resolve({ t: 1 }));
    const dead = vi.fn();
    startPing(c as never, 100, dead);
    await vi.advanceTimersByTimeAsync(1000);
    expect(dead).not.toHaveBeenCalled();
    expect(c.call.mock.calls.length).toBeGreaterThan(5);
  });

  it('never pings a daemon that does not list ping', async () => {
    vi.useFakeTimers();
    const c = client(() => Promise.resolve(), []);
    startPing(c as never, 100, vi.fn());
    await vi.advanceTimersByTimeAsync(1000);
    expect(c.call).not.toHaveBeenCalled();
  });
});

describe('BridgeError', () => {
  it('reads a dead or gone daemon socket out of the remote line', () => {
    expect(
      new BridgeError('x', 'remote', 'double0-remote: socket: connect ECONNREFUSED /s', 2).code,
    ).toBe('ECONNREFUSED');
    expect(
      new BridgeError('x', 'remote', 'double0-remote: socket: connect ENOENT /s', 2).code,
    ).toBe('ENOENT');
    expect(new BridgeError('x', 'auth', 'Permission denied', 255).code).toBeUndefined();
  });
});

describe('openBridge over a stand-in ssh', () => {
  const welcome = JSON.stringify({
    t: 'welcome',
    ok: true,
    pid: 4242,
    protocolVersion: PROTOCOL_VERSION,
    appVersion: '0.6.4',
    buildId: 'b',
    stale: false,
    terminals: [],
    caps: ['ping'],
  });
  const open = (script: string) =>
    openBridge({
      sshPath: '/bin/sh',
      argv: ['-c', script],
      appVersion: '0.6.4',
      buildId: 'b',
      label: 'daemon-v1-b.sock',
      timeoutMs: 3000,
    });

  it('connects through profile noise and ends the child when the client closes', async () => {
    const ready = BRIDGE_READY.replace('\n', '\\n').replace('\u001e', '\\036');
    const bridge = await open(
      `printf 'motd line\\n${ready}%s\\n' '${welcome}'; exec cat >/dev/null`,
    );
    expect(bridge.client.welcome.pid).toBe(4242);
    expect(bridge.client.socketPath).toBe('daemon-v1-b.sock');
    const gone = new Promise((r) => bridge.child.on('close', r));
    bridge.client.close();
    await gone;
    expect(bridge.child.exitCode !== null || bridge.child.signalCode !== null).toBe(true);
  });

  it('classifies an ssh that needs the user as auth', async () => {
    const err = await open(
      `echo 'emmaw@build-box: Permission denied (publickey).' >&2; exit 255`,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BridgeError);
    expect((err as BridgeError).failure).toBe('auth');
  });

  it('classifies the remote daemon speaking, with the socket code for the backend', async () => {
    const err = (await open(
      `echo 'double0-remote: socket: connect ENOENT /home/emmaw/.double0/daemon/x.sock' >&2; exit 2`,
    ).catch((e: unknown) => e)) as BridgeError;
    expect(err.failure).toBe('remote');
    expect(err.code).toBe('ENOENT');
    expect(err.message).toMatch(/^socket: connect ENOENT/);
  });
});
