import { useSyncExternalStore } from 'react';
import { isWithin, parentFolder, trimSeparators } from '@renderer/lib/path-within';

/**
 * Shared store for the git-hosting integration states (both providers) and each
 * project's scope - seeded from `integrations:getAll`, kept fresh by the
 * `integrations:changed` push that main fans out after every mutation
 * (connect/disconnect/capability ticks, from any window). All consumers read
 * from here: the Settings → Integrations cards and PROJECTS table, the side
 * rail's capability gate, the pipelines view.
 *
 * Same shape as the localStorage stores (vertical-tabs.ts): module-level
 * cache + listener set + useSyncExternalStore - but sourced over IPC.
 */

// Mirrors src/main/integrations.ts (the preload contract typechecks the calls).
export type HostingProviderId = 'github' | 'gitlab';

export type IntegrationCapabilities = { git: boolean; pipelines: boolean };

export type IntegrationState = {
  connected: boolean;
  login: string | null;
  name: string | null;
  avatarUrl: string | null;
  sshKey: { title: string; fingerprint: string; createdAt: string; wired: boolean } | null;
  capabilities: IntegrationCapabilities | null;
  /** Commit identity pinned into Git-ticked projects. Null while unknown. */
  identity: { name: string; email: string } | null;
  /** A stored token exists but the keychain can't decrypt it anymore. */
  tokenUnreadable: boolean;
  /** The choices the settings document carries (present while disconnected too). */
  preferences: IntegrationPreferences;
};

/** Mirrors main's IntegrationPreferences - the export-safe part of a connection. */
export type IntegrationPreferences = {
  capabilities: IntegrationCapabilities;
  projects: Record<string, Partial<IntegrationCapabilities>>;
  identity: { name: string; email: string } | null;
};

export type IntegrationStates = Record<HostingProviderId, IntegrationState>;

/**
 * One project's integration situation: which provider its `origin` remote
 * points at (resolved in main) and what it uses that account for. A project
 * with no scope entry yet behaves as unscoped - provider null, everything off.
 */
export type ProjectScope = {
  projectId: string;
  provider: HostingProviderId | null;
  /** Display form - `gitlab.com/acme`. */
  remoteLabel: string | null;
  /** Full `gitlab.com/acme/production-pipeline`. */
  remotePath: string | null;
  capabilities: IntegrationCapabilities;
  /**
   * A folder-of-repos project: its child checkouts, each scoped on its own.
   * Absent from a main process that predates them (a renderer hot-reloaded
   * onto an older main) - read it as none.
   */
  repos?: RepoScope[];
};

/** One child repo of a folder-of-repos project (mirrors main's RepoScope). */
export type RepoScope = {
  name: string;
  path: string;
  /** Pass as `projectId` to `setProjectCapability` to tick this repo. */
  scopeKey: string;
  provider: HostingProviderId | null;
  remoteLabel: string | null;
  remotePath: string | null;
  capabilities: IntegrationCapabilities;
};

/**
 * Renderer copy of main's SUPPORTED_CAPABILITIES: which ticks are actually
 * shipped per provider.
 */
export const SUPPORTED_CAPABILITIES: Record<HostingProviderId, IntegrationCapabilities> = {
  github: { git: true, pipelines: true },
  gitlab: { git: true, pipelines: true },
};

type Snapshot = { states: IntegrationStates; scopes: ProjectScope[] };

const EMPTY_SCOPES: ProjectScope[] = [];

let snapshot: Snapshot | null = null;
let load: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/**
 * Kick off the one-time seed (idempotent) and resolve once it has answered -
 * settings export awaits this so a snapshot taken right after launch doesn't
 * miss the integration preferences. Resolves without a snapshot when main
 * isn't ready; the `integrations:changed` push seeds the store then.
 */
/**
 * The integrations bridge - the app's (the
 * integrations are Pro). Absent in an app without extensions: no account, no scopes,
 * and every reader gets the empty snapshot.
 */
