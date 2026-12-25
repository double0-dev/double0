import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LspFramer, createHostLsp, frameLspMessage, type HostLspDeps } from './host-lsp';
import type { OpConnection } from './host-ops';
import type { HostOpEvent } from '../../src/main/daemon/protocol';

/**
 * Language servers on a remote host: the byte framing,
 * the ownership by one connection, the 4 MiB cap and the per-connection
 * limit. Most cases drive fake processes; the connection-loss kill and the
 * PATH lookup run a REAL `node` child behind a `gopls` script.
 */

const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'hlsp-'));
  scratch.push(d);
  return d;
};

const LSP_ID = '0f6c2b1e-9b3c-4a55-8f2e-1d3c4b5a6e7f';
const LSP_ID_2 = '1a6c2b1e-9b3c-4a55-8f2e-1d3c4b5a6e7f';

const frame = (body: string): Buffer => frameLspMessage(body);

describe('LspFramer', () => {
  it('reassembles a message cut at every byte, a multi-byte character split included', () => {
    // "é" and the emoji are 2 and 4 bytes: counted in bytes, decoded only once whole.
    const body = JSON.stringify({ jsonrpc: '2.0', method: 'x', params: { text: 'café 🚀 done' } });
    const bytes = Buffer.concat([frame(body), frame('{"id":2}')]);
    const framer = new LspFramer();
    const got: string[] = [];
    for (let i = 0; i < bytes.length; i++)
      got.push(...framer.push(bytes.subarray(i, i + 1)).messages);
    expect(got).toEqual([body, '{"id":2}']);
  });

  it('splits several messages delivered in one chunk', () => {
    const framer = new LspFramer();
    // A multi-byte body followed by another: its length is bytes, not characters.
    const { messages } = framer.push(
      Buffer.concat([frame('{"a":"ü✓"}'), frame('{"b":2}'), frame('{}')]),
    );
    expect(messages).toEqual(['{"a":"ü✓"}', '{"b":2}', '{}']);
  });

  it('accepts other headers and any header case', () => {
    const framer = new LspFramer();
    const raw = Buffer.from(
      'content-length: 2\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n{}',
    );
    expect(framer.push(raw).messages).toEqual(['{}']);
  });

  it('refuses a declared length past the cap before holding any of the body', () => {
    const framer = new LspFramer(1024);
    const res = framer.push(Buffer.from('Content-Length: 2048\r\n\r\n{'));
    expect(res).toEqual({ messages: [], error: 'oversize' });
    // Nothing more comes out of a failed stream.
    expect(framer.push(frame('{}')).messages).toEqual([]);
  });

  it('calls a stream with no Content-Length, or endless headers, a framing error', () => {
    expect(new LspFramer().push(Buffer.from('Hello: x\r\n\r\n{}')).error).toBe('framing');
    expect(new LspFramer().push(Buffer.from('x'.repeat(9000))).error).toBe('framing');
  });
});

// --- fake processes -------------------------------------------------------------

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  pid = 4242;
  exitCode: number | null = null;
  signalCode: string | null = null;
  signals: string[] = [];
  kill(signal = 'SIGTERM'): boolean {
    this.signals.push(signal);
    return true;
  }
  /** Bytes the server wrote to us, decoded as framed messages. */
  written(): string[] {
    const framer = new LspFramer();
    const out: string[] = [];
    let chunk: Buffer | null;
    while ((chunk = this.stdin.read() as Buffer | null) !== null)
      out.push(...framer.push(chunk).messages);
    return out;
  }
}

function harness(over: Partial<HostLspDeps> = {}) {
  const children: FakeChild[] = [];
  const spawnCalls: Array<{ cmd: string; args: string[]; opts: SpawnOptions }> = [];
  const root = dir();
  const project = join(root, 'acme');
  mkdirSync(project);
  const lsp = createHostLsp({
    root,
    nodePath: '/home/emmaw/.double0/node/bin/node',
    env: () => ({ PATH: '/usr/bin', HOME: '/home/emmaw', ELECTRON_RUN_AS_NODE: '1' }),
    which: (bin) => (bin === 'gopls' ? '/usr/local/bin/gopls' : null),
    spawn: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      const child = new FakeChild();
      children.push(child);
      queueMicrotask(() => child.emit('spawn'));
      return child as unknown as ChildProcess;
    },
    killGraceMs: 50,
    ...over,
  });
  return { lsp, children, spawnCalls, root, project };
}

