import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TasksDockPanel } from './tasks-dock-panel';
import { TasksContext, type TaskSource, type TasksContextValue } from './context';
import { JiraContext, type JiraContextValue } from '../jira/context';
import type { TaskTag } from '../db/collections';

const TAG = { id: 'tag-1', name: 'infra', color: '#60a5fa' } as TaskTag;

/** The dock reads only these fields; the rest of both contexts is unused. */
function renderDock(source: TaskSource) {
  const tasks = {
    source,
    setSource: () => {},
    query: '',
    setQuery: () => {},
    tagFilter: null,
    setTagFilter: () => {},
    totalCount: 3,
    tags: [TAG],
    tagCounts: new Map([[TAG.id, 1]]),
    addTag: () => null,
    deleteTag: async () => {},
    openTask: () => {},
  } as unknown as TasksContextValue;
  const jira = {
    connections: [{ id: 'c1', site: 'acme.atlassian.net' }],
    board: { projectKey: 'PROD' },
    connection: { id: 'c1', site: 'acme.atlassian.net' },
    totalsByColumn: new Map(),
  } as unknown as JiraContextValue;
  return render(
    <JiraContext.Provider value={jira}>
      <TasksContext.Provider value={tasks}>
        <TasksDockPanel />
      </TasksContext.Provider>
    </JiraContext.Provider>,
  );
}

describe('the tasks dock', () => {
  it('lists the tags while the local board shows', () => {
    renderDock('local');
    expect(screen.getByText('TAGS')).toBeInTheDocument();
    expect(screen.getByText('infra')).toBeInTheDocument();
  });

  it('lists the tags under LOCAL, above the Jira section - they belong to local tasks', () => {
    renderDock('local');
    const order = ['LOCAL', 'TAGS', 'JIRA'].map((label) => screen.getByText(label));
    expect(order[0].compareDocumentPosition(order[1])).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(order[1].compareDocumentPosition(order[2])).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('hides the tags on the Jira board - tickets carry no local tags', () => {
    renderDock('jira');
    expect(screen.queryByText('TAGS')).toBeNull();
    expect(screen.queryByText('infra')).toBeNull();
    expect(screen.getByPlaceholderText('Search PROD tickets…')).toBeInTheDocument();
  });

  it('no longer offers an All tasks source - it showed the local board itself', () => {
    renderDock('local');
    expect(screen.queryByText('All tasks')).toBeNull();
    expect(screen.getByText('Tasks')).toBeInTheDocument();
  });
});
