import { createServer, connect as netConnect, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHostForwards, type HostForwards } from '../../daemon/host-forward';
import type { OpConnection } from '../../daemon/host-ops';
import {
  FORWARD_WINDOW_BYTES,
  MAX_FORWARDS_PER_HOST,
  type HostOpEvent,
} from '../../../src/main/daemon/protocol';
import {
  PORT_MEMORY_MAX,
  PortForwards,
  parsePortMemory,
  portMemoryKey,
  rememberPort,
  terminalForwarder,
  type ForwardChannel,
} from './port-forward';

/**
 * Port forwarding end to end on this machine:
 * a browser-side TCP client on the forward's local port, the
 * laptop's `PortForwards`, a fake bridge carrying the frames, the host's real
 * `createHostForwards`, and a real TCP server standing in for the dev server.
 * The bridge can drop and come back, like ssh does.
 */

const servers: Server[] = [];
const owned: { forwards: PortForwards; host: HostForwards }[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const o of owned.splice(0)) {
    o.forwards.dispose();
    o.host.dispose();
  }
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

async function devServer(
  onSocket: (s: Socket) => void = (s) => s.pipe(s),
): Promise<{ port: number; live: Set<Socket> }> {
  const live = new Set<Socket>();
  const server = createServer((s) => {
    live.add(s);
    s.on('close', () => live.delete(s));
    s.on('error', () => undefined);
    onSocket(s);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const a = server.address();
  return { port: typeof a === 'object' && a ? a.port : 0, live };
}

/** The bridge: frames go straight to the host side; `drop()` / `reconnect()` like ssh. */
function bridge() {
  const host = createHostForwards();
  const listeners = new Set<(ev: HostOpEvent) => void>();
  const downListeners = new Set<() => void>();
  let connId = 1;
  let up = true;
  let holdAcks = false;
  const heldAcks: HostOpEvent[] = [];
  let sentBytes = 0;
  let current: OpConnection;
  const makeConn = (): OpConnection => {
    const id = connId++;
    const c: OpConnection = {
      id,
      emit: async (ev) => {
        if (c.closed) return;
        // Acks held back (a slow server, a full bridge) until released.
        if (ev.type === 'forward-ack' && holdAcks) {
          heldAcks.push(ev);
          return;
        }
        for (const l of listeners) l(ev);
      },
      get closed() {
        return !up || current !== c;
      },
    };
    return c;
  };
  current = makeConn();
  const casts: string[] = [];
  const channel: ForwardChannel = {
    call: async <T>(op: string, args: Record<string, unknown>): Promise<T> => {
      if (!up) throw new Error('not connected');
      if (op !== 'forwardOpen') throw new Error(`unexpected ${op}`);
      return (await host.open(args, current)) as T;
    },
    cast: (op, args) => {
      if (!up) return false;
      if (op === 'forwardData') sentBytes += Buffer.from(String(args.data), 'base64').length;
      casts.push(op);
      host.cast(op, args, current);
      return true;
    },
    canForward: () => up,
    onEvent: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    onDisconnected: (l) => {
      downListeners.add(l);
      return () => downListeners.delete(l);
    },
  };
  return {
    host,
    channel,
    casts,
    holdAcks: (on: boolean) => {
      holdAcks = on;
      if (!on) for (const ev of heldAcks.splice(0)) for (const l of listeners) l(ev);
    },
    sentBytes: () => sentBytes,
    drop: () => {
      const old = current;
      up = false;
      host.connectionGone(old);
      for (const l of downListeners) l();
    },
    reconnect: () => {
      current = makeConn();
      up = true;
    },
  };
}

function setup(opts: { preferred?: number | null } = {}) {
  const b = bridge();
  const remembered: Array<[string, number, number]> = [];
  const forwards = new PortForwards({
    channelFor: (hostId) => (hostId === 'build-box' ? b.channel : null),
    preferredPort: () => opts.preferred ?? null,
    remember: (hostId, port, local) => remembered.push([hostId, port, local]),
  });
  owned.push({ forwards, host: b.host });
  return { ...b, forwards, remembered };
}

/** A browser-side connection to the local port; collects what comes back. */
async function browse(
  port: number,
): Promise<{ socket: Socket; text: () => string; closed: () => boolean }> {
  const socket = netConnect({ port, host: '127.0.0.1' });
  sockets.push(socket);
  let got = '';
  let closed = false;
  socket.on('data', (d) => (got += d.toString('latin1')));
  socket.on('close', () => (closed = true));
  socket.on('error', () => undefined);
  await new Promise<void>((r, j) => {
    socket.once('connect', () => r());
    socket.once('error', j);
  });
  return { socket, text: () => got, closed: () => closed };
}

const refused = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = netConnect({ port, host: '127.0.0.1' });
    s.once('connect', () => {
      s.destroy();
      resolve(false);
    });
    s.once('error', () => resolve(true));
  });

