import { randomBytes } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import {
  FORWARD_ACK_BYTES,
  FORWARD_WINDOW_BYTES,
  MAX_FORWARDS_PER_HOST,
  MAX_STREAMS_PER_FORWARD,
  STREAM_PIECE_BYTES,
  type CallOp,
  type CastOp,
  type HostOpEvent,
} from '../../../src/main/daemon/protocol';

/**
 * Forwarded dev servers: a
 * server a remote terminal announces on the host's `localhost:<port>` gets a
 * listener on THIS machine's `127.0.0.1:<local>`, and every connection a
 * browser tab makes to it becomes a `forward*` stream through the host's
 * daemon over the existing ssh bridge - never `ssh -L` (no ControlMaster on
 * Windows, no sshd forwarding policy to hit).
 *
 * Lifecycle (the leak rules):
 * - A forward lives while a HOLDER wants it - main's own record of which
 *   terminal announced the server (terminal.ts › ServerDetector), never a
 *   renderer: a window reload holds nothing and leaks nothing.
 * - The listener survives a bridge drop: the connections in flight are
 *   closed (the page's HMR client reconnects / reloads) and new ones are
 *   refused until the host is back, so the local port - and the browser
 *   tab's URL - stay the same across a reconnect.
 * - The last holder gone, the host removed, or quit: the listener closes and
 *   every connection it accepted is destroyed.
 * - The local port is remembered per host and port (`preferredPort`), so a
 *   relaunch binds the same one when it is free and a restored tab's URL
 *   still works.
 *
 * Pure node (`net`), no Electron: the channel to each host is injected.
 */
export type ForwardChannel = {
  /** `forwardOpen` on this build's daemon of the host; rejects when there is none. */
  call<T>(op: CallOp, args: Record<string, unknown>): Promise<T>;
  /** A cast to that daemon - false when not connected (nothing is queued). */
  cast(op: CastOp, args: Record<string, unknown>): boolean;
  /** Connected, and the daemon announces the `forward` cap. */
  canForward(): boolean;
  onEvent(listener: (ev: HostOpEvent) => void): () => void;
  onDisconnected(listener: () => void): () => void;
};

export type PortForwardsDeps = {
  channelFor: (hostId: string) => ForwardChannel | null;
  /** The local port this host port had last time (a relaunch tries it first). */
  preferredPort?: (hostId: string, port: number) => number | null;
  remember?: (hostId: string, port: number, localPort: number) => void;
  log?: (message: string) => void;
  /** The local address listened on - always loopback; tests keep the default. */
  listenHost?: string;
};

type LocalStream = {
  id: string;
  socket: Socket;
  forward: Forward;
  open: boolean;
  /** The host ended its side: no forwardClose is owed to it. */
  remoteClosed: boolean;
  /** Delivered to the browser and not yet acknowledged to the host. */
  ackPending: number;
  /** Browser bytes sent to the host that its server has not taken yet (`forward-ack`). */
  upUnacked: number;
  done: boolean;
};

type Forward = {
  key: string;
  hostId: string;
  port: number;
  holders: Set<string>;
  server: Server | null;
  localPort: number | null;
  /** The listener is being bound. */
  opening: Promise<number | null> | null;
  /**
   * Bound on exactly this local port or not at all (a sign-in whose browser
   * comes back to `localhost:<port>`, agent-sign-in.ts) - never remembered.
   */
  fixedLocal: number | null;
  streams: Set<LocalStream>;
  closed: boolean;
};

type HostSide = {
  channel: ForwardChannel;
  streams: Map<string, LocalStream>;
  off: () => void;
};

const keyOf = (hostId: string, port: number): string => `${hostId}\0${port}`;

/** A live forward as `list()` reports it. */
export type ForwardInfo = {
  hostId: string;
  port: number;
  localPort: number;
  /** Connections open through it now. */
  streams: number;
  /** `pty:<id>`, `agent:<id>`, `agent:chat:<sid>`, `manual:<hostId>:<port>`. */
  holders: string[];
};

export class PortForwards {
  private readonly forwards = new Map<string, Forward>();
  private readonly hosts = new Map<string, HostSide>();
  private readonly changeListeners = new Set<() => void>();
  private disposed = false;

  constructor(private readonly deps: PortForwardsDeps) {}

  private log(message: string): void {
    this.deps.log?.(message);
  }

  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private changed(): void {
    for (const l of this.changeListeners) l();
  }

  /** The local port of a live forward, or null. */
  localPort(hostId: string, port: number): number | null {
    const f = this.forwards.get(keyOf(hostId, port));
    return f && !f.closed ? f.localPort : null;
  }

