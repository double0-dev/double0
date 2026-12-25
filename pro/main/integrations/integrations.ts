import type { IpcRegistrar } from '@main/pro-ipc';
import { app, BrowserWindow, ipcMain, safeStorage } from 'electron';
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { isTrustedSender } from '@main/ipc-util';
import {
  effectiveCapabilities,
  matchProjectPath,
  matchRepo,
  remoteLabel,
  repoScopeKey,
  type ProjectPathEntry,
} from './project-scopes';
import { findChildRepos } from '@main/child-repos';
import { runtimeFor } from '@main/host-runtime';
import { keptFiles } from '@main/kept-files';
import { canKeepSecrets, secretsUnavailableMessage } from '../secure-storage';
import { demoGithubRepo, demoStoredToken, githubApiBase } from '../demo-github';
import { shellCommandPath } from '@main/shell-path';
import { hasHostBlock, removeHostBlock, upsertHostBlock } from './ssh-config-block';

/**
 * Git-hosting account integrations (Settings → Changes): a PAT
 * connects a GitHub or GitLab account; the app can then generate an SSH key and
 * register it on the provider, and every git command the app runs authenticates
 * through the integration (askpass for HTTPS remotes, a host-scoped ssh wrapper
 * for SSH remotes). Optionally - a user toggle - a key is also wired into
 * ~/.ssh/config so git inside the agent terminals authenticates too.
 *
 * Tokens are encrypted with the OS keychain (safeStorage) at rest and never
 * leave the main process; the renderer only ever sees profile metadata.
 */

const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

type ErrResult = { error: string };
const UNTRUSTED: ErrResult = { error: 'Untrusted sender' };

export type HostingProviderId = 'github' | 'gitlab';

/**
 * What a connection is used for, per project (Settings → Integrations, the
 * PROJECTS table). An account is connected once; each project then decides
 * what that account does for it - a GitLab account with pipelines on for one
 * repo and off for another no longer shows the CI rail tab everywhere.
 */
export type IntegrationCapabilities = {
  /** Push/pull/fetch auth for app-run git + commit avatars in Changes. */
  git: boolean;
  /** The CI pipelines tool window (side rail). */
  pipelines: boolean;
};

export type CapabilityId = keyof IntegrationCapabilities;

/**
 * What each provider's capabilities can actually DO today ("ticked" vs
 * "shipped"): a stored flag outside this matrix renders disabled in settings
 * and is ignored by main. Both providers ship both today (GitHub Actions
 * joined GitLab CI on 2026-09-23); the matrix stays for the next capability.
 */
export const SUPPORTED_CAPABILITIES: Record<HostingProviderId, IntegrationCapabilities> = {
  github: { git: true, pipelines: true },
  gitlab: { git: true, pipelines: true },
};

/** What the renderer sees (mirrored in the settings UI). */
export type IntegrationState = {
  connected: boolean;
  login: string | null;
  name: string | null;
  avatarUrl: string | null;
  sshKey: { title: string; fingerprint: string; createdAt: string; wired: boolean } | null;
  /** The fallback ticks for projects with no explicit choice. Null while disconnected. */
  capabilities: IntegrationCapabilities | null;
  /** Commit identity pinned into Git-ticked projects. Null while unknown. */
  identity: { name: string; email: string } | null;
  /** A stored token exists but can't be decrypted anymore (the keychain
   * Safe Storage entry changed - e.g. after an Electron reinstall/resign).
   * The settings card explains and asks for the token again. */
  tokenUnreadable: boolean;
  /**
   * The non-secret choices the settings document carries (see
   * `integrations:applySettings`). Present even while disconnected: an import
   * made before the account is connected is visible here and adopted by the
   * next connect.
   */
  preferences: IntegrationPreferences;
};

/**
 * What a settings export carries per provider - everything the user chose,
 * nothing the machine holds (token, key, ssh-config wiring stay behind).
 */
export type IntegrationPreferences = {
  /** The account-wide fallback ticks for projects that never chose. */
  capabilities: IntegrationCapabilities;
  /** Per-project ticks, by project id - only the projects that chose. */
  projects: Record<string, Partial<IntegrationCapabilities>>;
  /** Commit identity; null = none known (provider silent) and none typed. */
  identity: { name: string; email: string } | null;
};

/** What `integrations:applySettings` accepts: every field optional (absent = keep). */
export type IntegrationPreferencesPatch = {
  capabilities?: Partial<IntegrationCapabilities>;
  projects?: Record<string, Partial<IntegrationCapabilities>>;
  identity?: { name: string; email: string } | null;
};

type StoredIntegration = {
  /** safeStorage-encrypted token, base64. */
  token: string;
  login: string;
  name: string | null;
  avatarUrl: string;
  sshKey: {
    id: number;
    title: string;
    fingerprint: string;
    createdAt: string;
    wired: boolean;
  } | null;
  /**
   * The account-wide ticks - no longer edited in settings (capabilities moved
   * to the PROJECTS table), but kept as the fallback for projects that never
   * chose, so an upgrade preserves whatever the account had. Absent in
   * pre-capabilities stores.
   */
  capabilities?: IntegrationCapabilities;
  /** Per-project ticks, by project id. A project absent here uses the fallback. */
  projects?: Record<string, Partial<IntegrationCapabilities>>;
  /**
   * Commit identity written into Git-ticked projects' local git config, so a
   * commit made anywhere (app, terminal, another git client) is authored as
   * this account - a global-gitconfig rewrite by an outside tool can't leak a
   * different email in. `undefined` = pre-identity store, backfilled from the
   * provider on the next startup; `null` = the provider wouldn't say (e.g. a
   * GitHub token without the user:email scope) and the user hasn't typed one.
   */
  identity?: { name: string; email: string } | null;
};

const DEFAULT_CAPABILITIES: IntegrationCapabilities = { git: true, pipelines: true };

/** The account-wide fallback ticks (a pre-capabilities store has none). */
const capabilitiesOf = (store: StoredIntegration): IntegrationCapabilities => ({
  ...DEFAULT_CAPABILITIES,
  ...store.capabilities,
});

/**
 * One project's ticks: its own choice where it made one, the fallback
 * otherwise. A child repo of a folder-of-repos project layers its own choice
 * over the project's the same way.
 */
const projectCapabilitiesOf = (
  store: StoredIntegration,
  projectId: string | null,
  repo: string | null = null,
): IntegrationCapabilities => {
  const project = effectiveCapabilities(
    capabilitiesOf(store),
    projectId ? store.projects?.[projectId] : undefined,
  );
  if (!projectId || !repo) return project;
  return effectiveCapabilities(project, store.projects?.[repoScopeKey(projectId, repo)]);
};

/**
 * Connected AND ticked for this project AND actually shipped for this provider.
 * A null `projectId` (a folder outside every known project) falls back to the
 * account-wide ticks rather than refusing.
 */
export function isCapabilityEnabled(
  id: HostingProviderId,
  cap: CapabilityId,
  projectId: string | null = null,
  repo: string | null = null,
): boolean {
  const entry = cached.get(id);
  if (!entry) return false;
  return (
    SUPPORTED_CAPABILITIES[id][cap] && projectCapabilitiesOf(entry.store, projectId, repo)[cap]
  );
}

/**
 * The project a working directory belongs to, and - in a folder-of-repos
 * project - the child repo it sits in (the repo folder, a subfolder, or a
 * worktree cut under the repo's `.worktree/`), plus the provider whose remote
 * that repo (or else the project folder) points at.
 */
function scopeOfPath(cwd: string | null | undefined): {
  projectId: string | null;
  repo: string | null;
  provider: HostingProviderId | null;
} {
  const projectId = matchProjectPath(cwd, projectPaths);
  const path = projectId ? projectRows.find((p) => p.id === projectId)?.path : null;
  if (!projectId || !path) return { projectId, repo: null, provider: null };
  const repos = repoInfo.get(path) ?? [];
  const repo = repos.find((r) => r.name === matchRepo(cwd, repos)) ?? null;
  return repo
    ? { projectId, repo: repo.name, provider: repo.remote.provider }
    : { projectId, repo: null, provider: remoteInfo.get(path)?.provider ?? null };
}

/** Same gate, for the callers that only know a working directory. */
export function isCapabilityEnabledForPath(
  id: HostingProviderId,
  cap: CapabilityId,
  cwd: string | null | undefined,
): boolean {
  const { projectId, repo } = scopeOfPath(cwd);
  return isCapabilityEnabled(id, cap, projectId, repo);
}

type ProviderDef = {
  id: HostingProviderId;
  /** Display name; also the ssh-config marker label - never change it. */
  label: string;
  host: string;
  apiBase: string;
  /** Store filename (kept stable - 'github-integration.json' predates GitLab). */
  storeFile: string;
  keyFile: string;
  userEnvVar: string;
  tokenEnvVar: string;
  keysSettingsUrl: string;
  scopeHint: string;
  parseUser: (
    json: unknown,
  ) => { login: string; name: string | null; avatarUrl: string; email: string | null } | null;
};

