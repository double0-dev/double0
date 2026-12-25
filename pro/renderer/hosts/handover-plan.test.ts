import { describe, expect, it } from 'vitest';
import {
  conversationMode,
  defaultRemoveWorktree,
  handoverBlockers,
  handoverSteps,
  mapIntoWorktree,
  moveLabel,
  moveTargets,
  normalizeRemote,
  pickTargetProject,
  repoNameOf,
  sameRemote,
  worktreeFolderFor,
  type HandoverInput,
  type Machine,
} from './handover-plan';

const LAPTOP: Machine = { hostId: null, label: 'This computer', connected: true };
const BOX: Machine = { hostId: 'h1', label: 'build-box', connected: true };
const ORIGIN = 'git@github.com:acme/production-pipeline.git';

const project = (over: Partial<{ id: string; path: string; originUrl: string | null }> = {}) => ({
  id: 'p2',
  name: 'production-pipeline',
  path: '/home/emmaw/production-pipeline',
  originUrl: 'https://github.com/acme/production-pipeline',
  ...over,
});

/** Laptop to build-box, everything in order. */
const input = (over: Partial<HandoverInput> = {}): HandoverInput => ({
  source: LAPTOP,
  target: BOX,
  status: 'idle',
  busy: false,
  folder: '/Users/emmaw/acme/.worktree/login-fix',
  git: {
    repoRoot: '/Users/emmaw/acme/.worktree/login-fix',
    branch: 'login-fix',
    dirty: true,
    originUrl: ORIGIN,
  },
  targetProjects: [project()],
  worktreePath: '/Users/emmaw/acme/.worktree/login-fix',
  targetCheckedOutAt: null,
  ...over,
});

const codes = (i: HandoverInput) => handoverBlockers(i).map((b) => b.code);

describe('normalizeRemote / sameRemote', () => {
  it('reads every spelling of one repo the same', () => {
    const forms = [
      'git@github.com:acme/production-pipeline.git',
      'ssh://git@github.com/acme/production-pipeline',
      'ssh://git@GitHub.com:22/acme/production-pipeline.git',
      'https://github.com/acme/production-pipeline.git',
      'https://emmaw@github.com/acme/production-pipeline/',
    ];
    for (const f of forms) expect(normalizeRemote(f)).toBe('github.com/acme/production-pipeline');
    expect(sameRemote(forms[0], forms[3])).toBe(true);
  });

  it('keeps the path case and tells repos apart', () => {
    expect(sameRemote(ORIGIN, 'git@github.com:acme/Production-Pipeline.git')).toBe(false);
    expect(sameRemote(ORIGIN, 'git@gitlab.com:acme/production-pipeline.git')).toBe(false);
  });

  it('is no remote for a local folder, a Windows drive or nothing', () => {
    expect(normalizeRemote('/srv/git/acme.git')).toBeNull();
    expect(normalizeRemote('C:\\git\\acme')).toBeNull();
    expect(normalizeRemote(null)).toBeNull();
    // Two unknowns are not the same repo.
    expect(sameRemote(null, null)).toBe(false);
  });

  it('names a repo by its path', () => {
    expect(repoNameOf(ORIGIN)).toBe('acme/production-pipeline');
    expect(repoNameOf(null)).toBe('this repository');
  });
});

describe('moveTargets / moveLabel', () => {
  it('offers every machine with a project both ways, and every host from this computer', () => {
    const other: Machine = { hostId: 'h2', label: 'mac-mini', connected: false };
    const machines = [LAPTOP, BOX, other];
    // From the laptop: every host - mac-mini has no project yet, and the
    // dialog offers to clone the repo there or add a folder.
    expect(moveTargets(null, machines, [null, 'h1'])).toEqual([BOX, other]);
    // From build-box: back to this computer.
    expect(moveTargets('h1', machines, [null, 'h1'])).toEqual([LAPTOP]);
    expect(moveTargets('h1', machines, ['h1'])).toEqual([]);
    expect(moveTargets(null, machines, [null])).toEqual([BOX, other]);
  });

  it('labels the move by the target', () => {
    expect(moveLabel(BOX)).toBe('Move to build-box');
    expect(moveLabel(LAPTOP)).toBe('Move to this computer');
  });
});

