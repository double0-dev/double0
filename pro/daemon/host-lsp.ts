import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import type { OpConnection } from './host-ops';
import { whichOn } from './host-ops';
import {
  MAX_LSP_MESSAGE_BYTES,
  MAX_LSP_PER_CONNECTION,
  lspCloseArgs,
  lspInstallArgs,
  lspOpenArgs,
  lspSendArgs,
  type LspInstallArgs,
  type LspInstallResult,
  type LspOpenArgs,
  type LspOpenResult,
} from '../../src/main/daemon/protocol';
import type { HostLsp } from '../../src/main/daemon/host-ops-api';

export type { HostLsp } from '../../src/main/daemon/host-ops-api';

/**
 * Language servers on a remote host.
 * Pure node - the daemon's serve mode wires it, the test drives it
 * with fake processes and a real `node` child.
 *
 * - `lspOpen` spawns the server HERE, beside the files: an installed npm
 *   server on the runtime's own `node` (never under ELECTRON_RUN_AS_NODE -
 *   the host has no Electron), or a PATH server found on the host's login
 *   PATH. cwd = the project root, env = the host's login env (+ the agent
 *   forward), stderr ignored.
 * - The server's stdout is framed here (`LspFramer`): whole JSON-RPC bodies go
 *   out as `lsp-message` events to the ONE connection that opened it, with the
 *   socket's backpressure (the server's stdout pauses while the client is
 *   behind). A body past 4 MiB, or a stream that is not `Content-Length`
 *   framing, kills the server (`lsp-exit` with the reason) - the client
 *   restarts it like a crash.
 * - `lspSend` is framed here too, in arrival order.
 * - A server belongs to its connection: when the connection goes, its
 *   servers go (SIGTERM, SIGKILL after a grace) - unlike an `exec`, a server
 *   never holds the idle exit, and a reconnected client starts a fresh one.
 * - One server per window, as locally: servers are never
 *   shared between connections.
 */

/** Notifications not worth a hop over the bridge (the laptop's filter, moved here). */
const DROPPED_METHODS = new Set(['window/logMessage', 'telemetry/event', '$/logTrace']);
/** Headers past this without their blank line are no LSP stream. */
const MAX_HEADER_BYTES = 8 * 1024;
/** Events in flight to a slow client before the server's stdout pauses. */
const PAUSE_AFTER = 16;
const RESUME_BELOW = 4;
/** SIGTERM, then SIGKILL after this. */
export const LSP_KILL_GRACE_MS = 2000;

export type FramerResult = { messages: string[]; error?: 'oversize' | 'framing' };

/**
 * `Content-Length` framing over a byte stream: headers in ASCII, the body
 * counted in BYTES and decoded only once whole - so a multi-byte character
 * split across chunks is never torn. A declared length past `max` is refused
 * before any of the body is held.
 */
export class LspFramer {
  private chunks: Buffer[] = [];
  private length = 0;
  /** The body length once its headers were read; null while reading headers. */
  private need: number | null = null;
  private failed = false;

  constructor(private readonly max = MAX_LSP_MESSAGE_BYTES) {}

  push(chunk: Buffer): FramerResult {
    const messages: string[] = [];
    if (this.failed) return { messages };
    this.chunks.push(chunk);
    this.length += chunk.length;
    for (;;) {
      if (this.need === null) {
        const all = this.flatten();
        const end = all.indexOf('\r\n\r\n');
        if (end < 0) {
          if (all.length > MAX_HEADER_BYTES) return this.fail(messages, 'framing');
          return { messages };
        }
        const length = contentLength(all.subarray(0, end).toString('latin1'));
        if (length === null) return this.fail(messages, 'framing');
        if (length > this.max) return this.fail(messages, 'oversize');
        this.need = length;
        this.chunks = [all.subarray(end + 4)];
        this.length = all.length - end - 4;
      }
      if (this.length < this.need) return { messages };
      const all = this.flatten();
      messages.push(all.subarray(0, this.need).toString('utf8'));
      this.chunks = [all.subarray(this.need)];
      this.length = all.length - this.need;
      this.need = null;
      if (this.length === 0) return { messages };
    }
  }

  private flatten(): Buffer {
    if (this.chunks.length !== 1) this.chunks = [Buffer.concat(this.chunks, this.length)];
    return this.chunks[0];
  }

  private fail(messages: string[], error: 'oversize' | 'framing'): FramerResult {
    this.failed = true;
    this.chunks = [];
    this.length = 0;
    return { messages, error };
  }
}

/** The `Content-Length` header's value, or null when absent or malformed. */
function contentLength(headers: string): number | null {
  let length: number | null = null;
  for (const line of headers.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon < 0) return null;
    if (line.slice(0, colon).trim().toLowerCase() !== 'content-length') continue;
    const value = line.slice(colon + 1).trim();
    if (!/^\d{1,10}$/.test(value)) return null;
    length = Number(value);
  }
  return length;
}

