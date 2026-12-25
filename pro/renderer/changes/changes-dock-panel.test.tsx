import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChangesDockPanel } from './changes-dock-panel';
import { GitContext, type GitContextValue } from './git-context';
import { MergeRequestsContextValue, type MergeRequestsValue } from './merge-requests-context';
import type { GitRefs } from '@renderer/lib/git/types';
import { stubApi } from '@renderer/test-support';

/**
 * The WORKTREES section as a checkout switcher. It borrows the branch rows'
 * two verbs - a click reveals in the graph, a double-click acts - and acting
 * points the whole Changes tool at that worktree (status, refs, graph, actions;
 * git-provider.tsx owns the root itself). Sessions play no part; a worktree is
 * browsable whether or not anyone works in it.
 */

const PROJECT = '/Users/emmaw/code/production-pipeline';
const WORKTREE = `${PROJECT}/.worktree/fix-auth`;

const REFS: GitRefs = {
  repo: true,
  branches: [{ name: 'main', current: true, upstream: null, ahead: 0, behind: 0, gone: false }],
  remotes: [],
  worktrees: [
    { path: PROJECT, name: 'production-pipeline', branch: 'main' },
    { path: WORKTREE, name: 'fix-auth', branch: 'fix-auth-tokens' },
  ],
  stashes: [],
  tags: [],
  fetchedAt: null,
};

/** Enough git context for the ref tree to render; the rest is never touched. */
function gitStub(cwd: string, spies: Partial<GitContextValue>, refs = REFS): GitContextValue {
  return {
    cwd,
    status: { repo: true, branch: 'main', files: [], ahead: 0, behind: 0, upstream: null },
    refs,
    busy: null,
    error: null,
    graphRef: null,
    ...spies,
  } as unknown as GitContextValue;
}

/** Render the panel as if the tool were currently showing `cwd`. */
function renderPanel(cwd: string, refs = REFS) {
  const setWorktree = vi.fn();
  const revealCommit = vi.fn(async () => {});
  render(
    <GitContext.Provider value={gitStub(cwd, { setWorktree, revealCommit }, refs)}>
      <ChangesDockPanel />
    </GitContext.Provider>,
  );
  return { setWorktree, revealCommit };
}

/** A worktree row, found by the path its tooltip starts with. */
const row = (path: string): HTMLElement => screen.getByTitle(new RegExp(`^${path} -`));

/** A row's name and meta are hover-scrolled (components/hover-scroll-text.tsx):
 *  the text sits in an inner span, the classes on the box around it. */
function nameBox(text: HTMLElement): HTMLElement {
  return text.closest<HTMLElement>('[data-hover-scroll]') ?? text;
}

