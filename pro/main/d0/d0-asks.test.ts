import { describe, expect, it } from 'vitest';
import { actInOne, askInTurn } from './d0-asks';

// A tier 4 question goes to the windows in turn, but one the user let run
// out is the end of it; the launch that follows goes to the window that
// answered and to no other (a second window launched
// the session again after the first timed out).

const isYes = (a: unknown): a is 'yes' | 'no' => a === 'yes' || a === 'no';

describe('askInTurn', () => {
  it('asks the next window when one does not show the session, and keeps the one that answered', async () => {
    const asked: string[] = [];
    const out = await askInTurn(
      ['a', 'b'],
      async (w) => {
        asked.push(w);
        return { timedOut: false, value: w === 'a' ? null : 'yes' };
      },
      isYes,
    );
    expect(out).toEqual({ value: 'yes', win: 'b' });
    expect(asked).toEqual(['a', 'b']);
  });

  it('stops at a window whose question ran out - no second window asks again', async () => {
    const asked: string[] = [];
    const out = await askInTurn(
      ['a', 'b'],
      async (w) => {
        asked.push(w);
        return { timedOut: true, value: null };
      },
      isYes,
    );
    expect(out).toBe('unanswered');
    expect(asked).toEqual(['a']);
  });

  it('answers null when no window shows the session', async () => {
    expect(await askInTurn(['a'], async () => ({ timedOut: false, value: null }), isYes)).toBe(
      null,
    );
  });
});

describe('actInOne', () => {
  const isOk = (a: unknown): a is { ok: true } => (a as { ok?: unknown })?.ok === true;

  it('acts in the one window given, and says unknown when it does not answer in time', async () => {
    const asked: string[] = [];
    const ask = async (w: string) => {
      asked.push(w);
      return { timedOut: true, value: null };
    };
    expect(await actInOne('a', ask, isOk, 'unknown')).toBe('unknown');
    expect(asked).toEqual(['a']);
    expect(await actInOne(undefined, ask, isOk, 'unknown')).toBe('unknown');
    expect(asked).toEqual(['a']);
    expect(
      await actInOne('a', async () => ({ timedOut: false, value: { ok: true } }), isOk, 'x'),
    ).toEqual({ ok: true });
  });
});