describe('a forwarded dev server', () => {
  it('serves the host server on a local loopback port, both ways', async () => {
    const dev = await devServer();
    const { forwards, remembered } = setup();
    const local = await forwards.hold('pty:a', 'build-box', dev.port);
    expect(local).toEqual(expect.any(Number));
    expect(forwards.localPort('build-box', dev.port)).toBe(local);
    expect(remembered).toEqual([['build-box', dev.port, local]]);
    const b = await browse(local!);
    b.socket.write('GET / HTTP/1.1\r\n\r\n');
    await vi.waitFor(() => expect(b.text()).toBe('GET / HTTP/1.1\r\n\r\n'));
  });

  it('keeps a long-lived connection open across idle gaps (an HMR socket)', async () => {
    const dev = await devServer();
    const { forwards } = setup();
    const local = (await forwards.hold('pty:a', 'build-box', dev.port))!;
    const b = await browse(local);
    for (const msg of ['ping 1', 'ping 2', 'ping 3']) {
      b.socket.write(msg);
      await vi.waitFor(() => expect(b.text().endsWith(msg)).toBe(true));
      await new Promise((r) => setTimeout(r, 60));
    }
    expect(b.closed()).toBe(false);
    expect(dev.live.size).toBe(1);
  });

  it('delivers a large download byte-exact - the acks keep the host reading', async () => {
    const total = 4 * 1024 * 1024 + 123;
    const body = Buffer.alloc(total);
    for (let i = 0; i < total; i++) body[i] = i % 251;
    const dev = await devServer((s) => s.end(body));
    const { forwards, casts } = setup();
    const local = (await forwards.hold('pty:a', 'build-box', dev.port))!;
    const chunks: Buffer[] = [];
    const s = netConnect({ port: local, host: '127.0.0.1' });
    sockets.push(s);
    s.on('data', (d) => chunks.push(d));
    await new Promise<void>((r) => s.on('end', () => r()));
    expect(Buffer.concat(chunks).equals(body)).toBe(true);
    expect(casts).toContain('forwardAck');
  });

  it('is shared by its holders and closes - listener and live connections - with the last', async () => {
    const dev = await devServer();
    const { forwards } = setup();
    const a = await forwards.hold('pty:a', 'build-box', dev.port);
    const b = await forwards.hold('pty:b', 'build-box', dev.port);
    expect(b).toBe(a);
    const live = await browse(a!);
    live.socket.write('x');
    await vi.waitFor(() => expect(live.text()).toBe('x'));
    forwards.releaseHolder('pty:a');
    expect(forwards.localPort('build-box', dev.port)).toBe(a);
    // The terminal stops announcing it (its program ended).
    await forwards.setWanted('pty:b', 'build-box', []);
    expect(forwards.localPort('build-box', dev.port)).toBeNull();
    await vi.waitFor(() => expect(live.closed()).toBe(true));
    await vi.waitFor(() => expect(dev.live.size).toBe(0));
    expect(await refused(a!)).toBe(true);
    expect(forwards.list()).toEqual([]);
  });

  it('lists every holder, tells of holder changes, and stops for the user whoever holds it', async () => {
    // Settings › Hosts › Forwards: Stop closes the listener and
    // its live connections even while a terminal and the user both hold it.
    const dev = await devServer();
    const { forwards } = setup();
    const changes = vi.fn();
    forwards.onChange(changes);
    const local = (await forwards.hold('pty:a', 'build-box', dev.port))!;
    expect(changes).toHaveBeenCalledTimes(1);
    await forwards.hold(`manual:build-box:${dev.port}`, 'build-box', dev.port);
    expect(changes).toHaveBeenCalledTimes(2);
    expect(forwards.list()).toEqual([
      {
        hostId: 'build-box',
        port: dev.port,
        localPort: local,
        streams: 0,
        holders: ['pty:a', `manual:build-box:${dev.port}`],
      },
    ]);
    const live = await browse(local);
    live.socket.write('x');
    await vi.waitFor(() => expect(live.text()).toBe('x'));
    expect(forwards.stop('build-box', dev.port)).toBe(true);
    expect(changes).toHaveBeenCalledTimes(3);
    expect(forwards.list()).toEqual([]);
    await vi.waitFor(() => expect(live.closed()).toBe(true));
    expect(await refused(local)).toBe(true);
    expect(forwards.stop('build-box', dev.port)).toBe(false);
  });

  it('keeps the listener and its port through a bridge drop; connections in flight close', async () => {
    const dev = await devServer();
    const { forwards, drop, reconnect } = setup();
    const local = (await forwards.hold('pty:a', 'build-box', dev.port))!;
    const before = await browse(local);
    before.socket.write('a');
    await vi.waitFor(() => expect(before.text()).toBe('a'));
    drop();
    await vi.waitFor(() => expect(before.closed()).toBe(true));
    await vi.waitFor(() => expect(dev.live.size).toBe(0));
    // While away, a new connection is accepted and closed at once - never
    // queued for a connection that may not come.
    const away = await browse(local);
    await vi.waitFor(() => expect(away.closed()).toBe(true));
    reconnect();
    expect(forwards.localPort('build-box', dev.port)).toBe(local);
    const after = await browse(local);
    after.socket.write('b');
    await vi.waitFor(() => expect(after.text()).toBe('b'));
  });

  it('closes every forward of a removed host', async () => {
    const dev = await devServer();
    const other = await devServer();
    const { forwards } = setup();
    const l1 = (await forwards.hold('pty:a', 'build-box', dev.port))!;
    // A "Forward a port…" the user opened by hand goes too (Remove host /
    // runtime / everything - index.ts wires all three here).
    const l2 = (await forwards.hold('manual:build-box:' + other.port, 'build-box', other.port))!;
    const live = await browse(l1);
    const changed = vi.fn();
    forwards.onChange(changed);
    forwards.releaseHost('build-box');
    expect(forwards.list()).toEqual([]);
    expect(changed).toHaveBeenCalled();
    await vi.waitFor(() => expect(live.closed()).toBe(true));
    expect(await refused(l1)).toBe(true);
    expect(await refused(l2)).toBe(true);
  });

  it('opens at most 16 forwards per host', async () => {
    const { forwards } = setup();
    const ports: number[] = [];
    for (let i = 0; i < MAX_FORWARDS_PER_HOST; i++) {
      const p = await forwards.hold('pty:a', 'build-box', 3000 + i);
      expect(p).toEqual(expect.any(Number));
      ports.push(p!);
    }
    expect(await forwards.hold('pty:a', 'build-box', 4000)).toBeNull();
    // An existing one is still handed out.
    expect(await forwards.hold('pty:b', 'build-box', 3000)).toBe(ports[0]);
  });

  it('binds the remembered local port when it is free, any port when it is taken', async () => {
    const dev = await devServer();
    const taken = await devServer();
    const { forwards } = setup({ preferred: taken.port });
    const local = await forwards.hold('pty:a', 'build-box', dev.port);
    expect(local).not.toBe(taken.port);
    forwards.dispose();
    const free = await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => {
        const a = s.address();
        s.close(() => resolve(typeof a === 'object' && a ? a.port : 0));
      });
    });
    const again = setup({ preferred: free });
    expect(await again.forwards.hold('pty:a', 'build-box', dev.port)).toBe(free);
  });

  it('binds a fixed local port or nothing, and never remembers it (a sign-in callback)', async () => {
    const dev = await devServer();
    const taken = await devServer();
    const free = await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => {
        const a = s.address();
        s.close(() => resolve(typeof a === 'object' && a ? a.port : 0));
      });
    });
    const { forwards, remembered } = setup({ preferred: free });
    // The port is busy on this computer: no fallback to the remembered or
    // any free port - the browser's redirect names this one.
    expect(
      await forwards.hold('pty:signin', 'build-box', dev.port, { localPort: taken.port }),
    ).toBeNull();
    expect(forwards.list()).toEqual([]);
    expect(await forwards.hold('pty:signin', 'build-box', dev.port, { localPort: free })).toBe(
      free,
    );
    const b = await browse(free);
    b.socket.write('ping');
    await vi.waitFor(() => expect(b.text()).toBe('ping'));
    expect(remembered).toEqual([]);
    forwards.releaseHolder('pty:signin');
    expect(await refused(free)).toBe(true);
  });

  // The sign-in forward shared the terminal's chip
  // holder, so a URL the terminal printed mid-sign-in released it.
  it("keeps a sign-in callback through the terminal's own server changes, until the terminal goes", async () => {
    const dev = await devServer();
    const { forwards } = setup();
    const fwd = terminalForwarder(forwards, () => null);
    const free = await new Promise<number>((resolve) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => {
        const a = s.address();
        s.close(() => resolve(typeof a === 'object' && a ? a.port : 0));
      });
    });
    // The fixed local port stands in for the host port in this test.
    expect(await forwards.hold('signin:t1', 'build-box', dev.port, { localPort: free })).toBe(free);
    // The terminal announces a server it never opened: its chip set is empty.
    await fwd.setWanted('t1', 'build-box', []);
    expect(forwards.list().map((f) => f.holders)).toEqual([['signin:t1']]);
    fwd.release('t1');
    expect(forwards.list()).toEqual([]);
    // holdFixed takes that holder, on the host port's own number here.
    const hold = vi.spyOn(forwards, 'hold').mockResolvedValue(null);
    await fwd.holdFixed('t1', 'build-box', 1455);
    expect(hold).toHaveBeenCalledWith('signin:t1', 'build-box', 1455, { localPort: 1455 });
  });

  it('never joins a forward of that host port bound on another local port', async () => {
    const dev = await devServer();
    const { forwards } = setup();
    const any = (await forwards.hold('pty:server', 'build-box', dev.port))!;
    expect(
      await forwards.hold('pty:signin', 'build-box', dev.port, { localPort: any + 1 }),
    ).toBeNull();
    expect(forwards.list()[0].holders).toEqual(['pty:server']);
    expect(await forwards.hold('pty:signin', 'build-box', dev.port, { localPort: any })).toBe(any);
  });

  it('refuses a host it has no channel for, and everything after dispose', async () => {
    const { forwards } = setup();
    const local = (await forwards.hold('pty:a', 'elsewhere', 5173))!;
    // The listener exists but has nobody to carry its connections.
    const b = await browse(local);
    await vi.waitFor(() => expect(b.closed()).toBe(true));
    forwards.dispose();
    expect(await forwards.hold('pty:a', 'build-box', 5173)).toBeNull();
    expect(await refused(local)).toBe(true);
  });
});

