import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import type { AgentSession } from '@renderer/lib/collections';

const { projects, rows, update, launch, busy, hosts, statuses } = vi.hoisted(() => ({
  projects: [] as Record<string, unknown>[],
  /** The live agent_sessions rows (empty = the caller's copy is all there is). */
  rows: [] as { id: string }[],
  update: vi.fn(),
  launch: vi.fn(async (o: { id?: string }): Promise<string | null> => o.id ?? null),
  busy: vi.fn((): string | null => null),
  hosts: [] as { id: string; label: string }[],
  statuses: {} as Record<string, { state: string }>,
}));
vi.mock('@renderer/lib/collections', () => ({
  projectsCollection: {
    get: (id: string) => projects.find((p) => p.id === id),
    get toArray() {
      return projects;
    },
  },
  agentSessionsCollection: {
    get: (id: string) => rows.find((r) => r.id === id),
    update: (id: string, fn: (d: Record<string, unknown>) => void) => {
      const draft: Record<string, unknown> = {};
      fn(draft);
      update(id, draft);
    },
  },
}));
vi.mock('@renderer/lib/session/launch-session', () => ({ launchSession: launch }));
vi.mock('./hosts-store', () => ({ getHosts: () => hosts }));
vi.mock('@renderer/lib/hosts/host-status', () => ({
  getHostStatus: (id: string) => statuses[id] ?? null,
}));
vi.mock('@renderer/lib/session/worktree-delete', async (orig) => ({
  ...(await orig<typeof import('@renderer/lib/session/worktree-delete')>()),
  sessionBusyStatus: busy,
}));

import { HandoverRun, prepareHandover } from './handover';

const ORIGIN = 'git@github.com:acme/production-pipeline.git';
const SID = '0b9d7a8e-3c1f-4f2a-9e6d-5a4b3c2d1e0f';
const NEW = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const LAPTOP_WT = '/Users/emmaw/acme/.worktree/login-fix';
const BOX_REPO = '/home/emmaw/acme';

const session = (over: Partial<AgentSession> = {}): AgentSession =>
  ({
    id: SID,
    label: 'Fix login',
    detail: '',
    agent: 'Claude',
    startCommand: 'claude',
    runOnNewTerminal: true,
    autoNamed: false,
    status: 'idle',
    worktreePath: LAPTOP_WT,
    rootPath: null,
    sortOrder: 0,
    projectId: 'p-laptop',
    ownerId: '00000000-0000-4000-8000-000000000000',
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  }) as AgentSession;

type Api = ReturnType<typeof apiStub>;
function apiStub() {
  return stubApi({
    handover: {
      inspect: vi.fn(async (path: string) =>
        path === BOX_REPO
          ? {
              repoRoot: BOX_REPO,
              branch: 'main',
              dirty: false,
              originUrl: 'https://github.com/acme/production-pipeline',
              head: 'b',
              machine: 'build-box',
            }
          : {
              repoRoot: LAPTOP_WT,
              branch: 'login-fix',
              dirty: true,
              originUrl: ORIGIN,
              head: 'a',
              machine: 'emmas-laptop',
            },
      ),
      commitPush: vi.fn(async (): Promise<Record<string, unknown>> => ({
        committed: true,
        pushed: true,
        clean: true,
        head: 'c',
      })),
      prepareTarget: vi.fn(
        async (_r: string, _b: string, path: string): Promise<Record<string, unknown>> => ({
          worktreePath: path,
          head: 'c',
        }),
      ),
      transcript: vi.fn(async (): Promise<Record<string, unknown>> => ({
        ok: true,
        claudeSessionId: SID,
        bytes: 10,
      })),
      targetCheck: vi.fn(async (): Promise<Record<string, unknown>> => ({ checkedOutAt: null })),
      endSource: vi.fn(async (): Promise<Record<string, unknown>> => ({ ended: [] })),
    },
    git: { worktreeRemove: vi.fn(async () => ({ ok: true })) },
    // The target's origins, in one read.
    projects: {
      origins: vi.fn(async (_hostId: string | null, paths: string[]) => ({
        origins: paths.map((path) => originOf(path)),
      })),
    },
  });
}

/** What `projects:origins` says of each folder on build-box. */
const boxOrigins: Record<
  string,
  {
    root: string | null;
    origin: string | null;
    children?: { path: string; branch: string | null; origin: string | null }[];
  }
