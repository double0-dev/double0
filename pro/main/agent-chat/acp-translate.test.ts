import { describe, expect, it } from 'vitest';
import { StreamProcessor, type StreamChunk } from '@tanstack/ai';
import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable';
import {
  AcpTranslator,
  MAX_DIFF_TEXT,
  MAX_TOOL_TEXT,
  toolOutputText,
  toolPatch,
} from './acp-translate';

function translator(): AcpTranslator {
  let n = 0;
  return new AcpTranslator({ threadId: 'thread', genId: () => `id${++n}`, now: () => 1 });
}

/** What the chat view would render: chunks through TanStack's processor. */
function render(chunks: StreamChunk[]) {
  const p = new StreamProcessor();
  for (const c of chunks) p.processChunk(c);
  p.finalizeStream();
  return p.getMessages().map((m) => ({
    role: m.role,
    parts: m.parts.map((part) => {
      if (part.type === 'text' || part.type === 'thinking') return `${part.type}:${part.content}`;
      if (part.type === 'tool-call') return `tool-call:${part.name}:${part.arguments}`;
      if (part.type === 'tool-result') return `tool-result:${String(part.content)}`;
      return part.type;
    }),
  }));
}

const text = (t: string): SessionUpdate => ({
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text: t },
});
const thought = (t: string): SessionUpdate => ({
  sessionUpdate: 'agent_thought_chunk',
  content: { type: 'text', text: t },
});

const customs = (chunks: StreamChunk[], name: string) =>
  chunks
    .filter((c) => c.type === 'CUSTOM' && c.name === name)
    .map((c) => (c as { value: unknown }).value);

describe('AcpTranslator', () => {
  it('puts a whole turn in one user + one assistant message, parts in arrival order', () => {
    const t = translator();
    const chunks = [
      ...t.beginTurn('fix the bug'),
      ...t.update(thought('Looking ')),
      ...t.update(thought('around.')),
      ...t.update(text('Reading the file.')),
      ...t.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc1',
        title: 'Read src/a.ts',
        kind: 'read',
        status: 'pending',
        rawInput: { path: 'src/a.ts' },
      }),
      ...t.update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'export {}' } }],
      }),
      ...t.update(text('Done.')),
      ...t.endTurn('end_turn'),
    ];
    expect(render(chunks)).toEqual([
      { role: 'user', parts: ['text:fix the bug'] },
      {
        role: 'assistant',
        parts: [
          'thinking:Looking around.',
          'text:Reading the file.',
          'tool-call:read:{"path":"src/a.ts"}',
          'tool-result:export {}',
          'text:Done.',
        ],
      },
    ]);
    expect(chunks[0].type).toBe('RUN_STARTED');
    expect(chunks.at(-1)).toMatchObject({ type: 'RUN_FINISHED', finishReason: 'stop' });
  });

  it('opens the tool call at once and keeps later detail (real input, diff, locations) in double0.tool', () => {
    // claude-agent-acp reports a tool with only a title, then sends its input
    // in an update with NO status - the case @tanstack/ai-acp dropped.
    const t = translator();
    t.beginTurn('edit');
    const first = t.update({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc1',
      title: 'Edit',
      kind: 'edit',
    });
    expect(first.map((c) => c.type)).toEqual([
      // The turn's assistant message opens first (see the next test for why).
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_END',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
      'CUSTOM',
    ]);
    const second = t.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      rawInput: { file_path: 'a.ts', old_string: 'a', new_string: 'b' },
      locations: [{ path: '/repo/a.ts', line: 3 }],
      content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'a', newText: 'b' }],
    });
    // No second AG-UI tool call, no premature result.
    expect(second.map((c) => c.type)).toEqual(['CUSTOM']);
    // Only what changed travels (a patch); the reducer merges it.
    expect(customs(second, 'double0.tool')[0]).toEqual({
      toolCallId: 'tc1',
      rawInput: { file_path: 'a.ts', old_string: 'a', new_string: 'b' },
      locations: [{ path: '/repo/a.ts', line: 3 }],
      content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'a', newText: 'b' }],
    });
    const done = t.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      status: 'completed',
    });
    expect(done.map((c) => c.type)).toEqual(['CUSTOM', 'TOOL_CALL_RESULT']);
  });

  it('a turn that opens with a tool call keeps it in its own message, not the previous turn', () => {
    // Found live with claude-agent-acp: turn 2 started with a Bash call and
    // TanStack's processor attached it to turn 1's assistant message.
    const t = translator();
    const tool = (id: string): SessionUpdate => ({
      sessionUpdate: 'tool_call',
      toolCallId: id,
      title: id,
      kind: 'execute',
      status: 'completed',
    });
    const chunks = [
      ...t.beginTurn('one'),
      ...t.update(tool('a')),
      ...t.update(text('first')),
      ...t.endTurn('end_turn'),
      ...t.beginTurn('two'),
      ...t.update(tool('b')),
      ...t.update(text('second')),
      ...t.endTurn('end_turn'),
    ];
    expect(render(chunks).map((m) => m.parts.filter((p) => !p.startsWith('tool-result')))).toEqual([
      ['text:one'],
      ['tool-call:execute:{"title":"a"}', 'text:first'],
      ['text:two'],
      ['tool-call:execute:{"title":"b"}', 'text:second'],
    ]);
  });

  it('marks a failed tool result as an error', () => {
    const t = translator();
    t.beginTurn('run');
    t.update({ sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'npm test', kind: 'execute' });
    const out = t.update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      status: 'failed',
      rawOutput: 'exit 1',
    });
    expect(out.find((c) => c.type === 'TOOL_CALL_RESULT')).toMatchObject({
      content: 'exit 1',
      state: 'output-error',
    });
  });

  it('closes tool calls still open when a turn is cancelled, as interrupted', () => {
    const t = translator();
    t.beginTurn('long');
    t.update({ sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'sleep 60', kind: 'execute' });
    const end = t.endTurn('cancelled');
    expect(customs(end, 'double0.tool')[0]).toMatchObject({
      toolCallId: 'tc1',
      status: 'interrupted',
    });
    expect(end.filter((c) => c.type === 'TOOL_CALL_RESULT')).toHaveLength(1);
    expect(customs(end, 'double0.turn')[0]).toEqual({ stopReason: 'cancelled', usage: null });
    expect(t.inTurn).toBe(false);
  });

  it('reports a failed turn as double0.error and closes the run so the next turn renders right', () => {
    const t = translator();
    const chunks = [
      ...t.beginTurn('hi'),
      ...t.update(text('Hel')),
      ...t.failTurn('agent crashed'),
      ...t.beginTurn('again'),
      ...t.failTurn('agent crashed'),
      ...t.beginTurn('third'),
      ...t.update(text('ok')),
      ...t.endTurn('end_turn'),
    ];
    expect(customs(chunks, 'double0.error')).toEqual([
      { message: 'agent crashed' },
      { message: 'agent crashed' },
    ]);
    expect(chunks.some((c) => c.type === 'RUN_ERROR')).toBe(false);
    // The partial answer survives, and every user prompt stays a user message
    // (after RUN_ERROR, TanStack's processor filed the next one as assistant).
    expect(render(chunks)).toEqual([
      { role: 'user', parts: ['text:hi'] },
      { role: 'assistant', parts: ['text:Hel'] },
      { role: 'user', parts: ['text:again'] },
      { role: 'user', parts: ['text:third'] },
      { role: 'assistant', parts: ['text:ok'] },
    ]);
  });

  it('maps every side update to its double0.* event', () => {
    const t = translator();
    const out = [
      ...t.update({
        sessionUpdate: 'plan',
        entries: [{ content: 'a', priority: 'high', status: 'pending' }],
      }),
      ...t.update({
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'review', description: 'Review the diff' }],
      }),
      ...t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' }),
      ...t.update({ sessionUpdate: 'usage_update', used: 10, size: 100 }),
      ...t.update({ sessionUpdate: 'session_info_update', title: 'Fix login' }),
    ];
    expect(out.map((c) => (c as { name: string }).name)).toEqual([
      'double0.plan',
      'double0.commands',
      'double0.mode',
      'double0.usage',
      'double0.info',
    ]);
  });

  it('turns a session/load history replay into separate turns', () => {
    const t = translator();
    const user = (s: string): SessionUpdate => ({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: s },
    });
    const chunks = [
      ...t.update(user('first')),
      ...t.update(text('one')),
      ...t.update(user('second')),
      ...t.update(text('two')),
      ...t.closeRun(),
    ];
    expect(render(chunks)).toEqual([
      { role: 'user', parts: ['text:first'] },
      { role: 'assistant', parts: ['text:one'] },
      { role: 'user', parts: ['text:second'] },
      { role: 'assistant', parts: ['text:two'] },
    ]);
    expect(t.inTurn).toBe(false);
  });

  it('keeps non-text agent content instead of dropping it', () => {
    const t = translator();
    t.beginTurn('draw');
    const out = t.update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'image', data: 'AAA', mimeType: 'image/png' },
    });
    expect(customs(out, 'double0.content')).toHaveLength(1);
  });

  it('ignores update kinds it does not know', () => {
    const t = translator();
    expect(
      t.update({ sessionUpdate: 'plan_removed', planId: 'p' } as unknown as SessionUpdate),
    ).toEqual([]);
  });
});