type IntegrationsBridge = {
  getAll(): Promise<{ states?: IntegrationStates; scopes?: ProjectScope[] }>;
  onChanged(cb: (states: IntegrationStates, scopes: ProjectScope[]) => void): () => void;
  /** The export document's choices (a patch: absent fields are kept). */
  applySettings?(provider: HostingProviderId, preferences: unknown): Promise<unknown>;
};

export function integrationsBridge(): IntegrationsBridge | undefined {
  return (window.api as unknown as { integrations?: IntegrationsBridge } | undefined)?.integrations;
}

let pushesFollowed = false;

export function ensureIntegrationsLoaded(): Promise<void> {
  if (load) return load;
  const bridge = integrationsBridge();
  // A partial bridge (a test's stub) counts as none, as before.
  if (!bridge?.getAll) return Promise.resolve();
  load = bridge
    .getAll()
    .then((r) => {
      if (r.states) {
        snapshot = { states: r.states, scopes: r.scopes ?? [] };
        emit();
      }
    })
    .catch(() => {
      // Main not ready - the `integrations:changed` push will seed us.
    });
  if (!pushesFollowed) {
    pushesFollowed = true;
    bridge.onChanged((states, scopes) => {
      snapshot = { states, scopes };
      emit();
    });
  }
  return load;
}

function getSnapshot(): Snapshot | null {
  return snapshot;
}

export function getIntegrationStates(): IntegrationStates | null {
  return snapshot ? snapshot.states : null;
}

