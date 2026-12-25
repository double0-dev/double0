import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import {
  installRendererExtension,
  resetRendererExtensionForTest,
} from '@renderer/lib/extension/registry';
import { hostsSlot } from './hosts-slot';
import { applyHostStatuses, resetHostStatusesForTest } from '@renderer/lib/hosts/host-status';
import { addHost, getHosts, removeHost } from './hosts-store';
import { PROJECT_SIBLINGS_KEY, readSiblingMemory } from './siblings';
import { REMOTE_SEED_KEY } from './remote-seed';

// Run on reads the host's projects and adds one (a found clone): the rest of
// the collections module stays real.
const { hostProjects } = vi.hoisted(() => ({
  hostProjects: [] as {
    id: string;
    name: string;
    path: string;
    hostId: string | null;
    linkedProjectId?: string | null;
  }[],
}));
vi.mock('@renderer/lib/collections', async (orig) => ({
  ...(await orig<typeof import('@renderer/lib/collections')>()),
  projectsCollection: {
    get toArray() {
      return hostProjects;
    },
    get: (id: string) => hostProjects.find((p) => p.id === id),
    insert: (row: {
      id: string;
      name: string;
      path: string;
      hostId: string | null;
      linkedProjectId?: string | null;
    }) => {
      hostProjects.push(row);
    },
    update: (id: string, change: (draft: { linkedProjectId?: string | null }) => void) => {
      const row = hostProjects.find((p) => p.id === id);
      if (row) change(row);
    },
  },
}));
import { NewSessionDialog } from '@renderer/routes/_app/-components/new-session-dialog';

/**
 * The session name is optional when CREATING - an unnamed session auto-names
 * itself from its terminal title (see lib/session/auto-name.ts) - but stays
 * required when EDITING, where a session always has a label to keep.
 */

/** Radix blanks body pointer-events while the dialog is open. */
const setup = () => userEvent.setup({ pointerEventsCheck: 0 });

// The remote hosts are Pro: the
// dialog is core, its host pieces come from the hosts slot, registered here
// as the app registers it.
beforeEach(() => installRendererExtension({ railTools: [], hosts: hostsSlot }));
afterEach(() => resetRendererExtensionForTest());

