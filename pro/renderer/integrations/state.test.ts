import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SUPPORTED_CAPABILITIES,
  capabilityEnabledFor,
  commitIdentityMismatch,
  pipelinesAvailable,
  repoOfferedFor,
  type HostingProviderId,
  type IntegrationState,
  type IntegrationStates,
  type ProjectScope,
  type RepoScope,
} from './state';

type Module = typeof import('./state');

const PROD = 'p-production-pipeline';
const WEB = 'p-web-dashboard';

const disconnected: IntegrationState = {
  connected: false,
  login: null,
  name: null,
  avatarUrl: null,
  sshKey: null,
  capabilities: null,
  identity: null,
  tokenUnreadable: false,
  preferences: { capabilities: { git: true, pipelines: true }, projects: {}, identity: null },
};

const connected = (): IntegrationState => ({
  ...disconnected,
  connected: true,
  login: 'emmaw',
  name: 'Emma Wilson',
  capabilities: { git: true, pipelines: true },
});

const states = (patch: Partial<IntegrationStates> = {}): IntegrationStates => ({
  github: disconnected,
  gitlab: disconnected,
  ...patch,
});

/** A project whose origin remote resolved to `provider`, with its own ticks. */
const scope = (
  projectId: string,
  provider: HostingProviderId | null,
  capabilities: Partial<{ git: boolean; pipelines: boolean }> = {},
): ProjectScope => ({
  projectId,
  provider,
  remoteLabel: provider ? `${provider}.com/acme` : null,
  remotePath: provider ? `${provider}.com/acme/${projectId}` : null,
  capabilities: { git: true, pipelines: true, ...capabilities },
  repos: [],
});

/** A child repo of a folder-of-repos project. */
const repo = (
  name: string,
  provider: HostingProviderId | null,
  capabilities: Partial<{ git: boolean; pipelines: boolean }> = {},
): RepoScope => ({
  name,
  path: `/Users/emmaw/code/acme/${name}`,
  scopeKey: `p-acme/${name}`,
  provider,
  remoteLabel: provider ? `${provider}.com/acme` : null,
  remotePath: provider ? `${provider}.com/acme/${name}` : null,
  capabilities: { git: true, pipelines: true, ...capabilities },
});

/** The common case: GitLab connected, one GitLab project with everything on. */
const snap = (patch: { states?: IntegrationStates; scopes?: ProjectScope[] } = {}) => ({
  states: patch.states ?? states({ gitlab: connected() }),
  scopes: patch.scopes ?? [scope(PROD, 'gitlab')],
});

describe('pipelinesAvailable - what gates the Pipelines rail tab', () => {
  it('is false before the first load resolves', () => {
    expect(pipelinesAvailable(null, PROD)).toBe(false);
  });

  it('is false with nothing connected', () => {
    expect(pipelinesAvailable(snap({ states: states() }), PROD)).toBe(false);
  });

  it('is true for a GitLab project with the capability ticked', () => {
    expect(pipelinesAvailable(snap(), PROD)).toBe(true);
  });

  it('is false for the same account in a project that unticked it', () => {
    // The whole point of scoping: one connected GitLab account, pipelines on
    // for one repo and off for another.
    const scopes = [scope(PROD, 'gitlab'), scope(WEB, 'gitlab', { pipelines: false })];
    expect(pipelinesAvailable(snap({ scopes }), PROD)).toBe(true);
    expect(pipelinesAvailable(snap({ scopes }), WEB)).toBe(false);
  });

  it('is false for a project on another host, however connected GitLab is', () => {
    // The reported bug: a GitHub project must not show the tab because a GitLab
    // account happens to be connected.
    const scopes = [scope(WEB, 'github')];
    expect(pipelinesAvailable(snap({ scopes }), WEB)).toBe(false);
  });

  it('is false for a project with no git remote at all', () => {
    expect(pipelinesAvailable(snap({ scopes: [scope(WEB, null)] }), WEB)).toBe(false);
  });

  it('is false for a project main has no scope for yet', () => {
    expect(pipelinesAvailable(snap(), 'p-never-seen')).toBe(false);
  });

  it('is false with no project on screen', () => {
    expect(pipelinesAvailable(snap(), null)).toBe(false);
  });

  it('opens the tab for a ticked GitHub project (Actions shipped 2026-09-23)', () => {
    expect(SUPPORTED_CAPABILITIES.github.pipelines).toBe(true);
    const s = snap({ states: states({ github: connected() }), scopes: [scope(WEB, 'github')] });
    expect(pipelinesAvailable(s, WEB)).toBe(true);
  });

  it('keeps the tab closed for a GitHub project that unticked Pipelines', () => {
    const s = snap({
      states: states({ github: connected() }),
      scopes: [scope(WEB, 'github', { pipelines: false })],
    });
    expect(pipelinesAvailable(s, WEB)).toBe(false);
  });

  it('ignores a ticked capability on a disconnected provider', () => {
    const stale: IntegrationState = { ...connected(), connected: false };
    expect(pipelinesAvailable(snap({ states: states({ gitlab: stale }) }), PROD)).toBe(false);
  });
});

