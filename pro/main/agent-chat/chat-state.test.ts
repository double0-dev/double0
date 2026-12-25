import { describe, expect, it } from 'vitest';
import type { StreamChunk } from '@tanstack/ai';
import {
  chatEpochChunk,
  chatEpochOf,
  initialChatState,
  placeLiveChunks,
  reduceChatState,
  type ChatSideState,
} from './chat-state';

const custom = (name: string, value: Record<string, unknown>): StreamChunk =>
  ({ type: 'CUSTOM', name, value, timestamp: 1 }) as StreamChunk;
const run = (type: 'RUN_STARTED' | 'RUN_FINISHED', runId = 'r1'): StreamChunk =>
  ({ type, runId, threadId: 't', timestamp: 1 }) as StreamChunk;

function reduce(chunks: StreamChunk[], from: ChatSideState = initialChatState()): ChatSideState {
  return chunks.reduce(reduceChatState, from);
}

const permission = (requestId: string) =>
  custom('double0.permission', {
    requestId,
    toolCallId: 'tc1',
    title: 'rm -rf build',
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  });

describe('reduceChatState', () => {
  it('walks the live state through a start, a turn, a permission and its answer', () => {
    let s = reduce([custom('double0.starting', {})]);
    expect(s.state).toBe('starting');
    s = reduce(
      [
        custom('double0.agent', {
          name: 'claude-agent-acp',
          title: 'Claude Agent',
          version: '0.85.1',
        }),
        custom('double0.session', {
          acpSessionId: 'a1',
          modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
        }),
      ],
      s,
    );
    expect(s.state).toBe('ready');
    expect(s.agent).toEqual({
      name: 'claude-agent-acp',
      title: 'Claude Agent',
      version: '0.85.1',
      images: false,
    });
    expect(s.modes?.currentModeId).toBe('default');

    s = reduce([run('RUN_STARTED')], s);
    expect(s.state).toBe('running');
    s = reduce([permission('p1')], s);
    expect(s.state).toBe('needs-input');
    expect(s.permissions).toHaveLength(1);
    s = reduce([custom('double0.permission-resolved', { requestId: 'p1', optionId: 'allow' })], s);
    // Answered mid-turn: back to working, not idle.
    expect(s.state).toBe('running');
    expect(s.permissions).toEqual([]);
    s = reduce([run('RUN_FINISHED')], s);
    expect(s.state).toBe('ready');
  });

  it('a duplicate permission event (two windows replaying) is one request', () => {
    const s = reduce([run('RUN_STARTED'), permission('p1'), permission('p1')]);
    expect(s.permissions).toHaveLength(1);
  });

  it('a finished or failed run drops permissions the agent can no longer wait on', () => {
    expect(reduce([run('RUN_STARTED'), permission('p1'), run('RUN_FINISHED')]).permissions).toEqual(
      [],
    );
    const failed = reduce([
      run('RUN_STARTED'),
      permission('p1'),
      { type: 'RUN_ERROR', runId: 'r1', message: 'boom', timestamp: 1 } as StreamChunk,
    ]);
    expect(failed.permissions).toEqual([]);
    expect(failed.error).toBe('boom');
    expect(failed.state).toBe('ready');
  });

  it('a start failure is an error state; the next start clears it', () => {
    let s = reduce([
      custom('double0.starting', {}),
      custom('double0.error', { message: 'npx: not found' }),
    ]);
    expect(s).toMatchObject({ state: 'error', error: 'npx: not found' });
    s = reduce([custom('double0.exit', { code: 127 })], s);
    expect(s.state).toBe('error');
    s = reduce([custom('double0.starting', {})], s);
    expect(s).toMatchObject({ state: 'starting', error: null });
  });

  it('an exit while connected stops the chat', () => {
    const s = reduce([
      custom('double0.session', { acpSessionId: 'a' }),
      custom('double0.exit', { code: 0 }),
    ]);
    expect(s.state).toBe('stopped');
  });

  it("holds the terminal's own dialog until it is gone or Claude exits", () => {
    const dialog = custom('double0.screen-dialog', {
      title: '3 new MCP servers found in this project',
      lines: ['❯ [✔] notion', 7],
    });
    let s = reduce([custom('double0.session', {}), dialog]);
    // A malformed row is dropped, never rendered.
    expect(s.screenDialog).toEqual({
      title: '3 new MCP servers found in this project',
      lines: ['❯ [✔] notion'],
      // Nothing to press when the watcher named none.
      choices: [],
      keys: [],
    });
    expect(reduce([custom('double0.screen-dialog', {})], s).screenDialog).toBeNull();
    s = reduce([custom('double0.exit', {})], s);
    expect(s.screenDialog).toBeNull();
  });

  it('keeps the latest detail per tool call, plan, commands, mode and usage', () => {
    const s = reduce([
      custom('double0.session', {
        acpSessionId: 'a',
        modes: { currentModeId: 'default', availableModes: [] },
      }),
      custom('double0.tool', { toolCallId: 'tc1', title: 'Edit', status: 'pending' }),
      custom('double0.tool', { toolCallId: 'tc1', title: 'Edit a.ts', status: 'completed' }),
      custom('double0.plan', { entries: [{ content: 'step', status: 'pending' }] }),
      custom('double0.commands', { commands: [{ name: 'review', description: 'r' }] }),
      custom('double0.mode', { currentModeId: 'plan' }),
      custom('double0.usage', { used: 5, size: 10, cost: { amount: 0.1, currency: 'USD' } }),
      custom('double0.info', { title: 'Fix login' }),
    ]);
    expect(s.tools.tc1).toMatchObject({ title: 'Edit a.ts', status: 'completed' });
    expect(s.plan).toEqual([{ content: 'step', status: 'pending' }]);
    expect(s.commands).toEqual([{ name: 'review', description: 'r' }]);
    expect(s.modes?.currentModeId).toBe('plan');
    expect(s.usage).toEqual({ used: 5, size: 10, cost: { amount: 0.1, currency: 'USD' } });
    expect(s.title).toBe('Fix login');
  });

  it('returns the same object for chunks that change nothing (text deltas)', () => {
    const s = initialChatState();
    const delta = {
      type: 'TEXT_MESSAGE_CONTENT',
      messageId: 'm',
      delta: 'x',
      timestamp: 1,
    } as StreamChunk;
    expect(reduceChatState(s, delta)).toBe(s);
    expect(reduceChatState(s, custom('double0.unknown', {}))).toBe(s);
  });

  it("holds Claude's questions until answered, as needs-input", () => {
    const custom = (name: string, value: Record<string, unknown>) =>
      ({ type: 'CUSTOM', name, value, timestamp: 1 }) as StreamChunk;
    let s = reduceChatState(initialChatState(), {
      type: 'RUN_STARTED',
      runId: 'r',
      threadId: 't',
      timestamp: 1,
    } as StreamChunk);
    s = reduceChatState(
      s,
      custom('double0.question', {
        requestId: '5',
        toolCallId: 'x',
        questions: [{ question: 'Q?' }],
      }),
    );
    expect(s.state).toBe('needs-input');
    expect(s.questions.map((q) => q.requestId)).toEqual(['5']);
    s = reduceChatState(s, custom('double0.permission-resolved', { requestId: '5' }));
    expect(s.questions).toEqual([]);
    expect(s.state).toBe('running');
  });
});

