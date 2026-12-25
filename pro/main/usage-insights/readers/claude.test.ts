import { describe, expect, it } from 'vitest';
import { claudeLineWanted, readClaudeLine } from './claude';
import type { RespRec } from '../schema';

const CWD = '/work/acme/production-pipeline';
const base = { timestamp: '2026-11-20T10:00:00.000Z', sessionId: 'sess-1', cwd: CWD };

const assistant = (over: Record<string, unknown> = {}, message: Record<string, unknown> = {}) =>
  JSON.stringify({
    ...base,
    type: 'assistant',
    requestId: 'req_1',
    gitBranch: 'feature/login',
    effort: 'high',
    thinkingDurationMs: 1200,
    ...over,
    message: {
      id: 'msg_1',
      model: 'claude-opus-5-5',
      content: [{ type: 'text', text: 'Done' }],
      usage: {
        input_tokens: 2,
        cache_read_input_tokens: 30_000,
        cache_creation_input_tokens: 1_000,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000 },
        output_tokens: 300,
        output_tokens_details: { thinking_tokens: 120 },
        server_tool_use: { web_search_requests: 1 },
        speed: 'standard',
      },
      ...message,
    },
  });

describe('readClaudeLine', () => {
  it('reads a response in the shared schema, thinking inside output', () => {
    const [r] = readClaudeLine(assistant(), { subagent: false }) as RespRec[];
    expect(r).toMatchObject({
      k: 'resp',
      agent: 'claude',
      id: 'req_1',
      model: 'claude-opus-5-5',
      cwd: CWD,
      session: 'sess-1',
      branch: 'feature/login',
      effort: 'high',
      thinkingMs: 1200,
      usage: {
        input: 2,
        cacheRead: 30_000,
        cacheWrite5m: 0,
        cacheWrite1h: 1_000,
        output: 300,
        reasoning: 120,
        webSearches: 1,
      },
    });
    expect(r.fast).toBeUndefined();
  });

  it('counts an older entry with only the cache write total as 5-minute writes', () => {
    const line = assistant(
      {},
      {
        usage: { input_tokens: 1, cache_creation_input_tokens: 500, output_tokens: 3 },
      },
    );
    const [r] = readClaudeLine(line, { subagent: false }) as RespRec[];
    expect(r.usage.cacheWrite5m).toBe(500);
    expect(r.usage.cacheWrite1h).toBe(0);
  });

  it('marks fast mode and US-only inference, which change the price', () => {
    const line = assistant(
      {},
      {
        usage: { input_tokens: 1, output_tokens: 1, speed: 'fast', inference_geo: 'us' },
      },
    );
    const [r] = readClaudeLine(line, { subagent: false }) as RespRec[];
    expect(r.fast).toBe(true);
    expect(r.geoUs).toBe(true);
  });

  it('counts tool calls and the files edit tools change', () => {
    const line = assistant(
      {},
      {
        content: [
          { type: 'tool_use', name: 'Edit', input: { file_path: `${CWD}/src/app.ts` } },
          { type: 'tool_use', name: 'Bash', input: { command: 'pnpm test' } },
          { type: 'tool_use', name: 'Bash', input: { command: 'git status' } },
        ],
      },
    );
    const [r] = readClaudeLine(line, { subagent: false }) as RespRec[];
    expect(r.tools).toEqual({ Edit: 1, Bash: 2 });
    expect(r.files).toEqual([`${CWD}/src/app.ts`]);
  });

  it('reads an API error entry as a failed turn, never as usage', () => {
    const line = assistant(
      { isApiErrorMessage: true, requestId: undefined },
      { model: '<synthetic>' },
    );
    expect(readClaudeLine(line, { subagent: false })).toEqual([
      expect.objectContaining({ k: 'fail' }),
    ]);
  });

  it('counts what the user typed as a prompt, not command echoes or tool results', () => {
    const user = (content: unknown, extra: Record<string, unknown> = {}) =>
      JSON.stringify({ ...base, type: 'user', ...extra, message: { role: 'user', content } });
    expect(readClaudeLine(user('Fix the login test'), { subagent: false })).toEqual([
      expect.objectContaining({ k: 'prompt' }),
    ]);
    expect(readClaudeLine(user([{ type: 'text', text: 'And this' }]), { subagent: false })).toEqual(
      [expect.objectContaining({ k: 'prompt' })],
    );
    expect(
      readClaudeLine(user('<command-name>/clear</command-name>'), { subagent: false }),
    ).toEqual([]);
    expect(readClaudeLine(user('Ignored', { isMeta: true }), { subagent: false })).toEqual([]);
    expect(
      readClaudeLine(user([{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }]), {
        subagent: false,
      }),
    ).toEqual([]);
  });

  it('counts an interrupt, also inside a tool result line', () => {
    const line = JSON.stringify({
      ...base,
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'x', content: 'cancelled' },
          { type: 'text', text: '[Request interrupted by user for tool use]' },
        ],
      },
    });
    expect(claudeLineWanted(line)).toBe(true);
    expect(readClaudeLine(line, { subagent: false })).toEqual([
      expect.objectContaining({ k: 'interrupt' }),
    ]);
  });

  it('never counts a subagent transcript user entry as the user prompting', () => {
    const line = JSON.stringify({ ...base, type: 'user', message: { content: 'Search the repo' } });
    expect(readClaudeLine(line, { subagent: true })).toEqual([]);
  });

  it('reads turn lengths and compactions from system entries', () => {
    const sys = (extra: Record<string, unknown>) =>
      JSON.stringify({ ...base, type: 'system', ...extra });
    expect(
      readClaudeLine(sys({ subtype: 'turn_duration', durationMs: 59_841 }), { subagent: false }),
    ).toEqual([expect.objectContaining({ k: 'turn', ms: 59_841 })]);
    expect(readClaudeLine(sys({ subtype: 'compact_boundary' }), { subagent: false })).toEqual([
      expect.objectContaining({ k: 'compact' }),
    ]);
    expect(readClaudeLine(sys({ subtype: 'stop_hook_summary' }), { subagent: false })).toEqual([]);
  });

  it('skips lines it does not read before parsing them, and broken lines', () => {
    expect(claudeLineWanted(JSON.stringify({ type: 'api-request', blob: 'x'.repeat(100) }))).toBe(
      false,
    );
    expect(readClaudeLine('{"type":"assistant", broken', { subagent: false })).toEqual([]);
    expect(readClaudeLine(assistant({ cwd: undefined }), { subagent: false })).toEqual([]);
  });
});