describe('picking a checkout from the worktree rows', () => {
  beforeEach(() => {
    stubApi();
  });

  it('points the tool at the double-clicked checkout', async () => {
    const user = userEvent.setup();
    const { setWorktree } = renderPanel(PROJECT);
    expect(row(WORKTREE)).toHaveAttribute(
      'title',
      `${WORKTREE} - click to reveal in the graph, double-click to show this checkout`,
    );
    await user.dblClick(row(WORKTREE));
    expect(setWorktree).toHaveBeenCalledWith(WORKTREE);
  });

  it('switches to a checkout it is not showing, in either direction', async () => {
    const user = userEvent.setup();
    const { setWorktree } = renderPanel(WORKTREE);
    await user.dblClick(row(PROJECT));
    expect(setWorktree).toHaveBeenCalledWith(PROJECT);
  });

  it('reveals in the graph on a single click, like the branch rows', async () => {
    // The two verbs have to read the same everywhere in this tree, or the rows
    // that look alike behave differently.
    const user = userEvent.setup();
    const { setWorktree, revealCommit } = renderPanel(PROJECT);
    await user.click(row(WORKTREE));
    expect(revealCommit).toHaveBeenCalledWith('fix-auth-tokens');
    expect(setWorktree).not.toHaveBeenCalled();
  });

  it('marks the checkout being shown and will not re-pick it', async () => {
    // Without the marker the list says where you can go but never where you
    // are, and re-picking the shown row would re-read the repo for nothing.
    const user = userEvent.setup();
    const { setWorktree } = renderPanel(WORKTREE);
    expect(row(WORKTREE)).toHaveAttribute(
      'title',
      `${WORKTREE} - shown in Changes - click to reveal in the graph`,
    );
    expect(nameBox(within(row(WORKTREE)).getByText('fix-auth')).className).toContain(
      'font-semibold',
    );
    expect(nameBox(within(row(PROJECT)).getByText('production-pipeline')).className).not.toContain(
      'font-semibold',
    );
    await user.dblClick(row(WORKTREE));
    expect(setWorktree).not.toHaveBeenCalled();
  });

  it('leaves a detached checkout with nothing to reveal', async () => {
    // The reveal resolves a branch name; a detached HEAD has none, and asking
    // git to locate `null` would surface a bogus error banner.
    const user = userEvent.setup();
    const detached: GitRefs = {
      ...REFS,
      worktrees: [REFS.worktrees[0], { path: WORKTREE, name: 'fix-auth', branch: null }],
    };
    const { setWorktree, revealCommit } = renderPanel(PROJECT, detached);
    expect(row(WORKTREE)).toHaveAttribute(
      'title',
      `${WORKTREE} - double-click to show this checkout`,
    );
    await user.click(row(WORKTREE));
    expect(revealCommit).not.toHaveBeenCalled();
    // Switching to it still works - only the reveal needs a branch.
    await user.dblClick(row(WORKTREE));
    expect(setWorktree).toHaveBeenCalledWith(WORKTREE);
  });

  it('marks the innermost checkout, since worktrees nest inside the main one', () => {
    // `.worktree/fix-auth` sits inside the main checkout; marking by first
    // containing path would light up `production-pipeline` here instead.
    renderPanel(WORKTREE);
    expect(nameBox(within(row(WORKTREE)).getByText('fix-auth')).className).toContain(
      'font-semibold',
    );
  });

  it('marks the checkout a subfolder-rooted session sits in', () => {
    // A session rooted at `<checkout>/api` is still in that checkout - the row
    // has to match by containment, not by an equal path.
    renderPanel(`${WORKTREE}/api`);
    expect(nameBox(within(row(WORKTREE)).getByText('fix-auth')).className).toContain(
      'font-semibold',
    );
  });

  it('offers no removal for the main checkout or the one being shown', () => {
    // git refuses to remove the main worktree, and removing the shown one runs
    // from inside it - both would fail after the confirm, not before it.
    renderPanel(WORKTREE);
    expect(screen.queryByLabelText('Remove worktree production-pipeline')).toBeNull();
    expect(screen.queryByLabelText('Remove worktree fix-auth')).toBeNull();
  });

  it('offers removal for a checkout that is neither', () => {
    renderPanel(PROJECT);
    expect(screen.getByLabelText('Remove worktree fix-auth')).toBeTruthy();
  });

  it('keeps the checkout name legible next to a long branch', () => {
    // A main checkout on a 60-char branch is wider than the dock. With the
    // branch meta fixed-width, flex squeezed the name span to 0px and the row
    // showed only a clipped branch string - users reported the main worktree
    // as missing. jsdom lays nothing out, so this pins the contract instead:
    // the meta must give way (shrinkable, capped at half the row, truncating)
    // while the name keeps its own truncation, and the full branch stays
    // reachable through the tooltip.
    const branch = 'ur-2746-mobile-tour-stops-list-shows-execution-restricted-no';
    const long: GitRefs = {
      ...REFS,
      worktrees: [{ ...REFS.worktrees[0], branch }, REFS.worktrees[1]],
    };
    renderPanel(WORKTREE, long);
    const main = row(PROJECT);
    const name = nameBox(within(main).getByText('production-pipeline'));
    const meta = nameBox(within(main).getByText(branch));
    expect(name.className).toContain('truncate');
    expect(meta.className).toContain('truncate');
    expect(meta.className).toContain('min-w-0');
    expect(meta.className).toContain('max-w-[50%]');
    expect(meta.className).not.toContain('shrink-0');
    expect(main.title).toContain(PROJECT);
  });
});

/**
 * STASHES rows reveal like tag rows do - but the stash sha lives outside the
 * log scope, so the row scrolls the graph via the stash's PARENT commit and
 * hands the stash sha along as the row to select.
 */
