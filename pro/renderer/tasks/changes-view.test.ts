import { describe, expect, it } from 'vitest';
import {
  DEFAULT_JQL,
  decodeViewMap,
  defaultView,
  linkedBranch,
  taskBranchName,
  showsJql,
  toggleColumn,
  viewFor,
  visibleColumnIds,
} from './changes-view';

const BOARD = ['my-tasks', 'payments', 'this-week', 'done'];

describe('viewFor', () => {
  it('starts a project on the board the Tasks window shows, first column only', () => {
    const view = viewFor({}, 'p1', 'jira');
    expect(view).toEqual(defaultView('jira'));
    expect(visibleColumnIds(view, BOARD)).toEqual(['my-tasks']);
  });

  it('keeps its own choice once there is one, whatever Tasks shows', () => {
    const map = { p1: { ...defaultView('local'), columns: { local: ['b'], jira: null } } };
    expect(viewFor(map, 'p1', 'jira').source).toBe('local');
  });
});

describe('columns', () => {
  it('ticks and unticks in board order, per source', () => {
    let view = defaultView('jira');
    view = toggleColumn(view, BOARD, 'this-week');
    expect(visibleColumnIds(view, BOARD)).toEqual(['my-tasks', 'this-week']);
    view = toggleColumn(view, BOARD, 'my-tasks');
    expect(visibleColumnIds(view, BOARD)).toEqual(['this-week']);
    // The local board keeps its own (untouched) default.
    expect(view.columns.local).toBeNull();
  });

  it('drops a ticked column that was deleted from the board', () => {
    const view = { ...defaultView('jira'), columns: { local: null, jira: ['gone', 'done'] } };
    expect(visibleColumnIds(view, BOARD)).toEqual(['done']);
  });

  it('can show nothing when every column is unticked', () => {
    const view = toggleColumn(defaultView('local'), BOARD, 'my-tasks');
    expect(visibleColumnIds(view, BOARD)).toEqual([]);
  });
});

describe('showsJql', () => {
  it('runs JQL only for a Jira source', () => {
    expect(showsJql({ ...defaultView('jira'), mode: 'jql' })).toBe(true);
    // A local board with a remembered jql mode still shows its columns.
    expect(showsJql({ ...defaultView('local'), mode: 'jql' })).toBe(false);
  });
});

describe('decodeViewMap', () => {
  it('round-trips a stored view and repairs what it can', () => {
    const raw = JSON.stringify({
      p1: { source: 'jira', mode: 'jql', columns: { jira: ['a', 3] }, jql: 'project = X' },
      p2: { source: 'nope', mode: 'weird', jql: '   ' },
      p3: 'garbage',
    });
    expect(decodeViewMap(raw)).toEqual({
      p1: {
        source: 'jira',
        mode: 'jql',
        columns: { local: null, jira: ['a'] },
        jql: 'project = X',
      },
      p2: {
        source: 'local',
        mode: 'columns',
        columns: { local: null, jira: null },
        jql: DEFAULT_JQL,
      },
    });
  });

  it('answers empty for nothing stored or a corrupt entry', () => {
    expect(decodeViewMap(null)).toEqual({});
    expect(decodeViewMap('{')).toEqual({});
    expect(decodeViewMap('[]')).toEqual({});
  });
});

describe('taskBranchName', () => {
  it('prefixes the key and folds the title into a ref-safe name', () => {
    expect(taskBranchName('PROD-142', 'Retry jobs with backoff')).toBe(
      'prod-142-retry-jobs-with-backoff',
    );
    expect(taskBranchName(null, 'Tidy the settings dialog: v2.1!')).toBe(
      'tidy-the-settings-dialog-v2-1!',
    );
  });

  it('caps a long title without a trailing dash', () => {
    const name = taskBranchName('PROD-9', 'a'.repeat(30) + ' ' + 'b'.repeat(40));
    expect(name.length).toBeLessThanOrEqual(60);
    expect(name.endsWith('-')).toBe(false);
  });
});

describe('linkedBranch', () => {
  const BRANCHES = ['main', 'prod-151-queue-runbook', 'feat/PROD-15-x', 'prod-1511-other'];

  it('finds the branch carrying the key, case-insensitively', () => {
    expect(linkedBranch('PROD-151', BRANCHES)).toBe('prod-151-queue-runbook');
    expect(linkedBranch('prod-15', BRANCHES)).toBe('feat/PROD-15-x');
  });

  it('never matches a longer number, and nothing for a keyless task', () => {
    expect(linkedBranch('PROD-1', BRANCHES)).toBeNull();
    expect(linkedBranch(null, BRANCHES)).toBeNull();
  });
});
