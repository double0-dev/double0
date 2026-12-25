import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, existsSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, delimiter, join } from 'node:path';
import type { Stats } from 'node:fs';
import { HostWatches, type HostWatchOptions } from './host-watch';
import { createHostForwards, type HostForwardsDeps } from './host-forward';
import type { HostUsage } from './host-usage-watch';
import { indexFolder } from './host-index';
import {
  AGENT_SOCK_NAME,
  INLINE_FILE_BYTES,
  STREAM_PIECE_BYTES,
  TRANSFER_CHUNK_BYTES,
  execArgs,
  execIdArgs,
  forwardAgentArgs,
  fsIndexArgs,
  fsOpArgs,
  transferIdArgs,
  transferPutArgs,
  watchArgs,
  watchHintArgs,
  watchIdArgs,
  type CallOp,
  type ExecArgs,
  type FsOpArgs,
  type HostOpEvent,
} from '../../src/main/daemon/protocol';
import type { HostOps, OpConnection, OpResult } from '../../src/main/daemon/host-ops-api';
import { usageAskArgs } from './usage-protocol';

export type { HostOps, OpConnection, OpResult } from '../../src/main/daemon/host-ops-api';

/**
 * A remote host's processes, files, transfers and watches, answered by its
 * daemon. Pure node: the
 * daemon server hands it the `exec*` / `fsOp` / `transfer*` / `watch*` /
 * `forwardAgent` / `hostInfo` calls (all beside the ordered chain) with the
 * connection that asked; streamed answers go back to that connection only.
 *
 * Results never throw an fs or spawn error across the wire: they carry
 * `{ err: { message, code } }` so the laptop's handlers keep branching on
 * node's errno codes (`ENOENT`, `EEXIST`, ...) as they do locally.
 */
export type HostOpsDeps = {
  home: string;
  /** `~/.double0` (DOUBLE0_HOME) - the trash and the agent socket live here. */
  root: string;
  /** The env a process starts from: the daemon's login env, minus its own flags. */
  env: () => Record<string, string>;
  platform?: NodeJS.Platform;
  log?: (message: string) => void;
  watch?: HostWatchOptions;
  /** Port forwarding's loopback dialling (tests). */
  forward?: HostForwardsDeps;
  now?: () => number;
  /**
   * The host's usage captures and CLIs (host-usage-watch.ts) - `usageList` / `usageAsk`. Absent: those calls fail.
   */
  usage?: HostUsage;
};

/** A file is never read or written past this, whatever the caller asks. */
export const MAX_TRANSFER_BYTES = 64 * 1024 * 1024;
/** A folder listing past this is cut (and says so) - it would near the frame cap. */
export const MAX_DIR_ENTRIES = 50_000;
/** Host-side trash folders older than this are emptied. */
export const TRASH_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** cancel: SIGTERM, then SIGKILL after this. */
export const EXEC_KILL_GRACE_MS = 2000;

export type ErrShape = { message: string; code?: string };

export function errShape(err: unknown): ErrShape {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return {
    message: err instanceof Error ? err.message : String(err),
    ...(typeof code === 'string' ? { code } : {}),
  };
}

/** A `Stats` as plain data - the laptop rebuilds the methods (remote-runtime.ts). */
export type StatShape = {
  size: number;
  mode: number;
  mtimeMs: number;
  ctimeMs: number;
  atimeMs: number;
  birthtimeMs: number;
  ino: number;
  kind: 'file' | 'dir' | 'symlink' | 'other';
};

export function statShape(st: Stats): StatShape {
  return {
    size: st.size,
    mode: st.mode,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    atimeMs: st.atimeMs,
    birthtimeMs: st.birthtimeMs,
    ino: st.ino,
    kind: st.isSymbolicLink()
      ? 'symlink'
      : st.isDirectory()
        ? 'dir'
        : st.isFile()
          ? 'file'
          : 'other',
  };
}

