import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamChunk } from '@tanstack/ai';
import { APP_ORIGIN } from '../../../src/main/ipc-util';
import type { ChatStatus } from './acp-chat';
import { initialChatState, reduceChatState } from './chat-state';
import { startTestAgent, type TestAgentHandle } from './test-agent';
import type { ChatHost as ChatHostType, ChatLaunch } from './chat-host';
import type { ChatBackend } from './chat-backend';
import { ipcMain as electronIpcMain } from 'electron';

/** The mocked `ipcMain`: a registrar's shape (pro-ipc.ts), ungated here. */
const testIpc = electronIpcMain;

/**
 * The `chat:*` IPC through the real ipcMain handlers (the git.test.ts
 * pattern), driving a scripted in-process ACP agent: the trust check and
 * payload validation, the session lookup that keeps the renderer from naming
 * a command, the chunk fan-out, status writes and the log lifecycle.
 */

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

const { registerChatIpc } = await import('./chat-ipc');
const { ChatHost } = await import('./chat-host');
const { inProcessChatBackend } = await import('./chat-backend');

const mainFrame = { url: `${APP_ORIGIN}/index.html` };
const trusted = { senderFrame: mainFrame, sender: { mainFrame, id: 1 } };
const untrusted = {
  senderFrame: { url: 'https://evil.example' },
  sender: { mainFrame: {}, id: 1 },
};

const invoke = async <T>(channel: string, event: unknown, ...args: unknown[]): Promise<T> => {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return (await handler(event, ...args)) as T;
};

const CHAT = '6b1f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
const TERMINAL = '7c2f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';

let root: string;
let broadcasts: Array<{ sessionId: string; chunks: StreamChunk[] }>;
let statuses: Array<[string, ChatStatus]>;
let agents: TestAgentHandle[];
let launched: Array<{ command: string; cwd: string; env: NodeJS.ProcessEnv }>;
let ipc: ReturnType<typeof registerChatIpc>;
let deletedRows: Set<string>;
let host: ChatHostType;
/** Every launch the backend was asked with (a host launch never reaches the local agent). */
let backendLaunches: Array<{ op: string; sessionId: string; launch: ChatLaunch }>;
let remoteReads: Array<[string, string]>;
let pushedAway: unknown[][];
let hostCatalogAsks: Array<[string, boolean]>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'chat-ipc-'));
  broadcasts = [];
  statuses = [];
  agents = [];
  launched = [];
  deletedRows = new Set();
  backendLaunches = [];
  remoteReads = [];
  pushedAway = [];
  hostCatalogAsks = [];
  host = new ChatHost({
    root,
    connect: (command, cwd, env) => {
      launched.push({ command, cwd, env });
      const agent = startTestAgent();
      agents.push(agent);
      return agent.transport;
    },
  });
  const local = inProcessChatBackend(host);
  // The real backend for this machine's sessions; a host launch is only
  // recorded (it would go to the host's daemon, chat-backend.test.ts).
  const backend: ChatBackend = {
    ...local,
    open: async (id, launch) => {
      backendLaunches.push({ op: 'open', sessionId: id, launch });
      return launch.envFrom === 'host' ? true : local.open(id, launch);
    },
    prompt: async (id, launch, text, images) => {
      backendLaunches.push({ op: 'prompt', sessionId: id, launch });
      return launch.envFrom === 'host' ? { ok: true } : local.prompt(id, launch, text, images);
    },
  };
  ipc = registerChatIpc(
    {
      backend,
      readLog: (id) => host.read(id),
      // A deleted session has no row: a real delete removes it before main forgets the chat.
      loadSession: async (id) =>
        id === CHAT && !deletedRows.has(id)
          ? { command: commandOverride ?? 'npx -y some-agent --acp', cwd: '/repo/wt' }
          : null,
      writeStatus: async (id, status) => {
        statuses.push([id, status]);
      },
      env: async () => ({
        PATH: '/opt/homebrew/bin:/usr/bin',
        HOME: '/Users/emmaw',
        DROP: undefined,
      }),
      broadcast: (payload) => broadcasts.push(payload),
      registry: {
        list: async ({ refresh } = {}) => ({
          source: refresh ? 'network' : 'cache',
          fetchedAt: null,
          agents: [],
        }),
        install: async (id) => (id === 'kimi' ? { command: '/bin/kimi acp' } : { error: 'nope' }),
      },
      keys: {
        has: async () => storedKey !== null,
        set: async (_p, key) => {
          storedKey = key;
          return true;
        },
      },
      prepareLaunch: async (launch) => (refuseLaunch ? { error: refuseLaunch } : launch),
      remote: {
        hostOf: async (cwd) => (remoteFolder && cwd.startsWith(remoteFolder) ? 'h1' : null),
        refusal: () => remoteRefusal,
        label: () => 'build-box',
        readLog: async (hostId, id) => {
          remoteReads.push([hostId, id]);
          if (remoteLogFails) throw new Error('Host is unreachable');
          return remoteLog;
        },
        isRemote: (id) => remoteFolder !== null && id === CHAT,
      },
      pushAway: (changes) => pushedAway.push(changes),
      hostAgents: {
        list: async (hostId, refresh) => {
          hostCatalogAsks.push([hostId, refresh]);
          return { source: 'cache', fetchedAt: null, agents: [] };
        },
        install: async (hostId, id) =>
          hostId === 'h1' && id === 'kimi'
            ? { command: '/home/emmaw/.double0/agents/bin/kimi' }
            : { error: 'nope' },
      },
    },
    testIpc,
  );
  // The launch reconcile has run (no agents kept): statuses are written from here.
  ipc.seed([]);
});

