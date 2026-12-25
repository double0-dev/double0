import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StreamProcessor, type StreamChunk } from '@tanstack/ai';
import { AcpChat, type ChatStatus } from './acp-chat';
import { ChatLog } from './chat-log';
import { initialChatState, reduceChatState } from './chat-state';
import { startTestAgent, type TestAgentHandle, type TestAgentOptions } from './test-agent';

const SID = '6b1f0c2e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';

let root: string;
/** Every log a test made, so teardown can wait for their queued appends. */
let logs: ChatLog[];
const newLog = (): ChatLog => {
  const log = new ChatLog(root, SID);
  logs.push(log);
  return log;
};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'acp-chat-'));
  logs = [];
});
afterEach(async () => {
  // A chat left undisposed may still be appending to its log: a removal
  // racing that append met a file written behind it (ENOTEMPTY) under a loaded
  // full run - v0.7.2's release check, past five retries. Wait the appends out.
  await Promise.all(logs.map((log) => log.append([])));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

type Harness = {
  chat: AcpChat;
  agents: TestAgentHandle[];
  emitted: StreamChunk[];
  statuses: ChatStatus[];
  log: ChatLog;
  messages: () => Array<{ role: string; text: string }>;
  side: () => ReturnType<typeof initialChatState>;
};

function harness(agentOpts: TestAgentOptions = {}): Harness {
  const agents: TestAgentHandle[] = [];
  const emitted: StreamChunk[] = [];
  const statuses: ChatStatus[] = [];
  const log = newLog();
  const chat = new AcpChat({
    sessionId: SID,
    command: 'test-agent --acp',
    cwd: '/repo/worktree',
    log,
    env: async () => ({ PATH: '/usr/bin' }),
    emit: (chunks) => emitted.push(...chunks),
    onStatus: (s) => statuses.push(s),
    connect: () => {
      const agent = startTestAgent(agentOpts);
      agents.push(agent);
      return agent.transport;
    },
  });
  return {
    chat,
    agents,
    emitted,
    statuses,
    log,
    messages: () => {
      const p = new StreamProcessor();
      for (const c of emitted) p.processChunk(c);
      return p.getMessages().map((m) => ({
        role: m.role,
        text: m.parts.map((part) => (part.type === 'text' ? part.content : '')).join(''),
      }));
    },
    side: () => emitted.reduce(reduceChatState, initialChatState()),
  };
}

/** Wait until the emitted stream satisfies `pred` (the agent runs on microtasks / streams). */
async function until(h: Harness, pred: (h: Harness) => boolean): Promise<void> {
  await vi.waitFor(() => {
    if (!pred(h)) throw new Error('not yet');
  });
}

const turnEnded = (h: Harness) =>
  h.emitted.filter((c) => c.type === 'RUN_FINISHED' || c.type === 'RUN_ERROR').length;

describe('AcpChat', () => {
  it('starts the agent in the session folder and reports who it is', async () => {
    const h = harness();
    await h.chat.start();
    expect(h.agents[0].sessions).toEqual([
      { kind: 'new', sessionId: 'acp-1', cwd: '/repo/worktree' },
    ]);
    expect(h.side()).toMatchObject({
      state: 'ready',
      agent: { name: 'test-agent', title: 'Test Agent', version: '1.0.0' },
      modes: { currentModeId: 'default' },
    });
    expect(await h.log.readMeta()).toEqual({ acpSessionId: 'acp-1' });
  });

  it('runs a turn: user + streamed answer, status active then idle, all logged', async () => {
    const h = harness();
    await h.chat.prompt('hello');
    expect(h.statuses).toEqual(['active']);
    await until(h, (x) => turnEnded(x) === 1);
    expect(h.messages()).toEqual([
      { role: 'user', text: 'hello' },
      { role: 'assistant', text: 'Hi there.' },
    ]);
    expect(h.statuses).toEqual(['active', 'idle']);
    // The log holds exactly what the windows were sent.
    await vi.waitFor(async () => expect(await h.log.read()).toEqual(h.emitted));
  });

  it('a permission request blocks the agent until answered, then the same turn continues', async () => {
    const h = harness();
    await h.chat.prompt('edit');
    await until(h, (x) => x.side().permissions.length === 1);
    const [request] = h.side().permissions;
    expect(request).toMatchObject({ title: 'Edit a.ts', toolCallId: 't1' });
    expect(request.options.map((o) => o.optionId)).toEqual(['allow', 'reject']);
    expect(h.statuses.at(-1)).toBe('needs-input');
    // The tool card already has the real input and the diff.
    expect(h.side().tools.t1).toMatchObject({
      rawInput: { file_path: 'a.ts' },
      content: [{ type: 'diff', path: 'a.ts', oldText: 'a', newText: 'b' }],
    });
    // Nothing more happens while it waits.
    await new Promise((r) => setTimeout(r, 30));
    expect(turnEnded(h)).toBe(0);

    expect(h.chat.respondPermission(request.requestId, 'allow')).toBe(true);
    await until(h, (x) => turnEnded(x) === 1);
    expect(h.messages().at(-1)).toEqual({ role: 'assistant', text: 'Edited.' });
    expect(h.side().tools.t1.status).toBe('completed');
    expect(h.statuses).toEqual(['active', 'needs-input', 'active', 'idle']);
    // A second answer to the same request is refused.
    expect(h.chat.respondPermission(request.requestId, 'allow')).toBe(false);
  });

  it('rejecting a permission reaches the agent as the reject option', async () => {
    const h = harness();
    await h.chat.prompt('edit');
    await until(h, (x) => x.side().permissions.length === 1);
    h.chat.respondPermission(h.side().permissions[0].requestId, 'reject');
    await until(h, (x) => turnEnded(x) === 1);
    expect(h.messages().at(-1)?.text).toBe('Skipped.');
    expect(h.side().tools.t1.status).toBe('failed');
  });

  it('cancel stops a turn (and answers an open permission as cancelled)', async () => {
    const h = harness();
    await h.chat.prompt('hang');
    await until(h, (x) => x.messages().at(-1)?.text === 'Working');
    await h.chat.cancel();
    await until(h, (x) => turnEnded(x) === 1);
    const turn = h.emitted.find((c) => c.type === 'CUSTOM' && c.name === 'double0.turn');
    expect((turn as { value: unknown }).value).toMatchObject({ stopReason: 'cancelled' });
    expect(h.statuses.at(-1)).toBe('idle');
  });

  it('refuses a second prompt while a turn is in flight', async () => {
    const h = harness();
    await h.chat.prompt('hang');
    await expect(h.chat.prompt('hello')).rejects.toThrow(/still working/);
    // Let the turn run before cancelling it, and wait for it to end: the
    // cancelled turn still writes its last chunks to the log, and ending the
    // test before that raced afterEach's rmSync into ENOTEMPTY (CI, v0.5.1).
    await until(h, (x) => x.messages().at(-1)?.text === 'Working');
    await h.chat.cancel();
    await until(h, (x) => turnEnded(x) === 1);
  });

  it('an agent that dies mid-turn fails the turn; the next prompt starts a new process', async () => {
    const h = harness();
    await h.chat.prompt('crash');
    await until(h, (x) => turnEnded(x) === 1);
    const side = h.side();
    expect(side.state).toBe('stopped');
    expect(side.error).toMatch(/The agent exited/);
    expect(side.error).toMatch(/stderr tail/);
    expect(h.statuses.at(-1)).toBe('idle');

    await h.chat.prompt('hello');
    await until(h, (x) => turnEnded(x) === 2);
    expect(h.agents).toHaveLength(2);
    expect(h.messages().at(-1)).toEqual({ role: 'assistant', text: 'Hi there.' });
  });

  it('resumes the previous ACP session via session/load without logging the replay twice', async () => {
    await new ChatLog(root, SID).writeMeta({ acpSessionId: 'acp-old' });
    const h = harness({ loadSession: true });
    await h.chat.start();
    expect(h.agents[0].sessions).toEqual([
      { kind: 'load', sessionId: 'acp-old', cwd: '/repo/worktree' },
    ]);
    // The replayed history ("old prompt" / "old answer") is not re-emitted.
    expect(h.messages()).toEqual([]);
    expect(
      h.emitted.find((c) => c.type === 'CUSTOM' && c.name === 'double0.session'),
    ).toMatchObject({ value: { acpSessionId: 'acp-old', resumed: true } });
    await h.chat.prompt('hello');
    await until(h, (x) => turnEnded(x) === 1);
    expect(h.agents[0].prompts).toEqual(['hello']);
  });

  it('starts a fresh session when the agent cannot load the old one', async () => {
    await new ChatLog(root, SID).writeMeta({ acpSessionId: 'acp-old' });
    const h = harness({ loadSession: false });
    await h.chat.start();
    expect(h.agents[0].sessions[0].kind).toBe('new');
    expect(await h.log.readMeta()).toEqual({ acpSessionId: 'acp-1' });
  });

  it('a start failure surfaces as an error state with the agent stderr, and a later prompt retries', async () => {
    const h = harness({ newSessionError: 'Authentication required' });
    await h.chat.start();
    expect(h.side().state).toBe('error');
    expect(h.side().error).toMatch(/Authentication required/);
    expect(h.agents[0].killed()).toBe(true);
    await expect(h.chat.prompt('hello')).rejects.toThrow(/not running/);
    expect(h.agents).toHaveLength(2);
  });

  it('gives up on a command that never answers initialize, with a hint', async () => {
    const chat = new AcpChat({
      sessionId: SID,
      command: 'opencode',
      cwd: '/repo',
      log: newLog(),
      env: async () => ({}),
      emit: (chunks) => emitted.push(...chunks),
      onStatus: () => {},
      startTimeoutMs: 30,
      connect: () => {
        killed = false;
        return {
          stream: { readable: new ReadableStream(), writable: new WritableStream() } as never,
          exited: new Promise(() => {}),
          kill: () => {
            killed = true;
          },
          stderrTail: () => '',
        };
      },
    });
    const emitted: StreamChunk[] = [];
    let killed = false;
    await chat.start();
    const side = emitted.reduce(reduceChatState, initialChatState());
    expect(side.state).toBe('error');
    expect(side.error).toMatch(/ACP agent command/);
    expect(killed).toBe(true);
    expect(chat.alive).toBe(false);
  });

  it('switches mode through the agent', async () => {
    const h = harness();
    await h.chat.start();
    await h.chat.setMode('plan');
    expect(h.agents[0].modes).toEqual(['plan']);
    expect(h.side().modes?.currentModeId).toBe('plan');
  });

  it('changes a config option (the model) through the agent', async () => {
    const h = harness();
    await h.chat.start();
    expect(h.side().configOptions[0]).toMatchObject({ id: 'model', currentValue: 'small' });
    await h.chat.setConfigOption('model', 'large');
    expect(h.agents[0].config).toEqual(['model=large']);
    expect(h.side().configOptions[0]).toMatchObject({ id: 'model', currentValue: 'large' });
  });

  it('a dispose while the agent is still starting never leaves a process behind', async () => {
    let releaseEnv!: () => void;
    const slowEnv = new Promise<void>((r) => {
      releaseEnv = r;
    });
    const agents: TestAgentHandle[] = [];
    const chat = new AcpChat({
      sessionId: SID,
      command: 'x',
      cwd: '/repo',
      log: newLog(),
      env: async () => {
        await slowEnv;
        return {};
      },
      emit: () => {},
      onStatus: () => {},
      connect: () => {
        const a = startTestAgent();
        agents.push(a);
        return a.transport;
      },
    });
    const starting = chat.start();
    chat.dispose();
    releaseEnv();
    await starting;
    expect(agents).toEqual([]);
  });

  it('two prompts sent while the agent starts: one turn, the other refused', async () => {
    const h = harness();
    const results = await Promise.allSettled([h.chat.prompt('hello'), h.chat.prompt('hello')]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    await until(h, (x) => turnEnded(x) === 1);
    expect(h.agents[0].prompts).toEqual(['hello']);
  });

  it('keeps updates the agent sends while the session is being created', async () => {
    const h = harness({ earlyCommands: true });
    await h.chat.start();
    expect(h.side().commands).toEqual([{ name: 'review', description: 'Review the diff' }]);
  });

  it('closes a run opened by agent output that arrives after the turn ended', async () => {
    const h = harness();
    await h.chat.prompt('trailing');
    await until(h, (x) => x.messages().some((m) => m.text === 'late'));
    await new Promise((r) => setTimeout(r, 20));
    expect(h.side().state).toBe('ready');
    const started = h.emitted.filter((c) => c.type === 'RUN_STARTED').length;
    const ended = h.emitted.filter((c) => c.type === 'RUN_FINISHED').length;
    expect(ended).toBe(started);
  });

  it('sends pasted images as ACP image blocks before the text, and shows them with the prompt', async () => {
    const h = harness({ images: true });
    await h.chat.prompt('what is this?', [{ mimeType: 'image/png', data: 'AAAA' }]);
    await until(h, (x) => turnEnded(x) === 1);
    expect(h.agents[0].blocks).toEqual([['image', 'text']]);
    expect(Object.values(h.side().attachments)).toEqual([
      [{ mimeType: 'image/png', data: 'AAAA' }],
    ]);
  });

  it('refuses images for an agent that does not take them', async () => {
    const h = harness();
    await expect(h.chat.prompt('look', [{ mimeType: 'image/png', data: 'AAAA' }])).rejects.toThrow(
      /doesn't accept images/,
    );
    expect(h.agents[0].prompts).toEqual([]);
  });

  it('dispose kills the agent and emits no exit noise', async () => {
    const h = harness();
    await h.chat.start();
    h.chat.dispose();
    expect(h.agents[0].killed()).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(h.emitted.some((c) => c.type === 'CUSTOM' && c.name === 'double0.exit')).toBe(false);
  });
});
