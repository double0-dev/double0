import { describe, expect, it } from 'vitest';
import type { IntegrationStates } from '../integrations/state';
import {
  cloneEntryFor,
  cloneOutcome,
  defaultCloneFolder,
  filterRepoGroups,
  type CloneRepoTarget,
  type HostedRepo,
  type RepoGroup,
} from './clone-repo';

const target: CloneRepoTarget = {
  projectId: 'p1',
  projectFolder: '/work/acme',
  folder: '/work/acme',
  worktree: false,
};

const states = (github: boolean, gitlab: boolean): IntegrationStates =>
  ({
    github: { connected: github },
    gitlab: { connected: gitlab },
  }) as unknown as IntegrationStates;

describe('cloneEntryFor', () => {
  it('offers Clone with the connected providers', () => {
    expect(cloneEntryFor({ target, gitError: false, states: states(true, true) })).toEqual({
      kind: 'clone',
      providers: ['github', 'gitlab'],
    });
    expect(cloneEntryFor({ target, gitError: false, states: states(false, true) })).toEqual({
      kind: 'clone',
      providers: ['gitlab'],
    });
  });

  it('sends the user to connect an account when none is', () => {
    expect(cloneEntryFor({ target, gitError: false, states: states(false, false) })).toEqual({
      kind: 'connect',
    });
    // Still loading counts as none connected - the button reads "connect"
    // for a beat rather than not showing at all.
    expect(cloneEntryFor({ target, gitError: false, states: null })).toEqual({ kind: 'connect' });
  });

  it('offers nothing where a clone has no place', () => {
    // A torn-off window (no target), a worktree whose folder is gone, git failing.
    expect(
      cloneEntryFor({ target: null, gitError: false, states: states(true, false) }),
    ).toBeNull();
    expect(
      cloneEntryFor({
        target: { ...target, worktree: true },
        gitError: false,
        states: states(true, false),
      }),
    ).toBeNull();
    expect(cloneEntryFor({ target, gitError: true, states: states(true, false) })).toBeNull();
  });
});

const repo = (owner: string, name: string, description: string | null = null): HostedRepo => ({
  provider: 'github',
  repoPath: `${owner}/${name}`,
  folderName: name,
  displayName: name,
  owner,
  description,
  private: false,
  archived: false,
  webUrl: null,
  updatedAt: null,
});

describe('filterRepoGroups', () => {
  const groups: RepoGroup[] = [
    { owner: 'emmaw', personal: true, repos: [repo('emmaw', 'notes')] },
    {
      owner: 'acme',
      personal: false,
      repos: [repo('acme', 'production-pipeline'), repo('acme', 'web', 'Marketing site')],
    },
  ];

  it('keeps everything for an empty query', () => {
    expect(filterRepoGroups(groups, '  ')).toBe(groups);
  });

  it('matches name, owner path and description, and drops emptied groups', () => {
    expect(filterRepoGroups(groups, 'PIPE').map((g) => g.repos.map((r) => r.repoPath))).toEqual([
      ['acme/production-pipeline'],
    ]);
    expect(filterRepoGroups(groups, 'acme/').flatMap((g) => g.repos)).toHaveLength(2);
    expect(filterRepoGroups(groups, 'marketing')[0].repos[0].repoPath).toBe('acme/web');
  });
});