function conn(id = 1): OpConnection & { events: HostOpEvent[]; closed: boolean } {
  const c = {
    id,
    events: [] as HostOpEvent[],
    closed: false,
    emit: async (ev: HostOpEvent) => {
      c.events.push(ev);
    },
  };
  return c;
}

const goOpen = (root: string, lspId = LSP_ID) => ({
  lspId,
  kind: 'path',
  languageId: 'go',
  bin: 'gopls',
  args: [],
  root,
});
const none = () => null;

describe('lspOpen', () => {
  it('runs a PATH server in the project with the host env, never as Electron', async () => {
    const h = harness();
    const c = conn();
    const res = await h.lsp.call('lspOpen', goOpen(h.project), c, none);
    expect(res).toEqual({ ok: true, pid: 4242 });
    expect(h.spawnCalls[0].cmd).toBe('/usr/local/bin/gopls');
    expect(h.spawnCalls[0].opts.cwd).toBe(h.project);
    const env = h.spawnCalls[0].opts.env as Record<string, string>;
    expect(env.HOME).toBe('/home/emmaw');
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });

  it('runs an installed server on the runtime node, its entry read from the manifest', async () => {
    const h = harness();
    const dir = join(h.root, 'language-servers', 'python', '1.1.411');
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({ entry: 'dist/server.js', version: '1.1.411' }),
    );
    const res = await h.lsp.call(
      'lspOpen',
      {
        lspId: LSP_ID,
        kind: 'installed',
        languageId: 'python',
        version: '1.1.411',
        args: ['--stdio'],
        root: h.project,
      },
      conn(),
      none,
    );
    expect(res).toMatchObject({ ok: true });
    expect(h.spawnCalls[0].cmd).toBe('/home/emmaw/.double0/node/bin/node');
    expect(h.spawnCalls[0].args).toEqual([join(dir, 'dist/server.js'), '--stdio']);
  });

  it('answers NOT_FOUND for a server the host does not have', async () => {
    const h = harness({ which: () => null });
    expect(await h.lsp.call('lspOpen', goOpen(h.project), conn(), none)).toMatchObject({
      ok: false,
      code: 'NOT_FOUND',
    });
    const notInstalled = await h.lsp.call(
      'lspOpen',
      {
        lspId: LSP_ID,
        kind: 'installed',
        languageId: 'python',
        version: '1.1.411',
        args: ['--stdio'],
        root: h.project,
      },
      conn(),
      none,
    );
    expect(notInstalled).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(h.spawnCalls).toHaveLength(0);
  });

  it('refuses a binary the registry does not name, and arguments it does not list', async () => {
    const h = harness();
    await expect(
      h.lsp.call('lspOpen', { ...goOpen(h.project), bin: '/bin/sh' }, conn(), none),
    ).rejects.toThrow('bad args');
    await expect(
      h.lsp.call(
        'lspOpen',
        { ...goOpen(h.project), args: ['-rpc.trace', '--listen=:9'] },
        conn(),
        none,
      ),
    ).rejects.toThrow('bad args');
    await expect(
      h.lsp.call('lspOpen', { ...goOpen(h.project), languageId: 'typescript' }, conn(), none),
    ).rejects.toThrow('bad args');
    expect(h.spawnCalls).toHaveLength(0);
  });

  it('caps one connection at 12 servers; another connection has its own budget', async () => {
    const h = harness();
    const a = conn(1);
    for (let i = 0; i < 12; i++) {
      const id = `${String(i).padStart(8, '0')}-9b3c-4a55-8f2e-1d3c4b5a6e7f`;
      expect(await h.lsp.call('lspOpen', goOpen(h.project, id), a, none)).toMatchObject({
        ok: true,
      });
    }
    expect(await h.lsp.call('lspOpen', goOpen(h.project, LSP_ID), a, none)).toMatchObject({
      ok: false,
      code: 'LIMIT',
    });
    expect(await h.lsp.call('lspOpen', goOpen(h.project, LSP_ID), conn(2), none)).toMatchObject({
      ok: true,
    });
  });
});

