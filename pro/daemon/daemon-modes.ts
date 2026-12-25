import { spawn } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  lstatSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { arch, homedir, machine, type as osType, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { DaemonClient } from '../../src/main/daemon/daemon-client';
import { ensureSocketDir, ensureToken } from '../../src/main/daemon/daemon-launcher';
import {
  daemonLayout,
  parseSocketFileName,
  sanitizeBuildId,
} from '../../src/main/daemon/daemon-paths';
import { PROTOCOL_VERSION } from '../../src/main/daemon/protocol';
import { isDeadSocketError, isMissingSocketError } from '../../src/main/daemon/daemon-backend';
import {
  MANIFEST_FILE,
  REMOTE_DIR_NAME,
  parseManifest,
  remoteLayout,
  runtimeSweep,
} from '../main/hosts/runtime-layout';

/**
 * `daemon.js <mode>` on a remote host.
 * Pure node - the remote runtime runs this file under the Node it
 * installed; no argument is today's serve mode (daemon-main.ts).
 *
 *   start   --build <b> [--home <dir>]   find or start the daemon of <b>,
 *                                        sweep old runtimes, print one JSON line
 *   connect --build <b> [--socket-name <f>]
 *                                        start, then bridge stdin / stdout to
 *                                        the socket, the hello's token replaced
 *   probe                                the host facts as one JSON line
 *   shutdown-idle --build <b>            ask older builds' empty daemons to exit
 *
 * Nothing here is ever asked to authenticate the client: ssh did. The token
 * stays on the host - `connect` swaps it into the client's hello, whose token
 * is the placeholder `bridge`.
 */
export const BRIDGE_TOKEN = 'bridge';

/**
 * What `connect` writes to stdout before the first protocol byte. A login
 * `sh` runs the user's profile, which may print (a banner, a `motd`); the
 * laptop drops everything up to and including this line, so a chatty
 * profile cannot corrupt the stream (ssh-bridge.ts).
 */
export const BRIDGE_READY = '\u001edouble0-bridge-ready\n';

/** How long `start` waits for a fresh daemon to answer. */
export const START_TIMEOUT_MS = 15_000;

export type ModeIo = {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
};

export type ModeContext = {
  /** Everything after the mode name. */
  argv: string[];
  env: Record<string, string | undefined>;
  home?: string;
  /** This file - the bundle a started daemon runs. */
  bundlePath: string;
  execPath: string;
  platform?: NodeJS.Platform;
  /** Start the serve-mode daemon detached (tests inject an in-process one). */
  spawnServe?: (args: string[]) => void;
  startTimeoutMs?: number;
  pollMs?: number;
  now?: () => number;
};

function flag(argv: string[], name: string): string | null {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

/** `~/.double0`, or DOUBLE0_HOME, or `--home`. */
export function remoteRoot(ctx: Pick<ModeContext, 'argv' | 'env' | 'home'>): string {
  return (
    flag(ctx.argv, '--home') ?? ctx.env.DOUBLE0_HOME ?? join(ctx.home ?? homedir(), REMOTE_DIR_NAME)
  );
}

type Prepared = {
  root: string;
  build: string;
  token: string;
  socketDir: string;
  socketPath: string;
  tokenPath: string;
  logPath: (build: string) => string;
};

/**
 * The folders and the token, checked: `~/.double0` and the socket folder
 * must be plain directories of ours with no group / other bits (the
 * `ensureSocketDir` rules) - another local user must not get at the token.
 */
function prepare(ctx: ModeContext): Prepared {
  const build = flag(ctx.argv, '--build');
  if (!build) throw new Error('usage: --build <build id>');
  const root = remoteRoot(ctx);
  // A symlink is refused before anything is created through it.
  if (existsSync(root) && lstatSync(root).isSymbolicLink()) {
    throw new Error(`${root} is a symlink`);
  }
  ensureSocketDir(root);
  const platform = ctx.platform ?? process.platform;
  const layout = daemonLayout({ userData: root, platform, shortTmpDir: '/tmp', join });
  const token = ensureToken(layout.dir, layout.tokenPath);
  ensureSocketDir(layout.dir);
  if (!layout.socketDir) throw new Error('remote daemons need a Unix socket folder');
  if (layout.socketDir !== layout.dir) ensureSocketDir(layout.socketDir);
  const clean = sanitizeBuildId(build);
  return {
    root,
    build: clean,
    token,
    socketDir: layout.socketDir,
    socketPath: layout.socketPath(PROTOCOL_VERSION, clean),
    tokenPath: layout.tokenPath,
    logPath: layout.logPath,
  };
}

/** The app version this runtime was installed for (its manifest), else the flag. */
function appVersionOf(ctx: ModeContext): string {
  const fromFlag = flag(ctx.argv, '--app-version');
  if (fromFlag) return fromFlag;
  try {
    const m = parseManifest(readFileSync(join(dirname(ctx.bundlePath), MANIFEST_FILE), 'utf8'));
    if (m) return m.appVersion;
  } catch {
    // No manifest (tests, a hand-copied runtime).
  }
  return '0.0.0';
}

function defaultSpawnServe(ctx: ModeContext, args: string[]): void {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(ctx.env)) if (typeof v === 'string') env[k] = v;
  const child = spawn(ctx.execPath, [ctx.bundlePath, ...args], {
    detached: true,
    stdio: 'ignore',
    env,
  });
  child.on('error', () => undefined);
  child.unref();
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export type StartResult = {
  ok: true;
  socket: string;
  pid: number;
  build: string;
  /** Every daemon socket file in the folder - the laptop drains the older builds'. */
  sockets: string[];
  started: boolean;
  /**
   * The folder (0700) a forwarded ssh agent's socket lands in - the laptop
   * names its `-R` target here.
   */
  agentDir: string | null;
};

/** Find the daemon of `--build`, or start it; then sweep. */
export async function runStart(ctx: ModeContext): Promise<StartResult> {
  const p = prepare(ctx);
  const appVersion = appVersionOf(ctx);
  const hello = { token: p.token, appVersion, buildId: p.build };
  const reach = async (): Promise<number> => {
    const client = await DaemonClient.connect(p.socketPath, hello, { timeoutMs: 3000 });
    const pid = client.welcome.pid;
    client.close();
    return pid;
  };
  let pid: number | null = null;
  let started = false;
  let absent = true;
  try {
    pid = await reach();
  } catch (err) {
    if (isDeadSocketError(err)) {
      try {
        unlinkSync(p.socketPath);
      } catch {
        // Already gone.
      }
    } else if (!isMissingSocketError(err)) {
      absent = false;
    }
  }
  if (pid === null) {
    if (absent) {
      const layout = remoteLayout(p.root, join);
      const args = [
        '--socket',
        p.socketPath,
        '--token-file',
        p.tokenPath,
        '--build-id',
        p.build,
        '--app-version',
        appVersion,
        '--log',
        p.logPath(p.build),
        '--remote',
        '--remote-root',
        p.root,
        '--claude-records',
        layout.claudeRecords,
        '--usage-captures',
        layout.usageCaptures,
        '--codex-records',
        layout.codexRecords,
        // Chat agents run here with the host's own env.
        '--chat-root',
        layout.chatRoot,
      ];
      (ctx.spawnServe ?? ((a: string[]) => defaultSpawnServe(ctx, a)))(args);
      started = true;
    }
    const deadline = (ctx.now ?? Date.now)() + (ctx.startTimeoutMs ?? START_TIMEOUT_MS);
    let last: unknown = null;
    while ((ctx.now ?? Date.now)() < deadline) {
      await sleep(ctx.pollMs ?? 100);
      try {
        pid = await reach();
        break;
      } catch (err) {
        last = err;
      }
    }
    if (pid === null) throw new Error(`the daemon did not answer: ${String(last)}`);
  }
  // Every daemon socket nobody listens behind goes - any build's: a dead
  // older one made the laptop open a failing drain bridge on every connect
  // and kept its runtime from ever being swept.
  await removeDeadSockets(p.socketDir);
  const sockets = socketNames(p.socketDir);
  sweep(p, sockets, ctx.now ?? Date.now);
  sweepRewordTemps(ctx.now ?? Date.now);
  let agentDir: string | null = join(p.root, 'agent');
  try {
    ensureSocketDir(agentDir);
  } catch {
    // A refused folder (a symlink, another owner): no agent forward to this host.
    agentDir = null;
  }
  return { ok: true, socket: p.socketPath, pid, build: p.build, sockets, started, agentDir };
}

/** Whether a socket file refuses a connection (no daemon behind it). */
function refuses(path: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    const done = (refused: boolean): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(refused);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once('connect', () => done(false));
    socket.once('error', (err) => done(isDeadSocketError(err)));
  });
}