let storedKey: string | null = null;
let refuseLaunch: string | null = null;
let remoteFolder: string | null = null;
let remoteRefusal: string | null = null;
let remoteLog: StreamChunk[] = [];
let remoteLogFails = false;
let commandOverride: string | null = null;

afterEach(async () => {
  storedKey = null;
  refuseLaunch = null;
  remoteFolder = null;
  remoteRefusal = null;
  remoteLog = [];
  remoteLogFails = false;
  commandOverride = null;
  ipc.dispose();
  host.stopAll();
  // Let the log appends a disposal triggers land before the folder goes.
  // On the loaded release runner some land later still (ENOTEMPTY, v0.5.3's
  // check), so the removal retries too.
  await new Promise((r) => setTimeout(r, 20));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

const sideOf = (sessionId: string) =>
  broadcasts
    .filter((b) => b.sessionId === sessionId)
    .flatMap((b) => b.chunks)
    .reduce(reduceChatState, initialChatState());

describe('parseImages', () => {
  it('accepts pasted images and refuses anything else', async () => {
    const { parseImages } = await import('./chat-ipc');
    expect(parseImages([{ mimeType: 'image/png', data: 'AAAA' }])).toEqual([
      { mimeType: 'image/png', data: 'AAAA' },
    ]);
    expect(parseImages([])).toEqual([]);
    expect(parseImages('x')).toBeNull();
    expect(parseImages([{ mimeType: 'text/html', data: 'AAAA' }])).toBeNull();
    expect(parseImages([{ mimeType: 'image/png', data: 'not base64!' }])).toBeNull();
    expect(
      parseImages(Array.from({ length: 9 }, () => ({ mimeType: 'image/png', data: 'A' }))),
    ).toBeNull();
  });
});

describe('chat IPC', () => {
  it('stores an OpenAI key from a trusted window only, and never hands it back', async () => {
    const key = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123';
    expect(await invoke('chat:setApiKey', untrusted, 'openai', key)).toEqual({
      error: 'invalid request',
    });
    expect(await invoke('chat:setApiKey', trusted, 'anthropic', key)).toEqual({
      error: 'invalid request',
    });
    expect(await invoke('chat:setApiKey', trusted, 'openai', 'not a key')).toMatchObject({
      error: expect.stringContaining('OpenAI API key'),
    });
    expect(await invoke('chat:apiKeyStatus', trusted)).toEqual({ openai: false });
    expect(await invoke('chat:setApiKey', trusted, 'openai', key)).toEqual({ ok: true });
    expect(await invoke('chat:apiKeyStatus', trusted)).toEqual({ openai: true });
    expect(storedKey).toBe(key);
  });

  it('a launch main refuses (a missing key) shows the history and says why on send', async () => {
    refuseLaunch = 'needs a key';
    expect(await invoke('chat:open', trusted, CHAT)).toMatchObject({
      chunks: [],
      error: 'needs a key',
    });
    expect(await invoke('chat:prompt', trusted, CHAT, 'hi')).toEqual({ error: 'needs a key' });
  });

  it('ignores an untrusted sender and a malformed session id', async () => {
    expect(await invoke('chat:open', untrusted, CHAT)).toBeNull();
    expect(await invoke('chat:open', trusted, '../../etc/passwd')).toBeNull();
    expect(await invoke('chat:prompt', untrusted, CHAT, 'hi')).toEqual({
      error: 'invalid request',
    });
    expect(await invoke('chat:permission', trusted, CHAT, 42, 'allow')).toBe(false);
    expect(launched).toEqual([]);
  });

  it('only a chat session gets an agent, launched with the command and folder from its row', async () => {
    expect(await invoke('chat:open', trusted, TERMINAL)).toBeNull();
    expect(await invoke('chat:prompt', trusted, TERMINAL, 'hi')).toEqual({
      error: 'not a chat session',
    });
    expect(await invoke('chat:open', trusted, CHAT)).toEqual({ chunks: expect.any(Array) });
    await vi.waitFor(() => expect(sideOf(CHAT).state).toBe('ready'));
    // Launched as the row says, with main's env (strings only).
    expect(launched).toEqual([
      {
        command: 'npx -y some-agent --acp',
        cwd: '/repo/wt',
        env: { PATH: '/opt/homebrew/bin:/usr/bin', HOME: '/Users/emmaw' },
      },
    ]);
  });

  it('two windows opening at once share one agent', async () => {
    await Promise.all([invoke('chat:open', trusted, CHAT), invoke('chat:open', trusted, CHAT)]);
    await vi.waitFor(() => expect(sideOf(CHAT).state).toBe('ready'));
    expect(launched).toHaveLength(1);
  });

  it('a prompt streams to every window, writes the status, and reopening returns the log', async () => {
    expect(await invoke('chat:prompt', trusted, CHAT, 'hello')).toEqual({ ok: true });
    await vi.waitFor(() =>
      expect(broadcasts.flatMap((b) => b.chunks).some((c) => c.type === 'RUN_FINISHED')).toBe(true),
    );
    expect(statuses).toEqual([
      [CHAT, 'active'],
      [CHAT, 'idle'],
    ]);
    const reopened = await invoke<{ chunks: StreamChunk[] }>('chat:open', trusted, CHAT);
    expect(reopened.chunks).toEqual(broadcasts.flatMap((b) => b.chunks));
  });

  it('answers a permission request with the chosen option', async () => {
    await invoke('chat:prompt', trusted, CHAT, 'edit');
    await vi.waitFor(() => expect(sideOf(CHAT).permissions).toHaveLength(1));
    const { requestId } = sideOf(CHAT).permissions[0];
    expect(await invoke('chat:permission', trusted, CHAT, requestId, 'allow')).toBe(true);
    await vi.waitFor(() => expect(sideOf(CHAT).tools.t1?.status).toBe('completed'));
    expect(statuses.map(([, s]) => s)).toEqual(['active', 'needs-input', 'active', 'idle']);
  });

  it('rejects an empty prompt and reports a prompt during a running turn', async () => {
    expect(await invoke('chat:prompt', trusted, CHAT, '   ')).toEqual({ error: 'empty prompt' });
    await invoke('chat:prompt', trusted, CHAT, 'hang');
    const second = await invoke<{ error?: string }>('chat:prompt', trusted, CHAT, 'hello');
    expect(second.error).toMatch(/still working/);
    expect(await invoke('chat:cancel', trusted, CHAT)).toBe(true);
  });

  it('switches mode, validating the argument', async () => {
    expect(await invoke('chat:setMode', trusted, CHAT, 'plan')).toEqual({
      error: 'The agent is not running.',
    });
    await invoke('chat:open', trusted, CHAT);
    await vi.waitFor(() => expect(sideOf(CHAT).state).toBe('ready'));
    expect(await invoke('chat:setMode', trusted, CHAT, '')).toEqual({ error: 'invalid mode' });
    expect(await invoke('chat:setMode', trusted, CHAT, 'plan')).toEqual({ ok: true });
    expect(agents[0].modes).toEqual(['plan']);
  });

  it('sets a config option, validating the arguments', async () => {
    await invoke('chat:open', trusted, CHAT);
    await vi.waitFor(() => expect(sideOf(CHAT).state).toBe('ready'));
    expect(await invoke('chat:setConfig', trusted, CHAT, '', 'large')).toEqual({
      error: 'invalid option',
    });
    expect(await invoke('chat:setConfig', trusted, CHAT, 'model', 42)).toEqual({
      error: 'invalid value',
    });
    expect(await invoke('chat:setConfig', untrusted, CHAT, 'model', 'large')).toEqual({
      error: 'invalid request',
    });
    expect(await invoke('chat:setConfig', trusted, CHAT, 'model', 'large')).toEqual({ ok: true });
    expect(agents[0].config).toEqual(['model=large']);
  });

  it('stop kills the agent, tells every window, and keeps the log', async () => {
    await invoke('chat:prompt', trusted, CHAT, 'hello');
    await vi.waitFor(() =>
      expect(broadcasts.flatMap((b) => b.chunks).some((c) => c.type === 'RUN_FINISHED')).toBe(true),
    );
    expect(await invoke('chat:stop', trusted, CHAT)).toBe(true);
    expect(agents[0].killed()).toBe(true);
    // The windows learn the agent is gone (the edited command starts on the next prompt).
    expect(sideOf(CHAT).state).toBe('stopped');
    const kept = await invoke<{ chunks: StreamChunk[] }>('chat:open', trusted, CHAT);
    expect(kept.chunks.length).toBeGreaterThan(0);
  });

  it('stopping mid-turn closes the turn and resets the status', async () => {
    await invoke('chat:prompt', trusted, CHAT, 'hang');
    await vi.waitFor(() => expect(sideOf(CHAT).state).toBe('running'));
    await invoke('chat:stop', trusted, CHAT);
    expect(sideOf(CHAT).state).toBe('stopped');
    expect(statuses.at(-1)).toEqual([CHAT, 'idle']);
  });

  it('forget (the row was deleted) stops the agent silently and removes the log', async () => {
    await invoke('chat:prompt', trusted, CHAT, 'hello');
    await vi.waitFor(() =>
      expect(broadcasts.flatMap((b) => b.chunks).some((c) => c.type === 'RUN_FINISHED')).toBe(true),
    );
    const before = broadcasts.length;
    deletedRows.add(CHAT);
    await ipc.forget(CHAT);
    expect(agents[0].killed()).toBe(true);
    expect(existsSync(join(root, CHAT))).toBe(false);
    // Nothing more is written or sent for a deleted session.
    await new Promise((r) => setTimeout(r, 30));
    expect(existsSync(join(root, CHAT))).toBe(false);
    expect(broadcasts.length).toBe(before);
    // ...and it never comes back.
    expect(await invoke('chat:open', trusted, CHAT)).toBeNull();
  });

  it('a delete that lands while the chat is being created wins', async () => {
    const opening = invoke('chat:open', trusted, CHAT);
    deletedRows.add(CHAT);
    await ipc.forget(CHAT);
    // The open read the row before the delete: it answers with what is left
    // (nothing) - but no agent starts and no folder comes back.
    expect(await opening).toEqual({ chunks: [] });
    expect(launched).toEqual([]);
    expect(existsSync(join(root, CHAT))).toBe(false);
  });

  it('serves the agent catalog and installs, validating the agent id', async () => {
    expect(await invoke('chat:catalog', trusted)).toMatchObject({ source: 'cache' });
    expect(await invoke('chat:catalog', trusted, true)).toMatchObject({ source: 'network' });
    expect(await invoke('chat:catalog', untrusted)).toBeNull();
    expect(await invoke('chat:install', trusted, 'kimi')).toEqual({ command: '/bin/kimi acp' });
    expect(await invoke('chat:install', trusted, '../x')).toEqual({ error: 'invalid agent' });
    expect(await invoke('chat:install', untrusted, 'kimi')).toEqual({ error: 'unavailable' });
  });

  it('counts busy chats for the quit confirm, from the status events', async () => {
    expect(ipc.busy()).toEqual({ working: 0, waiting: 0 });
    await invoke('chat:prompt', trusted, CHAT, 'edit');
    await vi.waitFor(() => expect(ipc.busy()).toEqual({ working: 0, waiting: 1 }));
    await invoke('chat:permission', trusted, CHAT, sideOf(CHAT).permissions[0].requestId, 'allow');
    await vi.waitFor(() => expect(ipc.busy()).toEqual({ working: 0, waiting: 0 }));
  });

  it('refuses images past the per-prompt cap', async () => {
    const big = 'A'.repeat(4_000_000);
    expect(
      await invoke('chat:prompt', trusted, CHAT, 'two screenshots', [
        { mimeType: 'image/png', data: big },
        { mimeType: 'image/png', data: big },
      ]),
    ).toEqual({ error: 'invalid images' });
  });

  it("writes the row from the agent AND the session's terminal tabs, busier first", async () => {
    expect(await invoke('chat:terminalStatus', trusted, CHAT, 'active')).toBe(true);
    expect(statuses.at(-1)).toEqual([CHAT, 'active']);
    await invoke('chat:prompt', trusted, CHAT, 'edit');
    await vi.waitFor(() => expect(statuses.at(-1)).toEqual([CHAT, 'needs-input']));
    await invoke('chat:permission', trusted, CHAT, sideOf(CHAT).permissions[0].requestId, 'allow');
    // The agent finished, but a terminal tab still works: the row stays active.
    await vi.waitFor(() => expect(sideOf(CHAT).state).toBe('ready'));
    expect(statuses.at(-1)).toEqual([CHAT, 'active']);
    await invoke('chat:terminalStatus', trusted, CHAT, 'idle');
    expect(statuses.at(-1)).toEqual([CHAT, 'idle']);
    // Unchanged combinations write nothing; bad input is refused.
    const writes = statuses.length;
    await invoke('chat:terminalStatus', trusted, CHAT, 'idle');
    expect(statuses.length).toBe(writes);
    expect(await invoke('chat:terminalStatus', trusted, CHAT, 'finished')).toBe(false);
    expect(await invoke('chat:terminalStatus', untrusted, CHAT, 'active')).toBe(false);
  });

  it('writes nothing for a terminal verdict until the launch reconcile seeded the agents', async () => {
    ipc.dispose();
    statuses = [];
    ipc = registerChatIpc(
      {
        backend: inProcessChatBackend(host),
        readLog: (id) => host.read(id),
        loadSession: async () => null,
        writeStatus: async (id, status) => {
          statuses.push([id, status]);
        },
        env: async () => ({}),
        broadcast: () => {},
      },
      testIpc,
    );
    // A window shows the session (no "+" tabs) before the reconcile finished.
    await invoke('chat:terminalStatus', trusted, CHAT, 'idle');
    expect(statuses).toEqual([]);
    // The daemon kept the agent, blocked on the user: that is what the row says.
    ipc.seed([{ sessionId: CHAT, status: 'needs-input' }]);
    expect(statuses).toEqual([[CHAT, 'needs-input']]);
    expect(ipc.busy()).toEqual({ working: 0, waiting: 1 });
  });

  it('refuses a prompt too long for one daemon frame', async () => {
    expect(await invoke('chat:prompt', trusted, CHAT, 'x'.repeat(1_000_001))).toEqual({
      error: 'The message is too long (1 MB at most).',
    });
  });

  it('hands the away report to the main window once', async () => {
    const report = [{ sessionId: CHAT, prev: 'active', next: 'finished', alert: true }];
    const asked = invoke('chat:awayReport', trusted);
    ipc.reportAway(report);
    expect(await asked).toEqual(report);
    expect(await invoke('chat:awayReport', trusted)).toEqual([]);
  });

  it('stopAll (app quit) kills every agent', async () => {
    await invoke('chat:open', trusted, CHAT);
    await vi.waitFor(() => expect(agents).toHaveLength(1));
    ipc.stopAll();
    expect(agents[0].killed()).toBe(true);
  });
});

describe('a chat session on a remote host', () => {
  it("launches in the host's daemon with the host's env - nothing of this machine in the launch", async () => {
    remoteFolder = '/repo';
    remoteLog = [{ type: 'RUN_STARTED', runId: 'r1', threadId: CHAT, timestamp: 1 } as StreamChunk];
    // A stored key and main's env must never ride along.
    storedKey = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123';
    const opened = await invoke<{ chunks: StreamChunk[] }>('chat:open', trusted, CHAT);
    expect(opened).toEqual({ chunks: remoteLog });
    expect(await invoke('chat:prompt', trusted, CHAT, 'hello')).toEqual({ ok: true });
    expect(backendLaunches.map((l) => [l.op, l.launch])).toEqual([
      ['open', { command: 'npx -y some-agent --acp', cwd: '/repo/wt', env: {}, envFrom: 'host' }],
      ['prompt', { command: 'npx -y some-agent --acp', cwd: '/repo/wt', env: {}, envFrom: 'host' }],
    ]);
    for (const { launch } of backendLaunches) {
      const text = JSON.stringify(launch);
      for (const key of Object.keys(process.env)) expect(launch.env).not.toHaveProperty(key);
      expect(text).not.toMatch(/TOKEN|SECRET|KEY|PASS/);
      expect(text).not.toContain(storedKey);
    }
    // The log came from the host (paged there), never from this machine's folder.
    expect(remoteReads).toEqual([['h1', CHAT]]);
    await new Promise((r) => setTimeout(r, 20));
    expect(launched).toEqual([]);
  });

  it('a host that is away (or predates chats) shows what it can and says why', async () => {
    remoteFolder = '/repo';
    remoteRefusal = 'build-box is unreachable - the agent keeps running there.';
    remoteLogFails = true;
    expect(await invoke('chat:open', trusted, CHAT)).toEqual({
      chunks: [],
      error: 'build-box is unreachable - the agent keeps running there.',
    });
    expect(await invoke('chat:prompt', trusted, CHAT, 'hello')).toEqual({
      error: 'build-box is unreachable - the agent keeps running there.',
    });
    expect(backendLaunches).toEqual([]);
    expect(launched).toEqual([]);
  });

  it('never offers the Codex key chat on a host', async () => {
    remoteFolder = '/repo';
    commandOverride = 'npx -y @agentclientprotocol/codex-acp@2.1.1';
    storedKey = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123';
    const res = await invoke<{ error: string }>('chat:prompt', trusted, CHAT, 'hello');
    expect(res.error).toMatch(/OpenAI API key, which stays on this computer.*build-box/);
    expect(backendLaunches).toEqual([]);
  });

  it('a session on this machine launches as before', async () => {
    remoteFolder = '/elsewhere';
    await invoke('chat:open', trusted, CHAT);
    await vi.waitFor(() => expect(launched).toHaveLength(1));
    expect(launched[0].cwd).toBe('/repo/wt');
    expect(backendLaunches[0].launch.envFrom).toBeUndefined();
    expect(remoteReads).toEqual([]);
  });

  it('a host chat waiting on the user is not one a stopping quit would end', async () => {
    remoteFolder = '/repo';
    // A status event for the host session: the row follows, the quit does not count it.
    ipc.seed([{ sessionId: CHAT, status: 'needs-input' }]);
    expect(ipc.busy()).toEqual({ working: 0, waiting: 0 });
    remoteFolder = null;
    expect(ipc.busy()).toEqual({ working: 0, waiting: 1 });
  });

  it("serves a host's catalog and installs there, refusing a malformed host", async () => {
    expect(await invoke('chat:catalog', trusted, true, 'h1')).toMatchObject({ source: 'cache' });
    expect(hostCatalogAsks).toEqual([['h1', true]]);
    expect(await invoke('chat:catalog', trusted, false, '-oProxyCommand=x')).toBeNull();
    expect(await invoke('chat:catalog', trusted, false, 42)).toBeNull();
    expect(await invoke('chat:catalog', untrusted, false, 'h1')).toBeNull();
    expect(await invoke('chat:install', trusted, 'kimi', 'h1')).toEqual({
      command: '/home/emmaw/.double0/agents/bin/kimi',
    });
    expect(await invoke('chat:install', trusted, 'kimi', '../h1')).toEqual({
      error: 'invalid host',
    });
    expect(await invoke('chat:install', trusted, '-x', 'h1')).toEqual({ error: 'invalid agent' });
    expect(await invoke('chat:install', untrusted, 'kimi', 'h1')).toEqual({ error: 'unavailable' });
    // No host: this machine's catalog, as before.
    expect(await invoke('chat:catalog', trusted, false, null)).toMatchObject({ source: 'cache' });
    expect(hostCatalogAsks).toHaveLength(1);
  });

  it("a host's away alerts after the report was spent go to the main window on their own", async () => {
    const change = { sessionId: CHAT, prev: 'active', next: 'finished', alert: true };
    ipc.reportAway([]);
    ipc.reportAway([change]);
    // Before the report is spent, a host's alerts join it.
    expect(await invoke('chat:awayReport', trusted)).toEqual([change]);
    expect(pushedAway).toEqual([]);
    ipc.reportAway([{ ...change, next: 'needs-input' }]);
    expect(pushedAway).toEqual([[{ ...change, next: 'needs-input' }]]);
    ipc.reportAway([]);
    expect(pushedAway).toHaveLength(1);
  });
});

describe('combineStatus', () => {
  it('lets the busier of the agent and the terminals win', async () => {
    const { combineStatus } = await import('./chat-ipc');
    expect(combineStatus(undefined, undefined)).toBe('idle');
    expect(combineStatus('active', 'needs-input')).toBe('needs-input');
    expect(combineStatus('idle', 'active')).toBe('active');
    expect(combineStatus('needs-input', undefined)).toBe('needs-input');
  });
});