const PROVIDERS: Record<HostingProviderId, ProviderDef> = {
  github: {
    id: 'github',
    label: 'GitHub',
    host: 'github.com',
    apiBase: githubApiBase(),
    storeFile: 'github-integration.json',
    keyFile: 'double0_github_ed25519',
    userEnvVar: 'DOUBLE0_GH_USER',
    tokenEnvVar: 'DOUBLE0_GH_TOKEN',
    keysSettingsUrl: 'github.com/settings/keys',
    scopeHint:
      ' The token needs the admin:public_key scope (classic) or “Git SSH keys: write” (fine-grained).',
    parseUser: (json) => {
      const u = json as {
        login?: unknown;
        name?: unknown;
        avatar_url?: unknown;
        email?: unknown;
      } | null;
      if (!u || typeof u.login !== 'string') return null;
      return {
        login: u.login,
        name: typeof u.name === 'string' ? u.name : null,
        avatarUrl: typeof u.avatar_url === 'string' ? u.avatar_url : '',
        // Null when the account's email is private - resolveIdentityEmail then
        // asks /user/emails, which needs the user:email scope.
        email: typeof u.email === 'string' && u.email ? u.email : null,
      };
    },
  },
  gitlab: {
    id: 'gitlab',
    label: 'GitLab',
    host: 'gitlab.com',
    apiBase: 'https://gitlab.com/api/v4',
    storeFile: 'gitlab-integration.json',
    keyFile: 'double0_gitlab_ed25519',
    userEnvVar: 'DOUBLE0_GL_USER',
    tokenEnvVar: 'DOUBLE0_GL_TOKEN',
    keysSettingsUrl: 'gitlab.com/-/user_settings/ssh_keys',
    scopeHint: ' The token needs the api scope.',
    parseUser: (json) => {
      const u = json as {
        username?: unknown;
        name?: unknown;
        avatar_url?: unknown;
        commit_email?: unknown;
        email?: unknown;
      } | null;
      if (!u || typeof u.username !== 'string') return null;
      // GitLab distinguishes a dedicated commit email from the primary one.
      const email = [u.commit_email, u.email].find((v) => typeof v === 'string' && v);
      return {
        login: u.username,
        name: typeof u.name === 'string' ? u.name : null,
        avatarUrl: typeof u.avatar_url === 'string' ? u.avatar_url : '',
        email: (email as string | undefined) ?? null,
      };
    },
  },
};

const providerOf = (v: unknown): ProviderDef | null =>
  v === 'github' || v === 'gitlab' ? PROVIDERS[v] : null;

const storePath = (def: ProviderDef): string => join(app.getPath('userData'), def.storeFile);
const sshDir = (): string => join(homedir(), '.ssh');
const keyPath = (def: ProviderDef): string => join(sshDir(), def.keyFile);
const pubKeyPath = (def: ProviderDef): string => `${keyPath(def)}.pub`;
const sshConfigPath = (): string => join(sshDir(), 'config');

// In-memory cache per provider: the store plus the decrypted token, loaded once
// at register time and kept fresh by every mutation. `getIntegrationsGitEnv`
// (called on every git spawn) must stay synchronous, so it reads only from here.
const cached = new Map<HostingProviderId, { store: StoredIntegration; token: string }>();

// What the store FILE holds for a provider that is not connected: preferences
// applied from a settings import before any token was entered (a token-less
// file), or the leftovers beside a token the keychain can't read anymore. The
// next connect adopts these instead of starting from defaults.
const pending = new Map<HostingProviderId, Partial<StoredIntegration>>();

// Resolves once the stores and project scopes have been read at startup.
// Anything that would otherwise answer "not connected" from an empty cache
// (and remember that answer) awaits it first.
let startupLoad: Promise<unknown> = Promise.resolve();

/**
 * Settles once the stores registered by the last `registerIntegrationsIpc()`
 * are in the cache. `integrations:get` answers from the cache at once (early
 * windows get a broadcast later), so anything that must see the persisted
 * state - a test's "restart", a caller that would otherwise remember "not
 * connected" - awaits this instead of guessing how long the read takes.
 */
export function whenIntegrationsLoaded(): Promise<void> {
  return startupLoad.then(() => undefined);
}

// Providers whose stored token exists but couldn't be decrypted (the keychain
// Safe Storage entry changed under the blob - seen in the wild after an
// Electron reinstall/resign regenerated it). Functionally disconnected, but
// the settings card explains why instead of silently showing the connect flow.
const unreadableTokens = new Set<HostingProviderId>();

// --- persistence ----------------------------------------------------------------

/** The store file as written, whatever it holds; null when absent or corrupt. */
async function readRawStore(def: ProviderDef): Promise<Partial<StoredIntegration> | null> {
  try {
    const raw: unknown = JSON.parse(await readFile(storePath(def), 'utf8'));
    return raw && typeof raw === 'object' ? (raw as Partial<StoredIntegration>) : null;
  } catch {
    return null;
  }
}

async function loadStore(def: ProviderDef): Promise<void> {
  cached.delete(def.id);
  pending.delete(def.id);
  unreadableTokens.delete(def.id);
  const raw = await readRawStore(def);
  if (!raw) return; // No integration yet.
  if (!raw.token) {
    pending.set(def.id, raw);
    return;
  }
  const demo = def.id === 'github' ? demoStoredToken(raw.token) : null;
  if (demo === 'refuse') {
    // A real token in a demo profile: never decrypted, never sent to the mock.
    pending.set(def.id, raw);
    return;
  }
  if (demo) {
    cached.set(def.id, { store: raw as StoredIntegration, token: demo.token });
    return;
  }
  // A token we can't read still leaves the user's choices beside it - keep
  // them for the reconnect the settings card is about to ask for.
  pending.set(def.id, raw);
  if (!canKeepSecrets(safeStorage, process.platform)) {
    unreadableTokens.add(def.id);
    return;
  }
  try {
    const token = safeStorage.decryptString(Buffer.from(raw.token, 'base64'));
    cached.set(def.id, { store: raw as StoredIntegration, token });
    pending.delete(def.id);
  } catch {
    unreadableTokens.add(def.id);
  }
}

async function saveStore(def: ProviderDef, store: StoredIntegration, token: string): Promise<void> {
  await writeFile(storePath(def), JSON.stringify(store, null, 2), { mode: 0o600 });
  cached.set(def.id, { store, token });
  pending.delete(def.id);
  unreadableTokens.delete(def.id);
}

/** Persist preferences for a provider that is NOT connected (no token to keep). */
async function savePending(def: ProviderDef, store: Partial<StoredIntegration>): Promise<void> {
  await writeFile(storePath(def), JSON.stringify(store, null, 2), { mode: 0o600 });
  pending.set(def.id, store);
}

async function clearStore(def: ProviderDef): Promise<void> {
  cached.delete(def.id);
  pending.delete(def.id);
  unreadableTokens.delete(def.id);
  await rm(storePath(def), { force: true });
}

/** The exportable choices of a store (connected or pending); defaults when neither. */
const preferencesOf = (store: Partial<StoredIntegration> | undefined): IntegrationPreferences => ({
  capabilities: { ...DEFAULT_CAPABILITIES, ...store?.capabilities },
  projects: { ...store?.projects },
  identity: store?.identity ?? null,
});

/** Decode one `{ git?, pipelines? }` object; null when it is not one. */
function parseTicks(v: unknown): Partial<IntegrationCapabilities> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Partial<IntegrationCapabilities> = {};
  for (const cap of ['git', 'pipelines'] as const) {
    const val = (v as Record<string, unknown>)[cap];
    if (val === undefined) continue;
    if (typeof val !== 'boolean') return null;
    out[cap] = val;
  }
  return out;
}

/** Git accepts nearly anything as an email; refuse only the obviously broken. */
const isPlausibleEmail = (v: unknown): v is string =>
  typeof v === 'string' && !!v.trim() && v.includes('@') && !/\s/.test(v.trim());

/**
 * Validate an `integrations:applySettings` payload into a store patch. Every
 * field is optional (absent = keep); a present field replaces the stored one
 * wholesale - the settings document is the complete list of choices, so a
 * project it doesn't mention has no choice of its own anymore.
 */
function parsePreferences(
  raw: unknown,
): { patch: Partial<StoredIntegration>; error?: undefined } | { patch?: undefined; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return { error: 'Invalid preferences' };
  const p = raw as Record<string, unknown>;
  const patch: Partial<StoredIntegration> = {};
  if (p.capabilities !== undefined) {
    const ticks = parseTicks(p.capabilities);
    if (!ticks) return { error: 'Invalid capabilities' };
    patch.capabilities = { ...DEFAULT_CAPABILITIES, ...ticks };
  }
  if (p.projects !== undefined) {
    if (!p.projects || typeof p.projects !== 'object' || Array.isArray(p.projects)) {
      return { error: 'Invalid project capabilities' };
    }
    const projects: Record<string, Partial<IntegrationCapabilities>> = {};
    for (const [projectId, ticks] of Object.entries(p.projects)) {
      const parsed = projectId ? parseTicks(ticks) : null;
      if (!parsed)
        return { error: `Invalid capabilities for project ${projectId || '(empty id)'}` };
      projects[projectId] = parsed;
    }
    patch.projects = projects;
  }
  if (p.identity !== undefined) {
    if (p.identity === null) {
      patch.identity = null;
    } else {
      const id = p.identity as Record<string, unknown> | null;
      if (!id || typeof id !== 'object' || !isNonEmptyStr(id.name) || !id.name.trim()) {
        return { error: 'Invalid commit identity' };
      }
      if (!isPlausibleEmail(id.email)) return { error: 'Enter a valid email address.' };
      patch.identity = { name: id.name.trim(), email: id.email.trim() };
    }
  }
  return { patch };
}

function toState(def: ProviderDef): IntegrationState {
  const entry = cached.get(def.id);
  if (!entry) {
    return {
      connected: false,
      login: null,
      name: null,
      avatarUrl: null,
      sshKey: null,
      capabilities: null,
      identity: null,
      tokenUnreadable: unreadableTokens.has(def.id),
      preferences: preferencesOf(pending.get(def.id)),
    };
  }
  const { store } = entry;
  return {
    connected: true,
    login: store.login,
    name: store.name,
    avatarUrl: store.avatarUrl,
    sshKey: store.sshKey
      ? {
          title: store.sshKey.title,
          fingerprint: store.sshKey.fingerprint,
          createdAt: store.sshKey.createdAt,
          wired: store.sshKey.wired,
        }
      : null,
    capabilities: capabilitiesOf(store),
    identity: store.identity ?? null,
    tokenUnreadable: false,
    preferences: preferencesOf(store),
  };
}