describe('stash rows', () => {
  const STASH = {
    index: 0,
    sha: '57a5a5a50000000000000000000000000000cafe',
    parents: ['a1c0ffee0000000000000000000000000000beef', 'idx0', 'unt0'],
    author: 'Emma Wilson',
    email: 'emmaw@example.com',
    time: 1754050000,
    message: 'WIP on main: a1c0ffe Add the pipeline view',
  };

  it('clicking a stash reveals it in the graph via its parent commit', async () => {
    const user = userEvent.setup();
    const { revealCommit } = renderPanel(PROJECT, { ...REFS, stashes: [STASH] });
    await user.click(
      screen.getByTitle(
        `${STASH.message} - click to show the stash in the graph, right-click to apply, pop or drop`,
      ),
    );
    expect(revealCommit).toHaveBeenCalledWith(STASH.parents[0], STASH.sha);
  });
});

/**
 * The branch-row context menu carries "New tag from here…" under the branch
 * item: the dialog tags that branch's tip (the branch NAME is the target -
 * main resolves it), with the message only when one was typed.
 */
describe('tagging from a branch row', () => {
  it('opens the tag dialog for the right-clicked branch and tags it', async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const createTag = vi.fn(async () => ({ ok: true, error: null }));
    render(
      <GitContext.Provider
        value={gitStub(PROJECT, { createTag, setWorktree: vi.fn(), revealCommit: vi.fn() })}
      >
        <ChangesDockPanel />
      </GitContext.Provider>,
    );

    await user.pointer({ keys: '[MouseRight]', target: screen.getByTitle(/^main -/) });
    await user.click(await screen.findByRole('menuitem', { name: 'New tag from here…' }));

    const dialog = await screen.findByRole('dialog', { name: 'New tag' });
    expect(within(dialog).getByText('main')).toBeTruthy();
    await user.click(within(dialog).getByPlaceholderText('v1.4.0'));
    await user.paste('v2.0.0');
    await user.click(within(dialog).getByRole('button', { name: 'Create tag' }));

    // No remote in this stub: the push tick is hidden and never silently true.
    expect(createTag).toHaveBeenCalledWith('v2.0.0', null, 'main', false);
  });
});

/**
 * TAGS rows: a pushed tag carries a trailing cloud, and the row's context
 * menu offers Push only while the tag is local-only, the deletes always (the
 * remote delete only for a pushed tag). Deletes confirm first.
 */
describe('tag rows', () => {
  const TAG_REFS: GitRefs = {
    ...REFS,
    remotes: [{ name: 'origin', branches: ['main'] }],
    tags: ['v2.0.0', 'v1.4.0'],
  };
  const pushed = [{ name: 'v1.4.0', sha: 'a1c0ffee0000000000000000000000000000beef' }];
  const tagRow = (name: string): HTMLElement => screen.getByTitle(new RegExp(`^${name} -`));

  async function renderTags() {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const pushTag = vi.fn(async () => ({ ok: true, error: null }));
    const deleteTag = vi.fn(async () => ({ ok: true, error: null }));
    render(
      <GitContext.Provider
        value={gitStub(
          PROJECT,
          {
            pushTag,
            deleteTag,
            remoteTags: pushed,
            tagRemote: 'origin',
            setWorktree: vi.fn(),
            revealCommit: vi.fn(),
          },
          TAG_REFS,
        )}
      >
        <ChangesDockPanel />
      </GitContext.Provider>,
    );
    // The section starts collapsed.
    await user.click(screen.getByText('TAGS'));
    return { user, pushTag, deleteTag };
  }

  it('marks the pushed tag with a cloud and leaves the local-only one bare', async () => {
    await renderTags();
    expect(tagRow('v1.4.0').querySelector('svg.lucide-cloud')).not.toBeNull();
    expect(tagRow('v2.0.0').querySelector('svg.lucide-cloud')).toBeNull();
  });

  it('offers Push for a local-only tag and pushes it', async () => {
    const { user, pushTag } = await renderTags();
    await user.pointer({ keys: '[MouseRight]', target: tagRow('v2.0.0') });
    expect(await screen.findByRole('menuitem', { name: 'Delete v2.0.0 locally…' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /from origin/ })).toBeNull();
    await user.click(screen.getByRole('menuitem', { name: 'Push v2.0.0 to origin' }));
    expect(pushTag).toHaveBeenCalledWith('v2.0.0');
  });

  it('offers only the deletes for a pushed tag, and deletes after a confirm', async () => {
    const { user, deleteTag } = await renderTags();
    await user.pointer({ keys: '[MouseRight]', target: tagRow('v1.4.0') });
    expect(
      await screen.findByRole('menuitem', { name: 'Delete v1.4.0 from origin…' }),
    ).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /^Push/ })).toBeNull();

    await user.click(screen.getByRole('menuitem', { name: 'Delete v1.4.0 locally…' }));
    // The confirm mounts its own root; nothing is deleted until it is accepted.
    const confirm = await screen.findByRole('button', { name: 'Delete tag' });
    expect(deleteTag).not.toHaveBeenCalled();
    await user.click(confirm);
    await waitFor(() => expect(deleteTag).toHaveBeenCalledWith('v1.4.0', 'local'));
  });
});