describe('NewSessionDialog - Run on for a local project', () => {
  const ORIGIN = 'git@github.com:acme/production-pipeline.git';
  const LOCAL = '/Users/emmaw/acme';
  const HOME = '/home/emmaw';
  let hostId: string;

  type Origin = { root: string | null; origin: string | null; branch?: string | null };
  let hostOrigins: Record<string, Origin>;
  /** This computer's answers by folder; a folder missing here is the checkout at LOCAL. */
  let localOrigins: Record<string, Origin>;
  let childRepos: { name: string; path: string }[];
  let scanned: { path: string; origin: string | null }[];

  beforeEach(() => {
    window.localStorage.removeItem(PROJECT_SIBLINGS_KEY);
    hostProjects.length = 0;
    for (const h of getHosts()) removeHost(h.id);
    hostId = addHost({
      label: 'build-box',
      target: 'emmaw@build-box',
      port: null,
      forwardAgent: false,
      useInstalledNode: false,
    }).id;
    hostOrigins = {};
    localOrigins = {};
    childRepos = [];
    scanned = [];
  });
  afterEach(() => {
    for (const h of getHosts()) removeHost(h.id);
    resetHostStatusesForTest();
    delete (window as { api?: unknown }).api;
  });

  const connect = (state: 'connected' | 'unreachable' = 'connected') =>
    applyHostStatuses([
      {
        id: hostId,
        state,
        message: null,
        details: null,
        facts: { home: HOME } as never,
        since: null,
        caps: [],
      } as never,
    ]);

  function api() {
    return stubApi({
      projects: {
        origins: vi.fn(async (h: string | null, paths: string[]) => ({
          origins: paths.map((path) => {
            const o =
              h === null
                ? (localOrigins[path] ?? { root: LOCAL, origin: ORIGIN })
                : hostOrigins[path];
            return {
              path,
              root: o?.root ?? null,
              branch: o?.branch ?? (o?.root ? 'main' : null),
              origin: o?.origin ?? null,
              children: [],
            };
          }),
        })),
        scanHost: vi.fn(async () => ({ folders: scanned, truncated: false })),
      },
      hostingRepos: { onCloneProgress: vi.fn(() => () => {}) },
      git: {
        childRepos: vi.fn(async () => ({ repos: childRepos })),
        repoRoot: vi.fn(async (cwd: string) => ({ root: cwd === LOCAL ? null : cwd })),
      },
    });
  }

  const boxProject = (id: string, path: string, origin: string | null = ORIGIN) => {
    hostProjects.push({ id, name: path.split('/').pop()!, path, hostId });
    hostOrigins[path] = { root: path, origin };
  };

  function renderLocal(onLaunch = vi.fn()) {
    render(
      <NewSessionDialog
        open
        onOpenChange={() => {}}
        onLaunch={onLaunch}
        projectId="p-laptop"
        projectPath={LOCAL}
      />,
    );
    return onLaunch;
  }

  it('finds the one project on the host with the same origin (https there, ssh here) and starts under it', async () => {
    connect();
    const a = api();
    boxProject('p-box', `${HOME}/src/acme`, 'https://github.com/acme/production-pipeline');
    const user = setup();
    const onLaunch = renderLocal();
    // Opens on This computer the first time.
    expect(screen.getByRole('radio', { name: 'This computer' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await user.click(screen.getByRole('radio', { name: 'build-box' }));
    expect(await screen.findByTestId('run-on-target')).toHaveTextContent(
      'build-box · acme (~/src/acme)',
    );
    expect(a.projects.origins).toHaveBeenCalledWith(null, [LOCAL]);
    expect(a.projects.origins).toHaveBeenCalledWith(hostId, [`${HOME}/src/acme`]);
    await user.click(screen.getByRole('button', { name: /launch session/i }));
    expect(onLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        underProject: {
          hostId,
          projectId: 'p-box',
          projectPath: `${HOME}/src/acme`,
          rootPath: null,
        },
      }),
    );
    expect(readSiblingMemory()['p-laptop'].lastHost).toBe(hostId);
    // The host project it reused serves this project from now on.
    expect(hostProjects.find((p) => p.id === 'p-box')?.linkedProjectId).toBe('p-laptop');
  });

  it('opens on the host this project last ran on, and This computer clears it', async () => {
    connect();
    api();
    boxProject('p-box', `${HOME}/acme`);
    window.localStorage.setItem(
      PROJECT_SIBLINGS_KEY,
      JSON.stringify({ 'p-laptop': { lastHost: hostId, picks: {} } }),
    );
    const user = setup();
    const onLaunch = renderLocal();
    expect(screen.getByRole('radio', { name: 'build-box' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await screen.findByTestId('run-on-target');
    await user.click(screen.getByRole('radio', { name: 'This computer' }));
    await user.click(screen.getByRole('button', { name: /launch session/i }));
    expect(onLaunch.mock.calls[0][0].underProject).toBeUndefined();
    expect(readSiblingMemory()['p-laptop'].lastHost).toBeUndefined();
  });

  it('lists several candidates, waits for a pick and remembers it', async () => {
    connect();
    api();
    boxProject('p-box', `${HOME}/acme`);
    boxProject('p-review', `${HOME}/src/acme-review`);
    const user = setup();
    const onLaunch = renderLocal();
    await user.click(screen.getByRole('radio', { name: 'build-box' }));
    const group = await screen.findByRole('radiogroup', { name: 'Project on build-box' });
    const launch = screen.getByRole('button', { name: /launch session/i });
    expect(launch).toBeDisabled();
    await user.click(within(group).getByRole('radio', { name: /acme-review/ }));
    expect(launch).toBeEnabled();
    await user.click(launch);
    expect(onLaunch.mock.calls[0][0].underProject).toMatchObject({ projectId: 'p-review' });
    expect(readSiblingMemory()['p-laptop'].picks[hostId]).toBe('p-review');
  });

  it('with no project there, finds the one clone of the repository and uses it without asking', async () => {
    connect();
    const a = api();
    scanned = [{ path: `${HOME}/src/production-pipeline`, origin: ORIGIN }];
    hostOrigins[`${HOME}/src/production-pipeline`] = {
      root: `${HOME}/src/production-pipeline`,
      origin: ORIGIN,
    };
    const user = setup();
    const onLaunch = renderLocal();
    await user.click(screen.getByRole('radio', { name: 'build-box' }));
    // The look runs by itself, and one exact clone leaves nothing to decide.
    expect(await screen.findByTestId('run-on-target')).toHaveTextContent(
      '~/src/production-pipeline',
    );
    expect(a.projects.scanHost).toHaveBeenCalledWith(hostId);
    expect(hostProjects).toEqual([
      expect.objectContaining({
        path: `${HOME}/src/production-pipeline`,
        hostId,
        linkedProjectId: 'p-laptop',
      }),
    ]);
    await user.click(screen.getByRole('button', { name: /launch session/i }));
    expect(onLaunch.mock.calls[0][0].underProject).toMatchObject({
      projectPath: `${HOME}/src/production-pipeline`,
    });
  });

  it('lists a clone whose origin only may match and waits for the user', async () => {
    connect();
    api();
    scanned = [{ path: `${HOME}/src/acme`, origin: 'git@gh-work:acme/production-pipeline.git' }];
    const user = setup();
    renderLocal();
    await user.click(screen.getByRole('radio', { name: 'build-box' }));
    const found = await screen.findByTestId('sibling-found');
    expect(within(found).getByRole('button', { name: 'Use it' })).toBeTruthy();
    expect(hostProjects).toEqual([]);
    expect(screen.getByRole('button', { name: /launch session/i })).toBeDisabled();
  });

  it('says why a folder of repos cannot run on a host and makes the picked repo the session root', async () => {
    // The project folder is no checkout; its repos are what a host can find.
    const REPO = `${LOCAL}/production-pipeline`;
    localOrigins[LOCAL] = { root: null, origin: null };
    localOrigins[REPO] = { root: REPO, origin: ORIGIN };
    childRepos = [
      { name: 'production-pipeline', path: REPO },
      { name: 'dashboard', path: `${LOCAL}/dashboard` },
    ];
    connect();
    const a = api();
    boxProject('p-box', `${HOME}/src/production-pipeline`);
    const user = setup();
    const onLaunch = renderLocal();
    await user.click(screen.getByRole('radio', { name: 'build-box' }));
    const notice = await screen.findByTestId('run-on-no-source');
    expect(notice).toHaveTextContent(
      'acme is not a git repository, so build-box cannot find or clone it. Pick the repository this session works in:',
    );
    expect(a.git.childRepos).toHaveBeenCalledWith(LOCAL);
    expect(screen.getByRole('button', { name: /launch session/i })).toBeDisabled();
    await user.click(within(notice).getByRole('button', { name: 'production-pipeline' }));
    // The repo became the session root, so the lookup re-ran on it and found the host's copy.
    expect(await screen.findByTestId('run-on-target')).toHaveTextContent(
      'build-box · production-pipeline',
    );
    expect(a.projects.origins).toHaveBeenCalledWith(null, [REPO]);
    expect(screen.queryByTestId('run-on-no-source')).toBeNull();
    await user.click(screen.getByRole('button', { name: /launch session/i }));
    expect(onLaunch.mock.calls[0][0]).toMatchObject({
      rootPath: REPO,
      underProject: { projectId: 'p-box' },
    });
  });

  it('points at Session root when a folder that is no repo holds none, and names a checkout without origin', async () => {
    localOrigins[LOCAL] = { root: null, origin: null };
    connect();
    api();
    const user = setup();
    renderLocal();
    await user.click(screen.getByRole('radio', { name: 'build-box' }));
    const notice = await screen.findByTestId('run-on-no-source');
    expect(notice).toHaveTextContent(
      'Pick a repository under Session root, or run on This computer.',
    );
    expect(within(notice).queryByRole('button')).toBeNull();
    cleanup();

    localOrigins[LOCAL] = { root: LOCAL, origin: null };
    renderLocal();
    await user.click(screen.getByRole('radio', { name: 'build-box' }));
    expect(await screen.findByTestId('run-on-no-source')).toHaveTextContent(
      'acme has no origin remote, so build-box cannot find or clone it.',
    );
    expect(screen.getByRole('button', { name: /launch session/i })).toBeDisabled();
  });

  it('opens a plain terminal in the host home with no git at all, and remembers the choice', async () => {
    connect();
    const a = api();
    const user = setup();
    const onLaunch = renderLocal();
    await user.click(screen.getByRole('radio', { name: 'build-box' }));
    // The repository is the default.
    expect(screen.getByRole('radio', { name: 'Git repository' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    // The repository lookup has finished; from here on nothing may ask git.
    await screen.findByTestId('sibling-setup');
    a.projects.origins.mockClear();
    await user.click(screen.getByRole('radio', { name: 'Plain terminal' }));
    expect(screen.getByTestId('run-on-plain')).toHaveTextContent(
      'Opens a terminal in ~ on build-box - no git.',
    );
    // Says up front where its sessions go - a project named after the host.
    expect(screen.getByTestId('run-on-plain-project')).toHaveTextContent(
      'Sessions go under the project build-box, added on first launch.',
    );
    // No worktree, no session root: both are git things on this computer.
    expect(screen.queryByRole('switch', { name: /git worktree/i })).toBeNull();
    expect(screen.queryByText('Session root')).toBeNull();
    await user.click(screen.getByRole('button', { name: /launch session/i }));
    expect(a.projects.origins).not.toHaveBeenCalled();
    // Listed under the project it was started from, not as a project of its own.
    expect(hostProjects).toEqual([
      expect.objectContaining({
        name: 'build-box',
        path: HOME,
        hostId,
        linkedProjectId: 'p-laptop',
      }),
    ]);
    expect(onLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        worktree: false,
        rootPath: null,
        underProject: { hostId, projectId: hostProjects[0].id, projectPath: HOME, rootPath: null },
      }),
    );
    // Next time this project opens on build-box as a plain terminal.
    cleanup();
    renderLocal();
    expect(screen.getByRole('radio', { name: 'Plain terminal' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    // The same folder reuses that project - no second one.
    expect(screen.getByTestId('run-on-plain-project')).toHaveTextContent(
      'Sessions go under the project build-box.',
    );
    await user.click(screen.getByRole('button', { name: /launch session/i }));
    expect(hostProjects).toHaveLength(1);
  });

  it('lets a folder of repos run on a host as a plain terminal - no repo to pick', async () => {
    localOrigins[LOCAL] = { root: null, origin: null };
    connect();
    api();
    const user = setup();
    renderLocal();
    await user.click(screen.getByRole('radio', { name: 'build-box' }));
    await screen.findByTestId('run-on-no-source');
    const launch = screen.getByRole('button', { name: /launch session/i });
    expect(launch).toBeDisabled();
    await user.click(screen.getByRole('radio', { name: 'Plain terminal' }));
    expect(screen.queryByTestId('run-on-no-source')).toBeNull();
    expect(launch).toBeEnabled();
  });

  it('keeps an unreachable remembered host selected and waits - never falls back to this computer', async () => {
    connect('unreachable');
    const a = api();
    window.localStorage.setItem(
      PROJECT_SIBLINGS_KEY,
      JSON.stringify({ 'p-laptop': { lastHost: hostId, picks: {} } }),
    );
    renderLocal();
    expect(screen.getByRole('radio', { name: 'build-box' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByTestId('run-on-unreachable')).toHaveTextContent('build-box is unreachable');
    expect(screen.getByRole('button', { name: /launch session/i })).toBeDisabled();
    await waitFor(() => expect(a.projects.origins).not.toHaveBeenCalled());
  });

  it('shows no picker for a project on a host, nor when no host exists', () => {
    for (const h of getHosts()) removeHost(h.id);
    api();
    renderLocal();
    expect(screen.queryByTestId('new-session-run-on-picker')).toBeNull();
  });
});

describe('NewSessionDialog - copy from this computer', () => {
  const ORIGIN = 'git@github.com:acme/production-pipeline.git';
  const LOCAL = '/Users/emmaw/acme';
  const HOME = '/home/emmaw';
  const BOX = `${HOME}/src/acme`;
  let hostId: string;

  beforeEach(() => {
    window.localStorage.removeItem(PROJECT_SIBLINGS_KEY);
    window.localStorage.removeItem(REMOTE_SEED_KEY);
    hostProjects.length = 0;
    for (const h of getHosts()) removeHost(h.id);
    hostId = addHost({
      label: 'build-box',
      target: 'emmaw@build-box',
      port: null,
      forwardAgent: false,
      useInstalledNode: false,
    }).id;
    applyHostStatuses([
      {
        id: hostId,
        state: 'connected',
        message: null,
        details: null,
        facts: { home: HOME, platform: 'linux-x64' } as never,
        since: null,
        caps: [],
      } as never,
    ]);
    hostProjects.push({ id: 'p-box', name: 'acme', path: BOX, hostId });
  });
  afterEach(() => {
    for (const h of getHosts()) removeHost(h.id);
    resetHostStatusesForTest();
    delete (window as { api?: unknown }).api;
  });

  function api(
    entries = [
      { path: '.env', kind: 'file', bytes: 120 },
      { path: 'config/master.key', kind: 'file', bytes: 32 },
      { path: 'node_modules/', kind: 'dir', bytes: 9_000_000 },
      { path: '.worktree/', kind: 'dir', locked: 'never copied' },
    ],
  ) {
    return stubApi({
      projects: {
        origins: vi.fn(async (_h: string | null, paths: string[]) => ({
          origins: paths.map((path) => ({
            path,
            root: path,
            branch: 'main',
            origin: ORIGIN,
            children: [],
          })),
        })),
        scanHost: vi.fn(async () => ({ folders: [], truncated: false })),
      },
      git: { ignoredEntries: vi.fn(async () => ({ root: LOCAL, entries })) },
      files: { pathOf: () => '', thisMachine: () => 'darwin-arm64' },
      hostingRepos: { onCloneProgress: vi.fn(() => () => {}) },
    });
  }

  async function runOnBox(onLaunch = vi.fn()) {
    const user = setup();
    render(
      <NewSessionDialog
        open
        onOpenChange={() => {}}
        onLaunch={onLaunch}
        projectId="p-laptop"
        projectPath={LOCAL}
      />,
    );
    await user.click(screen.getByRole('radio', { name: 'build-box' }));
    await screen.findByTestId('run-on-target');
    await user.click(screen.getByRole('switch', { name: /create a git worktree/i }));
    return { user, onLaunch };
  }

  it("lists this computer's ignored files with nothing ticked, build output disabled across platforms", async () => {
    const a = api();
    const { user, onLaunch } = await runOnBox();
    const seed = await screen.findByTestId('laptop-seed');
    expect(seed).toHaveTextContent('Nothing ticked - 3 ignored entries on this computer');
    expect(a.git.ignoredEntries).toHaveBeenCalledWith(LOCAL, { sizes: true, fileSizes: true });
    await user.click(within(seed).getByRole('button', { name: /copy from this computer/i }));
    expect(within(seed).getByRole('checkbox', { name: '.env' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(within(seed).getByRole('checkbox', { name: 'node_modules/' })).toBeDisabled();
    expect(seed).toHaveTextContent(
      "built for this computer's OS - run the setup command on build-box",
    );
    expect(within(seed).queryByRole('checkbox', { name: '.worktree/' })).toBeNull();
    // Nothing ticked: nothing to copy, and the empty choice is remembered too.
    await user.click(screen.getByRole('button', { name: /launch session/i }));
    expect(onLaunch.mock.calls[0][0].localSeed).toBeUndefined();
    expect(JSON.parse(window.localStorage.getItem(REMOTE_SEED_KEY)!)).toEqual({
      'p-laptop': { 'p-box': { paths: [] } },
    });
  });

  it('sends the ticked files and remembers them for this project pair', async () => {
    api();
    const { user, onLaunch } = await runOnBox();
    const seed = await screen.findByTestId('laptop-seed');
    await user.click(within(seed).getByRole('button', { name: /copy from this computer/i }));
    await user.click(within(seed).getByRole('checkbox', { name: '.env' }));
    expect(seed).toHaveTextContent('1 ticked - 120 B');
    await user.click(screen.getByRole('button', { name: /launch session/i }));
    expect(onLaunch.mock.calls[0][0]).toMatchObject({
      worktree: true,
      underProject: { projectId: 'p-box' },
      localSeed: { sourceRoot: LOCAL, paths: ['.env'] },
    });
    expect(JSON.parse(window.localStorage.getItem(REMOTE_SEED_KEY)!)).toEqual({
      'p-laptop': { 'p-box': { paths: ['.env'] } },
    });
  });

  /** The file name is the bigger target: a click on it ticks the row too. */
  it("ticks a file by its name, never a disabled one's", async () => {
    api();
    const { user } = await runOnBox();
    const seed = await screen.findByTestId('laptop-seed');
    await user.click(within(seed).getByRole('button', { name: /copy from this computer/i }));
    await user.click(within(seed).getByText('config/master.key'));
    expect(within(seed).getByRole('checkbox', { name: 'config/master.key' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await user.click(within(seed).getByText('config/master.key'));
    expect(within(seed).getByRole('checkbox', { name: 'config/master.key' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    await user.click(within(seed).getByText('node_modules/'));
    expect(within(seed).getByRole('checkbox', { name: 'node_modules/' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });

  it("re-ticks the pair's last ticks - and drops one no longer offered", async () => {
    api();
    window.localStorage.setItem(
      REMOTE_SEED_KEY,
      JSON.stringify({ 'p-laptop': { 'p-box': { paths: ['.env', 'node_modules/', 'gone.txt'] } } }),
    );
    const { user, onLaunch } = await runOnBox();
    const seed = await screen.findByTestId('laptop-seed');
    expect(seed).toHaveTextContent('1 ticked');
    await user.click(screen.getByRole('button', { name: /launch session/i }));
    expect(onLaunch.mock.calls[0][0].localSeed).toEqual({ sourceRoot: LOCAL, paths: ['.env'] });
  });

  it('holds Launch while the ticks pass the 64 MiB cap', async () => {
    api([{ path: 'fixtures/db.sqlite', kind: 'file', bytes: 70 * 1024 * 1024 }]);
    const { user } = await runOnBox();
    const seed = await screen.findByTestId('laptop-seed');
    await user.click(within(seed).getByRole('button', { name: /copy from this computer/i }));
    await user.click(within(seed).getByRole('checkbox', { name: 'fixtures/db.sqlite' }));
    expect(within(seed).getByRole('alert')).toHaveTextContent('at most 64 MB can be copied');
    expect(screen.getByRole('button', { name: /launch session/i })).toBeDisabled();
  });

  it("on a host project, finds this computer's copy by origin and copies from it", async () => {
    hostProjects.push({ id: 'p-laptop', name: 'acme', path: LOCAL, hostId: null });
    const a = api();
    window.localStorage.setItem(
      REMOTE_SEED_KEY,
      JSON.stringify({ 'p-laptop': { 'p-box': { paths: ['config/master.key'] } } }),
    );
    const user = setup();
    const onLaunch = vi.fn();
    render(
      <NewSessionDialog
        open
        onOpenChange={() => {}}
        onLaunch={onLaunch}
        projectId="p-box"
        projectPath={BOX}
        hostId={hostId}
      />,
    );
    await user.click(screen.getByRole('switch', { name: /create a git worktree/i }));
    const seed = await screen.findByTestId('laptop-seed');
    expect(a.projects.origins).toHaveBeenCalledWith(hostId, [BOX]);
    expect(a.projects.origins).toHaveBeenCalledWith(null, [LOCAL]);
    await waitFor(() => expect(seed).toHaveTextContent('1 ticked'));
    await user.click(screen.getByRole('button', { name: /launch session/i }));
    expect(onLaunch.mock.calls[0][0].localSeed).toEqual({
      sourceRoot: LOCAL,
      paths: ['config/master.key'],
    });
  });

  it('offers nothing without a worktree, or when this computer has no copy', async () => {
    api();
    const user = setup();
    render(
      <NewSessionDialog
        open
        onOpenChange={() => {}}
        onLaunch={vi.fn()}
        projectId="p-box"
        projectPath={BOX}
        hostId={hostId}
      />,
    );
    expect(screen.queryByTestId('laptop-seed')).toBeNull();
    await user.click(screen.getByRole('switch', { name: /create a git worktree/i }));
    // No local project at all: no list.
    await waitFor(() => expect(window.api!.projects.origins).toHaveBeenCalled());
    expect(screen.queryByTestId('laptop-seed')).toBeNull();
  });
});