export type IntegrationStates = Record<HostingProviderId, IntegrationState>;

const allStates = (): IntegrationStates => ({
  github: toState(PROVIDERS.github),
  gitlab: toState(PROVIDERS.gitlab),
});

// --- project scopes ------------------------------------------------------------------
// Which provider each project actually talks to (from its origin remote) and what
// it uses that account for. Both the settings table and the side rail's Pipelines
// gate read this: a project on GitHub must not show a rail tab because a GitLab
// account happens to be connected somewhere else.

/** One project's integration situation, as the renderer sees it. */
export type ProjectScope = {
  projectId: string;
  /** Resolved from the project's `origin` remote; null when it has none we host. */
  provider: HostingProviderId | null;
  /** Display form - `gitlab.com/acme`. Null without a provider. */
  remoteLabel: string | null;
  /** Full `gitlab.com/acme/production-pipeline`, for the row's title. */
  remotePath: string | null;
  /** Effective ticks (own choice, else the account fallback). */
  capabilities: IntegrationCapabilities;
  /**
   * A folder-of-repos project (its folder is no checkout): the checkouts
   * directly under it, each with its own remote and ticks. Empty otherwise.
   */
  repos: RepoScope[];
};

/** One child repo of a folder-of-repos project. */
export type RepoScope = {
  /** Folder name under the project (`api`). */
  name: string;
  path: string;
  /** Where its ticks are stored - pass it as `projectId` to setProjectCapability. */
  scopeKey: string;
  provider: HostingProviderId | null;
  remoteLabel: string | null;
  remotePath: string | null;
  capabilities: IntegrationCapabilities;
};

type RemoteInfo = { provider: HostingProviderId | null; label: string | null; path: string | null };

const NO_REMOTE: RemoteInfo = { provider: null, label: null, path: null };

// Projects as main last read them, plus every folder that maps back to one
// (project dir + session worktrees) for `isCapabilityEnabledForPath`.
let projectRows: { id: string; path: string | null }[] = [];
let projectPaths: ProjectPathEntry[] = [];
// origin remote by project folder - a git spawn per project, so it is kept
// until the project list changes rather than re-run per broadcast.
const remoteInfo = new Map<string, RemoteInfo>();
// The child repos of each folder-of-repos project folder, with their remotes.
// Resolved alongside `remoteInfo` and dropped with it.
type ChildRepoInfo = { name: string; path: string; remote: RemoteInfo };
const repoInfo = new Map<string, ChildRepoInfo[]>();
// Project folders in no checkout at all - the only ones whose children are
// re-listed on every pass (see refreshProjectScopes).
const repoParents = new Set<string>();
let scopeRefresh: Promise<void> | null = null;

/** Scopes from what is already cached - synchronous, for every broadcast. */
function scopesSnapshot(): ProjectScope[] {
  return projectRows.map((project) => {
    const info = (project.path ? remoteInfo.get(project.path) : undefined) ?? NO_REMOTE;
    const store = info.provider ? cached.get(info.provider)?.store : undefined;
    const repos = (project.path ? repoInfo.get(project.path) : undefined) ?? [];
    return {
      projectId: project.id,
      provider: info.provider,
      remoteLabel: info.label,
      remotePath: info.path,
      capabilities: store ? projectCapabilitiesOf(store, project.id) : { ...DEFAULT_CAPABILITIES },
      repos: repos.map((repo) => {
        const { provider, label, path } = repo.remote;
        const repoStore = provider ? cached.get(provider)?.store : undefined;
        return {
          name: repo.name,
          path: repo.path,
          scopeKey: repoScopeKey(project.id, repo.name),
          provider,
          remoteLabel: label,
          remotePath: path,
          capabilities: repoStore
            ? projectCapabilitiesOf(repoStore, project.id, repo.name)
            : { ...DEFAULT_CAPABILITIES },
        };
      }),
    };
  });
}

/** `origin` for a project folder, mapped to a provider (empty when it has none). */
async function resolveRemote(path: string): Promise<RemoteInfo> {
  try {
    const r = await runCmd('git', ['-C', path, 'remote', 'get-url', 'origin'], path);
    if (r.code !== 0) return NO_REMOTE;
    const match = matchRemote(r.out.trim());
    if (!match) return NO_REMOTE;
    const host = PROVIDERS[match.provider].host;
    return {
      provider: match.provider,
      label: remoteLabel(host, match.repoPath),
      path: `${host}/${match.repoPath}`,
    };
  } catch {
    return NO_REMOTE; // git missing or the folder is gone - treat as no remote.
  }
}

/** Whether a project folder is in no checkout at all - a possible folder of repos. */
async function inNoCheckout(path: string): Promise<boolean> {
  try {
    return (await runCmd('git', ['-C', path, 'rev-parse', '--show-toplevel'], path)).code !== 0;
  } catch {
    return false; // git missing - no repos to offer either way
  }
}

/**
 * The checkouts directly under a folder-of-repos project folder, each with its
 * `origin`. Repos already in `known` keep their resolved remote; only new ones
 * spawn git - so re-listing on every pass costs one directory read.
 */
async function resolveRepos(path: string, known: ChildRepoInfo[] = []): Promise<ChildRepoInfo[]> {
  const repos = await findChildRepos(path);
  return Promise.all(
    repos.map(
      async (repo) =>
        known.find((k) => k.path === repo.path) ?? {
          ...repo,
          remote: await resolveRemote(repo.path),
        },
    ),
  );
}

/**
 * Re-read the projects (and their session worktrees) from the local DB and
 * resolve any remote we haven't seen, then push the fresh scopes out. Runs on
 * startup, whenever the projects/sessions tables change, and on demand from the
 * settings screen. Concurrent calls share one pass.
 */
export function refreshProjectScopes(opts: { rereadRemotes?: boolean } = {}): Promise<void> {
  if (scopeRefresh) {
    // A pass in flight may have read the project list before the caller's
    // change, and a plain one re-reads no remotes - a re-read request queues
    // its own pass behind it instead of being answered by the wrong one.
    return opts.rereadRemotes ? scopeRefresh.then(() => refreshProjectScopes(opts)) : scopeRefresh;
  }
  // A remote can be added to a project long after it was created, so the
  // settings screen's load re-runs the lookups rather than trusting the cache.
  scopeRefresh = (async () => {
    try {
      // Imported lazily: pulling PGlite in at module load would drag the whole
      // database into every consumer of this module (and into its unit tests).
      const [{ getDb }, { agentSessions, projects }] = await Promise.all([
        import('@main/db/client'),
        import('@main/db/schema'),
      ]);
      const db = await getDb();
      const rows = await db.select({ id: projects.id, path: projects.path }).from(projects);
      const sessions = await db
        .select({
          projectId: agentSessions.projectId,
          worktreePath: agentSessions.worktreePath,
          rootPath: agentSessions.rootPath,
        })
        .from(agentSessions);
      projectRows = rows;
      const entries: ProjectPathEntry[] = [];
      for (const row of rows) if (row.path) entries.push({ projectId: row.id, path: row.path });
      for (const session of sessions) {
        if (!session.projectId) continue;
        for (const path of [session.worktreePath, session.rootPath]) {
          if (path) entries.push({ projectId: session.projectId, path });
        }
      }
      projectPaths = entries;
      // Drop folders that are no longer projects, resolve the ones we gained
      // (or all of them, when the caller wants a re-read). Each result is
      // written as it lands rather than clearing up front, so the synchronous
      // snapshot never blinks back to "no remote" mid-refresh.
      const live = new Set(rows.map((row) => row.path).filter((p): p is string => !!p));
      for (const path of [...remoteInfo.keys()]) {
        if (!live.has(path)) {
          remoteInfo.delete(path);
          repoInfo.delete(path);
          repoParents.delete(path);
        }
      }
      const setRepos = (path: string, repos: ChildRepoInfo[]): void => {
        if (repos.length) repoInfo.set(path, repos);
        else repoInfo.delete(path);
      };
      const stale = [...live].filter((path) => opts.rereadRemotes || !remoteInfo.has(path));
      // Folder-of-repos projects re-list their children on EVERY pass (one
      // directory read; remotes only for new repos): a stack cloned after
      // launch must get its own scope - ticks, git env, identity pin - as soon
      // as a session or the picker reaches it, not when Settings next opens.
      const relist = [...live].filter((path) => !stale.includes(path) && repoParents.has(path));
      await Promise.all([
        ...stale.map(async (path) => {
          const remote = await resolveRemote(path);
          remoteInfo.set(path, remote);
          // Only a folder with no hosted remote of its own, in no checkout at
          // all, can be a folder of repos.
          if (!remote.provider && (await inNoCheckout(path))) {
            repoParents.add(path);
            setRepos(path, await resolveRepos(path));
          } else {
            repoParents.delete(path);
            repoInfo.delete(path);
          }
        }),
        ...relist.map(async (path) => setRepos(path, await resolveRepos(path, repoInfo.get(path)))),
      ]);
    } catch {
      // No database yet (first launch, or it failed to open) - scopes stay as
      // they are; every consumer treats an unknown project as unscoped.
    } finally {
      scopeRefresh = null;
    }
  })();
  return scopeRefresh;
}

/** Coalesce a burst of row changes into one pass, at most every half second. */
let scopeSweep: NodeJS.Timeout | null = null;

/**
 * The projects or sessions table changed. Sessions churn constantly (a status
 * flip on every agent tick) while their folders almost never do, so the sweep
 * is debounced and only broadcasts when the resulting scopes actually differ -
 * otherwise every window would re-render on every keystroke an agent makes.
 */
export function onProjectsChanged(): void {
  if (scopeSweep) return;
  scopeSweep = setTimeout(() => {
    scopeSweep = null;
    void refreshProjectScopes().then(() => {
      if (JSON.stringify(scopesSnapshot()) !== lastScopesJson) broadcastIntegrationsChanged();
    });
  }, 500);
}