/**
 * Remote branch rows: deleting one is a push that reaches everyone, so both
 * ways in (the row's trash button, the right-click item) ask first.
 */
describe('remote branch rows', () => {
  const REMOTE_REFS: GitRefs = { ...REFS, remotes: [{ name: 'origin', branches: ['feature/x'] }] };
  const remoteRow = (): HTMLElement => screen.getByTitle(/^origin\/feature\/x -/);

  async function renderRemote() {
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    const deleteRemoteBranch = vi.fn(async () => ({ ok: true, error: null }));
    render(
      <GitContext.Provider
        value={gitStub(
          PROJECT,
          { deleteRemoteBranch, setWorktree: vi.fn(), revealCommit: vi.fn() },
          REMOTE_REFS,
        )}
      >
        <ChangesDockPanel />
      </GitContext.Provider>,
    );
    return { user, deleteRemoteBranch };
  }

  it('deletes from the row button only after the confirm', async () => {
    const { user, deleteRemoteBranch } = await renderRemote();
    await user.click(
      screen.getByRole('button', { name: 'Delete origin/feature/x from the remote' }),
    );
    const confirm = await screen.findByRole('button', { name: 'Delete from remote' });
    expect(deleteRemoteBranch).not.toHaveBeenCalled();
    await user.click(confirm);
    await waitFor(() => expect(deleteRemoteBranch).toHaveBeenCalledWith('origin', 'feature/x'));
  });

  it('offers Delete from remote in the menu and deletes nothing on Cancel', async () => {
    const { user, deleteRemoteBranch } = await renderRemote();
    await user.pointer({ keys: '[MouseRight]', target: remoteRow() });
    await user.click(await screen.findByRole('menuitem', { name: 'Delete from remote…' }));
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(deleteRemoteBranch).not.toHaveBeenCalled();
  });
});

/**
 * Stash actions:
 * STASH asks for a message and the two options before it stashes, and a
 * STASHES row's menu applies, pops or drops THAT stash by its index - never
 * the newest by accident.
 */
describe('stash actions', () => {
  const STASHES: GitRefs = {
    ...REFS,
    stashes: [
      {
        index: 0,
        sha: 'b0b0000000000000000000000000000000000000',
        parents: ['a1c0ffee0000000000000000000000000000beef'],
        author: 'Emma Wilson',
        email: 'emmaw@example.com',
        time: 0,
        message: 'wip: token refresh retry',
      },
      {
        index: 1,
        sha: 'b1b1000000000000000000000000000000000000',
        parents: ['a1c0ffee0000000000000000000000000000beef'],
        author: 'Emma Wilson',
        email: 'emmaw@example.com',
        time: 0,
        message: 'wip: retry logic on dev',
      },
    ],
  };

  function renderStashes(spies: Partial<GitContextValue>) {
    const status = {
      repo: true,
      branch: 'main',
      detached: false,
      files: [{ path: 'a.ts', index: ' ', worktree: 'M', untracked: false, conflicted: false }],
      ahead: 0,
      behind: 0,
      upstream: null,
    };
    render(
      <GitContext.Provider
        value={gitStub(
          PROJECT,
          { status, setWorktree: vi.fn(), revealCommit: vi.fn(), ...spies } as never,
          STASHES,
        )}
      >
        <ChangesDockPanel />
      </GitContext.Provider>,
    );
    return userEvent.setup({ pointerEventsCheck: 0 });
  }

  it('asks for a message and options before stashing', async () => {
    const stashPush = vi.fn(async () => ({ ok: true, error: null }));
    const user = renderStashes({ stashPush });
    await user.click(screen.getByRole('button', { name: 'STASH' }));
    // Nothing is stashed until the dialog is confirmed.
    expect(stashPush).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog', { name: 'Stash changes' });
    await user.paste('wip: retry backoff');
    await user.click(within(dialog).getByRole('checkbox', { name: 'Keep staged changes' }));
    await user.click(within(dialog).getByRole('button', { name: 'Stash 1 file' }));
    expect(stashPush).toHaveBeenCalledWith({
      message: 'wip: retry backoff',
      includeUntracked: true,
      keepIndex: true,
    });
  });

  it('applies and pops the right-clicked stash by its index', async () => {
    const stashApply = vi.fn(async () => ({ ok: true, error: null, conflicts: false }));
    const stashPop = vi.fn(async () => ({ ok: true, error: null, conflicts: false }));
    const user = renderStashes({ stashApply, stashPop });
    const older = screen.getByTitle(/^wip: retry logic on dev -/);
    await user.pointer({ keys: '[MouseRight]', target: older });
    await user.click(await screen.findByRole('menuitem', { name: 'Apply stash' }));
    expect(stashApply).toHaveBeenCalledWith(1);
    await user.pointer({ keys: '[MouseRight]', target: older });
    await user.click(await screen.findByRole('menuitem', { name: 'Pop stash' }));
    expect(stashPop).toHaveBeenCalledWith(1);
  });

  it('drops a stash only after the confirm', async () => {
    const stashDrop = vi.fn(async () => ({ ok: true, error: null }));
    const user = renderStashes({ stashDrop });
    await user.pointer({
      keys: '[MouseRight]',
      target: screen.getByTitle(/^wip: token refresh retry -/),
    });
    await user.click(await screen.findByRole('menuitem', { name: 'Drop stash…' }));
    const confirm = await screen.findByRole('button', { name: 'Drop stash' });
    expect(stashDrop).not.toHaveBeenCalled();
    await user.click(confirm);
    await waitFor(() => expect(stashDrop).toHaveBeenCalledWith(0));
  });
});

