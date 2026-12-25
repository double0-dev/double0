import { describe, expect, it } from 'vitest';
import { emptyChatState, readChatLine } from './chat';
import type { RespRec } from '../schema';

const usage = (amount: number, currency = 'USD', t = 1_000) =>
  JSON.stringify({
    type: 'CUSTOM',
    name: 'double0.usage',
    value: { used: 10, size: 100, cost: { amount, currency } },
    timestamp: t,
  });

describe('readChatLine', () => {
  // ACP reports the session's running total: only its change is new spend.
  it('counts the change of the running cost, a drop as a new agent process', () => {
    const state = emptyChatState();
    const [a] = readChatLine(usage(0.5), 'sess-1', state) as RespRec[];
    expect(a).toMatchObject({ agent: 'chat', session: 'sess-1', cost: 0.5, model: 'chat' });
    expect((readChatLine(usage(1.25), 'sess-1', state)[0] as RespRec).cost).toBeCloseTo(0.75);
    expect(readChatLine(usage(1.25), 'sess-1', state)).toEqual([]);
    expect((readChatLine(usage(0.2), 'sess-1', state)[0] as RespRec).cost).toBeCloseTo(0.2);
  });

  it('leaves out a cost in another unit, and counts each run as a prompt', () => {
    expect(readChatLine(usage(5, 'credits'), 'sess-1', emptyChatState())).toEqual([]);
    expect(
      readChatLine(
        JSON.stringify({ type: 'RUN_STARTED', timestamp: 5 }),
        'sess-1',
        emptyChatState(),
      ),
    ).toEqual([expect.objectContaining({ k: 'prompt', t: 5 })]);
    expect(
      readChatLine('{"type":"CUSTOM","name":"double0.usage" broken', 's', emptyChatState()),
    ).toEqual([]);
  });
});
