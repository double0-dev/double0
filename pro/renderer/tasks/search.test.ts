import { describe, expect, it } from 'vitest';
import type { Task } from '../db/collections';
import { countByColumn, taskMatches } from './search';

const task = (patch: Partial<Task>): Task =>
  ({ id: 't', title: '', description: '', columnId: 'c1', ...patch }) as Task;

describe('matching a task to the dock search', () => {
  it('matches the title, ignoring case', () => {
    expect(taskMatches(task({ title: 'Session tear-off polish' }), 'SESSION')).toBe(true);
  });

  it('matches the description', () => {
    const t = task({ title: 'Fix auth token refresh loop', description: 'Session drops to login' });
    expect(taskMatches(t, 'drops')).toBe(true);
  });

  it('matches a tag name the task carries even when the word is nowhere else', () => {
    const t = task({ title: 'Speed up cold start' });
    expect(taskMatches(t, 'infra', ['perf', 'infra'])).toBe(true);
    expect(taskMatches(t, 'infra')).toBe(false);
  });

  it('matches everything while the box is blank', () => {
    expect(taskMatches(task({ title: 'Anything' }), '  ')).toBe(true);
  });
});

describe('counting tasks per column', () => {
  it('counts each column and skips a task that lost its column', () => {
    const counts = countByColumn([
      task({ id: 'a', columnId: 'c1' }),
      task({ id: 'b', columnId: 'c1' }),
      task({ id: 'c', columnId: 'c2' }),
      task({ id: 'd', columnId: null }),
    ]);
    expect([...counts]).toEqual([
      ['c1', 2],
      ['c2', 1],
    ]);
  });
});