  /** Every live forward (Settings › Hosts › Forwards, logs, tests), with who holds it. */
  list(): ForwardInfo[] {
    const out: ForwardInfo[] = [];
    for (const f of this.forwards.values()) {
      if (!f.closed && f.localPort !== null) {
        out.push({
          hostId: f.hostId,
          port: f.port,
          localPort: f.localPort,
          streams: f.streams.size,
          holders: [...f.holders],
        });
      }
    }
    return out;
  }

  /**
   * The user stopped a forward (Settings › Hosts › Forwards): every holder
   * lets go, the listener closes and its connections end. True when there
   * was one.
   */
  stop(hostId: string, port: number): boolean {
    const f = this.forwards.get(keyOf(hostId, port));
    if (!f || f.closed) return false;
    this.close(f);
    return true;
  }

  /**
   * What `holder` (a terminal) wants forwarded on `hostId` now: new ports are
   * opened, ports it no longer names are released. Resolves once the new
   * listeners are bound (a port the cap refused has none).
   */
  async setWanted(holder: string, hostId: string, ports: readonly number[]): Promise<void> {
    const want = new Set(ports.map((p) => keyOf(hostId, p)));
    for (const f of [...this.forwards.values()]) {
      if (f.holders.has(holder) && !want.has(f.key)) this.drop(f, holder);
    }
    await Promise.all(ports.map((p) => this.hold(holder, hostId, p)));
  }

  /** Every forward `holder` held is released (its terminal ended). */
  releaseHolder(holder: string): void {
    for (const f of [...this.forwards.values()]) if (f.holders.has(holder)) this.drop(f, holder);
  }

  /** A host was removed: every forward to it closes, whoever held it. */
  releaseHost(hostId: string): void {
    for (const f of [...this.forwards.values()]) if (f.hostId === hostId) this.close(f);
    const side = this.hosts.get(hostId);
    if (side) {
      side.off();
      this.hosts.delete(hostId);
    }
  }

  /** Quit: every listener and connection goes. */
  dispose(): void {
    this.disposed = true;
    for (const f of [...this.forwards.values()]) this.close(f);
    for (const side of this.hosts.values()) side.off();
    this.hosts.clear();
  }

  /**
   * Hold a forward of `hostId:port` for `holder`; resolves with the local
   * port, or null when the per-host cap is reached or nothing could be bound.
   *
   * `localPort`: this exact port on this computer or nothing - no fallback to
   * a remembered or free port (a sign-in's browser redirect names the port, so
   * a forward anywhere else would send it to whatever listens there). A
   * forward of that host port already bound elsewhere is not joined.
   */
  async hold(
    holder: string,
    hostId: string,
    port: number,
    opts: { localPort?: number } = {},
  ): Promise<number | null> {
    if (this.disposed) return null;
    const key = keyOf(hostId, port);
    let f = this.forwards.get(key);
    if (f && opts.localPort !== undefined) {
      const bound = f.opening ? await f.opening : f.localPort;
      if (bound !== opts.localPort) return null;
      f = this.forwards.get(key);
    }
    if (!f) {
      const live = [...this.forwards.values()].filter((x) => x.hostId === hostId).length;
      if (live >= MAX_FORWARDS_PER_HOST) {
        this.log(`forward ${port}: ${MAX_FORWARDS_PER_HOST} forwards to this host already`);
        return null;
      }
      f = {
        key,
        hostId,
        port,
        holders: new Set(),
        server: null,
        localPort: null,
        opening: null,
        fixedLocal: opts.localPort ?? null,
        streams: new Set(),
        closed: false,
      };
      this.forwards.set(key, f);
      const forward = f;
      forward.opening = this.listen(forward).finally(() => {
        forward.opening = null;
      });
    }
    const joined = !f.holders.has(holder);
    f.holders.add(holder);
    // A second holder of a bound forward: the list names it too.
    if (joined && f.holders.size > 1 && f.localPort !== null) this.changed();
    const localPort = f.opening ? await f.opening : f.localPort;
    return f.closed ? null : localPort;
  }

  private drop(f: Forward, holder: string): void {
    if (!f.holders.delete(holder)) return;
    if (f.holders.size === 0) this.close(f);
    else if (f.localPort !== null) this.changed();
  }

  private close(f: Forward): void {
    if (f.closed) return;
    f.closed = true;
    this.forwards.delete(f.key);
    for (const s of [...f.streams]) this.endStream(s, { tellHost: true, destroy: true });
    if (f.server) {
      const server = f.server;
      f.server = null;
      server.close();
    }
    if (f.localPort !== null) this.changed();
  }

