import { describe, expect, it } from 'vitest';
import { readOpenCodeSession } from './opencode';
import type { RespRec } from '../schema';

const session = { id: 'ses_1', parent_id: null, directory: '/work/acme' };
const msg = (id: string, data: Record<string, unknown>, created = 1_000) => ({
  id,
  session_id: 'ses_1',
  time_created: created,
  data: JSON.stringify(data),
});

describe('readOpenCodeSession', () => {
  it('reads assistant tokens, its own cost, prompts and the turn length', () => {
    const recs = readOpenCodeSession(
      session,
      [
        msg('u1', { role: 'user', time: { created: 1_000 } }),
        msg('a1', {
          role: 'assistant',
          parentID: 'u1',
          modelID: 'claude-haiku-4-5',
          path: { cwd: '/work/acme/app', root: '/work/acme' },
          time: { created: 2_000, completed: 9_000 },
          tokens: { input: 10, output: 50, reasoning: 5, cache: { read: 400, write: 30 } },
          cost: 0.25,
        }),
      ],
      [],
    );
    expect(recs.map((r) => r.k).sort()).toEqual(['prompt', 'resp', 'turn']);
    const resp = recs.find((r) => r.k === 'resp') as RespRec;
    expect(resp).toMatchObject({
      model: 'claude-haiku-4-5',
      cwd: '/work/acme/app',
      cost: 0.25,
      usage: { input: 10, cacheRead: 400, cacheWrite5m: 30, output: 55, reasoning: 5 },
    });
    expect(recs.find((r) => r.k === 'turn')).toMatchObject({ ms: 8_000 });
  });

  it('keeps a subscription answer (cost 0) unpriced by the agent', () => {
    const [r] = readOpenCodeSession(
      session,
      [
        msg('a', {
          role: 'assistant',
          modelID: 'claude-opus-4-6',
          tokens: { input: 1, output: 1 },
          cost: 0,
        }),
      ],
      [],
    ) as RespRec[];
    expect(r.cost).toBeUndefined();
  });

  it('marks a child session as a subagent and never counts its prompts', () => {
    const recs = readOpenCodeSession(
      { ...session, parent_id: 'ses_0' },
      [
        msg('u', { role: 'user' }),
        msg('a', { role: 'assistant', modelID: 'm', tokens: { output: 3 } }),
      ],
      [],
    );
    expect(recs.map((r) => r.k)).toEqual(['resp']);
    expect(recs[0].subagent).toBe(true);
  });

  it('counts tool parts and the files edit tools change', () => {
    const recs = readOpenCodeSession(
      session,
      [],
      [
        {
          session_id: 'ses_1',
          time_created: 5,
          data: JSON.stringify({
            type: 'tool',
            tool: 'edit',
            state: { input: { filePath: '/work/acme/a.ts' } },
          }),
        },
        {
          session_id: 'ses_1',
          time_created: 6,
          data: JSON.stringify({ type: 'tool', tool: 'bash', state: { input: {} } }),
        },
      ],
    );
    expect(recs).toEqual([
      expect.objectContaining({ k: 'tools', tools: { edit: 1 }, files: ['/work/acme/a.ts'] }),
      expect.objectContaining({ k: 'tools', tools: { bash: 1 }, files: [] }),
    ]);
  });
});