describe('handoverBlockers', () => {
  it('lets a ready move through, laptop to server and back', () => {
    expect(handoverBlockers(input())).toEqual([]);
    expect(
      handoverBlockers(
        input({
          source: BOX,
          target: LAPTOP,
          folder: '/home/emmaw/acme/.worktree/login-fix',
          targetProjects: [project({ path: '/Users/emmaw/acme' })],
        }),
      ),
    ).toEqual([]);
  });

  it('moves only a session with its own worktree, never the default branch, never onto a checked-out one', () => {
    // A session in the project folder is on the project's checkout - often main.
    expect(codes(input({ worktreePath: null }))).toEqual(['no-worktree']);
    const onMain = input({
      git: {
        repoRoot: '/Users/emmaw/acme/.worktree/login-fix',
        branch: 'main',
        dirty: true,
        originUrl: ORIGIN,
        defaultBranch: 'main',
      },
    });
    expect(codes(onMain)).toEqual(['default-branch']);
    expect(handoverBlockers(onMain)[0].reason).toContain('main');
    // Checked out on the target already: known before anything is pushed.
    const held = input({ targetCheckedOutAt: '/home/emmaw/acme/.worktree/login-fix' });
    expect(codes(held)).toEqual(['checked-out']);
    expect(handoverBlockers(held)[0].reason).toContain('/home/emmaw/acme/.worktree/login-fix');
    expect(handoverBlockers(held)[0].reason).toContain('build-box');
  });

  /**
   * A session in the project folder on main, with main checked out on the
   * target, showed three refusals for that one cause (e2e, 2026-10-31): the
   * branch is the project checkout's, so default-branch / checked-out only
   * restate it.
   */
  it('names only the root cause for a session with no worktree of its own', () => {
    const inFolder = input({
      worktreePath: null,
      folder: '/Users/emmaw/acme',
      git: {
        repoRoot: '/Users/emmaw/acme',
        branch: 'main',
        dirty: false,
        originUrl: ORIGIN,
        defaultBranch: 'main',
      },
      targetCheckedOutAt: '/home/emmaw/production-pipeline',
    });
    expect(codes(inFolder)).toEqual(['no-worktree']);
    expect(
      codes({ ...inFolder, git: { ...(inFolder.git as object), branch: null } as never }),
    ).toEqual(['no-worktree']);
    // What the target lacks is another cause and still shows.
    expect(codes({ ...inFolder, targetProjects: [] })).toEqual(['no-worktree', 'no-project']);
  });

  it('refuses a Windows computer on either side, and only this computer counts', () => {
    expect(codes(input({ localIsWindows: true }))).toEqual(['windows']);
    expect(codes(input({ localIsWindows: true, source: BOX, target: LAPTOP }))).toEqual([
      'windows',
    ]);
    expect(codes(input({ localIsWindows: false }))).toEqual([]);
  });

  it('waits for a working or waiting agent', () => {
    expect(codes(input({ status: 'active' }))).toEqual(['busy']);
    expect(codes(input({ status: 'needs-input' }))).toEqual(['busy']);
    expect(codes(input({ busy: true }))).toEqual(['busy']);
    expect(handoverBlockers(input({ status: 'active' }))[0].reason).toMatch(/until it is idle/);
    // Finished reads as done working.
    expect(codes(input({ status: 'finished' }))).toEqual([]);
  });

  /** A plain shell session has no agent: the refusal called its `npm run dev` "the agent". */
  it('words the busy refusal for what is running', () => {
    const reason = (over: Partial<HandoverInput>) => handoverBlockers(input(over))[0].reason;
    expect(reason({ busy: true, busyWhat: 'program' })).toBe(
      'A program is still running in a terminal of this session - wait until it finishes or stop it, then move the session.',
    );
    expect(reason({ status: 'active', busyWhat: 'program' })).not.toMatch(/agent/i);
    expect(reason({ status: 'needs-input', busyWhat: 'agent' })).toMatch(
      /^The agent is waiting for your answer/,
    );
    expect(reason({ status: 'active', busyWhat: 'agent' })).toMatch(/^The agent is still working/);
  });

  it('needs both machines connected, naming each', () => {
    const down = { ...BOX, connected: false };
    const toDown = handoverBlockers(input({ target: down }));
    expect(toDown).toEqual([{ code: 'target-down', reason: 'build-box is not connected.' }]);
    const fromDown = handoverBlockers(
      input({ source: down, target: LAPTOP, git: { error: 'Host is unreachable' } }),
    );
    // The source's git is unknown while it is away - not "not a repository".
    expect(fromDown.map((b) => b.code)).toEqual(['source-down']);
  });

  it('refuses a move to the machine it is on', () => {
    expect(codes(input({ target: LAPTOP }))).toEqual(['same-machine']);
  });

  it('needs a folder in a repository on a branch with an origin', () => {
    expect(codes(input({ folder: null }))).toEqual(['no-folder']);
    expect(codes(input({ git: { error: 'Not a git repository' } }))).toEqual(['not-repo']);
    expect(
      codes(input({ git: { repoRoot: '/r', branch: null, dirty: false, originUrl: ORIGIN } })),
    ).toEqual(['detached']);
    expect(
      codes(input({ git: { repoRoot: '/r', branch: 'login-fix', dirty: false, originUrl: null } })),
    ).toEqual(['no-origin']);
  });

  it('needs a project for the same repository on the target', () => {
    const blockers = handoverBlockers(
      input({ targetProjects: [project({ originUrl: 'git@github.com:acme/other.git' })] }),
    );
    expect(blockers).toEqual([
      {
        code: 'no-project',
        reason: 'Add a project for acme/production-pipeline on build-box first.',
      },
    ]);
    expect(codes(input({ source: BOX, target: LAPTOP, targetProjects: [] }))).toEqual([
      'no-project',
    ]);
    expect(
      handoverBlockers(input({ source: BOX, target: LAPTOP, targetProjects: [] }))[0].reason,
    ).toBe('Add a project for acme/production-pipeline on this computer first.');
  });

  it('lists every blocker at once', () => {
    expect(
      codes(
        input({
          status: 'active',
          target: { ...BOX, connected: false },
          targetProjects: [],
        }),
      ),
    ).toEqual(['busy', 'target-down', 'no-project']);
  });
});