  private async listen(f: Forward): Promise<number | null> {
    const host = this.deps.listenHost ?? '127.0.0.1';
    const tryPorts =
      f.fixedLocal !== null
        ? [f.fixedLocal]
        : [this.deps.preferredPort?.(f.hostId, f.port) ?? null, 0].filter(
            (p, i, all): p is number => p !== null && all.indexOf(p) === i,
          );
    for (const want of tryPorts) {
      const server = createServer({ pauseOnConnect: true }, (socket) => this.accept(f, socket));
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen({ host, port: want, exclusive: true }, () => {
            server.off('error', reject);
            resolve();
          });
        });
      } catch (err) {
        server.close();
        this.log(`forward ${f.port}: could not listen on ${want}: ${String(err)}`);
        continue;
      }
      // A close (released before the bind finished) wins.
      if (f.closed) {
        server.close();
        return null;
      }
      server.on('error', (err) => this.log(`forward ${f.port}: ${String(err)}`));
      const address = server.address();
      const localPort = typeof address === 'object' && address ? address.port : null;
      f.server = server;
      f.localPort = localPort;
      if (localPort !== null && f.fixedLocal === null) {
        this.deps.remember?.(f.hostId, f.port, localPort);
      }
      this.changed();
      return localPort;
    }
    // Nothing bound: the forward is gone again.
    this.close(f);
    return null;
  }

  /** The host's side of every stream, subscribed once per host. */
  private hostSide(hostId: string): HostSide | null {
    const existing = this.hosts.get(hostId);
    if (existing) return existing;
    const channel = this.deps.channelFor(hostId);
    if (!channel) return null;
    const streams = new Map<string, LocalStream>();
    const offEvent = channel.onEvent((ev) => {
      if (ev.type !== 'forward-data' && ev.type !== 'forward-close' && ev.type !== 'forward-ack') {
        return;
      }
      const s = streams.get(ev.streamId);
      if (!s || s.done) return;
      if (ev.type === 'forward-ack') {
        // The host's server took that much of the upload: read the browser again.
        s.upUnacked = Math.max(0, s.upUnacked - ev.bytes);
        if (s.upUnacked <= FORWARD_WINDOW_BYTES && s.socket.isPaused()) s.socket.resume();
        return;
      }
      if (ev.type === 'forward-close') {
        s.remoteClosed = true;
        this.endStream(s, { tellHost: false, destroy: false });
        return;
      }
      const bytes = Buffer.from(ev.data, 'base64');
      s.socket.write(bytes, () => {
        // Delivered to the browser's socket: tell the host in steps, so it
        // reads its server again (FORWARD_WINDOW_BYTES on its side).
        if (s.done) return;
        s.ackPending += bytes.length;
        if (s.ackPending >= FORWARD_ACK_BYTES) {
          channel.cast('forwardAck', { streamId: s.id, bytes: s.ackPending });
          s.ackPending = 0;
        }
      });
    });
    // The bridge dropped: the host already forgot these streams. The
    // listener stays (same local port when the host is back).
    const offDown = channel.onDisconnected(() => {
      for (const s of [...streams.values()]) this.endStream(s, { tellHost: false, destroy: true });
    });
    const side: HostSide = {
      channel,
      streams,
      off: () => {
        offEvent();
        offDown();
      },
    };
    this.hosts.set(hostId, side);
    return side;
  }

  private accept(f: Forward, socket: Socket): void {
    socket.on('error', () => undefined);
    const side = f.closed ? null : this.hostSide(f.hostId);
    if (!side || !side.channel.canForward() || f.streams.size >= MAX_STREAMS_PER_FORWARD) {
      socket.destroy();
      return;
    }
    const s: LocalStream = {
      id: `fw${randomBytes(9).toString('hex')}`,
      socket,
      forward: f,
      open: false,
      remoteClosed: false,
      ackPending: 0,
      upUnacked: 0,
      done: false,
    };
    f.streams.add(s);
    side.streams.set(s.id, s);
    socket.setNoDelay(true);
    socket.on('close', () => this.endStream(s, { tellHost: true, destroy: false }));
    side.channel
      .call('forwardOpen', { streamId: s.id, port: f.port })
      .then(() => {
        if (s.done) {
          // The browser gave up while the host connected: end it there too.
          side.channel.cast('forwardClose', { streamId: s.id });
          return;
        }
        s.open = true;
        socket.on('data', (chunk: Buffer) => {
          for (let off = 0; off < chunk.length; off += STREAM_PIECE_BYTES) {
            const piece = chunk.subarray(off, off + STREAM_PIECE_BYTES);
            if (
              !side.channel.cast('forwardData', { streamId: s.id, data: piece.toString('base64') })
            ) {
              socket.destroy();
              return;
            }
            s.upUnacked += piece.length;
          }
          // A large upload (a POST body) waits for the host's server to take
          // it - never more than a window in the bridge or the daemon.
          if (s.upUnacked > FORWARD_WINDOW_BYTES) socket.pause();
        });
        // Half-close is not carried on: the browser's FIN ends the stream (the
        // host ends its server's socket gracefully - what was sent still
        // goes). Browsers never half-close an HTTP or WebSocket connection.
        socket.on('end', () => this.endStream(s, { tellHost: true, destroy: false }));
        socket.resume();
      })
      .catch((err: unknown) => {
        this.log(
          `forward ${f.port}: the host refused a connection: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.endStream(s, { tellHost: false, destroy: true });
      });
  }

  private endStream(s: LocalStream, opts: { tellHost: boolean; destroy: boolean }): void {
    if (s.done) {
      if (opts.destroy) s.socket.destroy();
      return;
    }
    s.done = true;
    s.forward.streams.delete(s);
    const side = this.hosts.get(s.forward.hostId);
    side?.streams.delete(s.id);
    if (opts.tellHost && s.open && !s.remoteClosed) {
      side?.channel.cast('forwardClose', { streamId: s.id });
    }
    if (opts.destroy) s.socket.destroy();
    // Graceful: what the host sent still reaches the browser, then FIN.
    else s.socket.end();
  }
}

// --- the local ports a relaunch tries first (`<userData>/hosts/forwards.json`) ---

/** `<hostId>:<host port>` → the local port it was forwarded to last. */
/**
 * What terminal.ts drives (its `ServerForwarder`), over the forwards, with
 * each kind of open under its own holder per terminal:
 * - `pty:<id>` - the dev servers the user opened from a chip; `setWanted`
 *   replaces this set on every server change of the terminal;
 * - `signin:<id>` - an agent sign-in's callback, on this computer's
 *   same port. Its own holder, or the terminal printing any new `localhost`
 *   URL mid-sign-in made `setWanted` drop it and the browser's redirect met a
 *   closed port;
 * - `agent:<id>` - a host agent's `d0 browser open localhost:…`.
 *
 * All three go with the terminal (`release`).
 */
export function terminalForwarder(
  forwards: PortForwards,
  remembered: (hostId: string, port: number) => number | null,
) {
  return {
    hold: (ptyId: string, hostId: string, port: number) =>
      forwards.hold(`pty:${ptyId}`, hostId, port),
    holdFixed: (ptyId: string, hostId: string, port: number) =>
      forwards.hold(`signin:${ptyId}`, hostId, port, { localPort: port }),
    setWanted: (ptyId: string, hostId: string, ports: number[]) =>
      forwards.setWanted(`pty:${ptyId}`, hostId, ports),
    release: (ptyId: string) => {
      forwards.releaseHolder(`pty:${ptyId}`);
      forwards.releaseHolder(`signin:${ptyId}`);
      forwards.releaseHolder(`agent:${ptyId}`);
    },
    localPort: (hostId: string, port: number) => forwards.localPort(hostId, port),
    remembered,
    onChange: (listener: () => void) => forwards.onChange(listener),
  };
}

export type PortMemory = Record<string, number>;

/** At most this many remembered ports (oldest first out). */
export const PORT_MEMORY_MAX = 200;

export function portMemoryKey(hostId: string, port: number): string {
  return `${hostId}:${port}`;
}

/** The memory file, read leniently: anything that is not a port is dropped. */
export function parsePortMemory(text: string): PortMemory {
  const out: PortMemory = {};
  try {
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (
        /^[^\0]{1,200}:\d{1,5}$/.test(k) &&
        typeof v === 'number' &&
        Number.isInteger(v) &&
        v >= 1024 &&
        v <= 65535
      ) {
        out[k] = v;
      }
    }
  } catch {
    // A broken file remembers nothing.
  }
  return out;
}

/** The memory with one port set (newest last), capped at PORT_MEMORY_MAX. */
export function rememberPort(
  memory: PortMemory,
  hostId: string,
  port: number,
  localPort: number,
): PortMemory {
  const key = portMemoryKey(hostId, port);
  const entries = Object.entries(memory).filter(([k]) => k !== key);
  entries.push([key, localPort]);
  return Object.fromEntries(entries.slice(-PORT_MEMORY_MAX));
}
