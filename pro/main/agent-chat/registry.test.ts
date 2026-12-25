import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentRegistry, readCapped } from './registry';
import { shellQuote } from './registry-model';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'registry-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * The launch line of the darwin binary at `exe`: the registry runs as
 * `darwin-aarch64` over the host's temp folder, which on Windows holds
 * backslashes that the POSIX line quotes.
 */
const darwinLine = (exe: string): string => `${shellQuote(exe)} acp`;

const BIN = Buffer.from('#!/bin/sh\necho agent\n');
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function registryJson(binSha = sha(BIN), archive = 'https://x/kimi-darwin-arm64') {
  return {
    agents: [
      {
        id: 'gemini',
        name: 'Gemini CLI',
        version: '0.62.0',
        distribution: { npx: { package: '@google/gemini-cli@0.62.0', args: ['--acp'] } },
      },
      {
        id: 'kimi',
        name: 'Kimi',
        version: '1.52.0',
        distribution: {
          binary: { 'darwin-aarch64': { archive, sha256: binSha, cmd: './kimi', args: ['acp'] } },
        },
      },
      {
        id: 'goose',
        name: 'goose',
        version: '1.9.0',
        distribution: {
          binary: {
            'darwin-aarch64': { archive: 'https://x/goose.tar.gz', cmd: './goose', args: ['acp'] },
          },
        },
      },
      {
        // Claude through the Agent SDK, under the registry's id and under
        // another: never offered (agents.ts › isWithheldAgent).
        id: 'claude-acp',
        name: 'Claude Agent',
        version: '0.85.1',
        distribution: { npx: { package: '@agentclientprotocol/claude-agent-acp@0.85.1' } },
      },
      {
        id: 'claude-fork',
        name: 'Claude Fork',
        version: '1.0.0',
        distribution: { npx: { package: '@zed-industries/claude-code-acp@0.3.0' } },
      },
    ],
  };
}

function fakeFetch(registry: unknown, files: Record<string, Buffer> = {}) {
  return vi.fn(async (url: string | URL | Request) => {
    const u = String(url);
    if (u.endsWith('registry.json')) {
      return new Response(JSON.stringify(registry), { status: 200 });
    }
    const body = files[u];
    return body
      ? new Response(new Uint8Array(body), { status: 200 })
      : new Response('nope', { status: 404 });
  }) as unknown as typeof fetch;
}

const make = (
  fetchImpl: typeof fetch,
  extra: Partial<ConstructorParameters<typeof AgentRegistry>[0]> = {},
) => new AgentRegistry({ root, fetch: fetchImpl, platform: 'darwin-aarch64', ...extra });

describe('AgentRegistry.list', () => {
  it('fetches, caches, and serves the cache while it is fresh', async () => {
    const f = fakeFetch(registryJson());
    let now = Date.parse('2026-10-05T00:00:00Z');
    const reg = make(f, { now: () => now });
    const first = await reg.list();
    expect(first.source).toBe('network');
    expect(first.agents.map((a) => a.id)).toEqual(['gemini', 'goose', 'kimi']);
    expect(first.agents[0]).toMatchObject({
      kind: 'package',
      installed: true,
      command: 'npx -y @google/gemini-cli@0.62.0 --acp',
    });
    expect(first.agents.find((a) => a.id === 'kimi')).toMatchObject({
      kind: 'binary',
      installed: false,
      command: null,
    });

    now += 60_000;
    expect((await make(f, { now: () => now }).list()).source).toBe('cache');
    expect(f).toHaveBeenCalledTimes(1);
    // refresh always goes to the network
    expect((await make(f, { now: () => now }).list({ refresh: true })).source).toBe('network');
  });

  it('never offers Claude through the Agent SDK, whatever id the registry gives it', async () => {
    const catalog = await make(fakeFetch(registryJson())).list();
    expect(catalog.agents.map((a) => a.id)).not.toContain('claude-acp');
    expect(catalog.agents.map((a) => a.id)).not.toContain('claude-fork');
    expect(catalog.agents.map((a) => a.id)).toContain('gemini');
  });

  it('offline: the stale cache, then the bundled list', async () => {
    const down = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect((await make(down).list()).source).toBe('bundled');
    expect((await make(down).list()).agents.some((a) => a.id === 'codex-acp')).toBe(true);

    await make(fakeFetch(registryJson())).list();
    const later = await make(down, { now: () => Date.now() + 7 * 3600_000 }).list();
    expect(later.source).toBe('cache');
    expect(later.agents.map((a) => a.id)).toContain('kimi');
  });

  it('a binary already on the user PATH runs as the bare command', async () => {
    const reg = make(fakeFetch(registryJson()), {
      which: async (b) => (b === 'goose' ? '/opt/homebrew/bin/goose' : null),
    });
    const goose = (await reg.list()).agents.find((a) => a.id === 'goose');
    expect(goose).toMatchObject({ installed: true, command: 'goose acp' });
  });
});

