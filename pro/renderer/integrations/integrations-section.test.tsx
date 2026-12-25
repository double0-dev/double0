import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RailTool } from '@renderer/lib/extension/types';
import { stubApi } from '@renderer/test-support';
import type { ProjectScope, RepoScope } from './state';

/**
 * Settings → Integrations, PROJECTS table. What matters
 * here is which projects get a real tick and which get a dash: an account is
 * connected once, but only the projects whose own remote points at it can use
 * it. This is the fix for "the Pipelines icon shows in a project that has no
 * pipelines", so the dash cases are the point of the test, not an edge case.
 */

// The collection layer is exercised elsewhere; here the project list is fixed
// so the table's decisions are the only thing under test.
const PROJECTS = [
  { id: 'p-prod', name: 'production-pipeline', color: '#a8c945', pinned: false, sortOrder: 0 },
  { id: 'p-pay', name: 'payments-api', color: '#ec4899', pinned: false, sortOrder: 1 },
  { id: 'p-web', name: 'web-dashboard', color: '#14b8a6', pinned: false, sortOrder: 2 },
  { id: 'p-ds', name: 'design-system', color: '#6366f1', pinned: false, sortOrder: 3 },
  { id: 'p-acme', name: 'acme', color: '#f59e0b', pinned: false, sortOrder: 4 },
];

vi.mock('@tanstack/react-db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-db')>()),
  useLiveQuery: () => ({ data: PROJECTS, isReady: true }),
}));

// The blunt useLiveQuery mock above would feed the PROJECT rows to the Jira
// section's connection query too, rendering a phantom second PROJECTS table.
// The Jira section has its own data flow and isn't what this file tests.
vi.mock('../jira/jira-settings', () => ({
  JiraIntegrations: () => null,
}));

const scope = (
  projectId: string,
  provider: 'github' | 'gitlab' | null,
  capabilities: { git: boolean; pipelines: boolean } = { git: true, pipelines: true },
): ProjectScope => ({
  projectId,
  provider,
  remoteLabel: provider ? `${provider}.com/acme` : null,
  remotePath: provider ? `${provider}.com/acme/repo` : null,
  capabilities,
  repos: [],
});

/** A child repo of the folder-of-repos project `acme`. */
const repo = (
  name: string,
  provider: 'github' | 'gitlab' | null,
  capabilities = { git: true, pipelines: true },
): RepoScope => ({
  name,
  path: `/Users/emmaw/code/acme/${name}`,
  scopeKey: `p-acme/${name}`,
  provider,
  remoteLabel: provider ? `${provider}.com/acme` : null,
  remotePath: provider ? `${provider}.com/acme/${name}` : null,
  capabilities,
});

const SCOPES: ProjectScope[] = [
  scope('p-prod', 'gitlab'),
  scope('p-pay', 'gitlab', { git: true, pipelines: false }),
  scope('p-web', 'github'),
  scope('p-ds', null),
  // Opened on the parent folder: no remote of its own, a checkout per stack.
  {
    ...scope('p-acme', null),
    repos: [
      repo('api', 'github', { git: true, pipelines: false }),
      repo('web', 'gitlab'),
      repo('notes', null),
    ],
  },
];

const connected = {
  connected: true,
  login: 'emmaw',
  name: 'Emma Wilson',
  avatarUrl: null,
  sshKey: null,
  capabilities: { git: true, pipelines: true },
  tokenUnreadable: false,
};

let setProjectCapability: ReturnType<typeof vi.fn>;

async function renderSection({ pipelines = true }: { pipelines?: boolean } = {}) {
  setProjectCapability = vi.fn(async () => ({ state: connected }));
  stubApi({
    integrations: {
      getAll: vi.fn(async () => ({
        states: { github: connected, gitlab: connected },
        scopes: SCOPES,
      })),
      onChanged: vi.fn(() => () => {}),
      setProjectCapability,
    },
  });
  vi.resetModules();
  // A fresh module graph has a fresh registry. Pipelines is a Pro tool:
  // registered, as in the app, its tick column is
  // there; an app without extensions' table is the `pipelines: false` case.
  if (pipelines) {
    const { installRendererExtension } = await import('@renderer/lib/extension/registry');
    installRendererExtension({ railTools: [{ id: 'pipelines' } as RailTool] });
  }
  const { IntegrationsSection } = await import('./integrations-section');
  render(<IntegrationsSection />);
  // The table only appears once the store's first load resolves.
  await screen.findByText('production-pipeline');
}