/**
 * Remove the daemon socket files in `dir` that refuse a connection. Only
 * ECONNREFUSED counts (daemon-backend.ts › isDeadSocketError): a slow or
 * busy daemon keeps its socket, or its terminals would be orphaned.
 */
export async function removeDeadSockets(dir: string): Promise<string[]> {
  const gone: string[] = [];
  for (const name of socketNames(dir)) {
    if (!(await refuses(join(dir, name)))) continue;
    try {
      unlinkSync(join(dir, name));
      gone.push(name);
    } catch {
      // Already gone.
    }
  }
  return gone;
}

function socketNames(dir: string): string[] {
  try {
    return readdirSync(dir).filter((n) => parseSocketFileName(n) !== null);
  } catch {
    return [];
  }
}

/** Old runtimes and Node versions (runtime-layout.ts › runtimeSweep); never fatal. */
function sweep(p: Prepared, sockets: string[], now: () => number): void {
  try {
    const layout = remoteLayout(p.root, join);
    const runtimes: {
      build: string;
      manifestMtimeMs: number | null;
      nodeVersion: string | null;
    }[] = [];
    for (const build of safeList(layout.runtimeRoot)) {
      const path = layout.manifestPath(build);
      let mtime: number | null = null;
      let nodeVersion: string | null = null;
      try {
        mtime = statSync(path).mtimeMs;
        nodeVersion = parseManifest(readFileSync(path, 'utf8'))?.nodeVersion ?? null;
      } catch {
        // No manifest: a half-written install - old once its folder is.
        try {
          mtime = statSync(layout.runtimeDir(build)).mtimeMs;
        } catch {
          mtime = null;
        }
      }
      runtimes.push({ build, manifestMtimeMs: mtime, nodeVersion });
    }
    const nodeVersions = safeList(layout.nodeRoot)
      .filter((v) => !v.startsWith('.'))
      .map((version) => {
        try {
          return { version, mtimeMs: statSync(layout.nodeDir(version)).mtimeMs };
        } catch {
          return { version, mtimeMs: now() };
        }
      });
    const gone = runtimeSweep({
      runtimes,
      socketBuilds: sockets.map((n) => parseSocketFileName(n)!.buildId),
      nodeVersions,
      currentBuild: p.build,
      now: now(),
    });
    for (const build of gone.runtimes)
      rmSync(layout.runtimeDir(build), { recursive: true, force: true });
    for (const v of gone.nodeVersions) rmSync(layout.nodeDir(v), { recursive: true, force: true });
  } catch {
    // A sweep that fails leaves files behind, nothing else.
  }
}

