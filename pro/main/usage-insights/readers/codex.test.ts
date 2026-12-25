import { describe, expect, it } from 'vitest';
import { emptyCodexState, patchFiles, readCodexLine } from './codex';
import type { RespRec } from '../schema';

const line = (type: string, payload: Record<string, unknown>, t = '2026-11-20T10:00:00.000Z') =>
  JSON.stringify({ timestamp: t, type, payload });
const tokens = (input: number, cached: number, output: number, reasoning: number) =>
  line('event_msg', {
    type: 'token_count',
    info: {
      total_token_usage: {
        input_tokens: input,
        cached_input_tokens: cached,
        output_tokens: output,
        reasoning_output_tokens: reasoning,
      },
      last_token_usage: { total_tokens: 1 },
    },
  });

function started() {
  const state = emptyCodexState();
  readCodexLine(line('session_meta', { id: 'thread-1', cwd: '/work/acme' }), state);
  readCodexLine(line('turn_context', { model: 'gpt-5.3-codex', cwd: '/work/acme' }), state);
  return state;
}

describe('readCodexLine', () => {
  it('counts the change of the cumulative total, cached input split out of input', () => {
    const state = started();
    const [a] = readCodexLine(tokens(10_000, 8_000, 500, 200), state) as RespRec[];
    expect(a.usage).toMatchObject({ input: 2_000, cacheRead: 8_000, output: 500, reasoning: 200 });
    expect(a).toMatchObject({ model: 'gpt-5.3-codex', session: 'thread-1', cwd: '/work/acme' });
    const [b] = readCodexLine(tokens(15_000, 12_000, 700, 250), state) as RespRec[];
    expect(b.usage).toMatchObject({ input: 1_000, cacheRead: 4_000, output: 200, reasoning: 50 });
  });

  // Codex repeats a token_count unchanged; summing `last_token_usage` per
  // event would count it twice.
  it('counts a repeated event once', () => {
    const state = started();
    expect(readCodexLine(tokens(100, 0, 10, 0), state)).toHaveLength(1);
    expect(readCodexLine(tokens(100, 0, 10, 0), state)).toEqual([]);
  });

  it('reads a total that went down as a reset and counts it whole', () => {
    const state = started();
    readCodexLine(tokens(5_000, 0, 100, 0), state);
    const [r] = readCodexLine(tokens(300, 0, 20, 0), state) as RespRec[];
    expect(r.usage).toMatchObject({ input: 300, output: 20 });
  });

  it('times a turn from the prompt to its end, and counts an aborted one', () => {
    const state = started();
    expect(
      readCodexLine(line('event_msg', { type: 'user_message', message: 'go' }), state),
    ).toEqual([expect.objectContaining({ k: 'prompt' })]);
    const end = readCodexLine(
      line('event_msg', { type: 'task_complete' }, '2026-11-20T10:01:30.000Z'),
      state,
    );
    expect(end).toEqual([expect.objectContaining({ k: 'turn', ms: 90_000 })]);
    readCodexLine(
      line('event_msg', { type: 'item_completed', item: { type: 'UserMessage' } }),
      state,
    );
    const aborted = readCodexLine(
      line('event_msg', { type: 'turn_aborted' }, '2026-11-20T10:00:05.000Z'),
      state,
    );
    expect(aborted.map((r) => r.k)).toEqual(['interrupt', 'turn']);
  });

  it('counts tool calls and the files apply_patch changes', () => {
    const state = started();
    const patch =
      '*** Begin Patch\n*** Update File: src/app.ts\n@@\n*** Add File: /work/acme/new.ts\n*** End Patch';
    expect(
      readCodexLine(
        line('response_item', { type: 'custom_tool_call', name: 'apply_patch', input: patch }),
        state,
      ),
    ).toEqual([
      expect.objectContaining({
        k: 'tools',
        tools: { apply_patch: 1 },
        files: ['/work/acme/src/app.ts', '/work/acme/new.ts'],
      }),
    ]);
    // A tool's output line is never read (it can be huge).
    expect(
      readCodexLine(line('response_item', { type: 'function_call_output', output: 'x' }), state),
    ).toEqual([]);
  });

  it('reads nothing before the thread names its session and folder', () => {
    expect(readCodexLine(tokens(1, 0, 1, 0), emptyCodexState())).toEqual([]);
  });

  it('resolves relative patch paths against the folder', () => {
    expect(patchFiles('*** Delete File: a.ts', '/w/')).toEqual(['/w/a.ts']);
  });
});
