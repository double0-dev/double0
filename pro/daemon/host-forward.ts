import { connect as netConnect, type Socket } from 'node:net';
import {
  FORWARD_ACK_BYTES,
  FORWARD_CONNECT_TIMEOUT_MS,
  FORWARD_PIECES_IN_FLIGHT,
  FORWARD_WINDOW_BYTES,
  MAX_FORWARDS_PER_HOST,
  MAX_STREAMS_PER_FORWARD,
  STREAM_PIECE_BYTES,
  forwardAckArgs,
  forwardCloseArgs,
  forwardDataArgs,
  forwardOpenArgs,
  type CastOp,
} from '../../src/main/daemon/protocol';
import type { OpConnection } from './host-ops';

/**
 * A forwarded dev server's streams on the host.
 * Pure node: each `forwardOpen` connects to a LOOPBACK port on
 * this machine - `127.0.0.1`, then `::1` (a server bound to `localhost` may
 * sit on either) - and its bytes travel as `forward-data` events to the ONE
 * connection that opened it; the client's bytes come back as `forwardData`
 * casts. Nothing but loopback is ever reached: the host is fixed here, only
 * the port comes from the wire.
 *
 * Backpressure, both ways: the server's socket is paused while the bytes
 * sent to the client and not yet acknowledged (`forwardAck`) pass
 * FORWARD_WINDOW_BYTES, or while FORWARD_PIECES_IN_FLIGHT pieces still wait
 * for the bridge socket to take them (each `emit` resolves on drain) - a
 * large bundle download never piles up in the daemon's memory. The client's
 * bytes are acknowledged (`forward-ack`) once the server's socket flushed
 * them, and the client pauses the browser past the same window - an upload
 * never piles up here either.
 *
 * Half-close: a `forwardClose` ends the server's socket gracefully (`end()`:
 * what was written still goes, then FIN) and the server's own end closes the
 * stream; a half-open TCP stream is not carried on. Browsers never half-close
 * an HTTP or WebSocket connection, so a dev server never waits for more of a
 * request after the client's FIN.
 */
export type HostForwardsDeps = {
  /** Connect to a loopback port (tests may point it elsewhere). */
  connect?: (port: number, host: string) => Socket;
  log?: (message: string) => void;
  /** Loopback addresses tried in order. */
  hosts?: readonly string[];
  /** A dial that has not connected by then fails (tests shorten it). */
  connectTimeoutMs?: number;
};

type Stream = {
  key: string;
  streamId: string;
  port: number;
  owner: OpConnection;
  socket: Socket;
  /** Bytes sent to the client it has not acknowledged. */
  unacked: number;
  /** Event pieces in flight to the bridge socket. */
  inFlight: number;
  /** The client ended its side (or we did): no forward-close is owed to it. */
  closedByClient: boolean;
  /** Client bytes the server's socket flushed, not yet acknowledged. */
  upAcked: number;
  done: boolean;
};

export const FORWARD_LOOPBACK_HOSTS = ['127.0.0.1', '::1'] as const;

export type HostForwards = {
  /** `forwardOpen`: resolves once the host's server accepted, rejects with why not. */
  open(args: unknown, conn: OpConnection): Promise<{ ok: true }>;
  /** `forwardData` / `forwardClose` / `forwardAck`, in arrival order. */
  cast(op: CastOp, args: unknown, conn: OpConnection): void;
  handlesCast(op: CastOp): boolean;
  connectionGone(conn: OpConnection): void;
  /** Live streams (tests, logs). */
  count(): number;
  dispose(): void;
};

const keyOf = (connId: number, streamId: string): string => `${connId}:${streamId}`;

