import { Socket, createServer, connect as netConnect, type Server } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostForwards, type HostForwards } from './host-forward';
import type { OpConnection } from './host-ops';
import {
  FORWARD_WINDOW_BYTES,
  MAX_FORWARDS_PER_HOST,
  MAX_STREAMS_PER_FORWARD,
  type HostOpEvent,
} from '../../src/main/daemon/protocol';

/**
 * The host's half of port forwarding
 * against real TCP servers on this machine's loopback: what the daemon
 * dials, what it streams back to the one connection that asked, the window
 * that pauses a fast server, and the caps.
 */

const servers: Server[] = [];
const forwardsList: HostForwards[] = [];

afterEach(async () => {
  for (const f of forwardsList.splice(0)) f.dispose();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

/** A loopback TCP server; `onSocket` scripts it (default: echo). */
async function serve(
  onSocket: (s: Socket) => void = (s) => s.pipe(s),
  host = '127.0.0.1',
): Promise<{ port: number; sockets: Socket[] }> {
  const sockets: Socket[] = [];
  const server = createServer((s) => {
    sockets.push(s);
    s.on('error', () => undefined);
    onSocket(s);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, host, () => r()));
  const address = server.address();
  return { port: typeof address === 'object' && address ? address.port : 0, sockets };
}

function conn(id = 1): OpConnection & { events: HostOpEvent[]; gone: boolean } {
  const events: HostOpEvent[] = [];
  const c = {
    id,
    events,
    gone: false,
    emit: async (ev: HostOpEvent) => {
      events.push(ev);
    },
    get closed() {
      return c.gone;
    },
  };
  return c;
}

const received = (c: { events: HostOpEvent[] }, streamId: string): Buffer =>
  Buffer.concat(
    c.events
      .filter(
        (e): e is Extract<HostOpEvent, { type: 'forward-data' }> =>
          e.type === 'forward-data' && e.streamId === streamId,
      )
      .map((e) => Buffer.from(e.data, 'base64')),
  );

function forwards(deps: Parameters<typeof createHostForwards>[0] = {}): HostForwards {
  const f = createHostForwards(deps);
  forwardsList.push(f);
  return f;
}

describe('a forwarded stream on the host', () => {
  it('carries bytes both ways between the client and a loopback server', async () => {
    const { port } = await serve();
    const f = forwards();
    const c = conn();
    expect(await f.open({ streamId: 's1', port }, c)).toEqual({ ok: true });
    f.cast(
      'forwardData',
      { streamId: 's1', data: Buffer.from('GET / HTTP/1.1\r\n').toString('base64') },
      c,
    );
    await vi.waitFor(() => expect(received(c, 's1').toString()).toBe('GET / HTTP/1.1\r\n'));
  });

  it('only ever dials loopback - the host is fixed, only the port comes from the wire', async () => {
    const dialled: string[] = [];
    const { port } = await serve();
    const f = forwards({
      connect: (p, host) => {
        dialled.push(host);
        return netConnect({ port: p, host });
      },
    });
    await f.open({ streamId: 's1', port }, conn());
    expect(dialled).toEqual(['127.0.0.1']);
    // A host-shaped argument never gets past the guard.
    await expect(
      f.open({ streamId: 's2', port, host: '10.0.0.1' } as never, conn(2)),
    ).resolves.toEqual({ ok: true });
    expect(dialled).toEqual(['127.0.0.1', '127.0.0.1']);
    await expect(f.open({ streamId: 's3', port: 0 }, conn())).rejects.toThrow('bad args');
    await expect(f.open({ streamId: '-x', port }, conn())).rejects.toThrow('bad args');
  });

  it('falls back to ::1 when 127.0.0.1 refuses (a `localhost` server bound to IPv6 only)', async () => {
    const echo = await serve();
    const dead = await serve();
    servers[1].close();
    await new Promise((r) => setTimeout(r, 20));
    const tried: string[] = [];
    const f = forwards({
      // 127.0.0.1 refuses; "::1" is the echo (on IPv4 here, so the test runs
      // on machines without an IPv6 loopback).
      connect: (_p, host) => {
        tried.push(host);
        return netConnect({ port: host === '::1' ? echo.port : dead.port, host: '127.0.0.1' });
      },
    });
    const c = conn();
    await f.open({ streamId: 's1', port: 5173 }, c);
    expect(tried).toEqual(['127.0.0.1', '::1']);
    f.cast('forwardData', { streamId: 's1', data: Buffer.from('hi').toString('base64') }, c);
    await vi.waitFor(() => expect(received(c, 's1').toString()).toBe('hi'));
  });

  it('refuses a port nothing listens on, with the errno', async () => {
    const { port } = await serve();
    servers[0].close();
    await new Promise((r) => setTimeout(r, 20));
    await expect(forwards().open({ streamId: 's1', port }, conn())).rejects.toThrow('ECONNREFUSED');
  });

  it('tells the client when the server closes its side', async () => {
    const { port } = await serve((s) => s.end('bye'));
    const f = forwards();
    const c = conn();
    await f.open({ streamId: 's1', port }, c);
    await vi.waitFor(() =>
      expect(c.events.at(-1)).toEqual({ type: 'forward-close', streamId: 's1' }),
    );
    expect(received(c, 's1').toString()).toBe('bye');
    expect(f.count()).toBe(0);
  });

  it("ends the server's socket gracefully on forwardClose, and owes the client no close back", async () => {
    let ended = false;
    const { port } = await serve((s) => {
      s.on('data', () => undefined);
      s.on('end', () => {
        ended = true;
        s.end();
      });
    });
    const f = forwards();
    const c = conn();
    await f.open({ streamId: 's1', port }, c);
    f.cast('forwardData', { streamId: 's1', data: Buffer.from('last').toString('base64') }, c);
    f.cast('forwardClose', { streamId: 's1' }, c);
    await vi.waitFor(() => expect(ended).toBe(true));
    await vi.waitFor(() => expect(f.count()).toBe(0));
    expect(c.events.some((e) => e.type === 'forward-close')).toBe(false);
  });

  it("never lets one connection touch another's stream", async () => {
    const got: string[] = [];
    const { port } = await serve((s) => s.on('data', (d) => got.push(d.toString())));
    const f = forwards();
    const mine = conn(1);
    await f.open({ streamId: 's1', port }, mine);
    f.cast(
      'forwardData',
      { streamId: 's1', data: Buffer.from('theirs').toString('base64') },
      conn(2),
    );
    f.cast('forwardClose', { streamId: 's1' }, conn(2));
    f.cast('forwardData', { streamId: 's1', data: Buffer.from('mine').toString('base64') }, mine);
    await vi.waitFor(() => expect(got.join('')).toBe('mine'));
    expect(f.count()).toBe(1);
  });

  it('closes every stream of a connection that went', async () => {
    let closed = 0;
    const { port } = await serve((s) => s.on('close', () => (closed += 1)));
    const f = forwards();
    const c = conn();
    await f.open({ streamId: 's1', port }, c);
    await f.open({ streamId: 's2', port }, c);
    const other = conn(2);
    await f.open({ streamId: 's1', port }, other);
    c.gone = true;
    f.connectionGone(c);
    await vi.waitFor(() => expect(closed).toBe(2));
    expect(f.count()).toBe(1);
    // Nothing is sent to a connection that is gone.
    expect(c.events.filter((e) => e.type === 'forward-close')).toEqual([]);
  });

  it('pauses a fast server past the window until the client acknowledges', async () => {
    const total = 3 * 1024 * 1024;
    const { port } = await serve((s) => s.end(Buffer.alloc(total, 1)));
    const f = forwards();
    const c = conn();
    await f.open({ streamId: 's1', port }, c);
    // Without acks the host stops reading once a window is out.
    await vi.waitFor(() => expect(received(c, 's1').length).toBeGreaterThan(FORWARD_WINDOW_BYTES));
    await new Promise((r) => setTimeout(r, 100));
    const held = received(c, 's1').length;
    expect(held).toBeLessThan(total);
    expect(held).toBeLessThanOrEqual(FORWARD_WINDOW_BYTES + 256 * 1024);
    // Acknowledged as delivered: the rest flows, byte-exact.
    let acked = 0;
    await vi.waitFor(
      () => {
        const now = received(c, 's1').length;
        if (now > acked) {
          f.cast('forwardAck', { streamId: 's1', bytes: now - acked }, c);
          acked = now;
        }
        expect(now).toBe(total);
      },
      { timeout: 5000, interval: 20 },
    );
    expect(received(c, 's1').equals(Buffer.alloc(total, 1))).toBe(true);
  });

  it('holds at most 16 forwards and 64 connections per forward for one client', async () => {
    const ports: number[] = [];
    for (let i = 0; i <= MAX_FORWARDS_PER_HOST; i++) ports.push((await serve()).port);
    const f = forwards();
    const c = conn();
    for (let i = 0; i < MAX_FORWARDS_PER_HOST; i++) {
      await f.open({ streamId: `p${i}`, port: ports[i] }, c);
    }
    await expect(
      f.open({ streamId: 'over', port: ports[MAX_FORWARDS_PER_HOST] }, c),
    ).rejects.toThrow('too many forwards');
    // Another stream to an open forward is fine...
    for (let i = 1; i < MAX_STREAMS_PER_FORWARD; i++) {
      await f.open({ streamId: `q${i}`, port: ports[0] }, c);
    }
    // ...up to the per-forward cap.
    await expect(f.open({ streamId: 'q-over', port: ports[0] }, c)).rejects.toThrow(
      'too many connections',
    );
    // Another client has its own budget.
    await expect(
      f.open({ streamId: 'over', port: ports[MAX_FORWARDS_PER_HOST] }, conn(2)),
    ).resolves.toEqual({ ok: true });
  }, 20_000);

  it('acknowledges an upload once the server took it (the upload window)', async () => {
    let got = 0;
    const { port } = await serve((sock) => sock.on('data', (d) => (got += d.length)));
    const f = forwards();
    const c = conn();
    await f.open({ streamId: 's1', port }, c);
    const piece = Buffer.alloc(64 * 1024, 7).toString('base64');
    for (let i = 0; i < 10; i++) f.cast('forwardData', { streamId: 's1', data: piece }, c);
    await vi.waitFor(() => expect(got).toBe(640 * 1024));
    const acked = c.events
      .filter((e): e is Extract<HostOpEvent, { type: 'forward-ack' }> => e.type === 'forward-ack')
      .reduce((n, e) => n + e.bytes, 0);
    // In 256 KiB steps: what is left under one step waits for more.
    expect(acked).toBe(512 * 1024);
  });

  // Review: the caps were checked before the await, so opens racing through
  // a slow dial all got past them.
  it('takes the slot before dialling, so racing opens never pass the cap', async () => {
    const ports: number[] = [];
    for (let i = 0; i <= MAX_FORWARDS_PER_HOST; i++) ports.push((await serve()).port);
    const f = forwards({
      connect: (p, host) => {
        const sock = new Socket();
        setTimeout(() => sock.connect({ port: p, host }), 30);
        return sock;
      },
    });
    const c = conn();
    const results = await Promise.allSettled(
      ports.map((port, i) => f.open({ streamId: `r${i}`, port }, c)),
    );
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(f.count()).toBe(MAX_FORWARDS_PER_HOST);
  });

  it('gives up on a loopback port that never answers, and frees the slot', async () => {
    const f = forwards({ connect: () => new Socket(), connectTimeoutMs: 50 });
    await expect(f.open({ streamId: 's1', port: 5173 }, conn())).rejects.toThrow('ETIMEDOUT');
    expect(f.count()).toBe(0);
  });
});
