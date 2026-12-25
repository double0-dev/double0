import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitStatus } from '@renderer/lib/git/types';
import { stubApi } from '@renderer/test-support';
import { GitContext, type GitContextValue } from './git-context';
import { MergeRequestsContextValue, type MergeRequestsValue } from './merge-requests-context';
import { CreateRequestDialog } from './create-request-dialog';
import { resetCommitDraftsForTests } from './ship-drafts';

/**
 * Opening a pull / merge request from the app: the remote's default branch
 * as the target, the template as the description, a Claude Code draft that
 * never overwrites typed text, and the branch pushed first when the remote
 * lacks it - a branch never pushed is published to the repository's remote.
 */

const ROOT = '/Users/emmaw/code/production-pipeline';
const TEMPLATE = '## What\n\n## Why\n';

let branches: ReturnType<typeof vi.fn>;
let create: ReturnType<typeof vi.fn>;
let draftRequest: ReturnType<typeof vi.fn>;

// Loads answer through promises: let the last one land before the
// environment goes, or React's scheduler fails another file (.claude/CLAUDE.md).
afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

beforeEach(() => {
  resetCommitDraftsForTests();
  branches = vi.fn(async () => ({
    branches: ['export-dialog', 'main', 'release-1.4'],
    defaultBranch: 'main',
    template: null as string | null,
  }));
  create = vi.fn(async () => ({
    number: 12,
    url: 'https://github.com/acme/web-dashboard/pull/12',
  }));
  draftRequest = vi.fn(async () => ({
    summary: 'Add the export dialog',
    description: 'Exports go to one file.',
    model: 'haiku',
  }));
  stubApi({
    mergeRequests: { branches, create },
    ship: { draftRequest, draftStatus: vi.fn(async () => ({ available: true })) },
  });
});

function renderDialog(status: Partial<GitStatus> = {}) {
  const ok = { ok: true, error: null as string | null };
  const push = vi.fn(async () => ok);
  const confirmPushUpstream = vi.fn(async () => ok);
  const reveal = vi.fn();
  const onOpenChange = vi.fn();
  const git = {
    cwd: ROOT,
    status: {
      repo: true,
      branch: 'export-dialog',
      upstream: 'origin/export-dialog',
      ahead: 0,
      files: [],
      ...status,
    },
    busy: null,
    tagRemote: 'origin',
    resolvePushRemote: async () => 'origin',
    push,
    confirmPushUpstream,
  } as unknown as GitContextValue;
  const mrs = {
    context: {
      provider: 'github',
      available: true,
      reason: null,
      login: 'emmaw',
      webBase: 'https://github.com',
      projectRef: 'acme/web-dashboard',
      defaultBranch: 'main',
    },
    items: [],
    reveal,
    refresh: vi.fn(),
  } as unknown as MergeRequestsValue;
  render(
    <GitContext.Provider value={git}>
      <MergeRequestsContextValue.Provider value={mrs}>
        <CreateRequestDialog open onOpenChange={onOpenChange} head="export-dialog" />
      </MergeRequestsContextValue.Provider>
    </GitContext.Provider>,
  );
  return {
    push,
    confirmPushUpstream,
    reveal,
    onOpenChange,
    user: userEvent.setup({ pointerEventsCheck: 0 }),
  };
}

const field = (name: string): HTMLInputElement =>
  screen.getByRole('textbox', { name }) as HTMLInputElement;
const source = (): HTMLSelectElement =>
  screen.getByRole('combobox', { name: 'Source branch' }) as HTMLSelectElement;
const target = (): HTMLSelectElement =>
  screen.getByRole('combobox', { name: 'Target branch' }) as HTMLSelectElement;