> = {};
function originOf(path: string) {
  const o = boxOrigins[path];
  return {
    path,
    root: o?.root ?? null,
    branch: o?.root ? 'main' : null,
    origin: o?.origin ?? null,
    children: o?.children ?? [],
  };
}

let api: Api;

beforeEach(() => {
  update.mockClear();
  launch.mockClear();
  busy.mockReset();
  busy.mockReturnValue(null);
  rows.length = 0;
  projects.length = 0;
  projects.push(
    {
      id: 'p-laptop',
      name: 'acme',
      path: '/Users/emmaw/acme',
      hostId: null,
      worktreeCopyPaths: [],
    },
    { id: 'p-box', name: 'acme', path: BOX_REPO, hostId: 'h1', worktreeCopyPaths: [] },
  );
  hosts.length = 0;
  hosts.push({ id: 'h1', label: 'build-box' });
  for (const k of Object.keys(statuses)) delete statuses[k];
  statuses.h1 = { state: 'connected' };
  for (const k of Object.keys(boxOrigins)) delete boxOrigins[k];
  boxOrigins[BOX_REPO] = { root: BOX_REPO, origin: 'https://github.com/acme/production-pipeline' };
  window.localStorage.clear();
  api = apiStub();
});

async function ready(s = session()) {
  const p = await prepareHandover(s, 'h1');
  if (!p.ok) throw new Error(`blocked: ${JSON.stringify(p.blockers)}`);
  return new HandoverRun(p.ctx, NEW);
}

