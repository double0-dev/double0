import { EventEmitter } from 'node:events';
import type { FSWatcher } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import type {
  ExecBinaryResult,
  ExecOptions,
  ExecResult,
  HostFs,
  HostRuntime,
  HostWatcher,
} from '../../../src/main/host-runtime';
import {
  INLINE_FILE_BYTES,
  TRANSFER_CHUNK_BYTES,
  type CallOp,
  type HostOpEvent,
} from '../../../src/main/daemon/protocol';
import type { ErrShape, StatShape } from '../../daemon/host-ops';
import { HostDownError } from '../../../src/main/host-runtime';

export { HostDownError, unreachableRuntime } from '../../../src/main/host-runtime';

/**
 * A remote host's `HostRuntime`:
 * git's runs, the explorer's and editor's files, the seed copy and
 * the watchers, answered by the host's daemon over the ssh bridge - so
 * git.ts, fs.ts and the rest keep their code and simply get this runtime from
 * `runtimeFor(path)` for a path under a remote project.
 *
 * Rules:
 * - Nothing of this machine's environment goes to the host: an `exec`'s env
 *   is reduced to what the caller ADDED to `process.env` (git.ts's
 *   GIT_OPTIONAL_LOCKS etc.), laid over the host's own login env there.
 * - Errors keep node's shape (`code` = ENOENT, EEXIST, ...); a host that is
 *   not connected answers `EHOSTDOWN` - never a local fallback.
 * - A run whose connection dropped is outcome-unknown: it
 *   rejects with EHOSTDOWN and is never re-sent.
 * - Large bodies travel as transfers in TRANSFER_CHUNK_BYTES pieces, both
 *   ways - a frame never nears the 8 MB cap.
 */
export type HostOpsChannel = {
  /** A call to the host's daemon of this build; rejects EHOSTDOWN when there is none. */
  call<T>(op: CallOp, args: Record<string, unknown>): Promise<T>;
  /** The daemon's streamed answers to this app's calls. */
  onEvent(listener: (ev: HostOpEvent) => void): () => void;
  /** A new connection to the daemon attached (watches are re-armed on it). */
  onConnected(listener: () => void): () => void;
  /** The connection went (runs in flight will never answer). */
  onDisconnected(listener: () => void): () => void;
};

const opId = (prefix: string): string => `${prefix}${randomBytes(9).toString('hex')}`;
/** A fresh transfer id (the `OP_ID` grammar). */
export const newTransferId = (): string => opId('t');

function errorOf(shape: ErrShape, path?: string): NodeJS.ErrnoException {
  const err = new Error(shape.message) as NodeJS.ErrnoException;
  if (shape.code) err.code = shape.code;
  if (path) err.path = path;
  return err;
}

/** A host `Stats` with the methods the handlers call. */
export function statsOf(s: StatShape) {
  return {
    ...s,
    mtime: new Date(s.mtimeMs),
    ctime: new Date(s.ctimeMs),
    atime: new Date(s.atimeMs),
    birthtime: new Date(s.birthtimeMs),
    isFile: () => s.kind === 'file',
    isDirectory: () => s.kind === 'dir',
    isSymbolicLink: () => s.kind === 'symlink',
    isSocket: () => false,
    isFIFO: () => false,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
  };
}

type DirentShape = { name: string; kind: StatShape['kind'] };

function direntOf(d: DirentShape, parentPath: string) {
  return {
    name: d.name,
    parentPath,
    path: parentPath,
    isFile: () => d.kind === 'file',
    isDirectory: () => d.kind === 'dir',
    isSymbolicLink: () => d.kind === 'symlink',
    isSocket: () => false,
    isFIFO: () => false,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
  };
}

/**
 * What a caller added to this process's environment - the only part of an
 * `exec` env that may travel. The laptop's PATH, HOME and TMPDIR never do.
 */
export function envOverlay(
  env: NodeJS.ProcessEnv | undefined,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!env) return out;
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && base[k] !== v) out[k] = v;
  }
  return out;
}