describe('messages', () => {
  it('frames lspSend for the server and sends whole bodies back to the opener only', async () => {
    const h = harness();
    const owner = conn(1);
    const other = conn(2);
    await h.lsp.call('lspOpen', goOpen(h.project), owner, none);
    const child = h.children[0];

    h.lsp.cast('lspSend', { lspId: LSP_ID, message: '{"id":1,"method":"initialize"}' }, owner);
    // Another connection cannot drive a server it did not open.
    h.lsp.cast('lspSend', { lspId: LSP_ID, message: '{"id":9,"method":"shutdown"}' }, other);
    // Not a JSON object: dropped on the host, never written to the server.
    h.lsp.cast('lspSend', { lspId: LSP_ID, message: '[1,2]' }, owner);
    h.lsp.cast('lspSend', { lspId: LSP_ID, message: '{"id":2' }, owner);
    expect(child.written()).toEqual(['{"id":1,"method":"initialize"}']);

    const reply = '{"id":1,"result":{"capabilities":{}}}';
    const bytes = frame(reply);
    child.stdout.write(bytes.subarray(0, 10));
    child.stdout.write(bytes.subarray(10));
    // Log chatter never crosses the bridge.
    child.stdout.write(frame('{"jsonrpc":"2.0","method":"window/logMessage","params":{}}'));
    await vi.waitFor(() => expect(owner.events).toHaveLength(1));
    expect(owner.events[0]).toEqual({ type: 'lsp-message', lspId: LSP_ID, message: reply });
    expect(other.events).toEqual([]);
  });

  /** The plan's "a 5 MB message dropped": the server goes, the client restarts it. */
  it('kills a server that sends a 5 MB message and reports why, delivering none of it', async () => {
    const h = harness();
    const owner = conn(1);
    await h.lsp.call('lspOpen', goOpen(h.project), owner, none);
    const child = h.children[0];
    const huge = `{"id":3,"result":"${'x'.repeat(5 * 1024 * 1024)}"}`;
    child.stdout.write(frame(huge));
    await vi.waitFor(() => expect(owner.events).toHaveLength(1));
    expect(owner.events[0]).toEqual({
      type: 'lsp-exit',
      lspId: LSP_ID,
      code: null,
      reason: 'oversize',
    });
    expect(child.signals).toContain('SIGTERM');
    expect(h.lsp.count()).toBe(0);
  });

  it('reports a server that exits on its own', async () => {
    const h = harness();
    const owner = conn(1);
    await h.lsp.call('lspOpen', goOpen(h.project), owner, none);
    h.children[0].emit('exit', 2);
    await vi.waitFor(() =>
      expect(owner.events).toEqual([{ type: 'lsp-exit', lspId: LSP_ID, code: 2 }]),
    );
  });

  it('closes quietly on lspClose, and only for its own connection', async () => {
    const h = harness();
    const owner = conn(1);
    await h.lsp.call('lspOpen', goOpen(h.project), owner, none);
    await h.lsp.call('lspClose', { lspId: LSP_ID }, conn(2), none);
    expect(h.children[0].signals).toEqual([]);
    await h.lsp.call('lspClose', { lspId: LSP_ID }, owner, none);
    expect(h.children[0].signals).toEqual(['SIGTERM']);
    h.children[0].emit('exit', null);
    expect(owner.events).toEqual([]);
  });

  it('pauses the server while its connection is behind and resumes once it catches up', async () => {
    const h = harness();
    const releases: Array<() => void> = [];
    const slow: OpConnection = {
      id: 1,
      closed: false,
      emit: () => new Promise<void>((resolve) => releases.push(resolve)),
    };
    await h.lsp.call('lspOpen', goOpen(h.project), slow, none);
    const child = h.children[0];
    const pause = vi.spyOn(child.stdout, 'pause');
    const resume = vi.spyOn(child.stdout, 'resume');
    child.stdout.write(Buffer.concat(Array.from({ length: 20 }, (_, i) => frame(`{"id":${i}}`))));
    await vi.waitFor(() => expect(releases.length).toBeGreaterThanOrEqual(16));
    expect(pause).toHaveBeenCalled();
    for (const r of releases.splice(0)) r();
    await vi.waitFor(() => expect(resume).toHaveBeenCalled());
  });
});

