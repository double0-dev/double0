import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitContext, type GitStatusValue } from '@renderer/lib/git/context';
import { ReviewScopeContext } from '@renderer/lib/review/review-scope';
import { stubApi } from '@renderer/test-support';
import { resetReviewsForTests } from '../changes/review-store';
import { FailedChecksLine } from './failed-checks-line';

/**
 * "Checks failed · Fix with agent" in the request panel and the drawer: the
 * newest pipeline of the branch checked out here, and when it failed, up to
 * three failed jobs' logs in one prompt to the session's agent.
 */

const ROOT = '/Users/emmaw/code/web-dashboard';
const job = (id: string, name: string, status = 'failed') => ({ id, name, status });
const PIPELINE = {
  id: 'p1',
  number: '7',
  ref: 'export-dialog',
  sha: 'a'.repeat(40),
  status: 'failed',
  stages: [
    { name: 'check', status: 'failed', jobs: [job('1', 'lint'), job('2', 'types', 'success')] },
    {
      name: 'test',
      status: 'failed',
      jobs: [job('3', 'unit'), job('4', 'e2e'), job('5', 'smoke')],
    },
  ],
};

let list: ReturnType<typeof vi.fn>;
let jobLog: ReturnType<typeof vi.fn>;
let prompt: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetReviewsForTests();
  list = vi.fn(async () => ({
    snapshot: { context: { provider: 'gitlab' }, pipelines: [PIPELINE] },
  }));
  jobLog = vi.fn(async (_root: string, id: string) => ({
    log: `Error in job ${id}`,
    truncated: false,
  }));
  prompt = vi.fn(async () => ({ ok: true }));
  stubApi({ pipelines: { list, jobLog }, cliChat: { prompt }, chat: { prompt } });
});
afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

function renderLine(branch = 'export-dialog') {
  const layout = {
    activePaneId: 'p',
    nodes: { p: { type: 'pane', activeTabId: 't0' } },
    tabs: {
      t0: {
        id: 't0',
        kind: 'conversation',
        ptyId: 'conversation:s1',
        title: 'Claude Code',
        startupCommand: 'claude',
      },
    },
  };
  render(
    <ReviewScopeContext.Provider
      value={{ sessionId: 's1', agentCwd: ROOT, getLayout: () => layout as never }}
    >
      <GitContext.Provider
        value={
          {
            cwd: ROOT,
            status: { repo: true, branch, detached: false },
          } as unknown as GitStatusValue
        }
      >
        <FailedChecksLine refName="export-dialog" />
      </GitContext.Provider>
    </ReviewScopeContext.Provider>,
  );
  return userEvent.setup();
}

describe('FailedChecksLine', () => {
  it('names the failed jobs of the newest pipeline on the branch', async () => {
    renderLine();
    expect((await screen.findByText(/Checks failed on/)).textContent).toContain(
      'export-dialog - lint, unit, e2e',
    );
    expect(list).toHaveBeenCalledWith(ROOT, { ref: 'export-dialog' });
  });

  it('sends up to three failed jobs in one prompt', async () => {
    const user = renderLine();
    await user.click(await screen.findByRole('button', { name: 'Fix with agent' }));
    await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    expect(jobLog.mock.calls.map((c) => c[1])).toEqual(['1', '3', '4']);
    const text = prompt.mock.calls[0][1] as string;
    expect(text).toContain('3 CI jobs failed in pipeline #7 on export-dialog');
    expect(text).toContain('## unit\n```\nError in job 3');
    expect(text).not.toContain('smoke');
    expect((await screen.findByRole('status')).textContent).toContain('Sent to Claude Code');
  });

  it('says nothing for a branch not checked out here, or a pipeline that passed', async () => {
    renderLine('main');
    expect(list).not.toHaveBeenCalled();
    cleanup();
    list.mockResolvedValueOnce({
      snapshot: {
        context: { provider: 'gitlab' },
        pipelines: [{ ...PIPELINE, status: 'success' }],
      },
    });
    renderLine();
    await waitFor(() => expect(list).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.queryByText(/Checks failed/)).toBeNull();
  });
});
