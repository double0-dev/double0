import { describe, expect, it } from 'vitest';
import { BucketStore } from './buckets';
import { ZERO_USAGE, type RespRec } from './schema';

const t = new Date(2026, 10, 20, 14, 30).getTime();
const resp = (over: Partial<RespRec> = {}): RespRec => ({
  k: 'resp',
  agent: 'claude',
  t,
  cwd: '/work/acme',
  session: 'sess-1',
  subagent: false,
  id: 'req_1',
  model: 'claude-opus-5-5',
  usage: { ...ZERO_USAGE, input: 2, cacheRead: 1_000, output: 8 },
  ...over,
});

const only = (store: BucketStore) => {
  expect(store.buckets.size).toBe(1);
  return [...store.buckets.values()][0];
};

describe('BucketStore', () => {
  // Claude writes a response as one entry per content block; the earlier ones
  // carry a placeholder output (8) and only the last the real figure.
  it('counts one response once and keeps its largest figures', () => {
    const store = new BucketStore();
    store.add(resp(), 'a.jsonl');
    store.add(resp({ tools: { Bash: 1 } }), 'a.jsonl');
    store.add(
      resp({ usage: { ...ZERO_USAGE, input: 2, cacheRead: 1_000, output: 166 } }),
      'a.jsonl',
    );
    const use = only(store).models['claude-opus-5-5'];
    expect(use).toMatchObject({ responses: 1, input: 2, cacheRead: 1_000, output: 166 });
    expect(only(store).tools).toEqual({ Bash: 1 });
    expect(only(store).hours[14]).toBe(1);
  });

  it('never counts a copy of a response in another file (a subagent transcript) twice', () => {
    const store = new BucketStore();
    store.add(resp({ tools: { Read: 1 } }), 'a.jsonl');
    store.add(resp({ tools: { Read: 1 } }), 'b.jsonl');
    expect(only(store).models['claude-opus-5-5'].responses).toBe(1);
    expect(only(store).tools).toEqual({ Read: 1 });
  });

  // A response's entries can straddle two index passes: the state goes to
  // disk between them and the later entry must still correct the bucket.
  it('corrects a response across a save and load', () => {
    const first = new BucketStore();
    first.add(resp(), 'a.jsonl');
    const second = BucketStore.from(JSON.parse(JSON.stringify(first.toState())));
    second.add(
      resp({ usage: { ...ZERO_USAGE, input: 2, cacheRead: 1_000, output: 400 } }),
      'a.jsonl',
    );
    expect(only(second).models['claude-opus-5-5']).toMatchObject({ responses: 1, output: 400 });
  });

  it('adds every response with no id (Codex deltas)', () => {
    const store = new BucketStore();
    store.add(resp({ id: null, agent: 'codex' }), 'r.jsonl');
    store.add(resp({ id: null, agent: 'codex' }), 'r.jsonl');
    expect(only(store).models['claude-opus-5-5'].responses).toBe(2);
  });

  it('keeps one bucket per day, agent, folder, session and subagent flag', () => {
    const store = new BucketStore();
    store.add(resp({ id: 'a' }), 'x');
    store.add(resp({ id: 'b', subagent: true }), 'x');
    store.add(resp({ id: 'c', t: t + 86_400_000 }), 'x');
    store.add(resp({ id: 'd', cwd: '/work/other' }), 'x');
    expect(store.buckets.size).toBe(4);
  });

  it('counts events, turns into their length slot, and the last branch', () => {
    const store = new BucketStore();
    const base = {
      agent: 'claude' as const,
      t,
      cwd: '/work/acme',
      session: 'sess-1',
      subagent: false,
    };
    store.add({ ...base, k: 'prompt' }, 'x');
    store.add({ ...base, k: 'interrupt' }, 'x');
    store.add({ ...base, k: 'turn', ms: 45_000 }, 'x');
    store.add(resp({ branch: 'feature/login' }), 'x');
    const b = only(store);
    expect(b).toMatchObject({
      prompts: 1,
      interrupts: 1,
      turns: 1,
      turnMs: 45_000,
      branch: 'feature/login',
    });
    expect(b.turnHist[3]).toBe(1); // 30 s - 1 min
  });

  it('drops a whole agent session (OpenCode re-reads it)', () => {
    const store = new BucketStore();
    store.add(resp({ agent: 'opencode', session: 'ses_1', id: null }), 'db');
    store.add(resp({ agent: 'opencode', session: 'ses_2', id: null }), 'db');
    store.removeSessions('opencode', new Set(['ses_1']));
    expect([...store.buckets.values()].map((b) => b.session)).toEqual(['ses_2']);
  });
});