describe('AgentRegistry.install', () => {
  it('downloads a raw binary, checks its sha256, makes it executable and runs it from there', async () => {
    const reg = make(fakeFetch(registryJson(), { 'https://x/kimi-darwin-arm64': BIN }));
    await reg.list();
    const res = await reg.install('kimi');
    const dir = join(root, 'bin', 'kimi', '1.52.0');
    expect(res).toEqual({ command: darwinLine(`${dir}/kimi`) });
    expect(existsSync(join(dir, 'kimi'))).toBe(true);
    expect((await reg.list()).agents.find((a) => a.id === 'kimi')).toMatchObject({
      installed: true,
    });
  });

  it('refuses a download whose sha256 does not match and leaves nothing behind', async () => {
    const reg = make(
      fakeFetch(registryJson(sha(Buffer.from('other'))), { 'https://x/kimi-darwin-arm64': BIN }),
    );
    await reg.list();
    const res = await reg.install('kimi');
    expect(res).toEqual({ error: expect.stringMatching(/sha256/) });
    expect(existsSync(join(root, 'bin', 'kimi', '1.52.0'))).toBe(false);
  });

  it('unpacks archives and finds the command inside', async () => {
    const extract = vi.fn(async (_archive: string, kind: 'zip' | 'tar', dir: string) => {
      expect(kind).toBe('tar');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'goose'), BIN);
    });
    const reg = make(fakeFetch(registryJson(), { 'https://x/goose.tar.gz': Buffer.from('tgz') }), {
      extract,
    });
    await reg.list();
    expect(await reg.install('goose')).toEqual({
      command: darwinLine(`${join(root, 'bin', 'goose', '1.9.0')}/goose`),
    });
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it('never installs outside its folder, whatever version the registry claims', async () => {
    const evil = registryJson();
    (evil.agents[1] as { version: string }).version = '../../../../..';
    const reg = make(fakeFetch(evil, { 'https://x/kimi-darwin-arm64': BIN }));
    await reg.list();
    const res = await reg.install('kimi');
    // The bad version falls back to a fixed folder name under bin/<id>.
    expect(res).toEqual({ command: darwinLine(`${join(root, 'bin', 'kimi', 'current')}/kimi`) });
    expect(existsSync(root)).toBe(true);
  });

  it('reports an archive without the promised command, a failed download and unknown ids', async () => {
    const reg = make(fakeFetch(registryJson()), { extract: async () => {} });
    await reg.list();
    expect(await reg.install('goose')).toEqual({
      error: expect.stringMatching(/download failed|no \.\/goose/),
    });
    expect(await reg.install('kimi')).toEqual({ error: expect.stringMatching(/HTTP 404/) });
    expect(await reg.install('nope')).toEqual({ error: expect.stringMatching(/Unknown agent/) });
    expect(await reg.install('gemini')).toEqual({ error: 'This agent needs no install.' });
  });
});

describe('readCapped', () => {
  it('reads a body under the cap and refuses one past it', async () => {
    expect((await readCapped(new Response('abc'), 10)).toString()).toBe('abc');
    await expect(readCapped(new Response('x'.repeat(20)), 10)).rejects.toThrow(/too large/);
    const declared = new Response('x', { headers: { 'content-length': '999' } });
    await expect(readCapped(declared, 10)).rejects.toThrow(/too large/);
  });
});

