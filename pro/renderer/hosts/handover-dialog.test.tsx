import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { stubApi } from '@renderer/test-support';
import type { AgentSession } from '@renderer/lib/collections';
import type { HandoverContext, Prepared } from './handover';

const { launch, update } = vi.hoisted(() => ({
  launch: vi.fn(async (o: { id?: string }): Promise<string | null> => o.id ?? null),
  update: vi.fn(),
}));
vi.mock('@renderer/lib/collections', () => ({
  projectsCollection: { get: () => undefined, toArray: [] },
  agentSessionsCollection: {
    update: (id: string, fn: (d: Record<string, unknown>) => void) => {
      const d: Record<string, unknown> = {};
      fn(d);
      update(id, d);
    },
  },
}));
vi.mock('@renderer/lib/session/launch-session', () => ({ launchSession: launch }));
vi.mock('./hosts-store', () => ({
  getHosts: () => [{ id: 'h1', label: 'build-box' }],
}));
vi.mock('@renderer/lib/hosts/host-status', () => ({
  getHostStatus: () => ({ state: 'connected' }),
}));

import { HandoverRun } from './handover';
import { HandoverDialog } from './handover-dialog';

const SID = '0b9d7a8e-3c1f-4f2a-9e6d-5a4b3c2d1e0f';
const NEW = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const WT = '/Users/emmaw/acme/.worktree/login-fix';

const session = {
  id: SID,
  label: 'Fix login',
  agent: 'Claude',
  startCommand: 'claude',
  runOnNewTerminal: true,
  status: 'idle',
  worktreePath: WT,
  rootPath: null,
  projectId: 'p1',
  ownerId: '00000000-0000-4000-8000-000000000000',
} as unknown as AgentSession;

const ctx: HandoverContext = {
  session,
  source: { hostId: null, label: 'This computer', connected: true },
  target: { hostId: 'h1', label: 'build-box', connected: true },
  folder: WT,
  git: { repoRoot: WT, branch: 'login-fix', dirty: true, originUrl: 'git@github.com:acme/x.git' },
  targetProject: { id: 'p2', name: 'acme', path: '/home/emmaw/acme', originUrl: null },
  targetRepoRoot: '/home/emmaw/acme',
};

let api: ReturnType<typeof stub>;
function stub() {
  return stubApi({
    handover: {
      inspect: vi.fn(),
      commitPush: vi.fn(async (): Promise<Record<string, unknown>> => ({
        committed: true,
        pushed: true,
        clean: true,
        head: 'c',
      })),
      prepareTarget: vi.fn(async (_r: string, _b: string, path: string) => ({
        worktreePath: path,
        head: 'c',
      })),
      transcript: vi.fn(async () => ({ ok: true, claudeSessionId: SID, bytes: 1 })),
      targetCheck: vi.fn(async () => ({ checkedOutAt: null })),
      endSource: vi.fn(async () => ({ ended: [] })),
    },
    git: { worktreeRemove: vi.fn(async () => ({ ok: true })) },
  });
}

beforeEach(() => {
  launch.mockClear();
  update.mockClear();
  api = stub();
});

afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

const user = () => userEvent.setup({ pointerEventsCheck: 0 });

