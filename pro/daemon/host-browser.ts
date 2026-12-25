import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import {
  AGENT_SOCKET_ENV,
  AGENT_TOKEN_ENV,
  tokenFor,
  verifyToken,
} from '../main/browser/agent-token';
import { MAX_REQUEST, parseRequest } from '../main/browser/agent-request';
import type { HostBrowserRelay } from './chat-server-extension';
import type {
  BrowserReplyArgs,
  BrowserReplyResult,
  BrowserRequestEvent,
  BrowserResponse,
} from './pro-protocol';

/**
 * `d0` on a remote host
 * (every namespace): the
 * CLI in a host terminal talks to a socket here, not to the
 * laptop. Tokens are minted and checked with THIS daemon's own key
 * - no laptop secret is ever written on a host - and a verified
 * request goes to the laptops as a `browser-request` event; the first answer
 * that is not "not shown in a window here" (code 3) wins. Pure node: the
 * daemon entry wires it in, the test drives it over a real socket.
 */

/** Every command answers by then (main's own 45 s comes first). */
export const BROWSER_COMMAND_DEADLINE_MS = 50_000;
/** `open` / `navigate` may ask the user "open github.com?" (120 s) first. */
export const BROWSER_OPEN_DEADLINE_MS = 130_000;
/** Screenshot folders older than this are swept at start. */
export const BROWSER_RUN_KEEP_MS = 24 * 60 * 60 * 1000;
/**
 * Whether a request may ask the user something on the laptop first, and so
 * takes the longer deadline: the browser's `open` / `navigate` ("open
 * github.com?"), and `d0 tab new` / `d0 session new` / `d0 session send`.
 */
export function mayAsk(request: { ns?: string; cmd: string }): boolean {
  const ns = request.ns ?? 'browser';
  if (ns === 'browser') return request.cmd === 'open' || request.cmd === 'navigate';
  if (ns === 'session') return request.cmd === 'new' || request.cmd === 'send';
  return ns === 'tab' && request.cmd === 'new';
}

/** Answered request ids remembered, so a late reply says `answered`. */
const ANSWERED_KEEP = 200;

export type HostBrowserOptions = {
  /** `~/.double0` (DOUBLE0_HOME): the key under `daemon/`, screenshots under `browser-runs/`. */
  root: string;
  /** `browser-<build>.sock` in the daemon's socket folder. */
  socketPath: string;
  /** Whether this daemon holds the terminal (or runs the chat agent) a token names. */
  holds: (ptyId: string) => boolean;
  /** This machine's name, for "double0 is not connected to …". */
  hostName: string;
  /** Where `d0` lives (the launcher on the runtime's Node), or null. */
  binDir: () => string | null;
  log?: (message: string) => void;
  deadlines?: { commandMs?: number; openMs?: number };
  now?: () => number;
};

export type HostBrowser = HostBrowserRelay & {
  /** Resolves once the socket listens (rejects when it cannot). */
  listening: Promise<void>;
  /** What a terminal's env gets: the socket, its host-made token, and `d0` on PATH. */
  terminalEnv(ptyId: string): { env: Record<string, string>; binDir: string | null };
  /** Requests in flight (tests). */
  pending(): number;
  close(): void;
};