/** One message as a server reads it. */
export function frameLspMessage(body: string): Buffer {
  const bytes = Buffer.from(body, 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${bytes.length}\r\n\r\n`, 'ascii'), bytes]);
}

/** A notification the laptop never needed (log chatter) - checked cheaply. */
function dropped(body: string): boolean {
  if (body.length > 64 * 1024 || !body.includes('"method"')) return false;
  try {
    const method = (JSON.parse(body) as { method?: unknown }).method;
    return typeof method === 'string' && DROPPED_METHODS.has(method);
  } catch {
    return false;
  }
}

export type SpawnLike = (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;

export type HostLspDeps = {
  /** `~/.double0` - installs live under `language-servers/`. */
  root: string;
  /** The runtime's own node (process.execPath of the remote daemon). */
  nodePath: string;
  /** The env a server starts from: the host's login env plus the agent forward. */
  env: () => Record<string, string>;
  /** `lspInstall` (lsp-install.ts) - absent: installs fail. */
  install?: (
    args: LspInstallArgs,
    take: (transferId: string) => Buffer | null,
    progress: (done: number, total: number) => void,
  ) => Promise<LspInstallResult>;
  spawn?: SpawnLike;
  which?: (bin: string, path: string | undefined) => string | null;
  log?: (message: string) => void;
  killGraceMs?: number;
  maxPerConnection?: number;
  maxMessageBytes?: number;
};

type Server = {
  lspId: string;
  owner: OpConnection;
  child: ChildProcess;
  framer: LspFramer;
  /** Events handed to the socket and not yet taken. */
  inFlight: number;
  paused: boolean;
  /** Ended by us (close, connection gone, a bad stream): its exit is not news. */
  ended: boolean;
  killTimer: NodeJS.Timeout | null;
};

export function createHostLsp(deps: HostLspDeps): HostLsp {
  const log = deps.log ?? (() => {});
  const spawn = deps.spawn ?? (nodeSpawn as SpawnLike);
  const which = deps.which ?? whichOn;
  const grace = deps.killGraceMs ?? LSP_KILL_GRACE_MS;
  const cap = deps.maxPerConnection ?? MAX_LSP_PER_CONNECTION;
  const maxBytes = deps.maxMessageBytes ?? MAX_LSP_MESSAGE_BYTES;
  const servers = new Map<string, Server>();
  const installs = new Map<string, Promise<LspInstallResult>>();

  const kill = (server: Server): void => {
    if (server.ended && server.killTimer) return;
    server.ended = true;
    servers.delete(server.lspId);
    try {
      server.child.kill('SIGTERM');
    } catch {
      // Already gone.
    }
    server.killTimer = setTimeout(() => {
      try {
        if (server.child.exitCode === null && server.child.signalCode === null) {
          server.child.kill('SIGKILL');
        }
      } catch {
        // Already gone.
      }
    }, grace);
    server.killTimer.unref?.();
    server.child.once('exit', () => {
      if (server.killTimer) clearTimeout(server.killTimer);
    });
  };

  const emit = (server: Server, ev: Parameters<OpConnection['emit']>[0]): void => {
    if (server.owner.closed) return;
    server.inFlight += 1;
    if (server.inFlight >= PAUSE_AFTER && !server.paused) {
      server.paused = true;
      server.child.stdout?.pause();
    }
    void server.owner.emit(ev).then(() => {
      server.inFlight -= 1;
      if (server.paused && server.inFlight < RESUME_BELOW) {
        server.paused = false;
        server.child.stdout?.resume();
      }
    });
  };

  /** What `lspOpen` runs, or why it cannot. */
  const commandOf = async (
    a: LspOpenArgs,
    env: Record<string, string>,
  ): Promise<{ cmd: string; args: string[] } | { error: string }> => {
    if (a.kind === 'path') {
      const found = which(a.bin!, env.PATH);
      return found ? { cmd: found, args: a.args } : { error: `${a.bin} is not on the PATH` };
    }
    const base = resolve(deps.root, 'language-servers', a.languageId);
    const dir = resolve(base, a.version!);
    if (!dir.startsWith(`${base}${sep}`)) return { error: 'invalid install folder' };
    let entry: unknown;
    try {
      entry = (
        JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as { entry?: unknown }
      ).entry;
    } catch {
      return { error: 'not installed' };
    }
    if (typeof entry !== 'string' || !entry) return { error: 'not installed' };
    const script = resolve(dir, entry);
    if (!script.startsWith(`${dir}${sep}`)) return { error: 'invalid install' };
    return { cmd: deps.nodePath, args: [script, ...a.args] };
  };

  const open = async (a: LspOpenArgs, conn: OpConnection): Promise<LspOpenResult> => {
    const existing = servers.get(a.lspId);
    if (existing) {
      // A retried open after a lost reply: the same client's id
      // starts anew; another client's id is never touched.
      if (existing.owner.id !== conn.id)
        return { ok: false, error: 'id in use', code: 'SPAWN_FAILED' };
      kill(existing);
    }
    let mine = 0;
    for (const s of servers.values()) if (s.owner.id === conn.id) mine += 1;
    if (mine >= cap) return { ok: false, error: 'Too many language servers', code: 'LIMIT' };
    const isDir = await stat(a.root).then(
      (st) => st.isDirectory(),
      () => false,
    );
    if (!isDir) return { ok: false, error: 'The folder is not there', code: 'SPAWN_FAILED' };
    const env: Record<string, string> = { ...deps.env() };
    delete env.ELECTRON_RUN_AS_NODE;
    const command = await commandOf(a, env);
    if ('error' in command) return { ok: false, error: command.error, code: 'NOT_FOUND' };
    if (conn.closed) return { ok: false, error: 'connection closed', code: 'SPAWN_FAILED' };

    let child: ChildProcess;
    try {
      child = spawn(command.cmd, command.args, {
        cwd: a.root,
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch (err) {
      return { ok: false, error: String(err), code: 'SPAWN_FAILED' };
    }
    const started = await new Promise<string | null>((done) => {
      child.once('spawn', () => done(null));
      child.once('error', (err) => done(err.message));
    });
    if (started !== null || !child.stdout || !child.stdin) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Never started.
      }
      return { ok: false, error: started ?? 'no stdio', code: 'SPAWN_FAILED' };
    }
    const server: Server = {
      lspId: a.lspId,
      owner: conn,
      child,
      framer: new LspFramer(maxBytes),
      inFlight: 0,
      paused: false,
      ended: false,
      killTimer: null,
    };
    servers.set(a.lspId, server);
    // The connection went while the server started: it never reaches anyone.
    if (conn.closed) {
      kill(server);
      return { ok: false, error: 'connection closed', code: 'SPAWN_FAILED' };
    }

    child.stdout.on('data', (chunk: Buffer) => {
      if (server.ended) return;
      const { messages, error } = server.framer.push(chunk);
      for (const message of messages) {
        if (!dropped(message)) emit(server, { type: 'lsp-message', lspId: a.lspId, message });
      }
      if (error) {
        log(`language server ${a.languageId} killed: ${error}`);
        kill(server);
        emit(server, { type: 'lsp-exit', lspId: a.lspId, code: null, reason: error });
      }
    });
    child.stdin.on('error', () => {
      // The server closed its input: its exit says so.
    });
    child.on('exit', (code) => {
      if (servers.get(a.lspId) === server) servers.delete(a.lspId);
      if (server.ended) return;
      server.ended = true;
      emit(server, { type: 'lsp-exit', lspId: a.lspId, code });
    });
    child.on('error', (err) => log(`language server ${a.languageId}: ${err.message}`));
    return { ok: true, pid: child.pid ?? 0 };
  };

  const install = (a: LspInstallArgs, conn: OpConnection, take: (id: string) => Buffer | null) => {
    if (!deps.install) {
      return Promise.resolve<LspInstallResult>({
        ok: false,
        error: 'installs are not available',
        code: 'EINSTALL',
      });
    }
    // One install of a language at a time on the host; a second asker
    // waits for the same result.
    const running = installs.get(a.languageId);
    if (running) return running;
    const run = deps
      .install(a, take, (done, total) => {
        if (!conn.closed) {
          void conn.emit({
            type: 'lsp-install-progress',
            installId: a.installId,
            languageId: a.languageId,
            done,
            total,
          });
        }
      })
      .finally(() => installs.delete(a.languageId));
    installs.set(a.languageId, run);
    return run;
  };

  return {
    handles: (op) => op === 'lspOpen' || op === 'lspClose' || op === 'lspInstall',
    handlesCast: (op) => op === 'lspSend',
    async call(op, args, conn, take) {
      if (op === 'lspOpen') {
        const a = lspOpenArgs(args);
        if (!a) throw new Error('bad args');
        return open(a, conn);
      }
      if (op === 'lspClose') {
        const a = lspCloseArgs(args);
        if (!a) throw new Error('bad args');
        const server = servers.get(a.lspId);
        if (server && server.owner.id === conn.id) kill(server);
        return { ok: true };
      }
      if (op === 'lspInstall') {
        const a = lspInstallArgs(args);
        if (!a) throw new Error('bad args');
        return install(a, conn, take);
      }
      throw new Error('unknown op');
    },
    cast(op, args, conn) {
      if (op !== 'lspSend') return;
      const a = lspSendArgs(args);
      if (!a) {
        log('lspSend dropped: not one JSON object under 4 MiB');
        return;
      }
      const server = servers.get(a.lspId);
      if (!server || server.ended || server.owner.id !== conn.id) return;
      try {
        server.child.stdin?.write(frameLspMessage(a.message));
      } catch {
        // The pipe went; the exit reports it.
      }
    },
    connectionGone(conn) {
      for (const server of [...servers.values()]) if (server.owner.id === conn.id) kill(server);
    },
    count: () => servers.size,
    dispose() {
      for (const server of [...servers.values()]) kill(server);
    },
  };
}