describe('capabilityEnabledFor - the same gate for Git', () => {
  it('follows the project tick, not the account', () => {
    const scopes = [scope(PROD, 'gitlab', { git: false })];
    expect(capabilityEnabledFor(snap({ scopes }), PROD, 'git')).toBe(false);
    expect(capabilityEnabledFor(snap(), PROD, 'git')).toBe(true);
  });

  it('ships for GitHub too (unlike pipelines)', () => {
    const s = snap({ states: states({ github: connected() }), scopes: [scope(WEB, 'github')] });
    expect(capabilityEnabledFor(s, WEB, 'git')).toBe(true);
  });
});

describe('pipelinesAvailable - a folder-of-repos project', () => {
  // `acme/` has no remote of its own; its stacks do. The tab belongs to the
  // project and its repo picker moves between them, so one qualifying repo is
  // enough - requiring the parent's own remote hid the tab for good.
  const acme = (...repos: RepoScope[]): ProjectScope => ({ ...scope('p-acme', null), repos });

  it('opens the tab when any child repo qualifies', () => {
    const s = snap({ scopes: [acme(repo('api', null), repo('web', 'gitlab'))] });
    expect(pipelinesAvailable(s, 'p-acme')).toBe(true);
  });

  it('keeps the tab in every session while any repo qualifies', () => {
    // `api` has Pipelines off, `web` on. Every session of the project has the
    // repo pickers, and the Pipelines one never lists `api` - so a session
    // rooted in `api` opens onto `web` rather than losing the tab (decided
    // 2026-09-23; the gate no longer reads the session folder).
    const s = snap({
      states: states({ github: connected(), gitlab: connected() }),
      scopes: [acme(repo('api', 'github', { pipelines: false }), repo('web', 'gitlab'))],
    });
    expect(pipelinesAvailable(s, 'p-acme')).toBe(true);
  });

  it('keeps it closed when no child repo does', () => {
    const s = snap({
      scopes: [acme(repo('api', null), repo('web', 'gitlab', { pipelines: false }))],
    });
    expect(pipelinesAvailable(s, 'p-acme')).toBe(false);
    // Connected elsewhere does not count - the repo's own host decides.
    expect(pipelinesAvailable(snap({ scopes: [acme(repo('api', 'github'))] }), 'p-acme')).toBe(
      false,
    );
  });
});

describe('commitIdentityMismatch - a folder-of-repos project', () => {
  const identity = { name: 'Emma Wilson', email: 'emmaw@example.com' };
  const s = () =>
    snap({
      states: states({ github: { ...connected(), identity } }),
      scopes: [{ ...scope('p-acme', null), repos: [repo('api', 'github'), repo('web', null)] }],
    });

  it('warns from the repo the checkout sits in', () => {
    expect(
      commitIdentityMismatch(s(), 'p-acme', 'jamesc@example.com', '/Users/emmaw/code/acme/api'),
    ).toEqual(identity);
  });

  it('stays quiet (and never throws) where no hosted repo decides', () => {
    // The parent has no provider of its own - reading its account crashed the
    // whole Changes tool ("Cannot read properties of undefined").
    expect(
      commitIdentityMismatch(s(), 'p-acme', 'jamesc@example.com', '/Users/emmaw/code/acme'),
    ).toBeNull();
    expect(commitIdentityMismatch(s(), 'p-acme', 'jamesc@example.com')).toBeNull();
    expect(
      commitIdentityMismatch(s(), 'p-acme', 'jamesc@example.com', '/Users/emmaw/code/acme/web'),
    ).toBeNull();
  });
});

