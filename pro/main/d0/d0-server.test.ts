import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseRequest, type AgentRequest } from '../browser/agent-request';
import { tokenFor } from '../browser/agent-token';
import { createLimiter } from './d0-limits';
import { D0Server, type D0ServerDeps, type D0Response } from './d0-server';

// The dispatcher over a real socket: bad token,
// unknown namespace, no `ns` = browser (a client from before namespaces),
// the deadline and the limiter.

const SECRET = Buffer.alloc(32, 3);
const S = '11111111-1111-4111-8111-111111111111';
const P = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PTY = `conversation:${S}`;

let dir: string;
let sock: string;
let server: D0Server<number>;
let browser: ReturnType<typeof vi.fn<(ptyId: string, req: AgentRequest) => Promise<D0Response>>>;
let commands: ReturnType<
  typeof vi.fn<
    (caller: unknown, req: AgentRequest, ctx?: { expired: () => boolean }) => Promise<D0Response>
  >
>;

function start(over: Partial<D0ServerDeps<number>> = {}): void {
  server = new D0Server<number>({
    secret: SECRET,
    browser,
    handlers: { commands },
    caller: {
      windowsOf: () => [1],
      askSession: async () => null,
      layoutSessionsOf: async () => [],
      sessionRow: async (id) => ({ id, projectId: P, rootPath: null, worktreePath: null }),
      projectRow: async (id) => ({ id, hostId: null, path: '/repo' }),
    },
    agentTools: async () => null,
    ...over,
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'd0-server-'));
  sock =
    process.platform === 'win32' ? `\\\\.\\pipe\\d0-server-${randomUUID()}` : join(dir, 'd0.sock');
  browser = vi.fn(async () => ({ code: 0 as const, out: 'browser answered' }));
  commands = vi.fn(async () => ({ code: 0 as const, out: 'commands answered' }));
  start();
  await server.listen(sock);
});

