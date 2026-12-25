import { spawn, type ChildProcess } from 'node:child_process';
import { Duplex, Transform } from 'node:stream';
import { DaemonClient } from '../../../src/main/daemon/daemon-client';
import { BRIDGE_READY, BRIDGE_TOKEN } from '../../daemon/daemon-modes';
import { appendTail, classifyStderr, remoteMessage, type SshFailure } from './ssh-argv';

/**
 * The bridge to a host's daemon:
 * one `ssh` child with no pty, its stdin / stdout carrying the daemon
 * protocol to `daemon.js connect` on the host, its stderr kept for the
 * failure classes. The child is main's, never a window's.
 *
 * - Everything the remote login shell prints before `connect` takes over (a
 *   profile's banner) is dropped up to the BRIDGE_READY line.
 * - A dying ssh closes its stdin under us: EPIPE is a close, never a throw.
 * - An app-level ping every 10 s; two missed pongs end the bridge (a socket
 *   that dies without a close frame went unnoticed for ~50 s otherwise).
 */
export const CONNECT_TIMEOUT_MS = 20_000;
/**
 * 6 s, not the spec's 10 s: two missed pongs then end the bridge within
 * 12-18 s of a silent cut - the "Unreachable within 20 s" the plan's
 * verification asks for (10 s gave up to 30 s).
 */
export const PING_INTERVAL_MS = 6_000;
export const PING_MISSES = 2;

/** A bridge that did not get to a welcome, with why. */
export class BridgeError extends Error {
  /** ECONNREFUSED / ENOENT for a daemon socket that is dead / gone (daemon-backend.ts). */
  readonly code?: string;
  constructor(
    message: string,
    readonly failure: SshFailure,
    readonly stderr: string,
    readonly exitCode: number | null,
  ) {
    super(message);
    const remote = remoteMessage(stderr) ?? '';
    if (/ECONNREFUSED/.test(remote)) this.code = 'ECONNREFUSED';
    else if (/ENOENT/.test(remote)) this.code = 'ENOENT';
  }
}

/** Drops the stream's bytes up to and including the BRIDGE_READY line. */
export function skipUntilReady(): Transform {
  let ready = false;
  let head = '';
  return new Transform({
    transform(chunk: Buffer | string, _enc, cb) {
      if (ready) return cb(null, chunk);
      head += chunk.toString();
      const at = head.indexOf(BRIDGE_READY);
      if (at < 0) {
        // Keep only what could still be the start of the marker.
        if (head.length > 64 * 1024) head = head.slice(-BRIDGE_READY.length);
        return cb();
      }
      ready = true;
      const rest = head.slice(at + BRIDGE_READY.length);
      head = '';
      cb(null, rest.length > 0 ? rest : undefined);
    },
  });
}

export type BridgeOptions = {
  sshPath: string;
  argv: string[];
  appVersion: string;
  buildId: string;
  label: string;
  timeoutMs?: number;
  pingIntervalMs?: number;
  spawnImpl?: typeof spawn;
  log?: (message: string) => void;
};

export type Bridge = {
  client: DaemonClient;
  child: ChildProcess;
  /** The last 8 KiB of the child's stderr. */
  stderr: () => string;
};

/**
 * Start the ssh child and say hello through it. Resolves with the connected
 * client; rejects with a classified `BridgeError` (the child is gone by then).
 * Closing the client kills the child, the child exiting closes the client.
 */
export function openBridge(opts: BridgeOptions): Promise<Bridge> {
  const spawnFn = opts.spawnImpl ?? spawn;
  const child = spawnFn(opts.sshPath, opts.argv, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr = appendTail(stderr, chunk);
  });
  child.stdin?.on('error', () => undefined);
  child.stdout?.on('error', () => undefined);
  let exitCode: number | null = null;
  const exited = new Promise<void>((resolve) => {
    child.on('close', (code) => {
      exitCode = code;
      resolve();
    });
    child.on('error', (err) => {
      stderr = appendTail(stderr, `${err.message}\n`);
      resolve();
    });
  });
  const readable = child.stdout!.pipe(skipUntilReady());
  const stream = Duplex.from({ readable, writable: child.stdin! });
  stream.on('error', () => undefined);

  return DaemonClient.connectOver(
    stream,
    { token: BRIDGE_TOKEN, appVersion: opts.appVersion, buildId: opts.buildId },
    { label: opts.label, timeoutMs: opts.timeoutMs ?? CONNECT_TIMEOUT_MS },
  ).then(
    (client) => {
      client.onClose(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      });
      void exited.then(() => {
        if (!client.closed) client.close();
      });
      startPing(client, opts.pingIntervalMs ?? PING_INTERVAL_MS, () => {
        opts.log?.(`${opts.label}: no pong twice - reconnecting`);
        client.close();
      });
      return { client, child, stderr: () => stderr };
    },
    async (err: unknown) => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      // The exit (and the rest of stderr) follows the kill; wait briefly for it.
      await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
      const failure = classifyStderr(stderr, {
        exitCode,
        forwarding: opts.argv.includes('-R'),
      });
      const message =
        remoteMessage(stderr) ??
        lastLine(stderr) ??
        (err instanceof Error ? err.message : String(err));
      throw new BridgeError(message, failure, stderr, exitCode);
    },
  );
}

function lastLine(text: string): string | null {
  const lines = text
    .trim()
    .split('\n')
    .filter((l) => l.trim().length > 0);
  return lines.length > 0 ? lines[lines.length - 1].trim() : null;
}

/**
 * Ping every `intervalMs`; a pong missing for `PING_MISSES` intervals in a
 * row calls `onDead`. Stops with the client. Skipped for a daemon that does
 * not list `ping` (the client refuses the call then).
 */
export function startPing(
  client: Pick<DaemonClient, 'call' | 'onClose' | 'closed' | 'welcome'>,
  intervalMs: number,
  onDead: () => void,
): () => void {
  if (!client.welcome.caps?.includes('ping')) return () => undefined;
  let misses = 0;
  let inFlight = false;
  const timer = setInterval(() => {
    if (client.closed) return stop();
    if (inFlight) {
      misses += 1;
      if (misses >= PING_MISSES) {
        stop();
        onDead();
      }
      return;
    }
    inFlight = true;
    client.call('ping', {}).then(
      () => {
        inFlight = false;
        misses = 0;
      },
      () => {
        inFlight = false;
      },
    );
  }, intervalMs);
  timer.unref?.();
  const stop = (): void => clearInterval(timer);
  client.onClose(stop);
  return stop;
}