describe('repoOfferedFor - which repos each tool picker lists', () => {
  // Settings: `api` GitHub with Pipelines + Git off, `web` GitLab all on,
  // `notes` on no supported host. The pickers listed all three regardless.
  const s = () =>
    snap({
      states: states({ github: connected(), gitlab: connected() }),
      scopes: [
        {
          ...scope('p-acme', null),
          repos: [
            repo('api', 'github', { git: false, pipelines: false }),
            repo('web', 'gitlab'),
            repo('notes', null),
          ],
        },
      ],
    });
  const path = (name: string) => `/Users/emmaw/code/acme/${name}`;

  it('lists in Pipelines only repos that can show pipelines', () => {
    expect(repoOfferedFor(s(), path('api'), 'pipelines')).toBe(false);
    expect(repoOfferedFor(s(), path('web'), 'pipelines')).toBe(true);
    expect(repoOfferedFor(s(), path('notes'), 'pipelines')).toBe(false);
  });

  it('hides from Changes only a repo whose Git tick is off', () => {
    expect(repoOfferedFor(s(), path('api'), 'changes')).toBe(false);
    expect(repoOfferedFor(s(), path('web'), 'changes')).toBe(true);
    // No connected host, no tick to switch off - its local changes still show.
    expect(repoOfferedFor(s(), path('notes'), 'changes')).toBe(true);
  });

  it('never hides a repo it cannot judge yet', () => {
    // Store still loading, or a stack cloned since main last listed.
    expect(repoOfferedFor(null, path('api'), 'pipelines')).toBe(true);
    expect(repoOfferedFor(s(), path('mobile'), 'pipelines')).toBe(true);
  });
});

describe('SUPPORTED_CAPABILITIES', () => {
  it('covers both providers and ships git for each', () => {
    const ids: HostingProviderId[] = ['github', 'gitlab'];
    for (const id of ids) expect(SUPPORTED_CAPABILITIES[id].git, id).toBe(true);
  });
});