/** Text split into pieces of at most `max` UTF-8 bytes, never inside a character. */
export function splitUtf8(text: string, max = STREAM_PIECE_BYTES): string[] {
  if (Buffer.byteLength(text) <= max) return text ? [text] : [];
  const out: string[] = [];
  let start = 0;
  // A UTF-16 unit is at most 3 bytes in UTF-8 (a surrogate pair is 4 for 2).
  const step = Math.max(1, Math.floor(max / 3));
  while (start < text.length) {
    let end = Math.min(text.length, start + step);
    // Never split a surrogate pair.
    const code = text.charCodeAt(end - 1);
    if (end < text.length && code >= 0xd800 && code <= 0xdbff) end -= 1;
    out.push(text.slice(start, end));
    start = end;
  }
  return out;
}

/** `bin` on the env's PATH, or null. */
export function whichOn(bin: string, path: string | undefined): string | null {
  for (const dir of (path ?? '').split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, bin);
    try {
      const st = statSync(full);
      if (st.isFile() && (st.mode & 0o111) !== 0) return full;
    } catch {
      // Not here.
    }
  }
  return null;
}

type Exec = {
  child: ChildProcess;
  owner: OpConnection;
  /** Output events, in order; the exit waits for every piece before it. */
  queue: Promise<void>;
  killTimer: NodeJS.Timeout | null;
};

type Incoming = { owner: number; chunks: Buffer[]; next: number; bytes: number };

const OPS = new Set<CallOp>([
  'hostInfo',
  'exec',
  'execCancel',
  'fsOp',
  'transferPut',
  'transferCancel',
  'watch',
  'unwatch',
  'watchHint',
  'forwardAgent',
  'forwardOpen',
  'usageList',
  'usageAsk',
  'fsIndex',
]);