function subscribe(listener: () => void): () => void {
  void ensureIntegrationsLoaded();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** States + scopes together; null until the first load resolves. */
export function useIntegrationSnapshot(): Snapshot | null {
  return useSyncExternalStore(subscribe, getSnapshot);
}

/** Both providers' states; null until loaded. */
export function useIntegrationStates(): IntegrationStates | null {
  return useIntegrationSnapshot()?.states ?? null;
}

/** Every known project's scope; empty until loaded. */
export function useProjectScopes(): ProjectScope[] {
  return useIntegrationSnapshot()?.scopes ?? EMPTY_SCOPES;
}

/** One provider's state; null until loaded. */
export function useIntegrationState(provider: HostingProviderId): IntegrationState | null {
  const all = useIntegrationStates();
  return all ? all[provider] : null;
}

export const scopeOf = (scopes: ProjectScope[], projectId: string | null): ProjectScope | null =>
  projectId ? (scopes.find((s) => s.projectId === projectId) ?? null) : null;

/**
 * Whether a project can be given this tick at all: its `origin` remote points
 * at a provider we support, that account is connected, and the capability has
 * shipped for it. This is what the settings table renders as a checkbox - a
 * project failing it gets a dash, because ticking it could not do anything.
 */
export function capabilityOffered(
  states: IntegrationStates | null,
  scope: Pick<ProjectScope | RepoScope, 'provider'> | null,
  capability: keyof IntegrationCapabilities,
): boolean {
  if (!states || !scope?.provider) return false;
  return SUPPORTED_CAPABILITIES[scope.provider][capability] && states[scope.provider].connected;
}

/** Offered for this project (or child repo) AND actually ticked on. */
export function scopeEnabled(
  states: IntegrationStates | null,
  scope: ProjectScope | RepoScope | null,
  capability: keyof IntegrationCapabilities,
): boolean {
  return capabilityOffered(states, scope, capability) && !!scope?.capabilities[capability];
}

/**
 * The child repo of a folder-of-repos project that holds `folder` - the repo
 * folder itself, a subfolder, or a worktree cut under its `.worktree/`. Null
 * for a project without child repos and for the parent folder itself.
 */
export function repoScopeFor(
  scope: ProjectScope | null,
  folder: string | null | undefined,
): RepoScope | null {
  if (!scope?.repos?.length || !folder) return null;
  return scope.repos.find((repo) => isWithin(folder, repo.path)) ?? null;
}

/**
 * Offered for this project AND actually ticked on. A folder-of-repos project
 * counts when ANY of its child repos does - in every session of it: each one
 * has the repo pickers, which list only the repos a tool may show, so a
 * session rooted in a repo with the tick off opens onto another repo instead
 * (decided 2026-09-23).
 */
export function capabilityEnabledFor(
  snap: Snapshot | null,
  projectId: string | null,
  capability: keyof IntegrationCapabilities,
): boolean {
  if (!snap) return false;
  const scope = scopeOf(snap.scopes, projectId);
  if (scope?.repos?.length) {
    return scope.repos.some((r) => scopeEnabled(snap.states, r, capability));
  }
  return scopeEnabled(snap.states, scope, capability);
}

/**
 * The folder of a folder-of-repos project - the parent its child repos sit
 * in - for a view that knows only the project id (a torn-off window). Null
 * for any other project.
 */
export function projectRepoFolder(scopes: ProjectScope[], projectId: string | null): string | null {
  const repos = scopeOf(scopes, projectId)?.repos;
  return repos?.length ? parentFolder(repos[0].path) : null;
}

/** A tool that offers a repo picker in a folder-of-repos view. */
export type RepoTool = 'changes' | 'pipelines';

/**
 * Whether a tool's repo picker offers this child repo, going by its ticks in
 * Settings › Integrations. Pipelines lists only repos that can show pipelines
 * (supported host, connected account, ticked). Changes hides a repo only when
 * its Git tick is switched OFF: a repo no connected account hosts (no remote,
 * another host) still has local changes to show. A repo the scopes do not
 * know yet (still loading, cloned a moment ago) is offered - never hidden on
 * a guess.
 */
export function repoOfferedFor(snap: Snapshot | null, repoPath: string, tool: RepoTool): boolean {
  if (!snap) return true;
  const path = trimSeparators(repoPath);
  const repo = snap.scopes
    .flatMap((s) => s.repos ?? [])
    .find((r) => trimSeparators(r.path) === path);
  if (!repo) return true;
  if (tool === 'pipelines') return scopeEnabled(snap.states, repo, 'pipelines');
  return !capabilityOffered(snap.states, repo, 'git') || repo.capabilities.git;
}

/**
 * Whether THIS project shows the Pipelines rail tab: its own remote is on a
 * provider that ships pipelines (GitLab CI, GitHub Actions), that account is connected, and
 * the project has the tick on. A project on another host - or with no remote -
 * never shows the tab, however many accounts are connected. A folder-of-repos
 * project shows it while any child repo qualifies - see capabilityEnabledFor.
 */
export function pipelinesAvailable(snap: Snapshot | null, projectId: string | null): boolean {
  return capabilityEnabledFor(snap, projectId, 'pipelines');
}

export function usePipelinesAvailable(projectId: string | null): boolean {
  return pipelinesAvailable(useIntegrationSnapshot(), projectId);
}

/**
 * The identity the project SHOULD commit as when the repo's effective author
 * email differs from it: the project is on a connected provider, Git is
 * ticked, the account's identity is known, and `statusEmail` (git's resolved
 * `user.email` for the checkout) doesn't match. Null = nothing to warn about.
 * Main normally pins the identity into the repo's local config, so a mismatch
 * means something overrode it - e.g. a hand-edited local config or an env var.
 */
export function commitIdentityMismatch(
  snap: Snapshot | null,
  projectId: string | null,
  statusEmail: string | null | undefined,
  folder?: string | null,
): { name: string; email: string } | null {
  if (!snap || !statusEmail) return null;
  const project = scopeOf(snap.scopes, projectId);
  // A folder-of-repos project has no remote of its own: the repo the checkout
  // sits in decides, and the parent folder (no repo) has nothing to warn about.
  const scope = project?.repos?.length ? repoScopeFor(project, folder) : project;
  if (!scopeEnabled(snap.states, scope, 'git') || !scope?.provider) return null;
  const identity = snap.states[scope.provider].identity;
  if (!identity || identity.email.toLowerCase() === statusEmail.trim().toLowerCase()) return null;
  return identity;
}