describe('CreateRequestDialog', () => {
  it("targets the remote's default branch and never offers the branch itself", async () => {
    renderDialog();
    await waitFor(() => expect(target().value).toBe('main'));
    const options = [...target().options].map((o) => o.value);
    expect(options).toEqual(['main', 'release-1.4']);
  });

  it('starts From on the checked-out branch and lists every remote branch beside it', async () => {
    renderDialog();
    await waitFor(() => expect(target().value).toBe('main'));
    expect(source().value).toBe('export-dialog');
    expect([...source().options].map((o) => o.value)).toEqual([
      'export-dialog',
      'main',
      'release-1.4',
    ]);
  });

  it('moves Into off a branch picked as From, and never pushes another branch', async () => {
    const { push, user } = renderDialog({ ahead: 2 });
    await waitFor(() => expect(target().value).toBe('main'));
    await user.selectOptions(source(), 'main');
    // main cannot merge into itself: Into moves, and no longer offers it.
    expect(target().value).not.toBe('main');
    expect([...target().options].map((o) => o.value)).not.toContain('main');
    await user.selectOptions(target(), 'release-1.4');
    await user.click(field('Title'));
    await user.paste('Ship main to the release branch');
    // Not the checked-out branch: nothing of it to push here.
    await user.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ head: 'main', base: 'release-1.4' }),
      ),
    );
    expect(push).not.toHaveBeenCalled();
  });

  it('creates the request, then opens it in the panel', async () => {
    const { reveal, onOpenChange, push, user } = renderDialog();
    await waitFor(() => expect(target().value).toBe('main'));
    await user.click(field('Title'));
    await user.paste('Add the export dialog');
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith({
      root: ROOT,
      head: 'export-dialog',
      base: 'main',
      title: 'Add the export dialog',
      description: '',
      draft: true,
    });
    expect(push).not.toHaveBeenCalled();
    await waitFor(() => expect(reveal).toHaveBeenCalledWith(12));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('pushes new commits first, and publishes a branch the remote has never seen', async () => {
    const first = renderDialog({ ahead: 2 });
    await waitFor(() => expect(target().value).toBe('main'));
    await first.user.click(field('Title'));
    await first.user.paste('Add the export dialog');
    await first.user.click(screen.getByRole('button', { name: 'Push and create' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(first.push.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]);
  });

  it('publishes an unpushed branch to the remote before creating', async () => {
    const { confirmPushUpstream, user } = renderDialog({ upstream: null });
    await waitFor(() => expect(target().value).toBe('main'));
    await user.click(field('Title'));
    await user.paste('Add the export dialog');
    await user.click(screen.getByRole('button', { name: 'Push and create' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(confirmPushUpstream).toHaveBeenCalledWith('origin', 'export-dialog');
  });

  it('never creates when the push failed, and says why', async () => {
    const { push, user } = renderDialog({ ahead: 1 });
    push.mockResolvedValueOnce({
      ok: false,
      error: 'origin has commits export-dialog does not have',
    });
    await waitFor(() => expect(target().value).toBe('main'));
    await user.click(field('Title'));
    await user.paste('Add the export dialog');
    await user.click(screen.getByRole('button', { name: 'Push and create' }));
    expect((await screen.findByRole('alert')).textContent).toContain('origin has commits');
    expect(create).not.toHaveBeenCalled();
  });

  it("shows the provider's refusal and stays open", async () => {
    create.mockResolvedValueOnce({
      error: 'A pull request already exists for acme:export-dialog.',
      code: 'EEXIST',
    });
    const { onOpenChange, user } = renderDialog();
    await waitFor(() => expect(target().value).toBe('main'));
    await user.click(field('Title'));
    await user.paste('Add the export dialog');
    await user.click(screen.getByRole('button', { name: 'Create' }));
    expect((await screen.findByRole('alert')).textContent).toContain('already exists');
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('prefills the template, and sends nothing for a description left as it', async () => {
    branches.mockResolvedValueOnce({
      branches: ['main'],
      defaultBranch: 'main',
      template: TEMPLATE,
    });
    const { user } = renderDialog();
    await waitFor(() => expect(field('Description').value).toBe(TEMPLATE));
    await user.click(field('Title'));
    await user.paste('Add the export dialog');
    await user.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ description: '' })),
    );
  });

  it('drafts the title and description over the template, against the chosen target', async () => {
    branches.mockResolvedValueOnce({
      branches: ['main', 'release-1.4'],
      defaultBranch: 'main',
      template: TEMPLATE,
    });
    const { user } = renderDialog();
    await waitFor(() => expect(target().value).toBe('main'));
    await user.selectOptions(target(), 'release-1.4');
    await user.click(screen.getByRole('button', { name: 'Draft' }));
    await waitFor(() => expect(field('Title').value).toBe('Add the export dialog'));
    expect(field('Description').value).toBe('Exports go to one file.');
    expect(draftRequest).toHaveBeenCalledWith(
      expect.objectContaining({ root: ROOT, base: 'release-1.4', head: 'export-dialog' }),
    );
  });

  it('keeps a typed title and offers the draft beside it', async () => {
    let answer!: (v: unknown) => void;
    draftRequest.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const { user } = renderDialog();
    await waitFor(() => expect(target().value).toBe('main'));
    await user.click(screen.getByRole('button', { name: 'Draft' }));
    await user.click(field('Title'));
    await user.paste('My own title');
    await act(async () =>
      answer({ summary: 'Add the export dialog', description: 'Body.', model: 'haiku' }),
    );
    expect(field('Title').value).toBe('My own title');
    await user.click(await screen.findByRole('button', { name: 'Use draft' }));
    expect(field('Title').value).toBe('Add the export dialog');
    expect(field('Description').value).toBe('Body.');
  });
});