/** Reword's editor files a dropped connection left in `/tmp` (git.ts › git:reword). */
export const REWORD_TEMP_PREFIX = 'double0-reword-';
const REWORD_TEMP_KEEP_MS = 24 * 60 * 60 * 1000;

/**
 * Remove this user's Reword temp folders older than a day - a run whose
 * connection dropped never got to its own cleanup. Never fatal.
 */
export function sweepRewordTemps(now: () => number, dir = '/tmp'): string[] {
  const gone: string[] = [];
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  for (const name of safeList(dir)) {
    if (!name.startsWith(REWORD_TEMP_PREFIX)) continue;
    try {
      const st = lstatSync(join(dir, name));
      if (!st.isDirectory() || (uid !== null && st.uid !== uid)) continue;
      if (now() - st.mtimeMs < REWORD_TEMP_KEEP_MS) continue;
      rmSync(join(dir, name), { recursive: true, force: true });
      gone.push(name);
    } catch {
      // Someone else's, or gone already.
    }
  }
  return gone;
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Bridge stdin / stdout to the daemon socket. The client's first frame is
 * its hello: its token is replaced with the host's before it is forwarded;
 * every other byte passes unchanged both ways. Resolves with the exit code:
 * 0 when either side ends, 2 on a socket error (`double0-remote: socket:`).
 */
export async function runConnect(ctx: ModeContext, io: ModeIo): Promise<number> {
  let socketPath: string;
  let token: string;
  try {
    const name = flag(ctx.argv, '--socket-name');
    if (name) {
      // Another build's daemon, to drain its terminals: never started here.
      const p = prepare(ctx);
      if (!parseSocketFileName(name)) throw new Error(`not a daemon socket: ${name}`);
      socketPath = join(p.socketDir, name);
      token = p.token;
    } else {
      const started = await runStart(ctx);
      socketPath = started.socket;
      token = readFileSync(prepare(ctx).tokenPath, 'utf8').trim();
    }
  } catch (err) {
    io.stderr.write(`double0-remote: start: ${err instanceof Error ? err.message : String(err)}\n`);
    return 3;
  }

  return new Promise<number>((resolve) => {
    let done = false;
    const finish = (code: number): void => {
      if (done) return;
      done = true;
      resolve(code);
    };
    const socket = createConnection(socketPath);
    socket.on('error', (err) => {
      io.stderr.write(`double0-remote: socket: ${err.message}\n`);
      socket.destroy();
      finish(2);
    });
    socket.on('close', () => finish(0));
    socket.on('connect', () => {
      io.stdout.write(BRIDGE_READY);
      socket.pipe(io.stdout, { end: false });
      let head = '';
      // Until the hello's token is swapped, bytes are read by hand; after it,
      // stdin is PIPED to the socket - backpressure both ways, so a large
      // upload from the laptop never piles up in this process's memory.
      const onHead = (chunk: Buffer | string): void => {
        head += chunk.toString();
        const nl = head.indexOf('\n');
        if (nl < 0) {
          // A hello never runs this long; refuse rather than buffer forever.
          if (head.length > 64 * 1024) socket.destroy();
          return;
        }
        io.stdin.off('data', onHead);
        io.stdin.pause();
        socket.write(swapHelloToken(head.slice(0, nl), token) + '\n' + head.slice(nl + 1));
        head = '';
        io.stdin.pipe(socket, { end: false });
      };
      io.stdin.on('data', onHead);
      io.stdin.on('end', () => {
        socket.end();
      });
      io.stdin.on('error', () => socket.end());
    });
  });
}

/**
 * The hello with the host's token in place of the placeholder. Anything
 * that is not a hello passes as it came - the daemon rejects it (the first
 * frame must be a valid hello) exactly as it would locally.
 */
export function swapHelloToken(line: string, token: string): string {
  try {
    const frame = JSON.parse(line) as Record<string, unknown>;
    if (frame && frame.t === 'hello') return JSON.stringify({ ...frame, token });
  } catch {
    // Not JSON: forwarded unchanged, refused by the daemon.
  }
  return line;
}

/** The host facts an installed runtime reports (the attached view). */
export function runProbe(ctx: Pick<ModeContext, 'env' | 'home'>): Record<string, unknown> {
  const report = (
    process as unknown as {
      report?: { getReport?: () => { header?: { glibcVersionRuntime?: string } } };
    }
  ).report?.getReport?.();
  const glibc = report?.header?.glibcVersionRuntime ?? null;
  let shell: string | null;
  try {
    shell = userInfo().shell ?? null;
  } catch {
    shell = null;
  }
  return {
    os: osType(),
    machine: typeof machine === 'function' ? machine() : arch(),
    libc: process.platform === 'linux' ? (glibc ? 'glibc' : 'musl') : null,
    glibcVersion: glibc,
    home: ctx.home ?? homedir(),
    shell: ctx.env.SHELL ?? shell,
    node: process.version,
    nodeAbi: Number.parseInt(process.versions.modules, 10),
  };
}

/**
 * Ask every daemon of another build that holds no terminal to exit;
 * a daemon with terminals - or with another client of its own build
 * attached (a second laptop that has not updated) - is never shut
 * down by an update.
 */
export async function runShutdownIdle(ctx: ModeContext): Promise<{ stopped: string[] }> {
  const p = prepare(ctx);
  const stopped: string[] = [];
  for (const name of socketNames(p.socketDir)) {
    const parsed = parseSocketFileName(name)!;
    if (parsed.buildId === p.build || parsed.protocolVersion !== PROTOCOL_VERSION) continue;
    try {
      const client = await DaemonClient.connect(
        join(p.socketDir, name),
        { token: p.token, appVersion: appVersionOf(ctx), buildId: parsed.buildId },
        { timeoutMs: 3000 },
      );
      // Another laptop of that build still attached keeps it: it
      // is that app's own daemon, and stopping it would only make that app
      // start it again - or, without a runtime, fail its next session.
      if (
        client.welcome.terminals.length === 0 &&
        ((client.welcome as Record<string, unknown>).chats ?? 0) === 0 &&
        (client.welcome.peers?.own ?? 0) === 0
      ) {
        await client.call('shutdown', {}).catch(() => undefined);
        stopped.push(name);
      }
      client.close();
    } catch {
      // Gone or slow: left alone.
    }
  }
  return { stopped };
}

/** The account's shell from the passwd entry, for remote-spawn.ts. */
export function accountShell(): string | null {
  try {
    return userInfo().shell ?? null;
  } catch {
    return null;
  }
}