export function createHostOps(deps: HostOpsDeps): HostOps {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const platform = deps.platform ?? process.platform;
  const execs = new Map<string, Exec>();
  const forwards = createHostForwards({ log, ...deps.forward });
  const runningListeners = new Set<() => void>();
  const runningChanged = (): void => {
    for (const l of runningListeners) l();
  };
  const incoming = new Map<string, Incoming>();
  const connections = new Map<number, OpConnection>();
  let nextTransfer = 0;
  /**
   * The connection whose agent forward is live. Every bridge run binds its
   * own `agent-<random>.sock` (two runs never collide on a stale file, which
   * sshd refuses to bind over); `agent.sock` is a symlink to the live one, so
   * a shell's SSH_AUTH_SOCK stays valid across reconnects.
   */
  let agentHolder: number | null = null;
  const agentDir = join(deps.root, 'agent');
  const agentSock = join(agentDir, 'agent.sock');

  const watches = new HostWatches(
    (owner, change) => {
      const conn = connections.get(owner);
      if (conn && !conn.closed) {
        void conn.emit({ type: 'fs-changed', watchId: change.watchId, paths: change.paths });
      }
    },
    {
      ...deps.watch,
      log,
      onMode: (owner, watchId, mode) => {
        const conn = connections.get(owner);
        if (conn && !conn.closed) void conn.emit({ type: 'watch-mode', watchId, mode });
      },
    },
  );

  let agentHolderName: string | null = null;
  /** Unique per swap: two forwards linked at once never share a temp name. */
  let linkSeq = 0;
  /**
   * Every connection's live forward, oldest first (several laptops
   * may forward at once - the last one to turn it on holds `agent.sock`).
   */
  const liveForwards = new Map<number, string>();
  /** An agent socket no connection holds is a leftover once this old. */
  const AGENT_LEFTOVER_MS = 10 * 60 * 1000;
  /** Point `agent.sock` at `name`, atomically (a temp link renamed over it). */
  const linkAgent = (name: string): void => {
    const link = `${agentSock}.${process.pid}.${++linkSeq}.tmp`;
    rmSync(link, { force: true });
    symlinkSync(name, link);
    renameSync(link, agentSock);
  };
  /**
   * End connection `connId`'s forward on this host: its socket file goes;
   * when it held `agent.sock`, the link moves to the most recent forward
   * still live (another laptop's), else it goes too - no shell started later
   * finds a dead agent, and another laptop's forward is never cut by this
   * one leaving.
   */
  const revokeAgent = (connId: number): void => {
    const name = liveForwards.get(connId) ?? (agentHolder === connId ? agentHolderName : null);
    liveForwards.delete(connId);
    try {
      if (name) rmSync(join(agentDir, name), { force: true });
    } catch {
      // Already gone.
    }
    if (agentHolder !== connId) return;
    agentHolder = null;
    agentHolderName = null;
    for (const [other, otherName] of [...liveForwards].reverse()) {
      if (!existsSync(join(agentDir, otherName))) {
        liveForwards.delete(other);
        continue;
      }
      try {
        linkAgent(otherName);
        agentHolder = other;
        agentHolderName = otherName;
        return;
      } catch (err) {
        log(`agent forward not relinked: ${String(err)}`);
      }
    }
    try {
      rmSync(agentSock, { force: true });
    } catch {
      // Already gone.
    }
  };

  const agentEnv = (): Record<string, string> =>
    agentHolder !== null && existsSync(agentSock) ? { SSH_AUTH_SOCK: agentSock } : {};

  // The trash keeps a week; swept once per daemon start, quietly.
  void (async () => {
    const trash = join(deps.root, 'trash');
    try {
      for (const day of await readdir(trash)) {
        const st = await stat(join(trash, day)).catch(() => null);
        if (st && now() - st.mtimeMs > TRASH_KEEP_MS) {
          await rm(join(trash, day), { recursive: true, force: true });
        }
      }
    } catch {
      // No trash yet.
    }
  })();

  const runExec = async (a: ExecArgs, conn: OpConnection): Promise<OpResult> => {
    if (execs.has(a.execId))
      return { result: { err: { message: 'exec id in use', code: 'EEXIST' } } };
    const env = { ...deps.env(), ...agentEnv(), ...a.env };
    let child: ChildProcess;
    try {
      child = spawn(a.file, a.args, { cwd: a.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      return { result: { err: errShape(err) } };
    }
    // Spawned, or why not - node reports a missing binary / bad cwd async.
    const started = await new Promise<ErrShape | null>((resolve) => {
      child.once('spawn', () => resolve(null));
      child.once('error', (err) => resolve(errShape(err)));
    });
    if (started) return { result: { err: started } };
    const e: Exec = { child, owner: conn, queue: Promise.resolve(), killTimer: null };
    execs.set(a.execId, e);
    runningChanged();
    const send = (ev: HostOpEvent): void => {
      e.queue = e.queue.then(async () => {
        if (conn.closed) return;
        await conn.emit(ev);
        // Let a terminal's output in between two pieces.
        await new Promise((r) => setImmediate(r));
      });
    };
    const maxOut = a.maxStdout ?? Number.POSITIVE_INFINITY;
    const maxErr = a.maxStderr ?? Number.POSITIVE_INFINITY;
    let outSize = 0;
    let errSize = 0;
    let truncated = false;
    if (a.binary) {
      child.stdout!.on('data', (d: Buffer) => {
        if (outSize >= maxOut) {
          truncated = true;
          return;
        }
        const take = d.subarray(0, Math.max(0, maxOut - outSize));
        if (take.length < d.length) truncated = true;
        outSize += take.length;
        for (let i = 0; i < take.length; i += STREAM_PIECE_BYTES) {
          send({
            type: 'exec-out',
            execId: a.execId,
            stream: 'out',
            data: take.subarray(i, i + STREAM_PIECE_BYTES).toString('base64'),
          });
        }
      });
    } else {
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (d: string) => {
        if (outSize >= maxOut) {
          truncated = true;
          return;
        }
        const take = d.slice(0, Math.max(0, maxOut - outSize));
        if (take.length < d.length) truncated = true;
        outSize += take.length;
        for (const piece of splitUtf8(take)) {
          send({ type: 'exec-out', execId: a.execId, stream: 'out', data: piece });
        }
      });
    }
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => {
      if (errSize >= maxErr) return;
      errSize += d.length;
      for (const piece of splitUtf8(d)) {
        send({ type: 'exec-out', execId: a.execId, stream: 'err', data: piece });
      }
    });
    let timedOut = false;
    const timer = a.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, a.timeoutMs)
      : null;
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      if (e.killTimer) clearTimeout(e.killTimer);
      send({
        type: 'exec-exit',
        execId: a.execId,
        code,
        signal: signal ?? null,
        truncated,
        ...(timedOut ? { error: { message: 'timed out', code: 'ETIMEDOUT' } } : {}),
      });
      void e.queue.then(() => {
        execs.delete(a.execId);
        runningChanged();
      });
    });
    // A program that exits before reading all of stdin lands an EPIPE here.
    child.stdin!.on('error', () => {});
    if (a.input != null) child.stdin!.write(a.input);
    child.stdin!.end();
    return { result: { started: true, pid: child.pid ?? null } };
  };

  /** Move `path` into today's trash folder (the OS bin is not reachable from the laptop). */
  const trash = async (path: string): Promise<string> => {
    const day = new Date(now()).toISOString().slice(0, 10);
    const dir = join(deps.root, 'trash', day);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await lstat(path);
    let target = join(dir, basename(path));
    for (let n = 1; existsSync(target); n++) target = join(dir, `${basename(path)}.${n}`);
    try {
      await rename(path, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
      await cp(path, target, { recursive: true, verbatimSymlinks: true });
      await rm(path, { recursive: true, force: true });
    }
    return target;
  };

  const fsCall = async (a: FsOpArgs, conn: OpConnection): Promise<OpResult> => {
    switch (a.method) {
      case 'stat':
        return { result: { ok: statShape(await stat(a.path)) } };
      case 'lstat':
        return { result: { ok: statShape(await lstat(a.path)) } };
      case 'readdir': {
        const entries = await readdir(a.path, { withFileTypes: true });
        return {
          result: {
            ok: entries.slice(0, MAX_DIR_ENTRIES).map((d) => ({
              name: d.name,
              kind: d.isSymbolicLink()
                ? 'symlink'
                : d.isDirectory()
                  ? 'dir'
                  : d.isFile()
                    ? 'file'
                    : 'other',
            })),
            // Said, never silent: the explorer shows a cut listing as cut.
            ...(entries.length > MAX_DIR_ENTRIES ? { truncated: true } : {}),
          },
        };
      }
      case 'realpath':
        return { result: { ok: await realpath(a.path) } };
      case 'unlink':
        await unlink(a.path);
        return { result: { ok: true } };
      case 'trash':
        return { result: { ok: await trash(a.path) } };
      case 'readFile': {
        const st = await stat(a.path);
        if (st.isDirectory()) {
          throw Object.assign(new Error('Path is a directory'), { code: 'EISDIR' });
        }
        const cap = Math.min(a.maxBytes ?? MAX_TRANSFER_BYTES, MAX_TRANSFER_BYTES);
        if (st.size > cap) throw Object.assign(new Error('File is too large'), { code: 'EFBIG' });
        const buf = await readFile(a.path);
        if (buf.length <= INLINE_FILE_BYTES) return { result: { ok: buf.toString('base64') } };
        const transferId = `t${++nextTransfer}`;
        return {
          result: { transfer: { transferId, size: buf.length } },
          // The chunks go out after the reply, one per turn: a terminal's
          // output interleaves, and the frame cap is never near.
          after: async () => {
            let seq = 0;
            for (let i = 0; i < buf.length; i += TRANSFER_CHUNK_BYTES) {
              if (conn.closed) return;
              await conn.emit({
                type: 'transfer-chunk',
                transferId,
                seq: seq++,
                data: buf.subarray(i, i + TRANSFER_CHUNK_BYTES).toString('base64'),
              });
              await new Promise((r) => setImmediate(r));
            }
            if (!conn.closed) {
              await conn.emit({
                type: 'transfer-end',
                transferId,
                size: buf.length,
                sha256: createHash('sha256').update(buf).digest('hex'),
              });
            }
          },
        };
      }
      case 'writeFile': {
        let body: Buffer;
        if (a.data !== undefined) body = Buffer.from(a.data, 'base64');
        else {
          const t = incoming.get(a.transferId!);
          if (!t || t.owner !== conn.id) {
            throw Object.assign(new Error('unknown transfer'), { code: 'ENOENT' });
          }
          incoming.delete(a.transferId!);
          body = Buffer.concat(t.chunks);
        }
        // A body that is not what the client hashed is never written (an
        // upload's temp file then never appears under any name).
        if (a.sha256 && createHash('sha256').update(body).digest('hex') !== a.sha256) {
          throw Object.assign(new Error('The file arrived damaged'), { code: 'EIO' });
        }
        await writeFile(a.path, body, {
          flag: a.exclusive ? 'wx' : 'w',
          ...(a.mode !== undefined ? { mode: a.mode } : {}),
        });
        // writeFile applies a mode on creation only.
        if (a.mode !== undefined) await chmod(a.path, a.mode);
        return { result: { ok: true } };
      }
      case 'mkdir':
        return { result: { ok: (await mkdir(a.path, { recursive: a.recursive })) ?? null } };
      case 'mkdtemp':
        return { result: { ok: await mkdtemp(a.prefix) } };
      case 'rename':
        await rename(a.from, a.to);
        return { result: { ok: true } };
      case 'rm':
        await rm(a.path, { recursive: a.recursive, force: a.force });
        return { result: { ok: true } };
      case 'cp':
        await cp(a.from, a.to, {
          recursive: a.recursive,
          force: a.force,
          verbatimSymlinks: true,
          // A copy-on-write clone where the filesystem has one (the worktree seed).
          mode: constants.COPYFILE_FICLONE,
        });
        return { result: { ok: true } };
      case 'which':
        return { result: { ok: whichOn(a.bin, deps.env().PATH) } };
    }
  };

  const handle = async (op: CallOp, args: unknown, conn: OpConnection): Promise<OpResult> => {
    connections.set(conn.id, conn);
    const bad = (): never => {
      throw new Error('bad args');
    };
    switch (op) {
      case 'hostInfo':
        return {
          result: {
            platform,
            arch: process.arch,
            home: deps.home,
            shell: deps.env().SHELL ?? null,
            node: process.version,
            agentForward: agentHolder !== null,
          },
        };
      case 'exec': {
        const a = execArgs(args) ?? bad();
        return runExec(a, conn);
      }
      case 'execCancel': {
        const a = execIdArgs(args) ?? bad();
        const e = execs.get(a.execId);
        if (!e || e.owner.id !== conn.id) return { result: false };
        e.child.kill('SIGTERM');
        e.killTimer ??= setTimeout(() => e.child.kill('SIGKILL'), EXEC_KILL_GRACE_MS);
        return { result: true };
      }
      case 'fsOp': {
        const a = fsOpArgs(args) ?? bad();
        try {
          return await fsCall(a, conn);
        } catch (err) {
          return { result: { err: errShape(err) } };
        }
      }
      case 'transferPut': {
        const a = transferPutArgs(args) ?? bad();
        let t = incoming.get(a.transferId);
        if (!t) {
          if (a.seq !== 0)
            return { result: { err: { message: 'transfer out of order', code: 'EINVAL' } } };
          t = { owner: conn.id, chunks: [], next: 0, bytes: 0 };
          incoming.set(a.transferId, t);
        }
        if (t.owner !== conn.id || a.seq !== t.next) {
          incoming.delete(a.transferId);
          return { result: { err: { message: 'transfer out of order', code: 'EINVAL' } } };
        }
        const chunk = Buffer.from(a.data, 'base64');
        if (t.bytes + chunk.length > MAX_TRANSFER_BYTES) {
          incoming.delete(a.transferId);
          return { result: { err: { message: 'File is too large', code: 'EFBIG' } } };
        }
        t.chunks.push(chunk);
        t.bytes += chunk.length;
        t.next += 1;
        return { result: { ok: t.bytes } };
      }
      case 'transferCancel': {
        const a = transferIdArgs(args) ?? bad();
        const t = incoming.get(a.transferId);
        if (t && t.owner === conn.id) incoming.delete(a.transferId);
        return { result: true };
      }
      case 'watch': {
        const a = watchArgs(args) ?? bad();
        try {
          return { result: { ok: await watches.open(conn.id, a) } };
        } catch (err) {
          return { result: { err: errShape(err) } };
        }
      }
      case 'unwatch': {
        const a = watchIdArgs(args) ?? bad();
        watches.close(a.watchId);
        return { result: true };
      }
      case 'watchHint': {
        const a = watchHintArgs(args) ?? bad();
        watches.hint(a.watchId, a.dirs);
        return { result: true };
      }
      case 'forwardAgent': {
        const a = forwardAgentArgs(args) ?? bad();
        if (!a.live) {
          // The switch went off: nothing of the forward stays on the host.
          revokeAgent(conn.id);
          return { result: { live: false } };
        }
        const target = join(agentDir, a.name!);
        // sshd made the socket with its umask: owner-only from here.
        try {
          const st = await lstat(target);
          if (!st.isSocket()) return { result: { live: false } };
          await chmod(target, 0o600);
          linkAgent(a.name!);
        } catch (err) {
          log(`agent forward not linked: ${String(err)}`);
          return { result: { live: false } };
        }
        // The last client to turn it on holds it; this connection's
        // earlier run goes, and so do leftovers no connection holds once they
        // are old - a fresh one may be another laptop's run that ssh bound a
        // moment ago and that has not said `forwardAgent` yet. Another
        // laptop's live forward stays (it takes the link back if this one leaves).
        const previous = liveForwards.get(conn.id);
        liveForwards.delete(conn.id);
        liveForwards.set(conn.id, a.name!);
        agentHolder = conn.id;
        agentHolderName = a.name!;
        try {
          const live = new Set(liveForwards.values());
          for (const name of await readdir(agentDir)) {
            if (!AGENT_SOCK_NAME.test(name) || name === a.name) continue;
            const stale =
              name === previous ||
              (!live.has(name) &&
                Date.now() - (await lstat(join(agentDir, name))).mtimeMs > AGENT_LEFTOVER_MS);
            if (stale) {
              await rm(join(agentDir, name), { force: true });
            }
          }
        } catch {
          // Leftovers cost nothing but a file.
        }
        return { result: { live: true, path: agentSock } };
      }
      case 'forwardOpen':
        return { result: await forwards.open(args, conn) };
      case 'usageList':
        if (!deps.usage) throw new Error('no usage');
        return { result: deps.usage.list() };
      case 'usageAsk': {
        const a = usageAskArgs(args) ?? bad();
        if (!deps.usage) throw new Error('no usage');
        return { result: await deps.usage.ask(a) };
      }
      case 'fsIndex': {
        const a = fsIndexArgs(args) ?? bad();
        return { result: await indexFolder(a) };
      }
      default:
        return bad();
    }
  };

  return {
    handle,
    handles: (op) => OPS.has(op),
    handlesCast: (op) => forwards.handlesCast(op),
    cast: (op, args, conn) => forwards.cast(op, args, conn),
    connectionGone: (conn) => {
      connections.delete(conn.id);
      forwards.connectionGone(conn);
      watches.closeOwner(conn.id);
      for (const [id, t] of incoming) if (t.owner === conn.id) incoming.delete(id);
      // The forward's connection is gone: its symlink and socket go too, so
      // no shell started later finds a dead agent.
      revokeAgent(conn.id);
      // A running exec keeps running (a commit half done must finish): its
      // output has nowhere to go, and the caller re-reads state.
    },
    agentEnv,
    takeTransfer: (transferId, conn) => {
      const t = incoming.get(transferId);
      if (!t || t.owner !== conn.id) return null;
      incoming.delete(transferId);
      return Buffer.concat(t.chunks);
    },
    running: () => execs.size,
    onRunningChange: (listener) => {
      runningListeners.add(listener);
      return () => runningListeners.delete(listener);
    },
    dispose: () => {
      deps.usage?.dispose();
      forwards.dispose();
      watches.closeAll();
      for (const e of execs.values()) e.child.kill('SIGKILL');
      execs.clear();
      incoming.clear();
    },
  };
}