type Pending = {
  out: string[];
  outBytes: Buffer[];
  err: string;
  binary: boolean;
  /** ExecOptions.onStderr: each piece as it lands. */
  onStderr?: (chunk: string) => void;
  resolve: (r: { code: number; stdout: string | Buffer; stderr: string }) => void;
  reject: (e: Error) => void;
  timeoutMessage?: string;
};

type Incoming = {
  chunks: Buffer[];
  /** The bytes held in `chunks` so far. */
  bytes: number;
  /** The size the reply announced, once `receive` claims it. */
  limit: number | null;
  /** Refused as it arrived (past `limit` or the ceiling); its chunks are gone. */
  failure?: Error;
  done: ((err: Error | null) => void) | null;
  ended: boolean;
  error?: string;
  /** What the host's `transfer-end` announced. */
  size?: number;
  sha256?: string;
};

type RemoteWatcher = EventEmitter &
  HostWatcher & { watchId: string; armed: boolean; closed: boolean; close: () => void };

export type RemoteRuntimeOptions = {
  /** How long past an exec's own timeout the laptop waits for its exit. */
  graceMs?: number;
  /** The host's label as Settings names it (error copy). */
  label?: () => string;
  base?: NodeJS.ProcessEnv;
};

/** What an upload adds to a transfer. */
export type TransferOptions = {
  /** Aborted: no further chunk is sent and the call rejects with `AbortError`. */
  signal?: AbortSignal;
  /** The bytes of each chunk once the host took it. */
  onProgress?: (bytes: number) => void;
};

/**
 * The most a body from a host may carry on this side: the host's own read
 * cap (daemon/host-ops.ts › MAX_TRANSFER_BYTES, asserted equal in the test),
 * so an honest host never sends more; callers cap lower through stat. A body
 * past it, or past the size its reply announced, is refused as it arrives -
 * never collected whole first (a host's account can send anything).
 */
export const MAX_INCOMING_TRANSFER_BYTES = 64 * 1024 * 1024;

function tooLarge(message: string): Error {
  return Object.assign(new Error(message), { code: 'EFBIG' });
}

function abortError(): Error {
  return Object.assign(new Error('The operation was aborted'), {
    name: 'AbortError',
    code: 'ABORT_ERR',
  });
}

/**
 * A body sent to the host ahead of the call that uses it (`transferPut`, one
 * awaited chunk at a time - the bridge carries it at its own pace and a
 * terminal's keystrokes slip in between); resolves with its transfer id. A
 * failed send is cancelled on the host. Shared by `writeFile`, a relayed
 * agent archive and a `d0 browser` screenshot.
 */
export async function sendTransfer(
  call: <T>(op: CallOp, args: Record<string, unknown>) => Promise<T>,
  body: Buffer,
  transferId: string,
  pathForErrors = '',
  opts: TransferOptions = {},
): Promise<string> {
  try {
    for (let i = 0, seq = 0; i < body.length || seq === 0; i += TRANSFER_CHUNK_BYTES, seq++) {
      // Cancelled: stop after the chunk in flight (an upload's Cancel).
      if (opts.signal?.aborted) throw abortError();
      const piece = body.subarray(i, i + TRANSFER_CHUNK_BYTES);
      const r = await call<{ ok?: number; err?: ErrShape }>('transferPut', {
        transferId,
        seq,
        data: piece.toString('base64'),
      });
      if (r.err) throw errorOf(r.err, pathForErrors);
      opts.onProgress?.(piece.length);
    }
  } catch (err) {
    void call('transferCancel', { transferId }).catch(() => undefined);
    throw err;
  }
  return transferId;
}