// Main-side subscribers (the pipelines module tears down feeds when a provider
// disconnects or its `pipelines` tick goes off).
const mutationListeners = new Set<() => void>();

/** Subscribe to any integrations mutation (connect/disconnect/capability). */
export function onIntegrationsMutated(listener: () => void): () => void {
  mutationListeners.add(listener);
  return () => {
    mutationListeners.delete(listener);
  };
}

/**
 * Fan the fresh state out to every window (`integrations:changed`) and to
 * main-side subscribers. Called after every mutating handler - connection
 * state is global app state, unlike the per-watcher `git:changed`.
 */
// What the last broadcast carried, so the project sweep can skip a no-op push.
let lastScopesJson = '';

function broadcastIntegrationsChanged(): void {
  const states = allStates();
  const scopes = scopesSnapshot();
  lastScopesJson = JSON.stringify(scopes);
  // Connecting an account (or ticking `git` for a project) changes what a
  // lookup would answer - without this the graph waits out the TTL first.
  avatarCache.clear();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('integrations:changed', { states, scopes });
  }
  for (const listener of mutationListeners) listener();
  // Every mutation that can change which identity a project should carry comes
  // through here (connect/disconnect/ticks/identity edits, the project sweep,
  // startup) - re-pin the local configs to match.
  void syncCommitIdentities().catch(() => {});
}

// --- provider APIs ---------------------------------------------------------------
// Both providers speak near-identical REST here: GET <user>, POST/DELETE keys,
// Bearer-token auth (GitLab accepts Bearer for PATs too).

/**
 * How long a provider call may hang before it is given up on. Without this a
 * stalled endpoint (captive portal, black-holed connection) left
 * `integrations:connect` - and the settings dialog behind it - waiting forever
 * with no way out but restarting the app.
 */
const API_TIMEOUT_MS = 20_000;