describe('the IPC-backed store', () => {
  let getAll: ReturnType<typeof vi.fn>;
  let onChanged: ReturnType<typeof vi.fn>;
  let pushChange: (next: IntegrationStates, scopes: ProjectScope[]) => void;

  beforeEach(() => {
    getAll = vi.fn().mockResolvedValue({
      states: states({ gitlab: connected() }),
      scopes: [scope(PROD, 'gitlab')],
    });
    onChanged = vi.fn((cb: (next: IntegrationStates, scopes: ProjectScope[]) => void) => {
      pushChange = cb;
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { integrations: { getAll, onChanged } },
    });
    vi.resetModules();
  });

  it('starts empty and is seeded by the first load', async () => {
    const m = (await import('./state')) as Module;
    // Nothing is fetched until a consumer subscribes - the hook does that.
    expect(m.getIntegrationStates()).toBeNull();
    expect(getAll).not.toHaveBeenCalled();

    const { renderHook } = await import('@testing-library/react');
    const { result } = renderHook(() => m.useIntegrationStates());
    await vi.waitFor(() => expect(result.current).not.toBeNull());

    expect(getAll).toHaveBeenCalledTimes(1);
    expect(result.current?.gitlab.connected).toBe(true);
    expect(m.getIntegrationStates()?.gitlab.connected).toBe(true);
  });

  it('seeds the project scopes alongside the states', async () => {
    const m = (await import('./state')) as Module;
    const { renderHook } = await import('@testing-library/react');
    const { result } = renderHook(() => m.useProjectScopes());
    await vi.waitFor(() => expect(result.current).toHaveLength(1));
    expect(result.current[0]).toMatchObject({ projectId: PROD, provider: 'gitlab' });
  });

  it('applies a pushed change from main', async () => {
    const m = (await import('./state')) as Module;
    const { renderHook } = await import('@testing-library/react');
    const { result } = renderHook(() => m.useIntegrationStates());
    await vi.waitFor(() => expect(result.current).not.toBeNull());

    pushChange(states({ github: connected() }), []);
    await vi.waitFor(() => expect(result.current?.github.connected).toBe(true));
    expect(result.current?.gitlab.connected).toBe(false);
  });

  it('only loads once no matter how many consumers mount', async () => {
    const m = (await import('./state')) as Module;
    const { renderHook } = await import('@testing-library/react');
    renderHook(() => m.useIntegrationStates());
    renderHook(() => m.useIntegrationState('gitlab'));
    renderHook(() => m.usePipelinesAvailable(PROD));
    await vi.waitFor(() => expect(m.getIntegrationStates()).not.toBeNull());
    expect(getAll).toHaveBeenCalledTimes(1);
  });

  it('stays null when main is not ready, until the push seeds it', async () => {
    getAll.mockRejectedValue(new Error('main not ready'));
    const m = (await import('./state')) as Module;
    const { renderHook } = await import('@testing-library/react');
    const { result } = renderHook(() => m.useIntegrationStates());
    await vi.waitFor(() => expect(getAll).toHaveBeenCalled());
    expect(result.current).toBeNull();

    pushChange(states({ gitlab: connected() }), [scope(PROD, 'gitlab')]);
    await vi.waitFor(() => expect(result.current).not.toBeNull());
  });

  it('drives the pipelines gate off the loaded scopes', async () => {
    const m = (await import('./state')) as Module;
    const { renderHook } = await import('@testing-library/react');
    const { result } = renderHook(() => m.usePipelinesAvailable(PROD));
    await vi.waitFor(() => expect(result.current).toBe(true));

    // Untick pipelines for this one project - the tab goes, live, in every window.
    pushChange(states({ gitlab: connected() }), [scope(PROD, 'gitlab', { pipelines: false })]);
    await vi.waitFor(() => expect(result.current).toBe(false));
  });
});

describe('commitIdentityMismatch - the commit panel warning', () => {
  const identity = { name: 'Emma Wilson', email: 'emma.wilson@acme.test' };
  const withIdentity = (): IntegrationStates => states({ gitlab: { ...connected(), identity } });

  it('flags a repo whose effective email differs from the account', () => {
    const result = commitIdentityMismatch(
      { states: withIdentity(), scopes: [scope(PROD, 'gitlab')] },
      PROD,
      'personal@example.test',
    );
    expect(result).toEqual(identity);
  });

  it('matches emails case-insensitively - git config is not normalized', () => {
    expect(
      commitIdentityMismatch(
        { states: withIdentity(), scopes: [scope(PROD, 'gitlab')] },
        PROD,
        'Emma.Wilson@ACME.test',
      ),
    ).toBeNull();
  });

  it('stays quiet while the Git tick is off - nothing promises that identity', () => {
    expect(
      commitIdentityMismatch(
        { states: withIdentity(), scopes: [scope(PROD, 'gitlab', { git: false })] },
        PROD,
        'personal@example.test',
      ),
    ).toBeNull();
  });

  it('stays quiet when the account has no known identity', () => {
    expect(
      commitIdentityMismatch(
        { states: states({ gitlab: connected() }), scopes: [scope(PROD, 'gitlab')] },
        PROD,
        'personal@example.test',
      ),
    ).toBeNull();
  });

  it('stays quiet before the status or snapshot has loaded', () => {
    expect(commitIdentityMismatch(null, PROD, 'personal@example.test')).toBeNull();
    expect(
      commitIdentityMismatch(
        { states: withIdentity(), scopes: [scope(PROD, 'gitlab')] },
        PROD,
        null,
      ),
    ).toBeNull();
  });

  it('stays quiet for an unscoped folder', () => {
    expect(
      commitIdentityMismatch(
        { states: withIdentity(), scopes: [scope(PROD, 'gitlab')] },
        null,
        'personal@example.test',
      ),
    ).toBeNull();
  });
});
