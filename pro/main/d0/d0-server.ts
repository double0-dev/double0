/**
 * The `d0` dispatcher:
 * a local socket in main, one JSON request per connection, answered for the
 * terminal whose token came with it. Extracted from `AgentBrowserServer`
 * (browser/agent-server.ts), which stays the `browser` namespace: a request
 * naming none is a browser one, exactly as a client from before namespaces
 * sends it. Every other namespace goes through the same steps -
 * the limiter, the deadline, the caller (pty → session → project, read from
 * the rows), the project's switch - before its handler. Electron-free: the
 * windows it asks are opaque to it (d0-main.ts wires them).
 */
import { createServer, type Server, type Socket } from 'node:net';
import {
  MAX_REQUEST,
  namespaceOfRequest,
  parseRequest,
  type AgentRequest,
} from '../browser/agent-request';
import { verifyToken } from '../browser/agent-token';
import { resolveCaller, type CallerDeps, type CallerRelay, type D0Caller } from './d0-caller';
import { createLimiter, limitLine, type LimitKind } from './d0-limits';
import { policyFor, type AgentToolsRow } from './d0-policy';
import { namespaceOf, verbOf } from './d0-registry';
import type { D0Response } from './namespaces/commands';

export type { D0Response };

/** A namespace's deadline (the browser keeps its own: it stretches around a question). */
export const D0_COMMAND_TIMEOUT_MS = 45_000;
/**
 * The deadline of a verb that may ask the user first (`D0Verb.asks`): the
 * question's 120 s and some, inside the host relay's 130 s for the same verbs
 * (daemon/host-browser.ts › BROWSER_OPEN_DEADLINE_MS).
 */
export const D0_ASK_TIMEOUT_MS = 125_000;

/**
 * What a handler is handed besides the request: whether its deadline passed.
 * The client was told "timed out" then, so nothing may be written or started
 * after it - a handler checks before each effect.
 */
export type HandlerContext = {
  expired: () => boolean;
  /**
   * Milliseconds left before the client is told "timed out" (absent = not
   * known): a handler that waits on the user caps each wait by it, so
   * nothing it starts lands after that (`d0 session new`).
   */
  left?: () => number;
};

/** A handler: the verified caller and the request, to the answer. */
export type NamespaceHandler<W> = (
  caller: D0Caller<W>,
  req: AgentRequest,
  ctx: HandlerContext,
) => Promise<D0Response>;

export type D0ServerDeps<W, R extends CallerRelay = CallerRelay> = {
  /** The install secret the tokens are made with (agent-token.ts). */
  secret: Buffer;
  /** The `browser` namespace (agent-server.ts › handleVerified); null = none here. */
  browser: ((ptyId: string, req: AgentRequest, relay?: R) => Promise<D0Response>) | null;
  /** Every other namespace's handler, by name. */
  handlers: Record<string, NamespaceHandler<W>>;
  /**
   * The refusal for a namespace whose built-in tool the user turned off
   * (Settings › General › Built-in tools - pro/main/builtin-tools.ts), else
   * null. Asked per request, before the namespace's own checks.
   */
  turnedOff?: (namespace: string) => string | null;
  caller: CallerDeps<W>;
  /** The project's `d0` switches row, read per request. */
  agentTools: (projectId: string) => Promise<AgentToolsRow | null>;
  limiter?: ReturnType<typeof createLimiter>;
  timeoutMs?: number;
  /** The deadline of a verb that asks (D0_ASK_TIMEOUT_MS). */
  askTimeoutMs?: number;
};

const fail = (err: string, code: 1 | 2 | 3 = 1): D0Response => ({ code, err });

export class D0Server<W, R extends CallerRelay = CallerRelay> {
  private server: Server | null = null;
  private readonly limiter: ReturnType<typeof createLimiter>;

  constructor(private readonly deps: D0ServerDeps<W, R>) {
    this.limiter = deps.limiter ?? createLimiter();
  }

