import { spawn, type ChildProcess } from 'node:child_process';
import { DeviceError } from '../device-backend';

/**
 * The iOS helper's control channel (pro/native/ios-helper/PROTOCOL.md):
 * JSON-RPC 2.0 as NDJSON on stdio, requests on stdin, responses and the
 * `ready` notification on stdout, diagnostics on stderr. Frames never share
 * this pipe (they go over a Unix socket), so a burst of video cannot delay a
 * reply.
 *
 * Every call has a deadline. A reply after its deadline is dropped; a helper
 * that exits rejects everything in flight.
 */

export type SpawnHelper = (
  command: string,
  args: readonly string[],
) => Pick<ChildProcess, 'stdin' | 'stdout' | 'stderr' | 'kill' | 'once' | 'pid'>;

const DEFAULT_DEADLINE_MS = 15_000;
const READY_DEADLINE_MS = 20_000;
/** A line longer than this is a broken helper (a tree is capped well below). */
const MAX_LINE = 64 * 1024 * 1024;

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class HelperClient {
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  private buf = '';
  private exited = false;
  private readonly readyPromise: Promise<void>;
  private readonly onExit = new Set<(why: string) => void>();
  private readonly child: ReturnType<SpawnHelper>;

  constructor(
    command: string,
    args: readonly string[],
    opts: { spawnHelper?: SpawnHelper; onStderr?: (text: string) => void } = {},
  ) {
    const doSpawn: SpawnHelper =
      opts.spawnHelper ?? ((c, a) => spawn(c, [...a], { stdio: ['pipe', 'pipe', 'pipe'] }));
    this.child = doSpawn(command, args);
    let markReady!: () => void;
    let failReady!: (e: Error) => void;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      markReady = resolve;
      failReady = reject;
    });
    // Never an unhandled rejection: a caller that never awaits `ready()` still
    // learns of the exit through its calls.
    this.readyPromise.catch(() => {});
    const readyTimer = setTimeout(
      () => failReady(new DeviceError('The simulator bridge did not start', 'ETIMEDOUT')),
      READY_DEADLINE_MS,
    );
    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (chunk: string) => {
      this.buf += chunk;
      if (this.buf.length > MAX_LINE) {
        this.kill('a reply past the size cap');
        return;
      }
      let nl: number;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        let msg: {
          id?: number;
          method?: string;
          result?: unknown;
          error?: { code?: number; message?: string };
        };
        try {
          msg = JSON.parse(line) as typeof msg;
        } catch {
          continue;
        }
        if (msg.method === 'ready') {
          clearTimeout(readyTimer);
          markReady();
          continue;
        }
        if (typeof msg.id !== 'number') continue;
        const p = this.pending.get(msg.id);
        if (!p) continue; // after its deadline: dropped
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) {
          p.reject(new DeviceError(msg.error.message ?? 'The simulator bridge failed', 'EHELPER'));
        } else p.resolve(msg.result);
      }
    });
    this.child.stderr?.setEncoding('utf8');
    this.child.stderr?.on('data', (t: string) => opts.onStderr?.(t));
    this.child.once('exit', (code: number | null, signal: string | null) => {
      clearTimeout(readyTimer);
      this.exited = true;
      const why = signal ? `signal ${signal}` : `exit code ${code}`;
      failReady(new DeviceError(`The simulator bridge stopped (${why})`, 'EHELPER'));
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new DeviceError(`The simulator bridge stopped (${why})`, 'EHELPER'));
      }
      this.pending.clear();
      for (const f of this.onExit) f(why);
    });
    this.child.once('error', () => {
      // 'exit' may not follow a spawn failure; settle everything here too.
      if (this.exited) return;
      this.exited = true;
      clearTimeout(readyTimer);
      failReady(new DeviceError('The simulator bridge could not start', 'EHELPER'));
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new DeviceError('The simulator bridge could not start', 'EHELPER'));
      }
      this.pending.clear();
      for (const f of this.onExit) f('spawn error');
    });
  }

  get alive(): boolean {
    return !this.exited;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  ready(): Promise<void> {
    return this.readyPromise;
  }

  exited$(f: (why: string) => void): () => void {
    this.onExit.add(f);
    return () => this.onExit.delete(f);
  }

  call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    deadlineMs = DEFAULT_DEADLINE_MS,
  ): Promise<T> {
    if (this.exited)
      return Promise.reject(new DeviceError('The simulator bridge is not running', 'EHELPER'));
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DeviceError(`The simulator did not answer (${method})`, 'ETIMEDOUT'));
      }, deadlineMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  kill(why = 'stopped'): void {
    if (this.exited) return;
    void why;
    this.child.stdin?.end();
    this.child.kill('SIGTERM');
  }
}