describe('HandoverDialog', () => {
  it('lists what stands in the way and moves nothing', async () => {
    const prepare = vi.fn(async (): Promise<Prepared> => ({
      ok: false,
      blockers: [
        {
          code: 'busy',
          reason: 'The agent is still working - wait until it is idle, then move the session.',
        },
        { code: 'no-project', reason: 'Add a project for acme/x on build-box first.' },
      ],
    }));
    render(
      <HandoverDialog session={session} targetHostId="h1" onDone={vi.fn()} prepare={prepare} />,
    );
    const list = await screen.findByRole('list', { name: 'What stands in the way' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      'The agent is still working - wait until it is idle, then move the session.',
      'Add a project for acme/x on build-box first.',
    ]);
    expect(screen.getByRole('heading', { name: 'Move to build-box' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Move' })).toBeNull();
    await user().click(screen.getByRole('button', { name: 'Check again' }));
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(api.handover.commitPush).not.toHaveBeenCalled();
  });

  // Two projects on the target are the repository - the
  // dialog asks which, then prepares again with that choice (it used to take
  // the first silently).
  it('asks which project when several are the repository, then checks with the pick', async () => {
    const candidate = (projectId: string, path: string) => ({
      kind: 'project' as const,
      projectId,
      name: 'acme',
      path,
      repoPath: null,
      repoRoot: path,
      branch: 'main',
      origin: 'git@github.com:acme/x.git',
      match: 'exact' as const,
    });
    const prepare = vi.fn(
      async (
        _s: AgentSession,
        _h: string | null,
        chosen?: { projectId: string; repoPath: string | null } | null,
      ): Promise<Prepared> =>
        chosen
          ? {
              ok: true,
              ctx: { ...ctx, targetProject: { ...ctx.targetProject, id: chosen.projectId } },
            }
          : {
              ok: false,
              blockers: [],
              choices: [
                candidate('p2', '/home/emmaw/acme'),
                candidate('p3', '/home/emmaw/src/acme-review'),
              ],
            },
    );
    render(
      <HandoverDialog session={session} targetHostId="h1" onDone={vi.fn()} prepare={prepare} />,
    );
    const group = await screen.findByRole('radiogroup', { name: 'Project on build-box' });
    const use = screen.getByRole('button', { name: 'Use this project' });
    expect(use).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Move' })).toBeNull();
    await user().click(within(group).getByRole('radio', { name: /acme-review/ }));
    await user().click(use);
    await screen.findByRole('button', { name: 'Move' });
    expect(prepare).toHaveBeenLastCalledWith(session, 'h1', { projectId: 'p3', repoPath: null });
    expect(api.handover.commitPush).not.toHaveBeenCalled();
  });

  it('runs the steps, ticks the worktree removal after a clean push and hands back the new session', async () => {
    const onDone = vi.fn();
    render(
      <HandoverDialog
        session={session}
        targetHostId="h1"
        onDone={onDone}
        prepare={async () => ({ ok: true, ctx })}
        makeRun={(c) => new HandoverRun(c, NEW)}
      />,
    );
    const tick = await screen.findByRole('checkbox', {
      name: 'Remove the worktree on this computer',
    });
    // Not ticked before anything is known about the push.
    expect(tick.getAttribute('aria-checked')).toBe('false');
    const steps = screen.getByRole('list', { name: 'Steps' });
    expect(
      within(steps)
        .getAllByRole('listitem')
        .map((li) => li.getAttribute('data-status')),
    ).toEqual(['pending', 'pending', 'pending', 'pending', 'pending', 'pending']);
    await user().click(screen.getByRole('button', { name: 'Move' }));
    await screen.findByRole('button', { name: 'Open the session' });
    expect(
      within(steps)
        .getAllByRole('listitem')
        .map((li) => li.getAttribute('data-status')),
    ).toEqual(['done', 'done', 'done', 'done', 'done', 'done']);
    // The clean push ticked it before the archive step read it.
    expect(api.git.worktreeRemove).toHaveBeenCalledWith('/Users/emmaw/acme', WT, false);
    await user().click(screen.getByRole('button', { name: 'Open the session' }));
    expect(onDone).toHaveBeenCalledWith(NEW);
  });

  it('shows a failed step with its reason and retries from it', async () => {
    api.handover.commitPush.mockResolvedValueOnce({
      error: "build-box's credentials were refused.",
      code: 'EREMOTEAUTH',
    });
    render(
      <HandoverDialog
        session={session}
        targetHostId="h1"
        onDone={vi.fn()}
        prepare={async () => ({ ok: true, ctx })}
        makeRun={(c) => new HandoverRun(c, NEW)}
      />,
    );
    await user().click(await screen.findByRole('button', { name: 'Move' }));
    await screen.findByText("build-box's credentials were refused.");
    const retry = screen.getByRole('button', { name: 'Retry' });
    await user().click(retry);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Open the session' })).toBeTruthy(),
    );
    expect(api.handover.commitPush).toHaveBeenCalledTimes(2);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('keeps the worktree when the user unticks it', async () => {
    render(
      <HandoverDialog
        session={session}
        targetHostId="h1"
        onDone={vi.fn()}
        prepare={async () => ({ ok: true, ctx })}
        makeRun={(c) => new HandoverRun(c, NEW)}
      />,
    );
    const tick = await screen.findByRole('checkbox', {
      name: 'Remove the worktree on this computer',
    });
    const u = user();
    await u.click(tick); // on
    await u.click(tick); // off again - the user's choice wins over the push's default
    await u.click(screen.getByRole('button', { name: 'Move' }));
    await screen.findByRole('button', { name: 'Open the session' });
    expect(api.git.worktreeRemove).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(SID, { status: 'archived', detail: 'Moved to build-box' });
  });
});