/**
 * Local branch rows gain Rename… and Set upstream…;
 * remote rows do not - they are not ours to rename.
 */
describe('the PULL button', () => {
  // The count comes from the status's behind number, which the provider's
  // background fetch keeps current - no click needed to see new commits.
  it('shows how many commits the branch is behind its upstream', () => {
    render(
      <GitContext.Provider
        value={
          {
            ...gitStub(PROJECT, { setWorktree: vi.fn(), revealCommit: vi.fn() }),
            status: {
              repo: true,
              branch: 'main',
              files: [],
              ahead: 0,
              behind: 3,
              upstream: 'origin/main',
            },
          } as unknown as GitContextValue
        }
      >
        <ChangesDockPanel />
      </GitContext.Provider>,
    );
    expect(screen.getByTitle('PULL').textContent).toBe('PULL3');
  });
});

describe('branch actions', () => {
  const BRANCHES: GitRefs = {
    ...REFS,
    branches: [
      { name: 'main', current: true, upstream: 'origin/main', ahead: 0, behind: 0, gone: false },
      { name: 'dev', current: false, upstream: null, ahead: 0, behind: 0, gone: false },
    ],
    remotes: [{ name: 'origin', branches: ['main', 'dev'] }],
  };

  function renderBranches(spies: Partial<GitContextValue>) {
    render(
      <GitContext.Provider
        value={gitStub(
          PROJECT,
          { setWorktree: vi.fn(), revealCommit: vi.fn(), ...spies },
          BRANCHES,
        )}
      >
        <ChangesDockPanel />
      </GitContext.Provider>,
    );
    return userEvent.setup({ pointerEventsCheck: 0 });
  }

  it('renames a local branch, refusing a taken name first', async () => {
    const renameBranch = vi.fn(async () => ({ ok: true, error: null }));
    const user = renderBranches({ renameBranch });
    await user.pointer({ keys: '[MouseRight]', target: screen.getByTitle(/^dev -/) });
    await user.click(await screen.findByRole('menuitem', { name: 'Rename…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Rename branch' });
    const field = within(dialog).getByRole('textbox');
    await user.clear(field);
    await user.paste('main');
    expect(within(dialog).getByRole('alert').textContent).toBe(
      'A branch named main already exists.',
    );
    expect(within(dialog).getByRole('button', { name: 'Rename' })).toBeDisabled();
    await user.clear(field);
    await user.paste('Dev-Next');
    // Coined names are lowercased, like the New branch dialog's.
    await user.click(within(dialog).getByRole('button', { name: 'Rename' }));
    expect(renameBranch).toHaveBeenCalledWith('dev', 'dev-next');
  });

  it('sets the upstream from the remote branches', async () => {
    const setUpstream = vi.fn(async () => ({ ok: true, error: null }));
    const user = renderBranches({ setUpstream });
    await user.pointer({ keys: '[MouseRight]', target: screen.getByTitle(/^dev -/) });
    await user.click(await screen.findByRole('menuitem', { name: 'Set upstream…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Set upstream' });
    // The same-named remote branch is the guess.
    expect(within(dialog).getByRole('button', { name: 'Upstream branch' }).textContent).toContain(
      'origin/dev',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Set upstream' }));
    expect(setUpstream).toHaveBeenCalledWith('dev', 'origin/dev');
  });

  it('unsets an existing upstream', async () => {
    const setUpstream = vi.fn(async () => ({ ok: true, error: null }));
    const user = renderBranches({ setUpstream });
    await user.pointer({ keys: '[MouseRight]', target: screen.getByTitle(/^main -/) });
    await user.click(await screen.findByRole('menuitem', { name: 'Set upstream…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Set upstream' });
    await user.click(within(dialog).getByRole('button', { name: 'Unset upstream' }));
    expect(setUpstream).toHaveBeenCalledWith('main', null);
  });

  /** A drag from one row to another, carrying a dataTransfer jsdom lacks. */
  function dragOnto(source: HTMLElement, target: HTMLElement): { accepted: boolean } {
    const data = new Map<string, string>();
    const dataTransfer = {
      setData: (k: string, v: string) => data.set(k, v),
      getData: (k: string) => data.get(k) ?? '',
      effectAllowed: '',
      dropEffect: '',
    };
    fireEvent.dragStart(source, { dataTransfer });
    // fireEvent returns false once a handler called preventDefault - the
    // browser's signal that the row accepts the drop.
    const accepted = !fireEvent.dragOver(target, { dataTransfer });
    fireEvent.drop(target, { dataTransfer });
    fireEvent.dragEnd(source, { dataTransfer });
    return { accepted };
  }

  it('merges a remote branch dropped on a local one, switching to it first', async () => {
    const checkout = vi.fn(async () => ({ ok: true, error: null }));
    const merge = vi.fn(async () => ({
      ok: true,
      error: null,
      conflicts: true,
      upToDate: false,
      message: null,
    }));
    const requestMergeView = vi.fn();
    const user = renderBranches({ checkout, merge, requestMergeView });
    const { accepted } = dragOnto(
      screen.getByTitle(/^origin\/main -/),
      screen.getByTitle(/^dev -/),
    );
    expect(accepted).toBe(true);
    const dialog = await screen.findByRole('dialog', { name: 'Merge “origin/main” into “dev”?' });
    // Nothing runs before the confirm.
    expect(checkout).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Merge' }));
    await waitFor(() => expect(merge).toHaveBeenCalledWith('origin/main'));
    expect(checkout).toHaveBeenCalledWith('dev');
    expect(requestMergeView).toHaveBeenCalled();
  });

  it('refuses a drop on a remote branch, from a remote or a local row', () => {
    const merge = vi.fn();
    renderBranches({ merge });
    const remoteTarget = screen.getByTitle(/^origin\/dev -/);
    expect(dragOnto(screen.getByTitle(/^origin\/main -/), remoteTarget).accepted).toBe(false);
    expect(dragOnto(screen.getByTitle(/^dev -/), remoteTarget).accepted).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(merge).not.toHaveBeenCalled();
  });

  it('offers neither on a remote branch row', async () => {
    const user = renderBranches({});
    await user.pointer({ keys: '[MouseRight]', target: screen.getByTitle(/^origin\/dev -/) });
    expect(await screen.findByRole('menuitem', { name: 'New branch from here…' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Rename…' })).toBeNull();
  });
});

/**
 * The default section order (decided 2026-09-24): the branches first,
 * then the checkouts, then what the branches are for - LOCAL, REMOTE,
 * WORKTREES, MERGE REQUESTS, TASKS, STASHES, TAGS. The two middle sections
 * render only inside their providers, so this checks the ones around them.
 */
describe('section order', () => {
  it('reads LOCAL, REMOTE, WORKTREES, MERGE REQUESTS, TASKS, STASHES, TAGS', () => {
    const mrs = {
      context: {
        provider: 'gitlab',
        available: true,
        reason: null,
        login: 'emmaw',
        webBase: 'https://gitlab.com',
        projectRef: 'acme/production-pipeline',
        defaultBranch: 'main',
      },
      items: [],
      error: null,
      loading: false,
      selected: null,
      select: vi.fn(),
      refresh: vi.fn(),
    } as unknown as MergeRequestsValue;
    render(
      <GitContext.Provider
        value={gitStub(PROJECT, { setWorktree: vi.fn(), revealCommit: vi.fn() })}
      >
        <MergeRequestsContextValue.Provider value={mrs}>
          <ChangesDockPanel />
        </MergeRequestsContextValue.Provider>
      </GitContext.Provider>,
    );
    const order = ['LOCAL', 'REMOTE', 'WORKTREES', 'MERGE REQUESTS', 'TASKS', 'STASHES', 'TAGS'];
    const labels = order.map((l) => screen.getByText(l));
    for (let i = 1; i < labels.length; i++) {
      expect(
        labels[i - 1].compareDocumentPosition(labels[i]) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });
});

/**
 * Sections reorder by dragging their headers (dnd-kit, the app's sortable
 * look). The drag itself is the shared useSortableList; what this panel owns
 * is reading the saved order and keeping the header a working toggle.
 */
describe('reordering sections', () => {
  beforeEach(() => localStorage.clear());

  const DRAGGED = ['tags', 'stashes', 'local', 'remote', 'worktrees', 'mrs', 'tasks'];
  const shownSections = () =>
    [...document.querySelectorAll('[data-dock-section]')].map((el) =>
      el.getAttribute('data-dock-section'),
    );

  it('renders the order the user dragged the sections into', () => {
    localStorage.setItem(
      'double0-changes-sections',
      JSON.stringify(['tags', 'stashes', 'local', 'remote', 'worktrees', 'mrs', 'tasks']),
    );
    renderPanel(PROJECT);
    expect(shownSections()).toEqual(DRAGGED);
  });

  it('keeps the header a collapse toggle while it is also the drag handle', async () => {
    const user = userEvent.setup();
    renderPanel(PROJECT);
    expect(screen.getByTitle(/^main -/)).toBeTruthy();
    await user.click(screen.getByText('LOCAL'));
    expect(screen.queryByTitle(/^main -/)).toBeNull();
    await user.click(screen.getByText('LOCAL'));
    expect(screen.getByTitle(/^main -/)).toBeTruthy();
  });
});

/**
 * Collapsed sections and LOCAL folders are remembered per project
 * (lib/git/dock-collapse.ts). The panel unmounts whenever the user leaves the
 * Changes tool or switches session, and it used to keep this in useState -
 * every section the user closed came back open.
 */
describe('remembering what is collapsed', () => {
  beforeEach(() => {
    localStorage.clear();
    stubApi();
  });

  const FOLDERED: GitRefs = {
    ...REFS,
    branches: [
      ...REFS.branches,
      { name: 'feature/login', current: false, upstream: null, ahead: 0, behind: 0, gone: false },
    ],
  };

  function mount(projectId: string) {
    const value = {
      ...gitStub(PROJECT, { setWorktree: vi.fn(), revealCommit: vi.fn() }, FOLDERED),
      projectId,
    } as GitContextValue;
    return render(
      <GitContext.Provider value={value}>
        <ChangesDockPanel />
      </GitContext.Provider>,
    );
  }

  it('keeps a collapsed section and folder closed across a remount, per project', async () => {
    const user = userEvent.setup();
    const first = mount('project-a');
    expect(screen.getByTitle(/^feature\/login -/)).toBeTruthy();
    await user.click(screen.getByText('feature'));
    expect(screen.queryByTitle(/^feature\/login -/)).toBeNull();
    await user.click(screen.getByText('WORKTREES'));
    expect(screen.queryByTitle(new RegExp(`^${WORKTREE} -`))).toBeNull();
    first.unmount();

    // Back to the tool: both stay closed, LOCAL itself stays open.
    const again = mount('project-a');
    expect(screen.getByTitle(/^main -/)).toBeTruthy();
    expect(screen.queryByTitle(/^feature\/login -/)).toBeNull();
    expect(screen.queryByTitle(new RegExp(`^${WORKTREE} -`))).toBeNull();
    again.unmount();

    // Another project opens on the defaults.
    mount('project-b');
    expect(screen.getByTitle(/^feature\/login -/)).toBeTruthy();
    expect(screen.getByTitle(new RegExp(`^${WORKTREE} -`))).toBeTruthy();
  });
});
