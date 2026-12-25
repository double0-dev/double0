import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitContext, type GitStatusValue } from '@renderer/lib/git/context';
import { ReviewScopeContext } from '@renderer/lib/review/review-scope';
import { stubApi } from '@renderer/test-support';
import { resetReviewsForTests } from '../changes/review-store';
import { PipelineOfRow, useFixWithAgent } from './fix-with-agent';
import {
  PipelinesContext,
  type PipelineSummary,
  type PipelinesContextValue,
  type StageJob,
} from './pipelines-context';

/**
 * "Fix with agent" on a failed job: offered only for a pipeline that ran on
 * the branch checked out in this session's repository, it reads the job's
 * log through main and sends one prompt to the session's agent.
 */

const ROOT = '/Users/emmaw/code/web-dashboard';
const JOB = { id: '29384756', name: 'test', status: 'failed' } as StageJob;
const PIPELINE = {
  id: 'run-1',
  number: '412',
  ref: 'export-dialog',
  sha: 'abcdef1234567890abcdef1234567890abcdef12',
} as PipelineSummary;

let jobLog: ReturnType<typeof vi.fn>;
let prompt: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetReviewsForTests();
  jobLog = vi.fn(async () => ({ log: 'Error: expected 2 to be 3', truncated: false }));
  prompt = vi.fn(async () => ({ ok: true }));
  stubApi({ pipelines: { jobLog }, cliChat: { prompt }, chat: { prompt } });
});
afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

function Probe({ job }: { job: StageJob }) {
  const agent = useFixWithAgent();
  return agent.fixable(job) ? (
    <>
      <button type="button" onClick={() => void agent.fix(job)}>
        Fix
      </button>
      {agent.state && <p role="status">{agent.state.text}</p>}
    </>
  ) : (
    <p>not offered</p>
  );
}

function renderProbe(opts: { branch?: string; cwd?: string; job?: StageJob } = {}) {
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
            cwd: opts.cwd ?? ROOT,
            status: { repo: true, branch: opts.branch ?? 'export-dialog', detached: false },
          } as unknown as GitStatusValue
        }
      >
        <PipelinesContext.Provider
          value={
            {
              root: ROOT,
              snapshot: { context: { provider: 'github' } },
            } as unknown as PipelinesContextValue
          }
        >
          <PipelineOfRow.Provider value={PIPELINE}>
            <Probe job={opts.job ?? JOB} />
          </PipelineOfRow.Provider>
        </PipelinesContext.Provider>
      </GitContext.Provider>
    </ReviewScopeContext.Provider>,
  );
  return userEvent.setup();
}

describe('Fix with agent', () => {
  it("reads the job's log and sends one prompt to the session's agent", async () => {
    const user = renderProbe();
    await user.click(screen.getByRole('button', { name: 'Fix' }));
    await waitFor(() => expect(prompt).toHaveBeenCalled());
    expect(jobLog).toHaveBeenCalledWith(ROOT, '29384756');
    const text = prompt.mock.calls[0][1] as string;
    expect(text).toContain('The CI job "test" failed in run #412 on export-dialog');
    expect(text).toContain('Error: expected 2 to be 3');
    expect((await screen.findByRole('status')).textContent).toContain('Sent to Claude Code');
  });

  it('is not offered for a pipeline of another branch, another repo or a job that passed', () => {
    renderProbe({ branch: 'main' });
    renderProbe({ cwd: '/Users/emmaw/code/other-repo' });
    renderProbe({ job: { ...JOB, status: 'success' } });
    expect(screen.getAllByText('not offered')).toHaveLength(3);
  });

  it('says why when the log cannot be read, and sends nothing', async () => {
    jobLog.mockResolvedValueOnce({
      error: 'The log is not available any more (expired or deleted).',
    });
    const user = renderProbe();
    await user.click(screen.getByRole('button', { name: 'Fix' }));
    expect((await screen.findByRole('status')).textContent).toContain('not available any more');
    expect(prompt).not.toHaveBeenCalled();
  });
});