describe("placeLiveChunks (a terminal chat's live batches)", () => {
  const c = (n: number) => custom('double0.notice', { n });
  const view = { epoch: 'e1', applied: 3 };

  it('applies only what the view does not hold yet', () => {
    // The open answered 3 chunks; this batch (2..4) was in flight meanwhile.
    expect(
      placeLiveChunks(view, { chunks: [c(2), c(3), c(4)], at: { epoch: 'e1', from: 2 } }),
    ).toEqual({
      apply: [c(3), c(4)],
    });
    // Delivered again: nothing.
    expect(
      placeLiveChunks(
        { epoch: 'e1', applied: 5 },
        { chunks: [c(3), c(4)], at: { epoch: 'e1', from: 3 } },
      ),
    ).toEqual({ apply: [] });
  });

  it("reloads past a gap or at a new conversation, ignores another one's middle", () => {
    expect(placeLiveChunks(view, { chunks: [c(5)], at: { epoch: 'e1', from: 5 } })).toBe('reload');
    expect(placeLiveChunks(view, { chunks: [c(0)], at: { epoch: 'e2', from: 0 } })).toBe('reload');
    expect(placeLiveChunks(view, { chunks: [c(4)], at: { epoch: 'e2', from: 4 } })).toBe('ignore');
  });

  it('reads the epoch a conversation opens with', () => {
    expect(chatEpochOf([chatEpochChunk('e9', 1), c(1)])).toBe('e9');
    expect(chatEpochOf([c(1)])).toBeNull();
    expect(chatEpochOf([])).toBeNull();
  });
});

describe('reduceChatState - background work', () => {
  it('takes the whole list each time, drops malformed entries, and clears it when the agent exits', () => {
    let s = reduce([
      custom('double0.background', {
        tasks: [
          { id: 'a', kind: 'agent', title: 'Review' },
          { id: 'b', kind: 'robot', title: 'Unknown kind' },
          { id: 'c', kind: 'shell' },
          { id: 'd', kind: 'shell', title: 'Serve' },
        ],
      }),
    ]);
    expect(s.background).toEqual([
      { id: 'a', kind: 'agent', title: 'Review' },
      { id: 'd', kind: 'shell', title: 'Serve' },
    ]);
    s = reduce(
      [custom('double0.background', { tasks: [{ id: 'd', kind: 'shell', title: 'Serve' }] })],
      s,
    );
    expect(s.background.map((t) => t.id)).toEqual(['d']);
    expect(reduce([custom('double0.exit', {})], s).background).toEqual([]);
  });
});
