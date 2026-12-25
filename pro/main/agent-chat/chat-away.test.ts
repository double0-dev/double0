import { describe, expect, it } from 'vitest';
import { awayChanges } from './chat-away';

describe('awayChanges', () => {
  const live = new Map([
    ['done', 'idle' as const],
    ['waiting', 'needs-input' as const],
    ['working', 'active' as const],
    ['archived', 'idle' as const],
  ]);

  it('reads what the agents did while the app was closed', () => {
    expect(
      awayChanges(
        [
          { id: 'done', status: 'active' },
          { id: 'waiting', status: 'active' },
          { id: 'working', status: 'active' },
          { id: 'gone', status: 'needs-input' },
          { id: 'archived', status: 'archived' },
          { id: 'calm', status: 'idle' },
        ],
        live,
      ),
    ).toEqual([
      // The turn ended unseen: the finished mark, and an alert.
      { sessionId: 'done', prev: 'active', next: 'finished', alert: true },
      { sessionId: 'waiting', prev: 'active', next: 'needs-input', alert: true },
      // Its agent died with the daemon: stale, nothing to announce.
      { sessionId: 'gone', prev: 'needs-input', next: 'idle', alert: false },
    ]);
  });

  it('does not alert again for a wait the row already showed', () => {
    expect(awayChanges([{ id: 'waiting', status: 'needs-input' }], live)).toEqual([]);
  });

  it('leaves an idle chat whose agent is idle alone', () => {
    expect(awayChanges([{ id: 'done', status: 'idle' }], live)).toEqual([]);
  });
});