afterEach(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** One request over the socket, as the CLI sends it. */
function send(body: unknown): Promise<D0Response> {
  return new Promise((resolve, reject) => {
    const c = connect(sock);
    let buf = '';
    c.setEncoding('utf8');
    c.on('connect', () => c.write(`${typeof body === 'string' ? body : JSON.stringify(body)}\n`));
    c.on('data', (d) => (buf += d));
    c.on('end', () => resolve(JSON.parse(buf) as D0Response));
    c.on('error', reject);
  });
}

const req = (over: Record<string, unknown> = {}) => ({
  v: 1,
  token: tokenFor(SECRET, PTY),
  cmd: 'list',
  args: [],
  flags: {},
  ...over,
});

describe('the d0 socket', () => {
  it('refuses a token it did not make, and a line that is not a request', async () => {
    expect(await send(req({ token: tokenFor(Buffer.alloc(32, 9), PTY) }))).toEqual({
      code: 2,
      err: "this terminal is not one of double0's (bad token)",
    });
    expect(await send('{nope')).toEqual({ code: 1, err: 'bad request' });
    expect(await send(req({ ns: 'Bad NS' }))).toEqual({ code: 1, err: 'bad request' });
    expect(commands).not.toHaveBeenCalled();
  });

  it('routes a request with no namespace to the browser, as an old client sends it', async () => {
    expect(await send(req({ cmd: 'tabs' }))).toEqual({ code: 0, out: 'browser answered' });
    expect(browser).toHaveBeenCalledWith(PTY, expect.objectContaining({ cmd: 'tabs' }), undefined);
    expect(browser.mock.calls[0][1]).not.toHaveProperty('ns');
    // Naming it is the same.
    expect(await send(req({ ns: 'browser', cmd: 'tabs' }))).toMatchObject({ code: 0 });
    expect(commands).not.toHaveBeenCalled();
  });

  it('refuses a namespace whose built-in tool the user turned off, before its handler', async () => {
    // Settings › General › Built-in browser off: the window has no browser
    // tabs, so a request must not reach the browser's handler (it would wait
    // on a layer that is not there and time out).
    server.close();
    start({ turnedOff: (ns) => (ns === 'browser' ? 'the built-in browser is turned off' : null) });
    await server.listen(sock);
    expect(await send(req({ cmd: 'tabs' }))).toEqual({
      code: 2,
      err: 'the built-in browser is turned off',
    });
    expect(browser).not.toHaveBeenCalled();
    // Another namespace still runs.
    expect(await send(req({ ns: 'commands', cmd: 'list' }))).toMatchObject({ code: 0 });
  });

  it('routes a namespace to its handler with the verified caller and the rest', async () => {
    const r = await send(req({ ns: 'commands', cmd: 'add', args: ['Dev'], rest: ['pnpm dev'] }));
    expect(r).toEqual({ code: 0, out: 'commands answered' });
    expect(commands).toHaveBeenCalledWith(
      expect.objectContaining({ ptyId: PTY, sessionId: S, projectId: P, cwd: '/repo' }),
      expect.objectContaining({ ns: 'commands', cmd: 'add', args: ['Dev'], rest: ['pnpm dev'] }),
      expect.objectContaining({ expired: expect.any(Function) }),
    );
  });

  it('answers an unknown namespace and an unknown verb with the help to read', async () => {
    expect(await send(req({ ns: 'sessionz' }))).toEqual({
      code: 1,
      err: 'no command d0 sessionz - see `d0 --help`',
    });
    expect(await send(req({ ns: 'commands', cmd: 'edit' }))).toEqual({
      code: 1,
      err: 'unknown command edit - see `d0 commands --help`',
    });
    expect(commands).not.toHaveBeenCalled();
  });

  it('refuses before the handler when the project turned the namespace off', async () => {
    server.close();
    start({ agentTools: async () => ({ commands: false }) });
    const r = await server.handleLine(JSON.stringify(req({ ns: 'commands' })));
    expect(r.code).toBe(2);
    expect(commands).not.toHaveBeenCalled();
  });

  it('refuses an option the verb does not take, before the handler', async () => {
    const r = await send(req({ ns: 'commands', cmd: 'add', flags: { force: true }, args: ['x'] }));
    expect(r).toEqual({
      code: 1,
      err: 'unknown option --force for d0 commands add - see `d0 commands --help`',
    });
    expect(
      (await send(req({ ns: 'commands', cmd: 'add', flags: { preview: true, stdin: true } }))).code,
    ).toBe(0);
    expect((await send(req({ ns: 'commands', cmd: 'list', flags: { json: true } }))).code).toBe(0);
    expect(commands).toHaveBeenCalledTimes(2);
  });

  it('tells a handler its deadline passed, so it writes nothing after "timed out"', async () => {
    server.close();
    let seen: { expired: () => boolean } | null = null;
    let finish: () => void = () => {};
    commands.mockImplementation(async (_c, _r, ctx?: { expired: () => boolean }) => {
      seen = ctx ?? null;
      await new Promise<void>((r) => (finish = r));
      return { code: 0, out: 'late' };
    });
    start({ timeoutMs: 20 });
    expect(await server.handleLine(JSON.stringify(req({ ns: 'commands' })))).toEqual({
      code: 1,
      err: 'timed out',
    });
    expect(seen!.expired()).toBe(true);
    finish();
  });

  it('caps removes at 5 a minute per terminal, below the write limit', async () => {
    server.close();
    start({ limiter: createLimiter({ now: () => 0 }) });
    const line = JSON.stringify(req({ ns: 'commands', cmd: 'remove', args: ['x'] }));
    for (let i = 0; i < 5; i++) expect((await server.handleLine(line)).code).toBe(0);
    const r = await server.handleLine(line);
    expect(r.code).toBe(2);
    expect(r.err).toContain('5 removes a minute');
  });

  it('times a handler out at the deadline', async () => {
    server.close();
    commands.mockImplementation(() => new Promise(() => {}));
    start({ timeoutMs: 30 });
    expect(await server.handleLine(JSON.stringify(req({ ns: 'commands' })))).toEqual({
      code: 1,
      err: 'timed out',
    });
  });

  it('limits a terminal that floods it: writes first, then every request (exit 2)', async () => {
    server.close();
    let t = 0;
    start({ limiter: createLimiter({ now: () => t }) });
    const line = (cmd: string) => JSON.stringify(req({ ns: 'commands', cmd, args: ['x'] }));
    for (let i = 0; i < 20; i++) expect((await server.handleLine(line('add'))).code).toBe(0);
    const write = await server.handleLine(line('add'));
    expect(write.code).toBe(2);
    expect(write.err).toContain('20 changes a minute');
    for (let i = 0; i < 40; i++) expect((await server.handleLine(line('list'))).code).toBe(0);
    expect((await server.handleLine(line('list'))).err).toContain('60 d0 requests a minute');
    t += 60_000;
    expect((await server.handleLine(line('list'))).code).toBe(0);
    // The browser is not on the clock (it paces itself).
    expect((await server.handleLine(JSON.stringify(req({ cmd: 'tabs' })))).code).toBe(0);
  });
});

describe('parseRequest', () => {
  it('reads the namespace and the rest, and drops a rest element that is not text', () => {
    expect(
      parseRequest(JSON.stringify(req({ ns: 'commands', rest: ['a', 1, 'b'] }))),
    ).toMatchObject({ ns: 'commands', rest: ['a', 'b'] });
  });

  it('reads no namespace (and an explicit browser) as the browser', () => {
    expect(parseRequest(JSON.stringify(req()))).not.toHaveProperty('ns');
    expect(parseRequest(JSON.stringify(req({ ns: 'browser' })))).not.toHaveProperty('ns');
  });
});
