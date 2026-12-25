import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TasksContext, type TasksContextValue } from './context';
import { TaskCardBody } from './task-card';
import type { Task } from '../db/collections';

// The card says who added it: an agent's `d0 tasks add` is
// marked until the user edits it or starts its session.

const ctx = {
  projectPath: null,
  tags: [],
  tagIdsByTask: new Map(),
  imagesByTask: new Map(),
  sessionsById: new Map(),
  openTaskSession: () => {},
} as unknown as TasksContextValue;

const task = (addedBy: string | null): Task => ({
  id: '11111111-1111-4111-8111-111111111111',
  boardId: '22222222-2222-4222-8222-222222222222',
  columnId: '33333333-3333-4333-8333-333333333333',
  number: 4,
  title: 'Flaky login test',
  description: '',
  path: null,
  worktree: false,
  branch: false,
  sessionId: null,
  sortOrder: 1,
  archivedAt: null,
  addedBy,
  ownerId: '00000000-0000-4000-8000-000000000000',
  createdAt: new Date(0),
  updatedAt: new Date(0),
});

const renderCard = (t: Task) =>
  render(
    <TasksContext.Provider value={ctx}>
      <TaskCardBody task={t} />
    </TasksContext.Provider>,
  );

describe('a task card', () => {
  it('marks a card an agent added', () => {
    renderCard(task('agent:44444444-4444-4444-8444-444444444444'));
    expect(screen.getByTestId('task-agent-mark').textContent).toBe('added by an agent');
    expect(screen.getByText('#4')).toBeInTheDocument();
  });

  it("carries no mark on the user's own card", () => {
    renderCard(task(null));
    expect(screen.queryByTestId('task-agent-mark')).toBeNull();
  });
});
