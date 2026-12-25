import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDb, installFakeApi } from '@renderer/lib/settings/transfer-fixtures';

/**
 * The integrations' section of the settings document (slot.ts › settings),
 * driven through core's settings-transfer with the slot installed - the path
 * the JSON editor and export / import take in the app.
 */

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const GITLAB_PREFS = {
  capabilities: { git: true, pipelines: false },
  projects: { [PROJECT_ID]: { pipelines: true } },
  identity: { name: 'Emma Wilson', email: 'emmaw@example.com' },
};
const DEFAULT_PREFS = {
  capabilities: { git: true, pipelines: true },
  projects: {},
  identity: null,
};

const providerState = (preferences: typeof GITLAB_PREFS | typeof DEFAULT_PREFS) => ({
  connected: preferences !== DEFAULT_PREFS,
  login: null,
  name: null,
  avatarUrl: null,
  sshKey: null,
  capabilities: null,
  identity: null,
  tokenUnreadable: false,
  preferences,
});

let db: ReturnType<typeof fakeDb>;

beforeEach(() => {
  db = fakeDb();
  installFakeApi(db);
});

/**
 * The integrations mirror seeds itself once per module instance, so each case
 * loads fresh copies of the transfer module and the slot (and through it the
 * mirror) against the current fake bridge, the slot installed in that copy's
 * registry.
 */
async function fresh() {
  vi.resetModules();
  const { installRendererExtension } = await import('@renderer/lib/extension/registry');
  const { integrationsSlot } = await import('./slot');
  installRendererExtension({ railTools: [], integrations: integrationsSlot });
  const transfer = await import('@renderer/lib/settings/settings-transfer');
  const state = await import('./state');
  return { ...transfer, ...state };
}

describe('the integrations section of the settings document', () => {
  it('round-trips the choices and names a broken identity email', async () => {
    const t = await fresh();
    const base = t.collectAppSettings();
    const result = t.validateAppSettings({ ...base, integrations: { gitlab: GITLAB_PREFS } });
    expect(result.errors).toBeUndefined();
    expect((result.doc?.integrations as { gitlab?: unknown }).gitlab).toEqual(GITLAB_PREFS);
    // A provider with no explicit choices is a valid, empty entry.
    expect(t.validateAppSettings({ ...base, integrations: { github: {} } }).errors).toBeUndefined();
    // Same rule as main's setIdentity - fail here with a path, not at the IPC.
    const bad = t.validateAppSettings({
      ...base,
      integrations: { github: { identity: { name: 'Emma Wilson', email: 'not an email' } } },
    });
    expect(bad.errors?.some((e) => e.startsWith('integrations.github.identity.email'))).toBe(true);
  });

  it('collects each provider’s choices from the shared store', async () => {
    db.api.integrations.getAll.mockResolvedValue({
      states: { github: providerState(DEFAULT_PREFS), gitlab: providerState(GITLAB_PREFS) },
      scopes: [],
    } as never);
    const t = await fresh();
    await t.ensureIntegrationsLoaded();
    const doc = t.collectAppSettings();
    const integrations = doc.integrations as Record<string, unknown>;
    expect(integrations.gitlab).toEqual(GITLAB_PREFS);
    expect(integrations.github).toEqual(DEFAULT_PREFS);
    // The JSON editor opens on exactly this document - it must validate.
    expect(t.validateAppSettings(doc).errors).toBeUndefined();
  });

  it('leaves the section out until the store has loaded, so apply keeps main untouched', async () => {
    const t = await fresh();
    const doc = t.collectAppSettings();
    expect(doc.integrations).toBeUndefined();
    t.applyAppSettings(doc);
    expect(db.api.integrations.applySettings).not.toHaveBeenCalled();
  });

  it('writes each provider’s choices back through main', async () => {
    const t = await fresh();
    const { doc } = t.validateAppSettings({
      ...t.collectAppSettings(),
      integrations: { gitlab: GITLAB_PREFS, github: { projects: {} } },
    });
    t.applyAppSettings(doc!);
    expect(db.api.integrations.applySettings).toHaveBeenCalledWith('gitlab', GITLAB_PREFS);
    expect(db.api.integrations.applySettings).toHaveBeenCalledWith('github', { projects: {} });
  });

  it('export waits for the store, so a file written right after launch has the choices', async () => {
    db.api.integrations.getAll.mockResolvedValue({
      states: { github: providerState(DEFAULT_PREFS), gitlab: providerState(GITLAB_PREFS) },
      scopes: [],
    } as never);
    const t = await fresh();
    const doc = JSON.parse(await t.buildExportDocument());
    expect(doc.settings.integrations.gitlab).toEqual(GITLAB_PREFS);
  });
});

describe('the slot on core’s shared surfaces', () => {
  const scopes = [
    {
      projectId: 'p-acme',
      provider: null,
      remoteLabel: null,
      remotePath: null,
      capabilities: { git: true, pipelines: true },
      repos: [
        {
          name: 'api',
          path: '/Users/emmaw/code/acme/api',
          scopeKey: 'p-acme/api',
          provider: 'gitlab',
          remoteLabel: 'gitlab.com/acme',
          remotePath: 'gitlab.com/acme/api',
          capabilities: { git: true, pipelines: false },
        },
      ],
    },
  ];

  // Null until loaded: workspace-host closes Pipelines on `false`, and a
  // `false` at startup would clobber the persisted open state every launch.
  it('answers Pipelines availability only once the store has loaded', async () => {
    let answer!: (v: unknown) => void;
    db.api.integrations.getAll.mockReturnValue(
      new Promise((r) => {
        answer = r;
      }) as never,
    );
    vi.resetModules();
    const { renderHook, waitFor, act } = await import('@testing-library/react');
    const { usePipelinesKnown } = await import('./slot');
    const { result } = renderHook(() => usePipelinesKnown('p-acme'));
    expect(result.current).toBeNull();
    await act(async () =>
      answer({
        states: { github: providerState(DEFAULT_PREFS), gitlab: providerState(GITLAB_PREFS) },
        scopes,
      }),
    );
    await waitFor(() => expect(result.current).not.toBeNull());
  });

  it('offers repos by their ticks and names the folders that hold repos', async () => {
    db.api.integrations.getAll.mockResolvedValue({
      states: { github: providerState(DEFAULT_PREFS), gitlab: providerState(GITLAB_PREFS) },
      scopes,
    } as never);
    vi.resetModules();
    const { renderHook, waitFor } = await import('@testing-library/react');
    const { integrationsSlot } = await import('./slot');
    const { result } = renderHook(() => ({
      pipelines: integrationsSlot.useRepoOffered('pipelines'),
      folders: integrationsSlot.useRepoFolders(),
    }));
    await waitFor(() => expect(result.current.folders).toEqual(['/Users/emmaw/code/acme']));
    // `api` has Pipelines ticked off.
    expect(result.current.pipelines('/Users/emmaw/code/acme/api')).toBe(false);
    // A repo the scopes do not know is offered - never hidden on a guess.
    expect(result.current.pipelines('/Users/emmaw/code/other')).toBe(true);
  });
});