/** The row for a project, as a scope for `within` queries. */
const row = (name: string): HTMLElement =>
  screen.getByText(name).closest('div.flex')!.parentElement!;

describe('the PROJECTS table', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('has no PIPELINES column where Pro registered no Pipelines (an app without extensions)', async () => {
    await renderSection({ pipelines: false });
    const cells = within(row('production-pipeline'));
    expect(cells.getByLabelText('GIT for production-pipeline')).toBeChecked();
    expect(cells.queryByLabelText('PIPELINES for production-pipeline')).toBeNull();
    expect(screen.queryByText('PIPELINES')).toBeNull();
  });

  it('shows each project with the host its remote resolves to', async () => {
    await renderSection();
    expect(within(row('production-pipeline')).getByText('gitlab.com/acme')).toBeTruthy();
    expect(within(row('web-dashboard')).getByText('github.com/acme')).toBeTruthy();
    expect(within(row('design-system')).getByText('No git remote')).toBeTruthy();
  });

  it('offers both ticks to a GitLab project', async () => {
    await renderSection();
    const cells = within(row('production-pipeline'));
    expect(cells.getByLabelText('GIT for production-pipeline')).toBeChecked();
    expect(cells.getByLabelText('PIPELINES for production-pipeline')).toBeChecked();
  });

  it('shows one project unticked while its sibling on the same account stays on', async () => {
    // The reported problem, in table form: one GitLab account, pipelines off
    // for payments-api only.
    await renderSection();
    expect(
      within(row('payments-api')).getByLabelText('PIPELINES for payments-api'),
    ).not.toBeChecked();
    expect(
      within(row('production-pipeline')).getByLabelText('PIPELINES for production-pipeline'),
    ).toBeChecked();
  });

  it('offers both ticks to a GitHub project (GitHub Actions)', async () => {
    await renderSection();
    const cells = within(row('web-dashboard'));
    expect(cells.getByLabelText('GIT for web-dashboard')).toBeChecked();
    expect(cells.getByLabelText('PIPELINES for web-dashboard')).toBeChecked();
  });

  it('dashes out both ticks for a project with no git remote', async () => {
    await renderSection();
    const cells = within(row('design-system'));
    expect(cells.queryByLabelText('GIT for design-system')).toBeNull();
    expect(cells.queryByLabelText('PIPELINES for design-system')).toBeNull();
  });

  it('sends the project id, not just the provider, when a tick changes', async () => {
    await renderSection();
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(within(row('payments-api')).getByLabelText('PIPELINES for payments-api'));
    expect(setProjectCapability).toHaveBeenCalledWith('gitlab', 'p-pay', 'pipelines', true);
  });

  describe('a folder-of-repos project', () => {
    it('counts its repositories instead of reporting no remote', async () => {
      await renderSection();
      expect(within(row('acme')).getByText('3 repositories')).toBeTruthy();
      // Only the repo no supported host serves says so - not the project.
      expect(within(row('acme')).getAllByText('No git remote')).toHaveLength(1);
    });

    it('gives each child repo its own ticks, dashing the one no account hosts', async () => {
      await renderSection();
      expect(screen.getByLabelText('PIPELINES for acme/api')).not.toBeChecked();
      expect(screen.getByLabelText('PIPELINES for acme/web')).toBeChecked();
      expect(screen.queryByLabelText('GIT for acme/notes')).toBeNull();
      // The parent itself has nothing to tick.
      expect(screen.queryByLabelText('GIT for acme')).toBeNull();
    });

    it('stores a repo tick under the repo’s scope key, on the repo’s own provider', async () => {
      await renderSection();
      const user = userEvent.setup({ pointerEventsCheck: 0 });
      await user.click(screen.getByLabelText('PIPELINES for acme/api'));
      expect(setProjectCapability).toHaveBeenCalledWith('github', 'p-acme/api', 'pipelines', true);
    });
  });
});
