import { createServer } from 'node:net';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostOps, splitUtf8, whichOn, type OpConnection } from './host-ops';
import type { HostOpEvent } from '../../src/main/daemon/protocol';

/** The host side of the exec / fs ops, called directly (the socket path is daemon-server.test.ts's). */
const scratch: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const c of closers.splice(0)) c();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  // Short: the agent socket below must fit the kernel's socket path cap.
  const home = mkdtempSync(join('/tmp', 'd0h-'));
  scratch.push(home);
  const ops = createHostOps({
    home,
    root: join(home, '.d'),
    env: () => ({ PATH: '/usr/bin:/bin' }),
  });
  closers.push(() => ops.dispose());
  const events: HostOpEvent[] = [];
  let id = 0;
  const conn = (): OpConnection => {
    const me = ++id;
    return {
      id: me,
      emit: async (ev) => {
        events.push(ev);
      },
      closed: false,
    };
  };
  return { home, ops, events, conn };
}

describe('exec', () => {
  it('cancels a run: SIGTERM, and its exit names the signal', async () => {
    if (process.platform === 'win32') return;
    const { home, ops, events, conn } = setup();
    const c = conn();
    await ops.handle('exec', { execId: 'x1', cwd: home, file: 'sleep', args: ['5'] }, c);
    // Another connection may not cancel it.
    expect((await ops.handle('execCancel', { execId: 'x1' }, conn())).result).toBe(false);
    expect((await ops.handle('execCancel', { execId: 'x1' }, c)).result).toBe(true);
    await vi.waitFor(() =>
      expect(events.find((e) => e.type === 'exec-exit')).toMatchObject({ signal: 'SIGTERM' }),
    );
  });

  it('truncates stdout at the cap and says so', async () => {
    if (process.platform === 'win32') return;
    const { home, ops, events, conn } = setup();
    await ops.handle(
      'exec',
      { execId: 'x2', cwd: home, file: 'sh', args: ['-c', 'yes | head -c 50000'], maxStdout: 1000 },
      conn(),
    );
    await vi.waitFor(() => expect(events.some((e) => e.type === 'exec-exit')).toBe(true));
    expect(events.find((e) => e.type === 'exec-exit')).toMatchObject({ truncated: true });
  });
});

describe('transfers in', () => {
  it('refuses a chunk out of order and a write naming another connection s transfer', async () => {
    const { home, ops, conn } = setup();
    const a = conn();
    const b = conn();
    const put = (c: OpConnection, seq: number) =>
      ops.handle(
        'transferPut',
        { transferId: 't1', seq, data: Buffer.from('x').toString('base64') },
        c,
      );
    expect((await put(a, 1)).result).toMatchObject({ err: { code: 'EINVAL' } });
    expect((await put(a, 0)).result).toEqual({ ok: 1 });
    const w = await ops.handle(
      'fsOp',
      { method: 'writeFile', path: join(home, 'f'), transferId: 't1' },
      b,
    );
    expect(w.result).toMatchObject({ err: { code: 'ENOENT' } });
    expect(existsSync(join(home, 'f'))).toBe(false);
  });
});