export function createHostForwards(deps: HostForwardsDeps = {}): HostForwards {
  const log = deps.log ?? (() => {});
  const hosts = deps.hosts ?? FORWARD_LOOPBACK_HOSTS;
  const connectTo = deps.connect ?? ((port, host) => netConnect({ port, host }));
  const timeoutMs = deps.connectTimeoutMs ?? FORWARD_CONNECT_TIMEOUT_MS;
  const streams = new Map<string, Stream>();

  /** Streams being dialled: they count against the caps from the first moment. */
  const reserved = new Map<string, { connId: number; port: number }>();

  const slotsOf = (connId: number): { port: number }[] => [
    ...[...streams.values()].filter((s) => s.owner.id === connId),
    ...[...reserved.values()].filter((r) => r.connId === connId),
  ];
  const streamsOf = (connId: number): Stream[] =>
    [...streams.values()].filter((s) => s.owner.id === connId);

  /** The first loopback address that takes a connection, or the last error. */
  const dial = (port: number): Promise<Socket> =>
    new Promise((resolve, reject) => {
      let i = 0;
      const next = (lastErr: Error | null): void => {
        if (i >= hosts.length) {
          reject(lastErr ?? new Error('ECONNREFUSED'));
          return;
        }
        const socket = connectTo(port, hosts[i++]);
        // A loopback port that never answers (a firewall rule, a stuck
        // server) must not hold the open - nor its slot - for long.
        const timer = setTimeout(() => {
          socket.destroy();
          next(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }));
        }, timeoutMs);
        const fail = (err: Error): void => {
          clearTimeout(timer);
          socket.destroy();
          next(err);
        };
        socket.once('error', fail);
        socket.once('connect', () => {
          clearTimeout(timer);
          socket.off('error', fail);
          resolve(socket);
        });
      };
      next(null);
    });

  const updateFlow = (s: Stream): void => {
    if (s.done) return;
    const hold = s.unacked > FORWARD_WINDOW_BYTES || s.inFlight >= FORWARD_PIECES_IN_FLIGHT;
    if (hold && !s.socket.isPaused()) s.socket.pause();
    else if (!hold && s.socket.isPaused()) s.socket.resume();
  };

  const finish = (s: Stream, error?: string): void => {
    if (s.done) return;
    s.done = true;
    streams.delete(s.key);
    if (!s.closedByClient && !s.owner.closed) {
      void s.owner.emit({
        type: 'forward-close',
        streamId: s.streamId,
        ...(error ? { error } : {}),
      });
    }
  };

  const open = async (args: unknown, conn: OpConnection): Promise<{ ok: true }> => {
    const a = forwardOpenArgs(args);
    if (!a) throw new Error('bad args');
    const key = keyOf(conn.id, a.streamId);
    if (streams.has(key) || reserved.has(key)) throw new Error('stream exists');
    // The caps count the streams being dialled too, and the slot is taken
    // BEFORE the await: two opens racing never both get the last one.
    const mine = slotsOf(conn.id);
    const ports = new Set(mine.map((s) => s.port));
    if (!ports.has(a.port) && ports.size >= MAX_FORWARDS_PER_HOST) {
      throw new Error('too many forwards');
    }
    if (mine.filter((s) => s.port === a.port).length >= MAX_STREAMS_PER_FORWARD) {
      throw new Error('too many connections');
    }
    reserved.set(key, { connId: conn.id, port: a.port });
    let socket: Socket;
    try {
      socket = await dial(a.port);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new Error(code ?? (err instanceof Error ? err.message : String(err)), { cause: err });
    } finally {
      reserved.delete(key);
    }
    // The client went while we dialled: nobody to serve.
    if (conn.closed) {
      socket.destroy();
      throw new Error('connection closed');
    }
    const s: Stream = {
      key,
      streamId: a.streamId,
      port: a.port,
      owner: conn,
      socket,
      unacked: 0,
      inFlight: 0,
      closedByClient: false,
      upAcked: 0,
      done: false,
    };
    streams.set(key, s);
    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => {
      if (s.done) return;
      for (let off = 0; off < chunk.length; off += STREAM_PIECE_BYTES) {
        const piece = chunk.subarray(off, off + STREAM_PIECE_BYTES);
        s.unacked += piece.length;
        s.inFlight += 1;
        void conn
          .emit({ type: 'forward-data', streamId: s.streamId, data: piece.toString('base64') })
          .then(() => {
            s.inFlight -= 1;
            updateFlow(s);
          });
      }
      updateFlow(s);
    });
    socket.on('error', (err) => {
      log(`forward ${a.port}: ${err.message}`);
      finish(s, (err as NodeJS.ErrnoException).code ?? err.message);
    });
    socket.on('close', () => finish(s));
    return { ok: true };
  };

  const cast = (op: CastOp, args: unknown, conn: OpConnection): void => {
    switch (op) {
      case 'forwardData': {
        const a = forwardDataArgs(args);
        const s = a && streams.get(keyOf(conn.id, a.streamId));
        if (!a || !s || s.done) return;
        const bytes = Buffer.from(a.data, 'base64');
        // Acknowledged once the server's socket flushed it: the client keeps
        // at most a window of upload in flight (port-forward.ts).
        s.socket.write(bytes, () => {
          if (s.done || conn.closed) return;
          s.upAcked += bytes.length;
          if (s.upAcked >= FORWARD_ACK_BYTES) {
            void conn.emit({ type: 'forward-ack', streamId: s.streamId, bytes: s.upAcked });
            s.upAcked = 0;
          }
        });
        return;
      }
      case 'forwardClose': {
        const a = forwardCloseArgs(args);
        const s = a && streams.get(keyOf(conn.id, a.streamId));
        if (!s) return;
        s.closedByClient = true;
        // Graceful: what was written still reaches the server, then FIN.
        s.socket.end();
        // A server that never closes its side must not hold the stream open.
        setTimeout(() => s.socket.destroy(), 5000).unref?.();
        return;
      }
      case 'forwardAck': {
        const a = forwardAckArgs(args);
        const s = a && streams.get(keyOf(conn.id, a.streamId));
        if (!a || !s) return;
        s.unacked = Math.max(0, s.unacked - a.bytes);
        updateFlow(s);
        return;
      }
      default:
        return;
    }
  };

  return {
    open,
    cast,
    handlesCast: (op) => op === 'forwardData' || op === 'forwardClose' || op === 'forwardAck',
    connectionGone: (conn) => {
      // Its streams have nowhere to go: the browser side reconnects through a
      // new connection (the laptop keeps its listener across reconnects).
      for (const s of streamsOf(conn.id)) {
        s.closedByClient = true;
        s.socket.destroy();
        finish(s);
      }
    },
    count: () => streams.size,
    dispose: () => {
      for (const s of [...streams.values()]) {
        s.closedByClient = true;
        s.socket.destroy();
        finish(s);
      }
    },
  };
}