describe('prepareHandover', () => {
  it('reads both sides and picks the target project by origin', async () => {
    const p = await prepareHandover(session(), 'h1');
    expect(p.ok && p.ctx).toMatchObject({
      folder: LAPTOP_WT,
      target: { hostId: 'h1', label: 'build-box', connected: true },
      targetProject: { id: 'p-box' },
      targetRepoRoot: BOX_REPO,
      git: { branch: 'login-fix', dirty: true },
    });
  });

  it('refuses while the agent works, before anything changes', async () => {
    busy.mockReturnValue('running');
    const p = await prepareHandover(session(), 'h1');
    expect(p.ok ? [] : p.blockers.map((b) => b.code)).toEqual(['busy']);
    expect(api.handover.commitPush).not.toHaveBeenCalled();
  });

  /**
   * The dialog keeps the session it opened with; "Check again" after the agent
   * went idle read that copy's `active` forever (e2e, 2026-10-31).
   */
  it('reads the live row on every check, never the copy it was handed', async () => {
    const opened = session({ status: 'active' });
    rows.push(opened);
    const first = await prepareHandover(opened, 'h1');
    expect(first.ok ? [] : first.blockers.map((b) => b.code)).toEqual(['busy']);
    rows[0] = session({ status: 'idle' });
    const again = await prepareHandover(opened, 'h1');
    expect(again.ok).toBe(true);
    expect(again.ok && again.ctx.session.status).toBe('idle');
  });

  it('calls a busy plain shell session a running program, not an agent', async () => {
    busy.mockReturnValue('running');
    const p = await prepareHandover(session({ startCommand: null, agent: 'Terminal' }), 'h1');
    expect(p.ok ? '' : p.blockers[0].reason).toMatch(/^A program is still running/);
  });

  it('asks the target nothing about a session in the project folder - that alone refuses it', async () => {
    const p = await prepareHandover(session({ worktreePath: null }), 'h1');
    expect(p.ok ? [] : p.blockers.map((b) => b.code)).toEqual(['no-worktree']);
    expect(api.handover.targetCheck).not.toHaveBeenCalled();
  });

  it('finds the branch checked out on the target BEFORE anything is committed or pushed', async () => {
    api.handover.targetCheck.mockResolvedValueOnce({
      checkedOutAt: `${BOX_REPO}/.worktree/login-fix`,
    });
    const p = await prepareHandover(session(), 'h1');
    expect(api.handover.targetCheck).toHaveBeenCalledWith(BOX_REPO, 'login-fix');
    expect(p.ok ? [] : p.blockers.map((b) => b.code)).toEqual(['checked-out']);
    expect(api.handover.commitPush).not.toHaveBeenCalled();
  });

  it('refuses a session with no worktree of its own - it would commit on the project checkout', async () => {
    const p = await prepareHandover(session({ worktreePath: null }), 'h1');
    expect(p.ok ? [] : p.blockers.map((b) => b.code)).toContain('no-worktree');
  });

  it('never asks a disconnected target anything and says it is down', async () => {
    statuses.h1 = { state: 'unreachable' };
    const p = await prepareHandover(session(), 'h1');
    expect(p.ok ? [] : p.blockers.map((b) => b.code)).toEqual(['target-down', 'no-project']);
    expect(api.handover.inspect).not.toHaveBeenCalledWith(BOX_REPO);
    expect(api.projects.origins).not.toHaveBeenCalled();
  });

  it("reads the target's origins in one call, never a per-project inspect", async () => {
    projects.push({ id: 'p-tools', name: 'tools', path: '/home/emmaw/tools', hostId: 'h1' });
    boxOrigins['/home/emmaw/tools'] = {
      root: '/home/emmaw/tools',
      origin: 'git@github.com:acme/tools.git',
    };
    const p = await prepareHandover(session(), 'h1');
    expect(p.ok && p.ctx.targetProject.id).toBe('p-box');
    expect(api.projects.origins).toHaveBeenCalledTimes(1);
    expect(api.projects.origins).toHaveBeenCalledWith('h1', [BOX_REPO, '/home/emmaw/tools']);
    expect(api.handover.inspect).not.toHaveBeenCalledWith(BOX_REPO);
  });

  it('asks which project when several on the target are the repository, then remembers the pick', async () => {
    // A second clone of the same repo on build-box: never an
    // automatic pick - the first match used to win silently.
    const SECOND = '/home/emmaw/src/acme-review';
    projects.push({ id: 'p-box-2', name: 'acme review', path: SECOND, hostId: 'h1' });
    boxOrigins[SECOND] = { root: SECOND, origin: ORIGIN };
    const asked = await prepareHandover(session(), 'h1');
    expect(asked.ok).toBe(false);
    if (asked.ok) return;
    expect(asked.blockers).toEqual([]);
    expect(asked.choices?.map((c) => c.projectId)).toEqual(['p-box', 'p-box-2']);
    expect(api.handover.targetCheck).not.toHaveBeenCalled();
    expect(api.handover.commitPush).not.toHaveBeenCalled();

    const p = await prepareHandover(session(), 'h1', { projectId: 'p-box-2', repoPath: null });
    expect(p.ok && p.ctx).toMatchObject({
      targetProject: { id: 'p-box-2' },
      targetRepoRoot: SECOND,
    });
    expect(api.handover.targetCheck).toHaveBeenCalledWith(SECOND, 'login-fix');
    // Next time the remembered pick is used while it still matches.
    const again = await prepareHandover(session(), 'h1');
    expect(again.ok && again.ctx.targetProject.id).toBe('p-box-2');
  });

  it('finds the repository as a child of a folder-of-repos project and roots there', async () => {
    boxOrigins[BOX_REPO] = {
      root: null,
      origin: null,
      children: [
        { path: `${BOX_REPO}/api`, branch: 'main', origin: 'git@github.com:acme/api.git' },
        { path: `${BOX_REPO}/pipeline`, branch: 'main', origin: ORIGIN },
      ],
    };
    const p = await prepareHandover(session(), 'h1');
    expect(p.ok && p.ctx).toMatchObject({
      targetProject: { id: 'p-box', path: BOX_REPO },
      targetRepoRoot: `${BOX_REPO}/pipeline`,
    });
  });

  it('offers to set the repository up on a host that has no project for it', async () => {
    boxOrigins[BOX_REPO] = { root: BOX_REPO, origin: 'git@github.com:acme/other.git' };
    const p = await prepareHandover(session(), 'h1');
    expect(p.ok).toBe(false);
    if (p.ok) return;
    expect(p.blockers.map((b) => b.code)).toEqual(['no-project']);
    expect(p.setup).toEqual({ sourceFolder: LAPTOP_WT, originUrl: ORIGIN });
  });
});

