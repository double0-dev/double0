import { describe, expect, it } from 'vitest';
import type { ChatBackgroundTask } from '../../main/agent-chat/chat-state';
import { backgroundSummary } from './background-summary';

const task = (kind: ChatBackgroundTask['kind'], id: string = kind): ChatBackgroundTask => ({
  id,
  kind,
  title: id,
});

describe('backgroundSummary', () => {
  it('counts each kind in a fixed order, singular and plural', () => {
    expect(
      backgroundSummary(
        [task('shell', 's1'), task('agent', 'a1'), task('shell', 's2'), task('monitor')],
        false,
      ),
    ).toBe('1 background agent · 2 shells · 1 monitor running');
    expect(backgroundSummary([task('task')], false)).toBe('1 background task running');
  });

  it("says it waits only when the turn is over and agents are all that is left - as the terminal's line does", () => {
    expect(backgroundSummary([task('agent', 'a1'), task('agent', 'a2')], true)).toBe(
      'Waiting for 2 background agents to finish',
    );
    // Mid-turn the agent is not waiting on them.
    expect(backgroundSummary([task('agent')], false)).toBe('1 background agent running');
    // A shell never holds the turn: no "waiting" for a dev server.
    expect(backgroundSummary([task('agent'), task('shell')], true)).toBe(
      '1 background agent · 1 shell running',
    );
  });

  it('is empty with nothing running', () => {
    expect(backgroundSummary([], true)).toBe('');
  });
});