export function createRemoteRuntime(
  hostId: string,
  channel: HostOpsChannel,
  opts: RemoteRuntimeOptions = {},
): HostRuntime {
  const execs = new Map<string, Pending>();
  const transfers = new Map<string, Incoming>();
  /** Transfers refused mid-stream: their later chunks are dropped until the end. */
  const refused = new Set<string>();
  const incoming = (transferId: string): Incoming => {
    let t = transfers.get(transferId);
    if (!t) {
      t = { chunks: [], bytes: 0, limit: null, done: null, ended: false };
      transfers.set(transferId, t);
    }
    return t;
  };
  /**
   * Stop collecting a transfer: its chunks go, later ones are dropped, and
   * the reader (now, or when it claims it) gets `err`. The host has no op to
   * stop an outgoing stream; it ends at its own size.
   */
  const refuse = (transferId: string, t: Incoming, err: Error): void => {
    refused.add(transferId);
    t.chunks = [];
    t.bytes = 0;
    t.failure = err;
    t.ended = true;
    t.done?.(err);
  };
  const watchers = new Map<string, RemoteWatcher>();
  const watchRoots = new Map<string, { root: string; kind: 'tree' | 'gitdir' }>();

  channel.onEvent((ev) => {
    switch (ev.type) {
      case 'exec-out': {
        const p = execs.get(ev.execId);
        if (!p) return;
        if (ev.stream === 'err') {
          p.err += ev.data;
          p.onStderr?.(ev.data);
        } else if (p.binary) p.outBytes.push(Buffer.from(ev.data, 'base64'));
        else p.out.push(ev.data);
        return;
      }
      case 'exec-exit': {
        const p = execs.get(ev.execId);
        if (!p) return;
        execs.delete(ev.execId);
        if (ev.error?.code === 'ETIMEDOUT') {
          p.reject(new Error(p.timeoutMessage ?? 'timed out'));
          return;
        }
        p.resolve({
          code: ev.code ?? -1,
          stdout: p.binary ? Buffer.concat(p.outBytes) : p.out.join(''),
          stderr: p.err,
        });
        return;
      }
      case 'transfer-chunk': {
        if (refused.has(ev.transferId)) return;
        // A chunk may beat the code that claims it by a turn - keep it.
        const t = incoming(ev.transferId);
        const piece = Buffer.from(ev.data, 'base64');
        t.bytes += piece.length - (t.chunks[ev.seq]?.length ?? 0);
        t.chunks[ev.seq] = piece;
        if (t.bytes > (t.limit ?? MAX_INCOMING_TRANSFER_BYTES)) {
          refuse(
            ev.transferId,
            t,
            t.limit === null
              ? tooLarge('File is too large')
              : tooLarge('The file is larger than the host announced'),
          );
        }
        return;
      }
      case 'transfer-end': {
        if (refused.delete(ev.transferId)) return;
        const t = incoming(ev.transferId);
        t.ended = true;
        t.error = ev.error;
        t.size = ev.size;
        t.sha256 = ev.sha256;
        t.done?.(ev.error ? new Error(ev.error) : null);
        return;
      }
      case 'fs-changed': {
        const w = watchers.get(ev.watchId);
        if (!w || w.closed) return;
        for (const path of ev.paths) w.emit('change', 'rename', path === '*' ? '' : path);
        return;
      }
      case 'watch-mode': {
        const w = watchers.get(ev.watchId);
        if (!w || w.closed) return;
        w.mode = ev.mode;
        w.emit('mode', ev.mode);
        return;
      }
    }
  });

  // Runs in flight on a dropped connection will never answer: their outcome
  // is unknown, and the caller re-reads state rather than re-running.
  channel.onDisconnected(() => {
    for (const [id, p] of execs) {
      execs.delete(id);
      p.reject(new HostDownError());
    }
    for (const [id, t] of transfers) {
      transfers.delete(id);
      t.done?.(new HostDownError());
    }
    refused.clear();
    for (const w of watchers.values()) w.armed = false;
  });

  /**
   * Arm a watch on the current connection. Rejects with the host's refusal
   * (a missing folder) or EHOSTDOWN - the first arming's caller reports it;
   * a re-arm after a reconnect that fails emits 'error' instead.
   */
  const arm = async (w: RemoteWatcher): Promise<void> => {
    const spec = watchRoots.get(w.watchId);
    if (!spec || w.closed) return;
    const r = await channel.call<{ ok?: { mode: 'native' | 'poll' }; err?: ErrShape }>('watch', {
      watchId: w.watchId,
      root: spec.root,
      kind: spec.kind,
    });
    if (w.closed) return;
    if (r.err) throw errorOf(r.err, spec.root);
    w.armed = true;
    w.mode = r.ok?.mode ?? 'native';
    if (w.hints.length > 0) {
      void channel.call('watchHint', { watchId: w.watchId, dirs: w.hints }).catch(() => undefined);
    }
  };

  // A new connection: every open watch is armed again on it, and
  // a change event naming the root makes the client re-read what it shows.
  channel.onConnected(() => {
    for (const w of watchers.values()) {
      if (w.closed || w.armed) continue;
      void arm(w).then(
        () => {
          if (w.armed) w.emit('change', 'rename', '');
        },
        (err: unknown) => {
          // Down again already: the next connection tries again. Refused
          // (the folder went): the watcher's owner hears it.
          if ((err as { code?: string }).code !== 'EHOSTDOWN') w.emit('error', err);
        },
      );
    }
  });

  const exec = (
    file: string,
    args: string[],
    o: ExecOptions,
    binary: boolean,
  ): Promise<{ code: number; stdout: string | Buffer; stderr: string }> => {
    if (!o.cwd || !o.cwd.startsWith('/')) {
      return Promise.reject(
        Object.assign(new Error('a remote run needs a host folder'), { code: 'EINVAL' }),
      );
    }
    const execId = opId('x');
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      // Aborted: the host stops it (SIGTERM, then SIGKILL) and its exit
      // answers the call, as for any kill.
      const abort = (): void => {
        void channel.call('execCancel', { execId }).catch(() => undefined);
      };
      const settle =
        <T>(fn: (v: T) => void) =>
        (v: T) => {
          if (timer) clearTimeout(timer);
          o.signal?.removeEventListener('abort', abort);
          execs.delete(execId);
          fn(v);
        };
      const p: Pending = {
        out: [],
        outBytes: [],
        err: '',
        binary,
        onStderr: o.onStderr,
        resolve: settle(resolve),
        reject: settle(reject),
        timeoutMessage: o.timeoutMessage,
      };
      execs.set(execId, p);
      if (o.timeoutMs) {
        // The host kills it at the timeout; this only covers a host that
        // never answers at all.
        timer = setTimeout(
          () => p.reject(new Error(o.timeoutMessage ?? `${file} timed out`)),
          o.timeoutMs + (opts.graceMs ?? 10_000),
        );
      }
      channel
        .call<{ started?: boolean; err?: ErrShape }>('exec', {
          execId,
          cwd: o.cwd,
          file,
          args,
          // What the caller added to this process's env, then what it asks
          // to send verbatim (git's switches - equal to the laptop's or not).
          env: { ...envOverlay(o.env, opts.base), ...o.overlayEnv },
          ...(o.input != null ? { input: o.input } : {}),
          ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
          ...(o.maxStdout && Number.isFinite(o.maxStdout) ? { maxStdout: o.maxStdout } : {}),
          ...(o.maxStderr && Number.isFinite(o.maxStderr) ? { maxStderr: o.maxStderr } : {}),
          binary,
        })
        .then(
          (r) => {
            if (r.err) {
              p.reject(errorOf(r.err));
              return;
            }
            if (!execs.has(execId)) return;
            if (o.signal?.aborted) abort();
            else o.signal?.addEventListener('abort', abort, { once: true });
          },
          (err) => p.reject(err instanceof Error ? err : new Error(String(err))),
        );
    });
  };

  const fsOp = async <T>(
    method: string,
    args: Record<string, unknown>,
    path?: string,
  ): Promise<T> => {
    const r = await channel.call<{
      ok?: T;
      err?: ErrShape;
      transfer?: { transferId: string; size: number };
    }>('fsOp', { method, ...args });
    if (r.err) throw errorOf(r.err, path);
    return r.ok as T;
  };

  /**
   * The body of a transfer the host is streaming, once its end arrives -
   * checked: no missing chunk, the size and the sha256 the host announced.
   * A body that does not match is an error, never a short file.
   */
  const receive = (transferId: string, size: number): Promise<Buffer> =>
    new Promise<Buffer>((resolve, reject) => {
      const t = incoming(transferId);
      const finish = (err: Error | null): void => {
        transfers.delete(transferId);
        if (err) return reject(err);
        const holes = t!.chunks.length !== t!.chunks.filter(Boolean).length;
        const body = Buffer.concat(t!.chunks.filter(Boolean));
        if (holes || body.length !== size || body.length !== (t!.size ?? body.length)) {
          return reject(Object.assign(new Error('The file arrived incomplete'), { code: 'EIO' }));
        }
        if (t!.sha256 && createHash('sha256').update(body).digest('hex') !== t!.sha256) {
          return reject(Object.assign(new Error('The file arrived damaged'), { code: 'EIO' }));
        }
        resolve(body);
      };
      // Announced past the ceiling, or chunks already past the announced size.
      if (!t.failure && !(Number.isSafeInteger(size) && size >= 0)) {
        refuse(transferId, t, tooLarge('The host announced no valid size'));
      } else if (!t.failure && size > MAX_INCOMING_TRANSFER_BYTES) {
        refuse(transferId, t, tooLarge('File is too large'));
      } else if (!t.failure) {
        t.limit = size;
        if (t.bytes > size) {
          refuse(transferId, t, tooLarge('The file is larger than the host announced'));
        }
      }
      if (t.failure) finish(t.failure);
      else if (t.ended) finish(t.error ? new Error(t.error) : null);
      else t.done = finish;
    });

  const readFile = async (path: string, options?: unknown): Promise<string | Buffer> => {
    const encoding =
      typeof options === 'string'
        ? options
        : options && typeof options === 'object'
          ? ((options as { encoding?: string }).encoding ?? null)
          : null;
    const r = await channel.call<{
      ok?: string;
      err?: ErrShape;
      transfer?: { transferId: string; size: number };
    }>('fsOp', { method: 'readFile', path });
    if (r.err) throw errorOf(r.err, path);
    const buf = r.transfer
      ? await receive(r.transfer.transferId, r.transfer.size)
      : Buffer.from(r.ok ?? '', 'base64');
    return encoding ? buf.toString(encoding as BufferEncoding) : buf;
  };

  const writeFile = async (path: string, data: unknown, options?: unknown): Promise<void> => {
    // Beside node's own options: `signal` (node has it too) and `onProgress`,
    // which an upload reads; node ignores the latter.
    const o =
      typeof options === 'string'
        ? { encoding: options }
        : ((options ?? {}) as {
            encoding?: string;
            flag?: string;
            mode?: number;
          } & TransferOptions);
    if (o.signal?.aborted) throw abortError();
    const body =
      typeof data === 'string'
        ? Buffer.from(data, (o.encoding as BufferEncoding) ?? 'utf8')
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data as Uint8Array);
    const common = {
      path,
      exclusive: o.flag === 'wx',
      ...(typeof o.mode === 'number' ? { mode: o.mode } : {}),
    };
    if (body.length <= INLINE_FILE_BYTES) {
      await fsOp('writeFile', { ...common, data: body.toString('base64') }, path);
      o.onProgress?.(body.length);
      return;
    }
    // Past the inline cap the body goes first, one awaited chunk at a time -
    // the bridge carries it at its own pace and a terminal's keystrokes slip
    // in between. The daemon checks the whole body against its sha256 before
    // writing anything.
    const sha256 = createHash('sha256').update(body).digest('hex');
    const transferId = await sendTransfer(channel.call, body, opId('w'), path, {
      ...(o.signal ? { signal: o.signal } : {}),
      ...(o.onProgress ? { onProgress: o.onProgress } : {}),
    });
    await fsOp('writeFile', { ...common, transferId, sha256 }, path);
  };

  const fs = {
    stat: async (path: string) => statsOf(await fsOp<StatShape>('stat', { path }, path)),
    lstat: async (path: string) => statsOf(await fsOp<StatShape>('lstat', { path }, path)),
    readdir: async (path: string, options?: { withFileTypes?: boolean }) => {
      const r = await channel.call<{ ok?: DirentShape[]; err?: ErrShape; truncated?: boolean }>(
        'fsOp',
        { method: 'readdir', path },
      );
      if (r.err) throw errorOf(r.err, path);
      const list = r.ok ?? [];
      const out: unknown[] = options?.withFileTypes
        ? list.map((d) => direntOf(d, path))
        : list.map((d) => d.name);
      // A listing the host cut says so (fs.ts passes it on to the explorer).
      if (r.truncated) Object.defineProperty(out, 'truncated', { value: true });
      return out;
    },
    readFile,
    writeFile,
    mkdir: (path: string, options?: { recursive?: boolean }) =>
      fsOp<string | undefined>(
        'mkdir',
        { path, recursive: options?.recursive === true },
        path,
      ).then((r) => r ?? undefined),
    mkdtemp: (prefix: string) => fsOp<string>('mkdtemp', { prefix }, prefix),
    rename: (from: string, to: string) =>
      fsOp<void>('rename', { from, to }, from).then(() => undefined),
    unlink: (path: string) => fsOp<void>('unlink', { path }, path).then(() => undefined),
    rm: (path: string, options?: { recursive?: boolean; force?: boolean }) =>
      fsOp<void>(
        'rm',
        { path, recursive: options?.recursive === true, force: options?.force === true },
        path,
      ).then(() => undefined),
    cp: (from: string, to: string, options?: { recursive?: boolean; force?: boolean }) =>
      fsOp<void>(
        'cp',
        { from, to, recursive: options?.recursive === true, force: options?.force !== false },
        from,
      ).then(() => undefined),
  } as unknown as HostFs;

  const watch = (
    path: string,
    o: { recursive?: boolean; kind?: 'tree' | 'gitdir' } = {},
  ): FSWatcher => {
    const w = new EventEmitter() as RemoteWatcher;
    w.watchId = opId('w');
    w.armed = false;
    w.closed = false;
    w.mode = 'native';
    w.hints = [];
    watchers.set(w.watchId, w);
    watchRoots.set(w.watchId, { root: path, kind: o.kind ?? 'tree' });
    w.close = () => {
      if (w.closed) return;
      w.closed = true;
      watchers.delete(w.watchId);
      watchRoots.delete(w.watchId);
      void channel.call('unwatch', { watchId: w.watchId }).catch(() => undefined);
    };
    w.hint = (dirs: string[]) => {
      w.hints = dirs.slice(0, 2000);
      if (w.armed) {
        void channel
          .call('watchHint', { watchId: w.watchId, dirs: w.hints })
          .catch(() => undefined);
      }
    };
    w.ready = arm(w).then(() => w.mode ?? 'native');
    // Nobody may await it (git.ts's watch): never an unhandled rejection.
    w.ready.catch(() => undefined);
    return w as unknown as FSWatcher;
  };

  return {
    remote: {
      hostId,
      label: opts.label ?? (() => hostId),
      watchRoot: (watchId) => watchRoots.get(watchId) ?? null,
    },
    exec: (file, args, o = {}) => exec(file, args, o, false) as Promise<ExecResult>,
    execBinary: (file, args, o = {}) => exec(file, args, o, true) as Promise<ExecBinaryResult>,
    fs,
    watch,
    realpath: (path) => fsOp<string>('realpath', { path }, path),
    which: (bin) => fsOp<string | null>('which', { bin }).catch(() => null),
    trash: (path) => fsOp<string>('trash', { path }, path).then(() => undefined),
  };
}