describe('the agent forward', () => {
  it('links agent.sock to the live run s socket, owner-only, and drops it with its connection', async () => {
    if (process.platform === 'win32') return;
    const { home, ops, conn } = setup();
    const dir = join(home, '.d', 'agent');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = 'agent-0123456789abcdef.sock';
    const server = createServer();
    await new Promise<void>((r) => server.listen(join(dir, name), () => r()));
    closers.push(() => server.close());
    const c = conn();
    expect(ops.agentEnv()).toEqual({});
    expect(
      await ops.handle('forwardAgent', { live: true, name: '../evil.sock' }, c).catch((e) => e),
    ).toBeInstanceOf(Error);
    const r = await ops.handle('forwardAgent', { live: true, name }, c);
    expect(r.result).toEqual({ live: true, path: join(dir, 'agent.sock') });
    expect(readlinkSync(join(dir, 'agent.sock'))).toBe(name);
    expect(lstatSync(join(dir, 'agent.sock')).isSymbolicLink()).toBe(true);
    expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
    expect(ops.agentEnv()).toEqual({ SSH_AUTH_SOCK: join(dir, 'agent.sock') });
    // The connection goes: nothing of the forward is left for a later shell.
    ops.connectionGone(c);
    expect(ops.agentEnv()).toEqual({});
    expect(existsSync(join(dir, 'agent.sock'))).toBe(false);
    expect(existsSync(join(dir, name))).toBe(false);
  });

  it('revokes the forward when the switch goes off: symlink and socket unlinked', async () => {
    if (process.platform === 'win32') return;
    const { home, ops, conn } = setup();
    const dir = join(home, '.d', 'agent');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = 'agent-fedcba9876543210.sock';
    const server = createServer();
    await new Promise<void>((r) => server.listen(join(dir, name), () => r()));
    closers.push(() => server.close());
    const c = conn();
    await ops.handle('forwardAgent', { live: true, name }, c);
    // Another connection cannot revoke it.
    await ops.handle('forwardAgent', { live: false }, conn());
    expect(existsSync(join(dir, 'agent.sock'))).toBe(true);
    expect((await ops.handle('forwardAgent', { live: false }, c)).result).toEqual({ live: false });
    expect(existsSync(join(dir, 'agent.sock'))).toBe(false);
    expect(existsSync(join(dir, name))).toBe(false);
    expect(ops.agentEnv()).toEqual({});
  });

  it("hands agent.sock back to another laptop's live forward when the holder leaves", async () => {
    if (process.platform === 'win32') return;
    const { home, ops, conn } = setup();
    const dir = join(home, '.d', 'agent');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const listen = async (name: string) => {
      const server = createServer();
      await new Promise<void>((r) => server.listen(join(dir, name), () => r()));
      closers.push(() => server.close());
    };
    const emma = 'agent-1111111111111111.sock';
    const james = 'agent-2222222222222222.sock';
    await listen(emma);
    await listen(james);
    const laptopA = conn();
    const laptopB = conn();
    await ops.handle('forwardAgent', { live: true, name: emma }, laptopA);
    const rb = await ops.handle('forwardAgent', { live: true, name: james }, laptopB);
    expect(rb.result).toEqual({ live: true, path: join(dir, 'agent.sock') });
    // The last to turn it on holds the link; the other's socket is NOT swept.
    expect(readlinkSync(join(dir, 'agent.sock'))).toBe(james);
    expect(existsSync(join(dir, emma))).toBe(true);
    // B leaves: the link goes back to A's live forward instead of vanishing.
    ops.connectionGone(laptopB);
    expect(existsSync(join(dir, james))).toBe(false);
    expect(readlinkSync(join(dir, 'agent.sock'))).toBe(emma);
    expect(ops.agentEnv()).toEqual({ SSH_AUTH_SOCK: join(dir, 'agent.sock') });
    // A turns it off: nothing is left.
    await ops.handle('forwardAgent', { live: false }, laptopA);
    expect(existsSync(join(dir, 'agent.sock'))).toBe(false);
    expect(ops.agentEnv()).toEqual({});
  });

  it('says not live when the run s socket is not there', async () => {
    const { ops, conn } = setup();
    const r = await ops.handle('forwardAgent', { live: true, name: 'agent-aaaaaaaa.sock' }, conn());
    expect(r.result).toEqual({ live: false });
  });
});

describe('helpers', () => {
  it('splits text into pieces under the byte cap without breaking a character', () => {
    const text = `${'é'.repeat(50)}😀${'a'.repeat(50)}`;
    const pieces = splitUtf8(text, 30);
    expect(pieces.join('')).toBe(text);
    for (const p of pieces) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(30);
    expect(splitUtf8('')).toEqual([]);
  });

  it('finds a program on the host PATH', () => {
    expect(whichOn('sh', '/nope:/bin')).toBe('/bin/sh');
    expect(whichOn('no-such-d0-binary', '/bin')).toBeNull();
  });
});