describe('pickTargetProject', () => {
  it('takes the first project with the same origin', () => {
    const a = project({ id: 'a', originUrl: 'git@github.com:acme/other.git' });
    const b = project({ id: 'b' });
    expect(pickTargetProject(ORIGIN, [a, b])?.id).toBe('b');
    expect(pickTargetProject(ORIGIN, [a])).toBeNull();
  });
});

describe('conversationMode / handoverSteps', () => {
  it('moves a Claude conversation, says code only for Codex and OpenCode', () => {
    expect(conversationMode('claude --model opus')).toEqual({ mode: 'move', agent: null });
    expect(conversationMode('claude-personal')).toEqual({ mode: 'move', agent: null });
    expect(conversationMode('/usr/local/bin/codex')).toEqual({ mode: 'agent', agent: 'Codex' });
    expect(conversationMode('opencode')).toEqual({ mode: 'agent', agent: 'OpenCode' });
    expect(conversationMode('')).toEqual({ mode: 'none', agent: null });
    expect(conversationMode(null)).toEqual({ mode: 'none', agent: null });
  });

  it('lists the six steps with the machines named, both directions', () => {
    const there = handoverSteps({
      source: LAPTOP,
      target: BOX,
      branch: 'login-fix',
      dirty: true,
      startCommand: 'claude',
    });
    expect(there.map((s) => s.id)).toEqual([
      'commit',
      'push',
      'worktree',
      'conversation',
      'open',
      'archive',
    ]);
    expect(there.map((s) => s.title)).toEqual([
      'Commit the changes on this computer',
      'Push login-fix from this computer',
      'Fetch login-fix into a worktree on build-box',
      'Copy the conversation to build-box',
      'Open the session on build-box',
      'Archive the session on this computer',
    ]);
    expect(there.every((s) => s.skip === null)).toBe(true);
    const back = handoverSteps({
      source: BOX,
      target: LAPTOP,
      branch: 'login-fix',
      dirty: false,
      startCommand: 'codex',
    });
    expect(back[0]).toMatchObject({
      title: 'Commit the changes on build-box',
      skip: 'Nothing to commit',
    });
    expect(back[3].skip).toMatch(/^Codex conversations are not moved yet/);
    expect(back[4].title).toBe('Open the session on this computer');
  });
});

describe('paths and the worktree tick', () => {
  it('keeps a subfolder session in the same place inside the new worktree', () => {
    expect(
      mapIntoWorktree(
        '/Users/emmaw/acme/wt/web',
        '/Users/emmaw/acme/wt',
        '/home/emmaw/acme/.worktree/x',
      ),
    ).toBe('/home/emmaw/acme/.worktree/x/web');
    expect(mapIntoWorktree('/a/wt', '/a/wt/', '/b/x')).toBe('/b/x');
    expect(mapIntoWorktree('C:\\acme\\wt\\web', 'C:\\acme\\wt', '/home/emmaw/x')).toBe(
      '/home/emmaw/x/web',
    );
    expect(mapIntoWorktree('/home/emmaw/x/web', '/home/emmaw/x', 'C:\\acme\\wt')).toBe(
      'C:\\acme\\wt\\web',
    );
    // A folder outside the source worktree lands at the target's root.
    expect(mapIntoWorktree('/elsewhere', '/a/wt', '/b/x')).toBe('/b/x');
  });

  it('flattens a nested branch name into one worktree folder', () => {
    expect(worktreeFolderFor('emma/login-fix')).toBe('emma-login-fix');
  });

  it('ticks "remove the worktree" only after a push that left nothing behind', () => {
    expect(defaultRemoveWorktree({ pushed: true, clean: true })).toBe(true);
    expect(defaultRemoveWorktree({ pushed: true, clean: false })).toBe(false);
    expect(defaultRemoveWorktree(null)).toBe(false);
  });
});