describe('the catalog for a remote host', () => {
  /** Kimi's build for the HOST's platform, plus a Codex package and a uvx one. */
  function hostRegistry(binSha = sha(BIN)) {
    const base = registryJson();
    base.agents[1].distribution = {
      binary: {
        'darwin-aarch64': {
          archive: 'https://x/kimi-darwin-arm64',
          sha256: binSha,
          cmd: './kimi',
          args: ['acp'],
        },
        'linux-x86_64': {
          archive: 'https://x/kimi-linux-x64.tar.gz',
          sha256: binSha,
          cmd: './kimi',
          args: ['acp'],
        },
      },
    } as never;
    return {
      agents: [
        ...base.agents,
        {
          id: 'codex-acp',
          name: 'Codex',
          version: '2.1.1',
          distribution: { npx: { package: '@agentclientprotocol/codex-acp@2.1.1' } },
        },
        {
          id: 'fast-agent',
          name: 'fast-agent',
          version: '0.3.0',
          distribution: { uvx: { package: 'fast-agent-acp==0.3.0' } },
        },
      ],
    };
  }

  function target(over: Partial<import('./registry').HostAgentTarget> = {}) {
    const installs: Array<{ args: unknown; body: Buffer }> = [];
    const t: import('./registry').HostAgentTarget = {
      label: 'build-box',
      platformKey: 'linux-x86_64',
      binRoot: '/home/emmaw/.double0/agents/bin',
      which: async (bin) => bin === 'npx',
      exists: async () => false,
      install: async (args, body) => {
        installs.push({ args, body });
        return { command: '/home/emmaw/.double0/agents/bin/kimi/1.52.0/kimi acp' };
      },
      ...over,
    };
    return { t, installs };
  }

  it("says what runs THERE: npx present, uv missing, the host's binary not installed, no Codex key chat", async () => {
    const registry = new AgentRegistry({
      root,
      fetch: fakeFetch(hostRegistry()) as never,
      platform: 'darwin-aarch64',
    });
    const { t } = target();
    const catalog = await registry.listFor(t);
    const byId = new Map(catalog.agents.map((a) => [a.id, a]));
    expect(byId.get('gemini')).toMatchObject({ kind: 'package', installed: true });
    expect(byId.get('gemini')?.unavailable).toBeUndefined();
    expect(byId.get('fast-agent')).toMatchObject({ unavailable: 'needs uv on build-box' });
    expect(byId.get('kimi')).toMatchObject({ kind: 'binary', installed: false, command: null });
    // goose ships no build for the host's platform.
    expect(byId.get('goose')?.kind).toBe('unsupported');
    expect(byId.get('codex-acp')?.unavailable).toMatch(
      /OpenAI API key, which stays on this computer/,
    );
    // Withheld agents stay out on a host too.
    expect(byId.has('claude-acp')).toBe(false);
  });

  it("finds a binary installed under the host's agents folder, and on its PATH", async () => {
    const registry = new AgentRegistry({
      root,
      fetch: fakeFetch(hostRegistry()) as never,
      platform: 'darwin-aarch64',
    });
    const installed = target({
      exists: async (p) => p === '/home/emmaw/.double0/agents/bin/kimi/1.52.0/kimi',
    });
    expect((await registry.listFor(installed.t)).agents.find((a) => a.id === 'kimi')).toMatchObject(
      {
        installed: true,
        command: '/home/emmaw/.double0/agents/bin/kimi/1.52.0/kimi acp',
      },
    );
    const onPath = target({ which: async (bin) => bin === 'kimi' || bin === 'npx' });
    expect((await registry.listFor(onPath.t)).agents.find((a) => a.id === 'kimi')).toMatchObject({
      installed: true,
      command: 'kimi acp',
    });
  });

  it("needs Node on a host without npx, and offline lists the bundled agents by the host's PATH", async () => {
    const offline = vi.fn(async () => {
      throw new Error('offline');
    });
    const registry = new AgentRegistry({
      root,
      fetch: offline as never,
      platform: 'darwin-aarch64',
    });
    const { t } = target({ which: async (bin) => bin === 'goose' });
    const catalog = await registry.listFor(t);
    expect(catalog.source).toBe('bundled');
    const byId = new Map(catalog.agents.map((a) => [a.id, a]));
    expect(byId.get('gemini')?.unavailable).toBe('needs Node on build-box');
    expect(byId.get('goose')?.unavailable).toBeUndefined();
    expect(byId.get('opencode')?.unavailable).toBe('opencode is not on build-box');
  });

  it("downloads the HOST's build here, checks it, and hands it to the host to unpack", async () => {
    const fetch = fakeFetch(hostRegistry(), { 'https://x/kimi-linux-x64.tar.gz': BIN });
    const registry = new AgentRegistry({ root, fetch: fetch as never, platform: 'darwin-aarch64' });
    const { t, installs } = target();
    await registry.listFor(t);
    expect(await registry.installOn('kimi', t)).toEqual({
      command: '/home/emmaw/.double0/agents/bin/kimi/1.52.0/kimi acp',
    });
    expect(installs).toHaveLength(1);
    expect(installs[0].args).toEqual({
      agentId: 'kimi',
      version: '1.52.0',
      archive: 'tar',
      sha256: sha(BIN),
      cmd: './kimi',
      args: ['acp'],
      env: {},
    });
    expect(installs[0].body.equals(BIN)).toBe(true);
    // Never this machine's build.
    expect(fetch).not.toHaveBeenCalledWith('https://x/kimi-darwin-arm64', expect.anything());
  });

  it('refuses a download that fails its sha256 before the host sees it', async () => {
    const fetch = fakeFetch(hostRegistry('c'.repeat(64)), {
      'https://x/kimi-linux-x64.tar.gz': BIN,
    });
    const registry = new AgentRegistry({ root, fetch: fetch as never, platform: 'darwin-aarch64' });
    const { t, installs } = target();
    await registry.listFor(t);
    expect(await registry.installOn('kimi', t)).toMatchObject({
      error: expect.stringContaining('sha256'),
    });
    expect(installs).toEqual([]);
  });
});
