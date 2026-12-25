import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatHost } from './chat-host';
import { startTestAgent, type TestAgentHandle } from './test-agent';

const SID = '6b1f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
const launch = { command: 'agent --acp', cwd: '/repo', env: {} };

let root: string;
let hosts: ChatHost[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'chat-host-'));
  hosts = [];
});
afterEach(async () => {
  // Stop every agent a test left running and drain its log appends before
  // the folder goes: a live agent kept appending while the removal ran and
  // failed v0.6.0's check on the loaded runner (ENOTEMPTY).
  for (const h of hosts) h.stopAll();
  await new Promise((r) => setTimeout(r, 20));
  await Promise.all(hosts.map((h) => h.read(SID)));
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function host(opts: Parameters<typeof startTestAgent>[0] = {}) {
  const agents: TestAgentHandle[] = [];
  const h = new ChatHost({
    root,
    connect: () => {
      const a = startTestAgent(opts);
      agents.push(a);
      return a.transport;
    },
  });
  hosts.push(h);
  return { h, agents };
}

describe('ChatHost', () => {
  it('counts and lists only agents that are alive', async () => {
    const { h } = host();
    expect(await h.open(SID, launch)).toEqual([]);
    await vi.waitFor(() => expect(h.count).toBe(1));
    expect(h.live()).toEqual([{ sessionId: SID, status: 'idle' }]);
  });

  it('an agent that fails to start does not count as running (the daemon may idle-exit)', async () => {
    const { h, agents } = host({ newSessionError: 'Authentication required' });
    await h.open(SID, launch);
    await vi.waitFor(() => expect(agents[0]?.killed()).toBe(true));
    expect(h.count).toBe(0);
    expect(h.live()).toEqual([]);
  });

  it('a silent stop (quit, delete) still tells main the chat is idle', async () => {
    const { h } = host();
    const events: unknown[] = [];
    h.onEvent((ev) => ev.type === 'chat-status' && events.push(ev));
    await h.open(SID, launch);
    await h.prompt(SID, launch, 'hang', []);
    await vi.waitFor(() =>
      expect(events).toContainEqual({ type: 'chat-status', sessionId: SID, status: 'active' }),
    );
    h.stopAll();
    expect(events.at(-1)).toEqual({ type: 'chat-status', sessionId: SID, status: 'idle' });
  });

  it('an announced Stop all closes the running turn for open views', async () => {
    const { h } = host();
    const chunks: Array<{ type: string; name?: string }> = [];
    h.onEvent((ev) => ev.type === 'chat-chunks' && chunks.push(...(ev.chunks as never[])));
    await h.open(SID, launch);
    await h.prompt(SID, launch, 'hang', []);
    await vi.waitFor(() => expect(h.live()).toEqual([{ sessionId: SID, status: 'active' }]));
    h.stopAll({ announce: true });
    expect(chunks.some((c) => c.type === 'RUN_ERROR' || c.type === 'RUN_FINISHED')).toBe(true);
    expect(chunks.some((c) => c.type === 'CUSTOM' && c.name === 'double0.exit')).toBe(true);
  });

  it('starts a restarted agent with the latest launch env (a replaced key)', async () => {
    const envs: Array<Record<string, string>> = [];
    const h = new ChatHost({
      root,
      connect: (_command, _cwd, env) => {
        envs.push(env as Record<string, string>);
        return startTestAgent().transport;
      },
    });
    hosts.push(h);
    await h.prompt(SID, { ...launch, env: { OPENAI_API_KEY: 'old' } }, 'crash', []);
    await vi.waitFor(() => expect(h.live()).toEqual([]));
    await h.prompt(SID, { ...launch, env: { OPENAI_API_KEY: 'new' } }, 'hello', []);
    await vi.waitFor(() => expect(envs).toHaveLength(2));
    expect(envs.map((e) => e.OPENAI_API_KEY)).toEqual(['old', 'new']);
  });

  it('stopAll wins over a creation already in flight', async () => {
    const { h, agents } = host();
    const opening = h.open(SID, launch);
    h.stopAll();
    expect(await opening).toBeNull();
    await new Promise((r) => setTimeout(r, 20));
    expect(agents).toEqual([]);
    expect(h.count).toBe(0);
    // A later open starts it as usual.
    expect(await h.open(SID, launch)).toEqual(expect.any(Array));
  });

  it('stop of one session wins over its creation in flight', async () => {
    const { h, agents } = host();
    const opening = h.open(SID, launch);
    h.stop(SID);
    expect(await opening).toBeNull();
    expect(agents).toEqual([]);
  });
});

describe('ChatHost on a remote host', () => {
  function hostWithEnv(hostEnv: (sid: string) => Record<string, string>) {
    const envs: NodeJS.ProcessEnv[] = [];
    const h = new ChatHost({
      root,
      hostEnv,
      connect: (_command, _cwd, env) => {
        envs.push(env);
        return startTestAgent().transport;
      },
    });
    hosts.push(h);
    return { h, envs };
  }

  it("starts the agent from the host's env plus the overlay - never the launch's base env", async () => {
    const { h, envs } = hostWithEnv((sid) => ({
      PATH: '/home/emmaw/.local/bin:/usr/bin',
      HOME: '/home/emmaw',
      DOUBLE0_BROWSER_TOKEN: `chat:${sid}.abc`,
    }));
    await h.open(SID, {
      command: 'agent --acp',
      cwd: '/home/emmaw/acme',
      // Whatever a client puts here is an overlay: double0's and Electron's
      // names are dropped (a forged token must not replace the host's).
      env: { FOO: 'bar', DOUBLE0_BROWSER_TOKEN: 'forged', ELECTRON_RUN_AS_NODE: '1' },
      envFrom: 'host',
    });
    await vi.waitFor(() => expect(envs).toHaveLength(1));
    expect(envs[0]).toEqual({
      PATH: '/home/emmaw/.local/bin:/usr/bin',
      HOME: '/home/emmaw',
      DOUBLE0_BROWSER_TOKEN: `chat:${SID}.abc`,
      FOO: 'bar',
    });
  });

  it("refuses a launch that does not ask for the host's env - main's env never runs an agent here", async () => {
    const { h, envs } = hostWithEnv(() => ({ PATH: '/usr/bin' }));
    await expect(h.open(SID, launch)).rejects.toThrow('host env required');
    await expect(h.prompt(SID, launch, 'hi', [])).rejects.toThrow('host env required');
    expect(envs).toEqual([]);
    expect(h.count).toBe(0);
  });

  it('a host launch on a daemon with no host env is refused (it would run with no PATH)', async () => {
    const { h } = host();
    await expect(h.open(SID, { ...launch, envFrom: 'host' })).rejects.toThrow(
      'host env unavailable',
    );
  });

  it("keeps a host's log owner-only - another user there must not read it", async () => {
    const { statSync } = await import('node:fs');
    const { h, envs } = hostWithEnv(() => ({ PATH: '/usr/bin' }));
    await h.prompt(SID, { ...launch, envFrom: 'host' }, 'hello', []);
    await vi.waitFor(() => expect(envs).toHaveLength(1));
    await h.read(SID);
    expect(statSync(join(root, SID)).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, SID, 'chunks.jsonl')).mode & 0o777).toBe(0o600);
  });

  it('pages its log and says whether an agent runs (the d0 relay asks)', async () => {
    const { h, envs } = hostWithEnv(() => ({ PATH: '/usr/bin' }));
    expect(h.has(SID)).toBe(false);
    await h.open(SID, { ...launch, envFrom: 'host' });
    await vi.waitFor(() => expect(envs).toHaveLength(1));
    await vi.waitFor(() => expect(h.has(SID)).toBe(true));
    const page = await h.readPage(SID, 0, 1 << 20);
    expect(page.next).toBeNull();
    expect(() => h.readPage('../x', 0, 10)).toThrow();
  });
});
