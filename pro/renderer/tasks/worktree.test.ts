import { describe, expect, it } from 'vitest';
import { describeBranchChoice, describeWorktreeChoice } from './worktree';

const PROJECT = '/Users/emmaw/code/production-pipeline';

const choice = (
  over: Partial<Parameters<typeof describeWorktreeChoice>[0]> = {},
): ReturnType<typeof describeWorktreeChoice> =>
  describeWorktreeChoice({
    checked: true,
    inRepo: true,
    title: 'Fix auth token refresh loop',
    path: null,
    projectPath: PROJECT,
    ...over,
  });

describe('describeWorktreeChoice', () => {
  it('names the worktree the session will land in when ticked', () => {
    // The hint has to match what launchSession actually creates
    // (`<repo>/.worktree/<sanitized name>`) - a hint that only approximates it
    // is worse than none, since it's the user's only preview of the branch.
    expect(choice()).toEqual({ hint: '.worktree/fix-auth-token-refresh-loop', disabled: false });
  });

  it('names the folder the session runs in when unticked', () => {
    expect(choice({ checked: false })).toEqual({
      hint: 'runs in production-pipeline',
      disabled: false,
    });
  });

  it('shows the picked sub-folder, not the project, when unticked', () => {
    expect(choice({ checked: false, path: `${PROJECT}/api` }).hint).toBe(
      'runs in production-pipeline/api',
    );
  });

  it('locks the tick when the working folder is in no repository', () => {
    // There is nothing to branch from, so the choice isn't the user's to make -
    // and `disabled` is what makes the row read unticked regardless of the
    // stored preference.
    expect(choice({ inRepo: false })).toEqual({ hint: 'not a git repository', disabled: true });
    expect(choice({ inRepo: false, checked: false }).disabled).toBe(true);
  });

  it('stays optimistic while the repo probe is still running', () => {
    // `null` is "not known yet". Treating it as false would flash
    // "not a git repository" every time the dialog opens.
    expect(choice({ inRepo: null })).toEqual({
      hint: '.worktree/fix-auth-token-refresh-loop',
      disabled: false,
    });
  });

  it('asks for a title when it yields no usable branch name', () => {
    // sanitizeWorktreeName strips everything here, and launchSession would
    // refuse the launch with an error dialog - say it up front instead.
    expect(choice({ title: '///' }).hint).toBe('name the task to name the branch');
  });

  it('falls back to a generic folder phrase with no project to name', () => {
    expect(choice({ checked: false, path: null, projectPath: null }).hint).toBe(
      'runs in the working folder',
    );
  });
});

describe('describeBranchChoice', () => {
  const branch = (
    over: Partial<Parameters<typeof describeBranchChoice>[0]> = {},
  ): ReturnType<typeof describeBranchChoice> =>
    describeBranchChoice({
      checked: true,
      inRepo: true,
      title: 'Fix auth token refresh loop',
      ...over,
    });

  it('names the branch launchSession will switch to when ticked', () => {
    // Same sanitizer as the worktree branch, so both options preview the
    // exact name `git switch -c` gets.
    expect(branch()).toEqual({ hint: 'new branch fix-auth-token-refresh-loop', disabled: false });
  });

  it('says the folder keeps its branch when unticked', () => {
    expect(branch({ checked: false })).toEqual({
      hint: 'stays on the checked-out branch',
      disabled: false,
    });
  });

  it('locks the tick when the working folder is in no repository', () => {
    expect(branch({ inRepo: false })).toEqual({ hint: 'not a git repository', disabled: true });
  });

  it('stays optimistic while the repo probe is still running', () => {
    expect(branch({ inRepo: null }).disabled).toBe(false);
  });

  it('asks for a title when it yields no usable branch name', () => {
    expect(branch({ title: '///' }).hint).toBe('name the task to name the branch');
  });
});