  listen(path: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((sock) => this.accept(sock));
      server.once('error', reject);
      server.listen(path, () => {
        this.server = server;
        resolve();
      });
    });
  }

  close(): void {
    this.server?.close();
    this.server = null;
  }

  private accept(sock: Socket): void {
    let buf = '';
    let done = false;
    sock.setEncoding('utf8');
    sock.on('error', () => {});
    sock.on('data', (d: string) => {
      if (done) return;
      buf += d;
      if (buf.length > MAX_REQUEST) {
        done = true;
        sock.end(JSON.stringify(fail('request too large')));
        return;
      }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      done = true;
      sock.pause();
      void this.handleLine(buf.slice(0, nl)).then(
        (res) => sock.end(JSON.stringify(res)),
        (err: unknown) => sock.end(JSON.stringify(fail(`failed: ${String(err)}`))),
      );
    });
  }

  /** One request line → its answer. */
  async handleLine(line: string): Promise<D0Response> {
    const req = parseRequest(line);
    if (!req) return fail('bad request');
    const ptyId = verifyToken(this.deps.secret, req.token);
    if (!ptyId) return fail("this terminal is not one of double0's (bad token)", 2);
    return this.handleVerified(ptyId, req);
  }

  /**
   * A request whose terminal is known: this socket checked its token, or a
   * remote host checked it with its own key and relayed it (`relay` - the
   * host's own projects only, d0-caller.ts).
   */
  async handleVerified(ptyId: string, req: AgentRequest, relay?: R): Promise<D0Response> {
    const name = namespaceOfRequest(req);
    const ns = namespaceOf(name);
    if (!ns) return fail(`no command d0 ${name} - see \`d0 --help\``);
    const off = this.deps.turnedOff?.(name);
    if (off) return fail(off, 2);
    if (name === 'browser') {
      return this.deps.browser
        ? this.deps.browser(ptyId, req, relay)
        : fail('the browser is not available in double0', 3);
    }
    const verb = verbOf(ns, req.cmd);
    const handler = this.deps.handlers[name];
    if (!verb || !handler) return fail(`unknown command ${req.cmd} - see \`d0 ${name} --help\``);
    if (verb.flags) {
      const unknown = Object.keys(req.flags).find((f) => !verb.flags?.includes(f));
      if (unknown !== undefined)
        return fail(
          `unknown option --${unknown} for d0 ${name} ${verb.name} - see \`d0 ${name} --help\``,
        );
    }
    const kinds: LimitKind[] =
      verb.tier === 3 || verb.tier === 4 ? ['request', 'write'] : ['request'];
    if (verb.limit) kinds.push(verb.limit);
    const limited = this.limiter.take(ptyId, kinds);
    if (!limited.ok) return fail(limitLine(limited), 2);

    let timer: NodeJS.Timeout | undefined;
    let expired = false;
    const budget = verb.asks
      ? (this.deps.askTimeoutMs ?? D0_ASK_TIMEOUT_MS)
      : (this.deps.timeoutMs ?? D0_COMMAND_TIMEOUT_MS);
    const startedAt = Date.now();
    const timeout = new Promise<D0Response>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve(fail('timed out'));
      }, budget);
    });
    const work = (async (): Promise<D0Response> => {
      const resolved = await resolveCaller(
        ptyId,
        this.deps.caller,
        relay ? { hostId: relay.hostId, hostLabel: relay.hostLabel } : undefined,
      );
      if (!resolved.ok) return fail(resolved.err, resolved.code);
      const policy = policyFor(ns, await this.deps.agentTools(resolved.caller.projectId));
      if (!policy.ok) return fail(policy.line, 2);
      if (expired) return fail('timed out');
      return handler(resolved.caller, req, {
        expired: () => expired,
        left: () => (expired ? 0 : Math.max(0, budget - (Date.now() - startedAt))),
      });
    })();
    try {
      return await Promise.race([work, timeout]);
    } catch (err) {
      return fail(`failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }
}