describe('HandoverRun', () => {
  it('runs every step in order and moves the session', async () => {
    const run = await ready();
    expect(await run.run({ removeWorktree: () => true })).toBe(true);
    const wt = `${BOX_REPO}/.worktree/login-fix`;
    // The target's host id: the WIP commit names its label, never this computer.
    expect(api.handover.commitPush).toHaveBeenCalledWith(LAPTOP_WT, 'login-fix', 'h1');
    expect(api.handover.prepareTarget).toHaveBeenCalledWith(BOX_REPO, 'login-fix', wt);
    // The conversation is pinned to the NEW session before it is launched.
    expect(api.handover.transcript).toHaveBeenCalledWith({
      fromCwd: LAPTOP_WT,
      fromSessionId: SID,
      toCwd: wt,
      toSessionId: NEW,
    });
    expect(api.handover.transcript.mock.invocationCallOrder[0]).toBeLessThan(
      launch.mock.invocationCallOrder[0],
    );
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({
        id: NEW,
        projectId: 'p-box',
        startCommand: 'claude',
        worktree: false,
        existingWorktree: { path: wt, repoRoot: BOX_REPO },
        rootPath: null,
      }),
    );
    expect(update).toHaveBeenCalledWith(SID, { status: 'archived', detail: 'Moved to build-box' });
    expect(api.git.worktreeRemove).toHaveBeenCalledWith('/Users/emmaw/acme', LAPTOP_WT, false);
    // Its shells - every one, through main - end before the folder goes.
    expect(api.handover.endSource).toHaveBeenCalledWith(SID, LAPTOP_WT);
    expect(api.handover.endSource.mock.invocationCallOrder[0]).toBeLessThan(
      api.git.worktreeRemove.mock.invocationCallOrder[0],
    );
    expect(run.steps.map((s) => s.status)).toEqual([
      'done',
      'done',
      'done',
      'done',
      'done',
      'done',
    ]);
    expect(run.openedSessionId).toBe(NEW);
  });

  it('retries a failed push without a second commit, and never redoes done steps', async () => {
    const run = await ready();
    api.handover.commitPush.mockResolvedValueOnce({
      error: "build-box's credentials were refused.",
      code: 'EREMOTEAUTH',
    });
    expect(await run.run({ removeWorktree: () => false })).toBe(false);
    expect(run.steps.slice(0, 3).map((s) => [s.id, s.status])).toEqual([
      ['commit', 'done'],
      ['push', 'failed'],
      ['worktree', 'pending'],
    ]);
    expect(run.steps[1].note).toMatch(/credentials/);
    expect(api.handover.prepareTarget).not.toHaveBeenCalled();
    // Second try: the tree is clean now (main commits only a dirty tree).
    api.handover.commitPush.mockResolvedValueOnce({
      committed: false,
      pushed: true,
      clean: true,
      head: 'c',
    });
    expect(await run.run({ removeWorktree: () => false })).toBe(true);
    expect(run.steps[0].status).toBe('done');
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('stops at a refused worktree and resumes from it', async () => {
    const run = await ready();
    api.handover.prepareTarget.mockResolvedValueOnce({
      error: 'login-fix on build-box has commits the handover would drop',
      code: 'EDIVERGED',
    });
    expect(await run.run({ removeWorktree: () => false })).toBe(false);
    expect(launch).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    await run.run({ removeWorktree: () => false });
    expect(api.handover.commitPush).toHaveBeenCalledTimes(1);
    expect(api.handover.prepareTarget).toHaveBeenCalledTimes(2);
    expect(run.finished).toBe(true);
  });

  it('opens a fresh conversation when there is none to copy', async () => {
    const run = await ready();
    api.handover.transcript.mockResolvedValueOnce({ ok: false, reason: 'no-conversation' });
    expect(await run.run({ removeWorktree: () => false })).toBe(true);
    expect(run.steps[3]).toMatchObject({ status: 'skipped' });
    expect(run.steps[3].note).toMatch(/starts fresh/);
    expect(launch).toHaveBeenCalled();
  });

  it('skips the conversation for Codex and keeps the worktree when not ticked', async () => {
    const run = await ready(session({ startCommand: 'codex' }));
    expect(run.steps[3].status).toBe('skipped');
    await run.run({ removeWorktree: () => false });
    expect(api.handover.transcript).not.toHaveBeenCalled();
    expect(api.git.worktreeRemove).not.toHaveBeenCalled();
    // The old session's shells end even when its worktree stays.
    expect(api.handover.endSource).toHaveBeenCalledWith(SID, LAPTOP_WT);
  });

  it('keeps a subfolder session in its subfolder on the target', async () => {
    const run = await ready(session({ rootPath: `${LAPTOP_WT}/web` }));
    api.handover.inspect.mockClear();
    await run.run({ removeWorktree: () => false });
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({ rootPath: `${BOX_REPO}/.worktree/login-fix/web` }),
    );
  });

  it('ticks "remove the worktree" only after a clean push', async () => {
    const run = await ready();
    expect(run.removeWorktreeDefault).toBe(false);
    api.handover.commitPush.mockResolvedValueOnce({
      committed: true,
      pushed: true,
      clean: false,
      head: 'c',
    });
    await run.run({ removeWorktree: () => false });
    expect(run.removeWorktreeDefault).toBe(false);
  });
});