async function apiFetch(
  def: ProviderDef,
  token: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; json: unknown }> {
  let res: Response;
  try {
    res = await fetch(`${def.apiBase}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(def.id === 'github' ? { 'X-GitHub-Api-Version': '2022-11-28' } : {}),
        'User-Agent': 'double0-desktop',
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  } catch (err) {
    // Every caller reports `err.message`; the raw abort reason ("signal is
    // aborted without reason") says nothing useful to a user.
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new Error(`${def.label} did not respond in time.`, { cause: err });
    }
    throw err;
  }
  const json: unknown = await res.json().catch(() => null);
  return { status: res.status, json };
}

/** Best human message from an API error body (GitLab nests field errors in objects). */
const apiMessage = (json: unknown, fallback: string): string => {
  const message = (json as { message?: unknown; error?: unknown } | null)?.message;
  if (typeof message === 'string') return message;
  if (message && typeof message === 'object') {
    const parts = Object.entries(message as Record<string, unknown>).map(
      ([field, errors]) => `${field} ${[errors].flat().join(', ')}`,
    );
    if (parts.length) return parts.join('; ');
  }
  const error = (json as { error?: unknown } | null)?.error;
  return typeof error === 'string' ? error : fallback;
};

/**
 * Why GitLab's REST side said 401: its OAuth-style error body names an expired
 * or a revoked token. Anything else (bad token, wrong header) stays null.
 */
const tokenRejectionReason = (json: unknown): 'expired' | 'revoked' | null => {
  const description = (json as { error_description?: unknown } | null)?.error_description;
  if (typeof description !== 'string') return null;
  if (/expired/i.test(description)) return 'expired';
  if (/revoked/i.test(description)) return 'revoked';
  return null;
};

/** `<Label> rejected the token`, naming the reason when the provider gave one. */
function rejectedMessage(def: ProviderDef, json: unknown): string {
  const why = tokenRejectionReason(json);
  const detail =
    why === 'expired' ? ' - it has expired' : why === 'revoked' ? ' - it was revoked' : '';
  return `${def.label} rejected the token${detail}.`;
}

export type TokenInspection =
  | { status: 'ok'; scopes: string[]; expiresAt: string | null }
  | { status: 'expired' | 'revoked' | 'invalid' }
  /** Not a personal token (OAuth, CI job), no such endpoint, or offline. */
  | { status: 'unknown' };

/**
 * What the token itself says it may do. GitLab's `/personal_access_tokens/self`
 * is exempt from the usual api/read_api gate (it answers for ANY scope), so it
 * is the one call that tells a working token from one `/user` accepts but
 * GraphQL - and so Pipelines - answers 401. GitHub has no equivalent that
 * covers fine-grained tokens: unknown there.
 */
async function inspectToken(def: ProviderDef, token: string): Promise<TokenInspection> {
  if (def.id !== 'gitlab') return { status: 'unknown' };
  try {
    const r = await apiFetch(def, token, '/personal_access_tokens/self');
    if (r.status === 401) return { status: tokenRejectionReason(r.json) ?? 'invalid' };
    const body = r.json as { scopes?: unknown; expires_at?: unknown } | null;
    if (r.status !== 200 || !Array.isArray(body?.scopes)) return { status: 'unknown' };
    return {
      status: 'ok',
      scopes: body.scopes.filter((s): s is string => typeof s === 'string'),
      expiresAt: typeof body.expires_at === 'string' ? body.expires_at : null,
    };
  } catch {
    return { status: 'unknown' };
  }
}

/** `it has: read_user, read_repository` / `it has none`. */
const scopesPhrase = (scopes: string[]): string =>
  scopes.length ? `it has: ${scopes.join(', ')}` : 'it has none';

/**
 * The account's commit email. Usually already on the /user payload (GitLab
 * even has a dedicated `commit_email`); GitHub hides a private email there, so
 * fall back to /user/emails - which needs the user:email scope. Null when the
 * provider won't say: the settings card then shows an empty identity the user
 * can type in.
 */
async function resolveIdentityEmail(
  def: ProviderDef,
  token: string,
  parsed: { email: string | null },
): Promise<string | null> {
  if (parsed.email) return parsed.email;
  if (def.id !== 'github') return null;
  try {
    const r = await apiFetch(def, token, '/user/emails');
    if (r.status !== 200 || !Array.isArray(r.json)) return null;
    const rows = r.json as { email?: unknown; primary?: unknown }[];
    const primary = rows.find((row) => row.primary === true) ?? rows[0];
    return typeof primary?.email === 'string' && primary.email ? primary.email : null;
  } catch {
    return null; // Offline - the backfill retries on the next startup.
  }
}

// --- local commands ---------------------------------------------------------------

/**
 * Run a tool and collect its output, on the machine `at` lives on (this one
 * when absent - host-runtime.ts). Rejects only when it cannot run at all.
 */
async function runCmd(
  cmd: string,
  args: string[],
  at?: string,
): Promise<{ code: number; out: string; err: string }> {
  const r = await runtimeFor(at).exec(cmd, args);
  return { code: r.code, out: r.stdout, err: r.stderr };
}

// --- commit identity ---------------------------------------------------------------
// Git-ticked projects get the connected account's identity written into their
// repo-LOCAL git config. Local config beats global unconditionally, and the
// repo's worktrees share it - so commits made anywhere (the app, an embedded
// terminal, another git client) are authored as the account even when an
// outside tool rewrites ~/.gitconfig under us (some git clients do exactly
// that when switching profiles).

/**
 * Marker key recording the email double0 wrote. Pinning and unpinning both
 * require it to match `user.email`: an identity the user set themselves (no
 * marker, or edited since) is never overwritten and never removed.
 */
const IDENTITY_MARKER_KEY = 'double0.identityEmail';

async function gitConfigGet(path: string, key: string): Promise<string | null> {
  try {
    const r = await runCmd('git', ['-C', path, 'config', '--local', '--get', key], path);
    return r.code === 0 ? r.out.trim() : null;
  } catch {
    return null; // git missing - nothing to pin onto anyway.
  }
}

async function gitConfigSet(path: string, key: string, value: string): Promise<void> {
  await runCmd('git', ['-C', path, 'config', key, value], path).catch(() => {});
}

async function gitConfigUnset(path: string, key: string): Promise<void> {
  await runCmd('git', ['-C', path, 'config', '--unset', key], path).catch(() => {});
}

async function pinIdentity(path: string, identity: { name: string; email: string }): Promise<void> {
  const [current, marker] = await Promise.all([
    gitConfigGet(path, 'user.email'),
    gitConfigGet(path, IDENTITY_MARKER_KEY),
  ]);
  // A local identity we didn't write is the user's own choice - leave it.
  if (current != null && current !== marker) return;
  if (current !== identity.email || (await gitConfigGet(path, 'user.name')) !== identity.name) {
    await gitConfigSet(path, 'user.name', identity.name);
    await gitConfigSet(path, 'user.email', identity.email);
  }
  if (marker !== identity.email) await gitConfigSet(path, IDENTITY_MARKER_KEY, identity.email);
}

async function unpinIdentity(path: string): Promise<void> {
  const marker = await gitConfigGet(path, IDENTITY_MARKER_KEY);
  if (marker == null) return;
  // Only remove what is still ours; a hand-edited value stays.
  if ((await gitConfigGet(path, 'user.email')) === marker) {
    await gitConfigUnset(path, 'user.email');
    await gitConfigUnset(path, 'user.name');
  }
  await gitConfigUnset(path, IDENTITY_MARKER_KEY);
}

async function runIdentityPass(): Promise<void> {
  const rows = projectRows.filter((p): p is { id: string; path: string } => !!p.path);
  // A folder-of-repos project pins each child repo on its own remote + tick;
  // the parent folder is no checkout, so there is nothing to pin there.
  type Target = {
    path: string;
    projectId: string;
    repo: string | null;
    provider: HostingProviderId | null;
  };
  const targets = rows.flatMap((project): Target[] => {
    const repos = repoInfo.get(project.path);
    if (repos?.length) {
      return repos.map((repo) => ({
        path: repo.path,
        projectId: project.id,
        repo: repo.name,
        provider: repo.remote.provider,
      }));
    }
    const provider = remoteInfo.get(project.path)?.provider ?? null;
    return [{ path: project.path, projectId: project.id, repo: null, provider }];
  });
  await Promise.all(
    targets.map(async ({ path, projectId, repo, provider }) => {
      const identity = provider ? (cached.get(provider)?.store.identity ?? null) : null;
      if (provider && identity && isCapabilityEnabled(provider, 'git', projectId, repo)) {
        await pinIdentity(path, identity);
      } else {
        await unpinIdentity(path);
      }
    }),
  );
}

// Serialized + coalesced. Callers before a queued pass STARTS share it (it
// will observe their state change); callers during a RUNNING pass get a fresh
// one chained behind - an in-flight pass may predate the mutation they just
// made, so its promise must never stand in for a new pass.
let identityTail: Promise<void> = Promise.resolve();
let identityQueued: Promise<void> | null = null;

/**
 * Bring every project's local git config in line with its scope: pin where the
 * provider is connected, Git is ticked and an identity is known; unpin (only
 * what we wrote) everywhere else. Idempotent - safe to run after any mutation.
 * The returned promise resolves after a pass that started at-or-after this
 * call finished.
 */
export function syncCommitIdentities(): Promise<void> {
  if (identityQueued) return identityQueued;
  const queued = identityTail.then(() => {
    if (identityQueued === queued) identityQueued = null;
    return runIdentityPass();
  });
  identityQueued = queued;
  identityTail = queued.catch(() => {});
  return queued;
}

// --- git auth plumbing --------------------------------------------------------------
// Two tiny helper scripts let every git the APP spawns authenticate through the
// integrations without touching global config:
//  - askpass: answers git's HTTPS credential prompts, but only for hosts whose
//    provider is connected (env var present).
//  - ssh wrapper: forces a provider's key for its host, falls through to plain
//    ssh for every other host (so e.g. a Hetzner remote still uses the user's
//    own agent). Used via GIT_SSH_COMMAND regardless of the terminal toggle, so
//    the app never depends on ~/.ssh/config state.
// They live under the OS temp dir - a per-user, space-free path (GIT_ASKPASS /
// GIT_SSH_COMMAND are shell-split, so spaces in userData would break them).

const scriptsDir = (): string => join(app.getPath('temp'), 'double0-git');
const askpassPath = (): string => join(scriptsDir(), 'askpass.sh');
const sshWrapperPath = (): string => join(scriptsDir(), 'ssh-hosting.sh');

/**
 * Answers git's HTTPS credential prompts from the environment.
 *
 * The host is PARSED OUT of the prompt and compared EXACTLY - never
 * substring-matched. Git asks `<What> for '<proto>://[user@]<host>[/path]': `,
 * so a glob like `*github.com*` also matches the remotes
 * `https://github.com.evil.example/…` (suffix) and
 * `https://github.com@evil.example/…` (the host spoofed into the userinfo,
 * which reads as "github.com" at a glance) - either would be handed the real
 * token. Anything that isn't exactly a provider host exits 1, which makes git
 * fall through to its normal credential handling.
 */
const ASKPASS_SCRIPT = `#!/bin/sh
# double0: answers git credential prompts for connected hosts from the environment.
# The host is compared EXACTLY - see ASKPASS_SCRIPT in src/main/integrations.ts.
ans() { [ -n "$1" ] || exit 1; printf '%s\\n' "$1"; exit 0; }

prompt="$1"
url=\${prompt#*\\'}   # drop up to the opening quote
url=\${url%\\'*}      # drop from the closing quote on
url=\${url#*://}     # scheme
url=\${url##*@}      # userinfo (longest match: a '@' may appear in a password)
host=\${url%%/*}     # path
host=\${host%%:*}    # port

case "$prompt" in
  Username*)
    case "$host" in
      ${PROVIDERS.github.host}) ans "$DOUBLE0_GH_USER" ;;
      ${PROVIDERS.gitlab.host}) ans "$DOUBLE0_GL_USER" ;;
    esac ;;
  Password*)
    case "$host" in
      ${PROVIDERS.github.host}) ans "$DOUBLE0_GH_TOKEN" ;;
      ${PROVIDERS.gitlab.host}) ans "$DOUBLE0_GL_TOKEN" ;;
    esac ;;
esac
exit 1
`;

/**
 * Forces a provider's key for its host, plain ssh for everything else.
 *
 * Same exact-match discipline as the askpass script: a bare `*github.com*`
 * also fires for `git@github.com.evil.example`, offering the app's managed key
 * to an attacker-controlled host. Stripping a `user@` prefix and comparing the
 * remainder exactly keeps option args and remote commands from matching too.
 */
const SSH_WRAPPER_SCRIPT = `#!/bin/sh
# double0: use an integration key for its host, plain ssh for anything else.
# The host is compared EXACTLY - see SSH_WRAPPER_SCRIPT in src/main/integrations.ts.
for a in "$@"; do
  case "\${a##*@}" in
    ${PROVIDERS.github.host})
      [ -f "$HOME/.ssh/${PROVIDERS.github.keyFile}" ] && exec ssh -o IdentitiesOnly=yes -o IdentityAgent=none -i "$HOME/.ssh/${PROVIDERS.github.keyFile}" "$@"
      break ;;
    ${PROVIDERS.gitlab.host})
      [ -f "$HOME/.ssh/${PROVIDERS.gitlab.keyFile}" ] && exec ssh -o IdentitiesOnly=yes -o IdentityAgent=none -i "$HOME/.ssh/${PROVIDERS.gitlab.keyFile}" "$@"
      break ;;
  esac
done
exec ssh "$@"
`;

/** The helper scripts, for the tests that run them through /bin/sh. */
export const GIT_AUTH_SCRIPTS = {
  askpass: ASKPASS_SCRIPT,
  sshWrapper: SSH_WRAPPER_SCRIPT,
} as const;

/**
 * Writes the helper scripts - again whenever one has gone. The temp folder is
 * not ours to keep: macOS sweeps files it has not seen used for a few days, and
 * an app left open that long pushed into `fatal: cannot exec
 * '…/double0-git/ssh-hosting.sh': No such file or directory` (2026-10-19).
 * Null when the write fails - the env then leaves git on its own auth.
 */
const gitScripts = keptFiles(() => {
  mkdirSync(scriptsDir(), { recursive: true, mode: 0o700 });
  writeFileSync(askpassPath(), ASKPASS_SCRIPT, { mode: 0o700 });
  writeFileSync(sshWrapperPath(), SSH_WRAPPER_SCRIPT, { mode: 0o700 });
  // mode in writeFile only applies on create - normalize pre-existing files.
  chmodSync(askpassPath(), 0o700);
  chmodSync(sshWrapperPath(), 0o700);
  return { path: scriptsDir(), files: [askpassPath(), sshWrapperPath()] };
});

/**
 * Extra env for app-spawned git so it authenticates via the connected
 * integrations. Synchronous (read per spawn); empty when none are connected.
 * `cwd` scopes the Git tick to the project that folder belongs to.
 */
export function getIntegrationsGitEnv(cwd?: string | null): NodeJS.ProcessEnv {
  if (cached.size === 0) return {};
  if (!gitScripts()) return {};
  const { projectId, repo } = scopeOfPath(cwd);
  const env: NodeJS.ProcessEnv = { GIT_ASKPASS: askpassPath() };
  let anyKey = false;
  for (const def of Object.values(PROVIDERS)) {
    const entry = cached.get(def.id);
    // The project's Git tick (Settings → Integrations) gates the token env;
    // the SSH key + its wrapper are account-level plumbing and stay.
    if (!entry || !isCapabilityEnabled(def.id, 'git', projectId, repo)) {
      if (entry?.store.sshKey && existsSync(keyPath(def))) anyKey = true;
      continue;
    }
    env[def.userEnvVar] = entry.store.login;
    env[def.tokenEnvVar] = entry.token;
    if (entry.store.sshKey && existsSync(keyPath(def))) anyKey = true;
  }
  if (anyKey) env.GIT_SSH_COMMAND = shellCommandPath(sshWrapperPath());
  return env;
}

// --- ~/.ssh/config wiring (the user-facing terminal toggle) -------------------------

async function setTerminalWiring(def: ProviderDef, enabled: boolean): Promise<void> {
  const path = sshConfigPath();
  let config = '';
  try {
    config = await readFile(path, 'utf8');
  } catch {
    if (!enabled) return; // nothing to unwire
  }
  if (enabled) {
    await mkdir(sshDir(), { recursive: true, mode: 0o700 });
    const spec = { label: def.label, host: def.host, identityFile: `~/.ssh/${def.keyFile}` };
    await writeFile(path, upsertHostBlock(config, spec), { mode: 0o600 });
  } else if (hasHostBlock(config, def.label)) {
    await writeFile(path, removeHostBlock(config, def.label), { mode: 0o600 });
  }
}

// --- SSH key lifecycle ----------------------------------------------------------------

/** Read the public key, generating the pair first if it doesn't exist yet. */
async function ensureKeyPair(def: ProviderDef, title: string): Promise<string> {
  if (!existsSync(keyPath(def))) {
    await mkdir(sshDir(), { recursive: true, mode: 0o700 });
    const r = await runCmd('ssh-keygen', [
      '-t',
      'ed25519',
      '-N',
      '',
      '-C',
      title,
      '-f',
      keyPath(def),
      '-q',
    ]);
    if (r.code !== 0) throw new Error(r.err.trim() || 'ssh-keygen failed');
  } else if (!existsSync(pubKeyPath(def))) {
    // Private key left behind without its public half - recover it.
    const r = await runCmd('ssh-keygen', ['-y', '-f', keyPath(def)]);
    if (r.code !== 0) throw new Error('An unusable key already exists at ' + keyPath(def));
    await writeFile(pubKeyPath(def), r.out, { mode: 0o644 });
  }
  return (await readFile(pubKeyPath(def), 'utf8')).trim();
}

async function keyFingerprint(def: ProviderDef): Promise<string> {
  const r = await runCmd('ssh-keygen', ['-lf', pubKeyPath(def)]);
  if (r.code !== 0) return '';
  return r.out.trim().split(/\s+/)[1] ?? '';
}

/** The account's registered key matching this public key, if any. */
async function findRemoteKey(
  def: ProviderDef,
  token: string,
  publicKey: string,
): Promise<{ id: number; title?: string; createdAt?: string } | null> {
  const body = publicKey.split(/\s+/).slice(0, 2).join(' ');
  const r = await apiFetch(def, token, '/user/keys?per_page=100');
  if (r.status !== 200 || !Array.isArray(r.json)) return null;
  type Entry = { id?: unknown; key?: unknown; title?: unknown; created_at?: unknown };
  for (const item of r.json as Entry[]) {
    if (typeof item?.id !== 'number' || typeof item?.key !== 'string') continue;
    if (item.key.split(/\s+/).slice(0, 2).join(' ') !== body) continue;
    return {
      id: item.id,
      title: typeof item.title === 'string' ? item.title : undefined,
      createdAt: typeof item.created_at === 'string' ? item.created_at : undefined,
    };
  }
  return null;
}

/**
 * Rebuild the key record for a pair left on disk by an earlier connection, if
 * the account still has its public half registered. A lost store (cleared
 * userData, a failed keychain decrypt) must not orphan the key: without the
 * record the app never routes git through it, and re-registering the key is
 * rejected as a duplicate.
 */
async function adoptExistingKey(
  def: ProviderDef,
  token: string,
): Promise<StoredIntegration['sshKey']> {
  try {
    if (!existsSync(keyPath(def))) return null;
    const publicKey = await ensureKeyPair(def, `double0 ${hostname()}`);
    const remote = await findRemoteKey(def, token, publicKey);
    if (!remote) return null;
    let wired = false;
    try {
      wired = hasHostBlock(await readFile(sshConfigPath(), 'utf8'), def.label);
    } catch {
      // No ssh config - not wired.
    }
    return {
      id: remote.id,
      title: remote.title ?? `double0 ${hostname()}`,
      fingerprint: await keyFingerprint(def),
      createdAt: remote.createdAt ?? new Date().toISOString(),
      wired,
    };
  } catch {
    return null;
  }
}

/** Delete the provider's key remotely (best-effort), locally, and from ssh config. */
async function deleteKeyEverywhere(
  def: ProviderDef,
  token: string,
  keyId: number,
): Promise<string | null> {
  let warning: string | null = null;
  try {
    const r = await apiFetch(def, token, `/user/keys/${keyId}`, { method: 'DELETE' });
    if (r.status !== 204 && r.status !== 404) {
      warning = `The key could not be removed from ${def.label} (${apiMessage(r.json, `HTTP ${r.status}`)}) - delete it at ${def.keysSettingsUrl}.`;
    }
  } catch {
    warning = `The key could not be removed from ${def.label} - delete it at ${def.keysSettingsUrl}.`;
  }
  await unlink(keyPath(def)).catch(() => {});
  await unlink(pubKeyPath(def)).catch(() => {});
  await setTerminalWiring(def, false).catch(() => {});
  return warning;
}

// --- Commit avatars ----------------------------------------------------------------

/** Avatar URLs for a repo's commit authors, resolved via the connected provider. */
export type CommitAvatars = {
  /** By commit sha - commits the provider already knows (pushed). */
  bySha: Record<string, string>;
  /** By lowercased author email - also covers local, unpushed commits. */
  byEmail: Record<string, string>;
};

const EMPTY_AVATARS: CommitAvatars = { bySha: {}, byEmail: {} };

/** A lookup's result plus whether it actually completed - a failed one is
 * neither cached nor allowed to replace what the renderer already shows. */
type AvatarLookup = { avatars: CommitAvatars; ok: boolean };

// Short-lived per-repo cache: lookups hit the provider's REST API, and the
// Changes view re-asks on every open/refresh. Only completed lookups land
// here: caching a failure would blank every avatar in the graph for the full
// TTL after one offline moment (sleep/wake, VPN, a rate-limited reply).
const avatarCache = new Map<string, { at: number; avatars: CommitAvatars }>();
const AVATAR_TTL_MS = 10 * 60 * 1000;
/** Ceiling on retained repos (Map keeps insertion order - evict from the front). */
const AVATAR_CACHE_MAX = 128;

/** `owner/repo` when the origin URL points at this provider's host, else null. */
function parseRemote(def: ProviderDef, url: string): string | null {
  const demo = def.id === 'github' ? demoGithubRepo(url) : null;
  if (demo) return demo;
  const host = def.host.replaceAll('.', '\\.');
  const m =
    new RegExp(`^git@${host}:(.+?)(?:\\.git)?/?$`).exec(url) ??
    new RegExp(`^ssh://git@${host}(?::\\d+)?/(.+?)(?:\\.git)?/?$`).exec(url) ??
    new RegExp(`^https://(?:[^@/]+@)?${host}/(.+?)(?:\\.git)?/?$`).exec(url);
  return m ? m[1] : null;
}

/** Avatar maps from the newest ~300 commits GitHub knows for the repo. */
async function fetchGithubAvatars(
  def: ProviderDef,
  token: string,
  repo: string,
): Promise<AvatarLookup> {
  const bySha: Record<string, string> = {};
  const byEmail: Record<string, string> = {};
  let ok = true;
  type Entry = {
    sha?: unknown;
    author?: { avatar_url?: unknown } | null;
    commit?: { author?: { email?: unknown } | null } | null;
  };
  for (let page = 1; page <= 3; page++) {
    const { status, json } = await apiFetch(
      def,
      token,
      `/repos/${repo}/commits?per_page=100&page=${page}`,
    );
    // A refused or malformed page is a failed lookup, not "this repo has no
    // avatars" - keep whatever earlier pages gave us, but don't cache it.
    if (status !== 200 || !Array.isArray(json)) {
      ok = false;
      break;
    }
    for (const item of json as Entry[]) {
      const sha = item?.sha;
      // `author` is null when GitHub can't match the email to an account.
      const avatar = item?.author?.avatar_url;
      if (typeof sha !== 'string' || typeof avatar !== 'string' || !avatar) continue;
      // 44px = the 22px graph avatar at 2× for retina.
      const sized = `${avatar}${avatar.includes('?') ? '&' : '?'}s=44`;
      bySha[sha] = sized;
      const email = item?.commit?.author?.email;
      if (typeof email === 'string' && email) byEmail[email.toLowerCase()] ??= sized;
    }
    if (json.length < 100) break;
  }
  return { avatars: { bySha, byEmail }, ok };
}

/**
 * GitLab's commits API carries no avatar data, so instead the local history's
 * distinct author emails are resolved one by one through the instance's
 * avatar lookup (`GET /avatar?email=…`). Only GitLab-hosted pictures are
 * kept: for emails without an account the endpoint answers with a Gravatar
 * fallback URL, which the renderer's own Gravatar chain already covers -
 * keeping it would swap the initials fallback for identicon noise.
 */
async function fetchGitlabAvatars(
  def: ProviderDef,
  token: string,
  cwd: string,
): Promise<AvatarLookup> {
  const log = await runCmd('git', ['-C', cwd, 'log', '--format=%ae', '-n', '300'], cwd);
  // No history to resolve (an empty repo) - a complete answer, just an empty one.
  if (log.code !== 0) return { avatars: EMPTY_AVATARS, ok: true };
  const emails = [
    ...new Set(
      log.out
        .split('\n')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean),
    ),
  ].slice(0, 30);
  const byEmail: Record<string, string> = {};
  let ok = true;
  await Promise.all(
    emails.map(async (email) => {
      let status: number;
      let json: unknown;
      try {
        ({ status, json } = await apiFetch(
          def,
          token,
          `/avatar?email=${encodeURIComponent(email)}&size=44`,
        ));
      } catch {
        ok = false; // Offline / timed out - retry on the next ask.
        return;
      }
      // 404 means "no account for this email", which is an answer; anything
      // else non-200 (auth, rate limit, server error) is a failed lookup.
      if (status !== 200 && status !== 404) ok = false;
      const avatar = (json as { avatar_url?: unknown } | null)?.avatar_url;
      if (status !== 200 || typeof avatar !== 'string' || !avatar) return;
      if (avatar.includes('gravatar.com')) return;
      byEmail[email] = avatar;
    }),
  );
  return { avatars: { bySha: {}, byEmail }, ok };
}

/**
 * GitHub resolves commit emails to accounts server-side (including private
 * noreply addresses) straight from the commits API; GitLab goes through the
 * per-email avatar lookup above. A non-provider remote or a disconnected
 * provider resolve to empty maps and the renderer falls back to
 * Gravatar/initials; an API/network failure comes back `ok: false` instead, so
 * it is neither cached nor shown - the graph keeps the avatars it has until
 * the next ask succeeds.
 */
async function commitAvatars(cwd: string): Promise<AvatarLookup> {
  // The persisted tokens load asynchronously at startup; answering before that
  // would report "no provider connected" for the first Changes view of the
  // session - and cache it.
  await startupLoad.catch(() => {});
  const hit = avatarCache.get(cwd);
  if (hit && Date.now() - hit.at < AVATAR_TTL_MS) return { avatars: hit.avatars, ok: true };
  let avatars = EMPTY_AVATARS;
  let ok = true;
  try {
    const remote = await runCmd('git', ['-C', cwd, 'remote', 'get-url', 'origin'], cwd);
    if (remote.code === 0) {
      const url = remote.out.trim();
      for (const def of Object.values(PROVIDERS)) {
        const repo = parseRemote(def, url);
        if (!repo) continue;
        const entry = cached.get(def.id);
        const enabled = isCapabilityEnabledForPath(def.id, 'git', cwd);
        if (entry && enabled && def.id === 'github') {
          ({ avatars, ok } = await fetchGithubAvatars(def, entry.token, repo));
        } else if (entry && enabled && def.id === 'gitlab') {
          ({ avatars, ok } = await fetchGitlabAvatars(def, entry.token, cwd));
        }
        break;
      }
    }
  } catch {
    // Offline or git missing - the renderer's fallbacks cover it.
    ok = false;
  }
  if (!ok) return { avatars, ok };
  avatarCache.set(cwd, { at: Date.now(), avatars });
  // TTL'd for freshness, but entries were never evicted - cap the count too, so
  // a long session that visits many repos doesn't retain every one of them.
  while (avatarCache.size > AVATAR_CACHE_MAX) {
    const oldest = avatarCache.keys().next();
    if (oldest.done) break;
    avatarCache.delete(oldest.value);
  }
  return { avatars, ok };
}

// --- surface for other main modules (pipelines) -------------------------------------

/**
 * The key files double0 made for the connected accounts (each registered
 * there) - what a host's agent forward offers (hosts/app-agent.ts). Paths
 * only: the keys stay on this computer, the agent signs for the host.
 */
export function appSshKeyFiles(): string[] {
  const files: string[] = [];
  for (const def of Object.values(PROVIDERS)) {
    if (cached.get(def.id)?.store.sshKey && existsSync(keyPath(def))) files.push(keyPath(def));
  }
  return files;
}

/** Decrypted auth for a connected provider - main-process consumers only. */
export function getIntegrationAuth(id: HostingProviderId): { token: string; login: string } | null {
  const entry = cached.get(id);
  return entry ? { token: entry.token, login: entry.store.login } : null;
}

/** The host a provider's repos are cloned from (`github.com`) and its REST base. */
export function providerEndpoints(id: HostingProviderId): { host: string; apiBase: string } {
  return { host: PROVIDERS[id].host, apiBase: PROVIDERS[id].apiBase };
}

/**
 * How a clone into `cwd` authenticates: HTTPS while the token would be handed
 * to git there (the Git tick of the project it lands in), SSH when only the
 * app's own key can (Git ticked off, key present), HTTPS otherwise - a public
 * repo needs no auth, and a plain `ssh` without the key would stop on an
 * unknown host key it cannot ask about.
 */
export function cloneProtocolFor(id: HostingProviderId, cwd: string): 'https' | 'ssh' {
  const entry = cached.get(id);
  if (!entry || isCapabilityEnabledForPath(id, 'git', cwd)) return 'https';
  return entry.store.sshKey && existsSync(keyPath(PROVIDERS[id])) ? 'ssh' : 'https';
}

/**
 * Re-read every project's remotes and push the scopes out - after a clone
 * turned a project folder into a checkout (or added a child repo), so
 * Pipelines, the Settings row and the identity pin stop saying "no remote".
 */
export async function rereadProjectScopes(): Promise<void> {
  await refreshProjectScopes({ rereadRemotes: true });
  broadcastIntegrationsChanged();
}

/**
 * Why the provider just answered 401 to the stored token, as a sentence that
 * says what to do. GitLab's GraphQL "Invalid token" covers an expired, a
 * revoked and an under-scoped token alike (`/user` still accepts the last, so
 * it connected without complaint); the REST side can tell them apart.
 */
export async function describeTokenRejection(id: HostingProviderId): Promise<string> {
  const def = PROVIDERS[id];
  const reconnect = 'reconnect in Settings → Integrations';
  const generic = `${def.label} rejected the token - ${reconnect}.`;
  const entry = cached.get(id);
  if (!entry) return generic;
  const info = await inspectToken(def, entry.token);
  if (info.status === 'expired') {
    return `The ${def.label} token has expired - create a new one and ${reconnect}.`;
  }
  if (info.status === 'revoked') {
    return `The ${def.label} token was revoked - create a new one and ${reconnect}.`;
  }
  if (info.status === 'ok' && !info.scopes.some((s) => s === 'api' || s === 'read_api')) {
    return `The ${def.label} token lacks the api scope (${scopesPhrase(info.scopes)}) - create one with the api scope and ${reconnect}.`;
  }
  return generic;
}

export type RemoteProviderMatch = {
  provider: HostingProviderId;
  /** `owner/repo` (GitHub) / `group/project` (GitLab), no `.git`. */
  repoPath: string;
  /** e.g. `https://gitlab.com` - for building web URLs. */
  webBase: string;
};

/** Which provider a git remote URL belongs to (+ its repo path), if any. */
export function matchRemote(url: string): RemoteProviderMatch | null {
  for (const def of Object.values(PROVIDERS)) {
    const repoPath = parseRemote(def, url);
    if (repoPath) return { provider: def.id, repoPath, webBase: `https://${def.host}` };
  }
  return null;
}

const CHANNELS = [
  'integrations:get',
  'integrations:getAll',
  'integrations:connect',
  'integrations:disconnect',
  'integrations:generateKey',
  'integrations:removeKey',
  'integrations:setTerminalWiring',
  'integrations:setProjectCapability',
  'integrations:applySettings',
  'integrations:setIdentity',
  'integrations:repinIdentity',
  'integrations:commitAvatars',
] as const;

export function registerIntegrationsIpc(ipc: IpcRegistrar = ipcMain): () => void {
  // Load the persisted integrations and prepare the git helper scripts so the
  // first git spawn after launch already authenticates.
  startupLoad = Promise.all([
    ...Object.values(PROVIDERS).map(loadStore),
    refreshProjectScopes(),
  ]).then(() => {
    if (cached.size > 0) gitScripts();
    // Windows that mounted before the stores finished loading fetched empty
    // states - push the real ones.
    broadcastIntegrationsChanged();
    // Stores written before commit identities existed carry none - resolve it
    // from the provider once, in the background (offline just retries next
    // launch). The broadcast then re-pins the local configs.
    for (const def of Object.values(PROVIDERS)) {
      const entry = cached.get(def.id);
      if (!entry || entry.store.identity !== undefined) continue;
      void (async () => {
        const me = await apiFetch(def, entry.token, '/user');
        if (me.status !== 200) return;
        const user = def.parseUser(me.json);
        if (!user) return;
        const email = await resolveIdentityEmail(def, entry.token, user);
        const identity = email ? { name: user.name ?? user.login, email } : null;
        // Re-read the cache entry: a connect/disconnect may have raced us.
        const fresh = cached.get(def.id);
        if (!fresh || fresh.store.identity !== undefined) return;
        await saveStore(def, { ...fresh.store, identity }, fresh.token);
        broadcastIntegrationsChanged();
      })().catch(() => {});
    }
  });
  void startupLoad;

  ipc.handle('integrations:get', (e, payload: { provider?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    const def = providerOf(payload?.provider);
    if (!def) return { error: 'Unknown provider' };
    return { state: toState(def) };
  });

  ipc.handle('integrations:getAll', (e) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    // Re-read behind the answer: a project added in another window - or an
    // `origin` added to an existing one - lands without a restart.
    void refreshProjectScopes({ rereadRemotes: true }).then(() => {
      if (JSON.stringify(scopesSnapshot()) !== lastScopesJson) broadcastIntegrationsChanged();
    });
    return { states: allStates(), scopes: scopesSnapshot() };
  });

  // One project's tick for one capability (Settings → Integrations, PROJECTS).
  ipc.handle(
    'integrations:setProjectCapability',
    async (
      e,
      payload: {
        provider?: unknown;
        projectId?: unknown;
        capability?: unknown;
        enabled?: unknown;
      },
    ) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      const def = providerOf(payload?.provider);
      if (!def) return { error: 'Unknown provider' };
      if (!isNonEmptyStr(payload?.projectId)) return { error: 'Unknown project' };
      const cap = payload?.capability;
      if (cap !== 'git' && cap !== 'pipelines') return { error: 'Unknown capability' };
      const entry = cached.get(def.id);
      if (!entry) return { error: `Connect a ${def.label} account first.` };
      const projectId = payload.projectId;
      const store: StoredIntegration = {
        ...entry.store,
        projects: {
          ...entry.store.projects,
          [projectId]: {
            ...entry.store.projects?.[projectId],
            [cap]: payload?.enabled === true,
          },
        },
      };
      await saveStore(def, store, entry.token);
      // The fresh scopes reach every window on the broadcast, this one included.
      broadcastIntegrationsChanged();
      return { state: toState(def) };
    },
  );

  // Settings import / the JSON settings editor: replace the exportable choices
  // (fallback ticks, per-project ticks, commit identity) in one go. Works
  // without a connection too - the preferences wait in the store file and the
  // next connect adopts them, so an export restores fully on a fresh machine
  // whichever order the user does things in.
  ipc.handle(
    'integrations:applySettings',
    async (e, payload: { provider?: unknown; preferences?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      const def = providerOf(payload?.provider);
      if (!def) return { error: 'Unknown provider' };
      const parsed = parsePreferences(payload?.preferences);
      if (parsed.error) return { error: parsed.error };
      // An import right after launch must not race the store load and then
      // treat a connected provider as disconnected.
      await startupLoad.catch(() => {});
      const entry = cached.get(def.id);
      if (entry) {
        await saveStore(def, { ...entry.store, ...parsed.patch }, entry.token);
      } else {
        // Keep whatever the file already holds (an unreadable token blob
        // included) - only the choices change.
        await savePending(def, { ...pending.get(def.id), ...parsed.patch });
      }
      broadcastIntegrationsChanged();
      return { state: toState(def) };
    },
  );

  // The account's commit identity (Settings → Integrations, the "commits as"
  // line). The broadcast re-pins every Git-ticked project's local config.
  ipc.handle(
    'integrations:setIdentity',
    async (e, payload: { provider?: unknown; name?: unknown; email?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      const def = providerOf(payload?.provider);
      if (!def) return { error: 'Unknown provider' };
      const entry = cached.get(def.id);
      if (!entry) return { error: `Connect a ${def.label} account first.` };
      const email = typeof payload?.email === 'string' ? payload.email.trim() : '';
      // Git itself accepts nearly anything; just refuse the obviously broken.
      if (!email || !email.includes('@') || /\s/.test(email)) {
        return { error: 'Enter a valid email address.' };
      }
      const name =
        typeof payload?.name === 'string' && payload.name.trim()
          ? payload.name.trim()
          : (entry.store.name ?? entry.store.login);
      const store: StoredIntegration = { ...entry.store, identity: { name, email } };
      await saveStore(def, store, entry.token);
      broadcastIntegrationsChanged();
      return { state: toState(def) };
    },
  );

  // The commit panel's identity-warning action: the user explicitly asked for
  // the account identity, so unlike the background sync this overwrites a
  // hand-set local value too.
  ipc.handle('integrations:repinIdentity', async (e, payload: { cwd?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    if (!isNonEmptyStr(payload?.cwd)) return { error: 'Unknown folder' };
    const cwd = payload.cwd;
    const { projectId, repo, provider: remoteProvider } = scopeOfPath(cwd);
    for (const def of Object.values(PROVIDERS)) {
      const identity = cached.get(def.id)?.store.identity;
      if (!identity || !isCapabilityEnabled(def.id, 'git', projectId, repo)) continue;
      // Only the provider the repo's remote actually points at may pin.
      if (remoteProvider !== def.id) continue;
      await gitConfigSet(cwd, 'user.name', identity.name);
      await gitConfigSet(cwd, 'user.email', identity.email);
      await gitConfigSet(cwd, IDENTITY_MARKER_KEY, identity.email);
      return { ok: true };
    }
    return { error: 'No connected account covers this project.' };
  });

  ipc.handle('integrations:commitAvatars', async (e, payload: { cwd?: unknown }) => {
    if (!isTrustedSender(e) || !isNonEmptyStr(payload?.cwd)) {
      return { avatars: EMPTY_AVATARS, ok: true };
    }
    return commitAvatars(payload.cwd);
  });

  ipc.handle(
    'integrations:connect',
    async (e, payload: { provider?: unknown; token?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      const def = providerOf(payload?.provider);
      if (!def) return { error: 'Unknown provider' };
      if (!isNonEmptyStr(payload?.token)) return { error: 'Enter a token first.' };
      const token = payload.token.trim();
      if (!canKeepSecrets(safeStorage, process.platform)) {
        return { error: secretsUnavailableMessage(process.platform) };
      }
      try {
        const me = await apiFetch(def, token, '/user');
        if (me.status === 401) return { error: rejectedMessage(def, me.json) };
        if (me.status !== 200) {
          return { error: apiMessage(me.json, `Could not reach ${def.label}.`) };
        }
        const user = def.parseUser(me.json);
        if (!user) return { error: `Unexpected ${def.label} response.` };
        // `/user` takes any scope, so it cannot vouch for what the card
        // promises (keys, pipelines). Ask the token itself before storing it.
        const info = await inspectToken(def, token);
        if (info.status === 'ok' && !info.scopes.includes('api')) {
          return {
            error: `${def.label} accepted the token, but it lacks the api scope (${scopesPhrase(info.scopes)}). Create one with the api scope.`,
          };
        }
        const email = await resolveIdentityEmail(def, token, user);
        // The choices made before this connect: the current connection's on a
        // reconnect, else what the store file holds for a disconnected
        // provider (a settings import, or the leftovers of an unreadable token).
        const prior = cached.get(def.id)?.store ?? pending.get(def.id);
        const store: StoredIntegration = {
          token: safeStorage.encryptString(token).toString('base64'),
          login: user.login,
          name: user.name,
          avatarUrl: user.avatarUrl,
          // A reconnect keeps an existing key record; with no record (the
          // store was lost), re-adopt a key pair still on disk + registered.
          sshKey: cached.get(def.id)?.store.sshKey ?? (await adoptExistingKey(def, token)),
          // A hand-edited identity survives a reconnect; otherwise take the
          // account's (null when the provider won't say - the card asks).
          identity: prior?.identity ?? (email ? { name: user.name ?? user.login, email } : null),
          ...(prior?.capabilities && { capabilities: prior.capabilities }),
          ...(prior?.projects && { projects: prior.projects }),
        };
        await saveStore(def, store, token);
        gitScripts();
        // The broadcast drops the avatar cache: a fresh connection can resolve
        // avatars that previously came up empty.
        broadcastIntegrationsChanged();
        return { state: toState(def) };
      } catch (err) {
        return { error: err instanceof Error ? err.message : `Could not reach ${def.label}.` };
      }
    },
  );

  // Disconnect = remove the token AND clean up everything it created: the key
  // on the provider (best-effort - the token may already be revoked), the local
  // key pair, and the ~/.ssh/config block.
  ipc.handle('integrations:disconnect', async (e, payload: { provider?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    const def = providerOf(payload?.provider);
    if (!def) return { error: 'Unknown provider' };
    const entry = cached.get(def.id);
    if (!entry) {
      // Nothing connected, but the file may still hold imported preferences or
      // an unreadable token blob - disconnect means forget all of it.
      if (pending.has(def.id) || unreadableTokens.has(def.id)) {
        await clearStore(def);
        broadcastIntegrationsChanged();
      }
      return { state: toState(def) };
    }
    let warning: string | null = null;
    if (entry.store.sshKey) {
      warning = await deleteKeyEverywhere(def, entry.token, entry.store.sshKey.id);
    }
    await clearStore(def);
    broadcastIntegrationsChanged();
    return { state: toState(def), ...(warning ? { warning } : {}) };
  });

  ipc.handle(
    'integrations:generateKey',
    async (e, payload: { provider?: unknown; wire?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      const def = providerOf(payload?.provider);
      if (!def) return { error: 'Unknown provider' };
      const entry = cached.get(def.id);
      if (!entry) return { error: `Connect a ${def.label} account first.` };
      if (entry.store.sshKey) return { error: 'A key already exists - remove it first.' };
      const wire = payload?.wire === true;
      const title = `double0 ${hostname()}`;
      try {
        const publicKey = await ensureKeyPair(def, title);
        const r = await apiFetch(def, entry.token, '/user/keys', {
          method: 'POST',
          body: { title, key: publicKey },
        });
        let created: { id: number; title?: string; createdAt?: string };
        if (r.status === 201) {
          const json = r.json as { id: number; created_at?: string };
          created = { id: json.id, createdAt: json.created_at };
        } else {
          // "…already been taken": the account still has this key from an
          // earlier connection whose record was lost - adopt it. A miss means
          // a genuine refusal (or the key belongs to a different account).
          const existing = await findRemoteKey(def, entry.token, publicKey).catch(() => null);
          if (!existing) {
            // 401/403/404 = token lacks the key-management permission.
            const hint =
              r.status === 401 || r.status === 403 || r.status === 404 ? def.scopeHint : '';
            return {
              error: apiMessage(r.json, `${def.label} refused the key (HTTP ${r.status}).`) + hint,
            };
          }
          created = existing;
        }
        const fingerprint = await keyFingerprint(def);
        const store: StoredIntegration = {
          ...entry.store,
          sshKey: {
            id: created.id,
            title: created.title ?? title,
            fingerprint,
            createdAt: created.createdAt ?? new Date().toISOString(),
            wired: false,
          },
        };
        await saveStore(def, store, entry.token);
        if (wire) {
          await setTerminalWiring(def, true);
          store.sshKey!.wired = true;
          await saveStore(def, store, entry.token);
        }
        broadcastIntegrationsChanged();
        return { state: toState(def) };
      } catch (err) {
        return { error: err instanceof Error ? err.message : 'Could not create the key.' };
      }
    },
  );

  ipc.handle('integrations:removeKey', async (e, payload: { provider?: unknown }) => {
    if (!isTrustedSender(e)) return UNTRUSTED;
    const def = providerOf(payload?.provider);
    if (!def) return { error: 'Unknown provider' };
    const entry = cached.get(def.id);
    if (!entry?.store.sshKey) return { state: toState(def) };
    const warning = await deleteKeyEverywhere(def, entry.token, entry.store.sshKey.id);
    const store: StoredIntegration = { ...entry.store, sshKey: null };
    await saveStore(def, store, entry.token);
    broadcastIntegrationsChanged();
    return { state: toState(def), ...(warning ? { warning } : {}) };
  });

  // The user-facing toggle: also use the key for git inside terminals, by
  // managing a Host block in ~/.ssh/config (prepended - see ssh-config-block.ts).
  ipc.handle(
    'integrations:setTerminalWiring',
    async (e, payload: { provider?: unknown; enabled?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      const def = providerOf(payload?.provider);
      if (!def) return { error: 'Unknown provider' };
      const entry = cached.get(def.id);
      if (!entry?.store.sshKey) return { error: 'Generate the SSH key first.' };
      const enabled = payload?.enabled === true;
      try {
        await setTerminalWiring(def, enabled);
        const store: StoredIntegration = {
          ...entry.store,
          sshKey: { ...entry.store.sshKey, wired: enabled },
        };
        await saveStore(def, store, entry.token);
        broadcastIntegrationsChanged();
        return { state: toState(def) };
      } catch (err) {
        return { error: err instanceof Error ? err.message : 'Could not update ~/.ssh/config.' };
      }
    },
  );

  return () => {
    for (const channel of CHANNELS) ipc.removeHandler(channel);
  };
}