describe('cloneOutcome', () => {
  it('refreshes when the clone landed in the folder Changes reads', () => {
    expect(cloneOutcome('/work/acme/', target)).toBe('refresh');
  });

  it('picks a child repo right under the project folder', () => {
    expect(cloneOutcome('/work/acme/production-pipeline', target)).toBe('child');
  });

  it('makes a project of anything deeper or elsewhere', () => {
    // Child repos are found one level down only.
    expect(cloneOutcome('/work/acme/libs/web', target)).toBe('new-project');
    expect(cloneOutcome('/work/other/web', target)).toBe('new-project');
    // A sibling sharing the prefix is not the project.
    expect(cloneOutcome('/work/acme-2/web', target)).toBe('new-project');
  });

  it('compares Windows paths whatever their separators', () => {
    const win = { folder: 'C:\\work\\acme', projectFolder: 'C:\\work\\acme' };
    expect(cloneOutcome('C:\\work\\acme\\web', win)).toBe('child');
    expect(cloneOutcome('C:\\work\\acme', win)).toBe('refresh');
  });

  it('refreshes a subfolder-rooted session cloned in place', () => {
    const rooted = { ...target, folder: '/work/acme/apps' };
    expect(cloneOutcome('/work/acme/apps', rooted)).toBe('refresh');
    // The project folder above it became the checkout the session sits in.
    expect(cloneOutcome('/work/acme', rooted)).toBe('refresh');
    expect(cloneOutcome('/work/acme/apps/web', rooted)).toBe('new-project');
  });
});

describe('cloneEntryFor in the dock header', () => {
  it('stays for a worktree and a failing git - it never clones into the view’s folder', () => {
    const header = { gitError: true, states: states(true, false), place: 'header' as const };
    expect(cloneEntryFor({ ...header, target: { ...target, worktree: true } })).toEqual({
      kind: 'clone',
      providers: ['github'],
    });
    expect(cloneEntryFor({ ...header, target: null })).toBeNull();
    expect(cloneEntryFor({ ...header, states: states(false, false), target })).toEqual({
      kind: 'connect',
    });
  });
});

describe('cloneEntryFor on a remote project', () => {
  // With no way to clone onto the host, an entry would have
  // cloned on this machine at the host's path. Still so with remote sessions
  // off (main refuses every host then).
  it('offers neither Clone nor Connect while remote sessions are off', () => {
    const remote = { ...target, hostId: 'build-box' };
    for (const place of ['empty', 'header'] as const) {
      expect(
        cloneEntryFor({ target: remote, gitError: false, states: states(true, true), place }),
      ).toBeNull();
      expect(
        cloneEntryFor({ target: remote, gitError: false, states: states(false, false), place }),
      ).toBeNull();
    }
    // This machine's project keeps its entry.
    expect(
      cloneEntryFor({ target: { ...target, hostId: null }, gitError: false, states: null }),
    ).toEqual({ kind: 'connect' });
  });

  // The clone runs on the host, so the entry is back - under the
  // same rules as a local project.
  it('offers the entry once clones can run on the host', () => {
    const remote = { ...target, hostId: 'build-box' };
    expect(
      cloneEntryFor({
        target: remote,
        gitError: false,
        states: states(true, false),
        remoteClones: true,
      }),
    ).toEqual({ kind: 'clone', providers: ['github'] });
    expect(
      cloneEntryFor({
        target: remote,
        gitError: false,
        states: states(false, false),
        place: 'header',
        remoteClones: true,
      }),
    ).toEqual({ kind: 'connect' });
    expect(
      cloneEntryFor({
        target: { ...remote, worktree: true },
        gitError: false,
        states: states(true, true),
        remoteClones: true,
      }),
    ).toBeNull();
  });
});

describe('defaultCloneFolder', () => {
  it('starts in the folder Changes reads while it is no repo', () => {
    expect(defaultCloneFolder({ target, folderIsRepo: false, hasChildRepos: false })).toBe(
      '/work/acme',
    );
  });

  it('starts in the project folder of a folder-of-repos project, so the clone joins its picker', () => {
    const inRepo = { ...target, folder: '/work/acme/api' };
    expect(defaultCloneFolder({ target: inRepo, folderIsRepo: true, hasChildRepos: true })).toBe(
      '/work/acme',
    );
  });

  it('starts beside a project that is a checkout itself - never inside the open repo', () => {
    expect(defaultCloneFolder({ target, folderIsRepo: true, hasChildRepos: false })).toBe('/work');
    // A worktree session of that project lands beside the project too.
    const worktree = { ...target, folder: '/work/acme/.worktree/fix-login' };
    expect(defaultCloneFolder({ target: worktree, folderIsRepo: true, hasChildRepos: false })).toBe(
      '/work',
    );
  });
});