describe('uploads and refusals', () => {
  // Review: browser bytes were cast without any backpressure - a large POST
  // body piled up in the bridge and the daemon.
  it('holds a large upload to a window until the host server takes it, then delivers it whole', async () => {
    let got = 0;
    const dev = await devServer((s) => s.on('data', (d) => (got += d.length)));
    const b = setup();
    const local = (await b.forwards.hold('pty:a', 'build-box', dev.port))!;
    b.holdAcks(true);
    const total = 5 * 1024 * 1024;
    const browser = await browse(local);
    browser.socket.write(Buffer.alloc(total, 3));
    await new Promise((r) => setTimeout(r, 300));
    // No acks: at most a window (plus the chunk that crossed it) went out.
    expect(b.sentBytes()).toBeLessThanOrEqual(FORWARD_WINDOW_BYTES + 128 * 1024);
    expect(b.sentBytes()).toBeLessThan(total);
    b.holdAcks(false);
    await vi.waitFor(
      () => {
        b.holdAcks(false);
        expect(got).toBe(total);
      },
      { timeout: 10_000, interval: 50 },
    );
  });

  it('closes the browser connection when the host refuses the stream, and keeps nothing', async () => {
    const dead = await devServer();
    const port = dead.port;
    await new Promise<void>((r) => servers.pop()!.close(() => r()));
    const b = setup();
    const local = (await b.forwards.hold('pty:a', 'build-box', port))!;
    const browser = await browse(local);
    await vi.waitFor(() => expect(browser.closed()).toBe(true));
    expect(b.forwards.list()).toEqual([
      { hostId: 'build-box', port, localPort: local, streams: 0, holders: ['pty:a'] },
    ]);
    expect(b.host.count()).toBe(0);
  });
});

describe('the remembered local ports', () => {
  it('reads leniently and drops anything that is not a port', () => {
    expect(
      parsePortMemory(
        JSON.stringify({ 'build-box:5173': 51234, 'build-box:3000': 80, bad: 4000, 'x:1': 'y' }),
      ),
    ).toEqual({ 'build-box:5173': 51234 });
    expect(parsePortMemory('not json')).toEqual({});
    expect(parsePortMemory('[1]')).toEqual({});
  });

  it('keeps the newest last and caps the list', () => {
    let m = {};
    for (let i = 0; i < PORT_MEMORY_MAX + 5; i++)
      m = rememberPort(m, 'build-box', 3000 + i, 40000 + i);
    expect(Object.keys(m)).toHaveLength(PORT_MEMORY_MAX);
    expect(m).not.toHaveProperty(portMemoryKey('build-box', 3000));
    m = rememberPort(m, 'build-box', 3010, 41111);
    expect(Object.keys(m).at(-1)).toBe('build-box:3010');
  });
});