describe('size caps (the stream crosses the daemon socket)', () => {
  it('cuts huge tool output and drops huge diffs, flagged', () => {
    const t = translator();
    t.beginTurn('cat it');
    const out = t.update({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc1',
      title: 'cat big.log',
      kind: 'read',
      status: 'completed',
      rawOutput: 'x'.repeat(MAX_TOOL_TEXT + 10),
      content: [
        { type: 'diff', path: 'a.ts', oldText: '', newText: 'y'.repeat(MAX_DIFF_TEXT + 1) },
      ],
    });
    const detail = customs(out, 'double0.tool')[0] as {
      rawOutput: string;
      content: Array<{ newText: string; _meta: Record<string, unknown> }>;
    };
    expect(detail.rawOutput.length).toBeLessThan(MAX_TOOL_TEXT + 100);
    expect(detail.rawOutput).toMatch(/10 more characters/);
    expect(detail.content[0].newText).toBe('');
    expect(detail.content[0]._meta.double0Truncated).toBe(true);
  });
});

describe('toolPatch', () => {
  it('carries only what changed - re-sent output is not repeated', () => {
    const prev = {
      toolCallId: 't',
      title: 'npm test',
      content: [{ type: 'content' as const, content: { type: 'text' as const, text: 'ok' } }],
    };
    expect(toolPatch(prev, { ...prev, status: 'completed' })).toEqual({
      toolCallId: 't',
      status: 'completed',
    });
    expect(toolPatch(prev, { ...prev, content: [...prev.content] })).toEqual({ toolCallId: 't' });
    expect(toolPatch(undefined, prev)).toEqual(prev);
  });
});

describe('toolOutputText', () => {
  it('prefers rawOutput, stringifying objects', () => {
    expect(toolOutputText({ toolCallId: 'a', rawOutput: { ok: true } })).toBe('{"ok":true}');
    expect(
      toolOutputText({
        toolCallId: 'a',
        content: [{ type: 'content', content: { type: 'text', text: 'hi' } }],
      }),
    ).toBe('hi');
  });
});