/** The host's own key: 32 random bytes, 0600, made on first use (and again when short). */
export function hostBrowserKey(root: string): Buffer {
  const dir = join(root, 'daemon');
  const file = join(dir, 'browser-agent.key');
  try {
    const key = readFileSync(file);
    if (key.length >= 32) return key;
  } catch {
    // First use.
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  rmSync(file, { force: true });
  writeFileSync(file, key, { mode: 0o600 });
  chmodSync(file, 0o600);
  return key;
}

type Pending = {
  /** Connections asked that have not answered yet. */
  waiting: Set<number>;
  resolve: (response: BrowserResponse) => void;
  timer: NodeJS.Timeout;
};

export function createHostBrowser(opts: HostBrowserOptions): HostBrowser {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? Date.now;
  const key = hostBrowserKey(opts.root);
  const runsDir = join(opts.root, 'browser-runs');
  const pending = new Map<string, Pending>();
  const answered: string[] = [];
  let io: { recipients(): number[]; send(connId: number, ev: BrowserRequestEvent): void } | null =
    null;
  const notConnected: BrowserResponse = {
    code: 3,
    err: `double0 is not connected to ${opts.hostName}`,
  };

  const finish = (reqId: string, response: BrowserResponse): void => {
    const p = pending.get(reqId);
    if (!p) return;
    pending.delete(reqId);
    clearTimeout(p.timer);
    answered.push(reqId);
    if (answered.length > ANSWERED_KEEP) answered.shift();
    p.resolve(response);
  };

  /** Relay one verified request; resolves with the winning answer. */
  const relay = (
    ptyId: string,
    request: BrowserRequestEvent['request'],
  ): Promise<BrowserResponse> => {
    const recipients = io?.recipients() ?? [];
    if (recipients.length === 0) return Promise.resolve(notConnected);
    const reqId = randomUUID();
    const ms = mayAsk(request)
      ? (opts.deadlines?.openMs ?? BROWSER_OPEN_DEADLINE_MS)
      : (opts.deadlines?.commandMs ?? BROWSER_COMMAND_DEADLINE_MS);
    return new Promise<BrowserResponse>((resolve) => {
      const timer = setTimeout(() => finish(reqId, { code: 1, err: 'timed out' }), ms);
      timer.unref?.();
      pending.set(reqId, { waiting: new Set(recipients), resolve, timer });
      const ev: BrowserRequestEvent = { type: 'browser-request', reqId, ptyId, request };
      for (const id of recipients) io?.send(id, ev);
    });
  };

  const answer = async (line: string): Promise<BrowserResponse> => {
    const req = parseRequest(line);
    if (!req) return { code: 1, err: 'bad request' };
    const ptyId = verifyToken(key, req.token);
    if (!ptyId) return { code: 2, err: 'not allowed' };
    if (!opts.holds(ptyId)) {
      return { code: 3, err: `this terminal is not one of double0's on ${opts.hostName}` };
    }
    return relay(ptyId, {
      v: 1,
      cmd: req.cmd,
      args: req.args,
      flags: req.flags,
      ...(req.ns ? { ns: req.ns } : {}),
      ...(req.rest ? { rest: req.rest } : {}),
    });
  };

  const accept = (sock: Socket): void => {
    let buf = '';
    let done = false;
    sock.setEncoding('utf8');
    sock.on('error', () => {});
    sock.on('data', (d: string) => {
      if (done) return;
      buf += d;
      if (buf.length > MAX_REQUEST) {
        done = true;
        sock.end(JSON.stringify({ code: 1, err: 'request too large' }));
        return;
      }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      done = true;
      sock.pause();
      void answer(buf.slice(0, nl)).then(
        (res) => sock.end(JSON.stringify(res)),
        (err) => sock.end(JSON.stringify({ code: 1, err: `failed: ${String(err)}` })),
      );
    });
  };

  let server: Server | null = null;
  const listening = new Promise<void>((resolve, reject) => {
    // A file left by a daemon of this build that crashed: nothing listens
    // behind it (the daemon's own socket bound first, so this build has one
    // daemon), and bind would refuse while it is there.
    rmSync(opts.socketPath, { force: true });
    const s = createServer(accept);
    s.once('error', reject);
    s.listen(opts.socketPath, () => {
      s.off('error', reject);
      s.on('error', (err) => log(`browser socket error: ${err.message}`));
      try {
        chmodSync(opts.socketPath, 0o600);
      } catch {
        // Gone already.
      }
      server = s;
      resolve();
    });
  });

  // Screenshots older than a day go (the laptop's runs folder rule).
  void (async () => {
    try {
      for (const name of await readdir(runsDir)) {
        const st = await stat(join(runsDir, name)).catch(() => null);
        if (st && now() - st.mtimeMs > BROWSER_RUN_KEEP_MS) {
          await rm(join(runsDir, name), { recursive: true, force: true });
        }
      }
    } catch {
      // No runs yet.
    }
  })();

  return {
    listening,
    terminalEnv: (ptyId) => ({
      env: { [AGENT_SOCKET_ENV]: opts.socketPath, [AGENT_TOKEN_ENV]: tokenFor(key, ptyId) },
      binDir: opts.binDir(),
    }),
    bind: (next) => {
      io = next;
    },
    reply: async (
      connId: number,
      args: BrowserReplyArgs,
      take: (transferId: string) => Buffer | null,
    ): Promise<BrowserReplyResult> => {
      const p = pending.get(args.reqId);
      if (!p) {
        if (args.file) take(args.file.transferId);
        return { ok: false, error: answered.includes(args.reqId) ? 'answered' : 'unknown' };
      }
      if (!p.waiting.has(connId)) {
        if (args.file) take(args.file.transferId);
        return { ok: false, error: 'unknown' };
      }
      // "Not shown in a window here": another laptop may show it.
      if (args.response.code === 3) {
        p.waiting.delete(connId);
        if (p.waiting.size === 0) finish(args.reqId, notConnected);
        return { ok: true };
      }
      let response = args.response;
      let path: string | undefined;
      if (args.file) {
        const body = take(args.file.transferId);
        if (!body) {
          finish(args.reqId, { code: 1, err: 'the screenshot did not arrive' });
          return { ok: true };
        }
        const dir = join(runsDir, args.file.sessionId);
        path = join(dir, args.file.name);
        try {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          await writeFile(path, body, { mode: 0o600 });
        } catch (err) {
          finish(args.reqId, { code: 1, err: `could not save the screenshot: ${String(err)}` });
          return { ok: true };
        }
        // The path is the host's: the agent reads it where it runs.
        response = { ...response, out: response.out ? `${path}\n${response.out}` : path };
      }
      finish(args.reqId, response);
      return { ok: true, ...(path ? { path } : {}) };
    },
    connectionGone: (connId) => {
      for (const [reqId, p] of [...pending]) {
        if (!p.waiting.delete(connId)) continue;
        if (p.waiting.size === 0) finish(reqId, notConnected);
      }
    },
    pending: () => pending.size,
    close: () => {
      for (const reqId of [...pending.keys()]) finish(reqId, notConnected);
      server?.close();
      server = null;
    },
  };
}
