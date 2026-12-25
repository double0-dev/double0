import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitContext, type GitStatusValue } from '@renderer/lib/git/context';
import { stubApi } from '@renderer/test-support';
import { MergeRequestsContextValue, type MergeRequestsValue } from './merge-requests-context';
import { openReviewThreads } from './merge-requests-view';
import { ReviewThreadsLine } from './review-threads-line';

/**
 * The drawer's way to a request's review threads: the open
 * request of the checked-out branch, its unresolved review threads counted,
 * View selecting it and opening the Changes tool on its panel.
 */

const ROOT = '/Users/emmaw/code/web-dashboard/.worktree/keep-build-filter';
const CONTEXT = { provider: 'github', available: true, defaultBranch: 'main' };
const MR = { number: 42, sourceBranch: 'keep-build-filter', targetBranch: 'main', fromFork: false };
const thread = (resolved: boolean, kind: 'review' | 'general' = 'review') => ({
  id: `t${Math.random()}`,
  kind,
  resolved,
  comments: [],
});

let list: ReturnType<typeof vi.fn>;
let threads: ReturnType<typeof vi.fn>;

afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

beforeEach(() => {
  list = vi.fn(async () => ({ context: CONTEXT, items: [MR] }));
  threads = vi.fn(async () => ({
    threads: [thread(false), thread(false), thread(true), thread(false, 'general')],
  }));
  stubApi({ mergeRequests: { list, threads } });
});

function renderLine(branch = 'keep-build-filter') {
  const select = vi.fn();
  const onOpen = vi.fn();
  render(
    <GitContext.Provider
      value={
        { cwd: ROOT, status: { repo: true, branch, detached: false } } as unknown as GitStatusValue
      }
    >
      <MergeRequestsContextValue.Provider value={{ select } as unknown as MergeRequestsValue}>
        <ReviewThreadsLine refName="keep-build-filter" onOpen={onOpen} />
      </MergeRequestsContextValue.Provider>
    </GitContext.Provider>,
  );
  return { select, onOpen };
}

describe('ReviewThreadsLine', () => {
  it('counts only unresolved threads on diff lines', () => {
    expect(openReviewThreads([thread(false), thread(true), thread(false, 'general')])).toBe(1);
  });

  it("names the checked-out branch's request and its open review threads", async () => {
    renderLine();
    expect((await screen.findByText(/open review threads/)).textContent).toBe(
      '2 open review threads on #42',
    );
    expect(threads).toHaveBeenCalledWith(ROOT, 42);
  });

  it('opens the Changes tool on the request', async () => {
    const { select, onOpen } = renderLine();
    await userEvent.setup().click(await screen.findByRole('button', { name: 'View' }));
    expect(select).toHaveBeenCalledWith(MR);
    expect(onOpen).toHaveBeenCalled();
    // Selected first: the panel must be the request's once the tool is open.
    expect(select.mock.invocationCallOrder[0]).toBeLessThan(onOpen.mock.invocationCallOrder[0]);
  });

  it('says nothing once every review thread is resolved', async () => {
    threads.mockResolvedValueOnce({ threads: [thread(true), thread(false, 'general')] });
    renderLine();
    await waitFor(() => expect(threads).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/open review/)).toBeNull();
  });

  it('asks nothing for another branch or a branch without a request', async () => {
    renderLine('main');
    await new Promise((r) => setTimeout(r, 20));
    expect(list).not.toHaveBeenCalled();
    cleanup();
    list.mockResolvedValueOnce({ context: CONTEXT, items: [{ ...MR, sourceBranch: 'other' }] });
    renderLine();
    await waitFor(() => expect(list).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(threads).not.toHaveBeenCalled();
    expect(screen.queryByText(/open review/)).toBeNull();
  });
});