describe('with a real server process', () => {
  /** A `gopls` that answers each message with an echo, then never exits on its own. */
  function echoServer(): { binDir: string } {
    const binDir = dir();
    const script = join(binDir, 'gopls');
    writeFileSync(
      script,
      `#!${process.execPath}
let buf = Buffer.alloc(0);
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const end = buf.indexOf('\\r\\n\\r\\n');
    if (end < 0) return;
    const len = Number(/Content-Length: (\\d+)/i.exec(buf.subarray(0, end).toString())[1]);
    if (buf.length < end + 4 + len) return;
    const body = buf.subarray(end + 4, end + 4 + len).toString();
    buf = buf.subarray(end + 4 + len);
    const out = Buffer.from(JSON.stringify({ echo: JSON.parse(body), text: 'héllo ✓' }));
    // Header and body in separate writes, the body cut inside a character.
    process.stdout.write('Content-Length: ' + out.length + '\\r\\n\\r\\n');
    process.stdout.write(out.subarray(0, out.length - 3));
    setTimeout(() => process.stdout.write(out.subarray(out.length - 3)), 5);
  }
});
setInterval(() => {}, 1000);
`,
    );
    chmodSync(script, 0o755);
    return { binDir };
  }

  it('finds the server on the host PATH, round-trips a message and kills it when the connection goes', async () => {
    const { binDir } = echoServer();
    const root = dir();
    const lsp = createHostLsp({
      root,
      nodePath: process.execPath,
      env: () => ({ PATH: `${binDir}:/usr/bin:/bin`, HOME: root }),
      killGraceMs: 500,
    });
    const owner = conn(1);
    const res = (await lsp.call('lspOpen', goOpen(root), owner, none)) as {
      ok: boolean;
      pid: number;
    };
    expect(res.ok).toBe(true);
    lsp.cast('lspSend', { lspId: LSP_ID, message: '{"id":1,"method":"initialize"}' }, owner);
    await vi.waitFor(() => expect(owner.events).toHaveLength(1), { timeout: 5000 });
    expect(JSON.parse((owner.events[0] as { message: string }).message)).toEqual({
      echo: { id: 1, method: 'initialize' },
      text: 'héllo ✓',
    });

    // The connection goes: its server must not outlive it (a server never
    // holds the idle exit, so nothing else would ever end it).
    owner.closed = true;
    lsp.connectionGone(owner);
    expect(lsp.count()).toBe(0);
    await vi.waitFor(
      () => {
        expect(() => process.kill(res.pid, 0)).toThrow();
      },
      { timeout: 5000 },
    );
    // Its end is not news to anyone.
    expect(owner.events).toHaveLength(1);
  });
});

describe('lspInstall', () => {
  it('passes progress to the asking connection and joins a second ask of the same language', async () => {
    let finish: (v: { ok: true }) => void = () => undefined;
    const install = vi.fn(
      (_a: unknown, _take: unknown, progress: (d: number, t: number) => void) =>
        new Promise<{ ok: true }>((resolve) => {
          progress(1, 1);
          finish = resolve;
        }),
    );
    const h = harness({ install: install as unknown as HostLspDeps['install'] });
    const c = conn(1);
    const args = {
      installId: LSP_ID,
      languageId: 'python',
      version: '1.1.411',
      tarballs: [
        {
          name: 'pyright',
          url: 'https://registry.npmjs.org/pyright/-/pyright-1.1.411.tgz',
          integrity:
            'sha512-03S/vmS5lF1S/tVbKc2WNXCMq8JWCwta/qIYjj1jvqbQhoy+N3NgBzHTSmUlbYD6DJwqQ5XHf108QujoqeURvw==',
        },
      ],
    };
    const first = h.lsp.call('lspInstall', args, c, none);
    const second = h.lsp.call('lspInstall', { ...args, installId: LSP_ID_2 }, conn(2), none);
    finish({ ok: true });
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({ ok: true });
    expect(install).toHaveBeenCalledTimes(1);
    expect(c.events).toEqual([
      { type: 'lsp-install-progress', installId: LSP_ID, languageId: 'python', done: 1, total: 1 },
    ]);
  });
});
