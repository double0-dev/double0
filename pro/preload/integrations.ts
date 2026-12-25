import type { RequestThread } from '../main/merge-requests/threads';
import { ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  CapabilityId,
  CommitAvatars,
  HostingProviderId,
  IntegrationPreferencesPatch,
  IntegrationState,
  IntegrationStates,
  ProjectScope,
} from '../main/integrations/integrations';
import type { MergeRequest, MergeRequestsContext } from '../main/merge-requests/model';
import type { CloneProgress, RepoGroup } from '../main/hosting-repos/model';

/** Result of every hosting-integration call: the new state, or an error. A
 * `warning` accompanies a state when remote cleanup was only best-effort. */
export type IntegrationResult = { state?: IntegrationState; warning?: string; error?: string };

/**
 * Git-hosting account integrations - GitHub/GitLab (see pro/main/integrations/integrations.ts).
 * Tokens stay in the main process (safeStorage-encrypted); the renderer only
 * sees profile + key metadata. Every call resolves to a result object - branch
 * on `error`.
 */
export const integrationsBridge = {
  get: (provider: HostingProviderId): Promise<IntegrationResult> =>
    ipcRenderer.invoke('integrations:get', { provider }),
  /** Validate a personal access token against the provider and store it. */
  connect: (provider: HostingProviderId, token: string): Promise<IntegrationResult> =>
    ipcRenderer.invoke('integrations:connect', { provider, token }),
  /** Drop the token and clean up the generated key (provider + disk + ssh config). */
  disconnect: (provider: HostingProviderId): Promise<IntegrationResult> =>
    ipcRenderer.invoke('integrations:disconnect', { provider }),
  /** Generate an ed25519 key, register it; `wire` also updates ~/.ssh/config. */
  generateKey: (provider: HostingProviderId, wire: boolean): Promise<IntegrationResult> =>
    ipcRenderer.invoke('integrations:generateKey', { provider, wire }),
  /** Remove the key from the provider and this machine (and unwire ~/.ssh/config). */
  removeKey: (provider: HostingProviderId): Promise<IntegrationResult> =>
    ipcRenderer.invoke('integrations:removeKey', { provider }),
  /** Toggle the ~/.ssh/config Host block so terminal git uses the key too. */
  setTerminalWiring: (provider: HostingProviderId, enabled: boolean): Promise<IntegrationResult> =>
    ipcRenderer.invoke('integrations:setTerminalWiring', { provider, enabled }),
  /** Avatar URLs for a repo's commit authors via the connected provider
   * (empty maps when disconnected - callers fall back themselves). `ok` is
   * false when the lookup itself failed (offline, API refused): the maps are
   * then incomplete and must not replace what the caller already has. */
  commitAvatars: (cwd: string): Promise<{ avatars: CommitAvatars; ok?: boolean }> =>
    ipcRenderer.invoke('integrations:commitAvatars', {
      cwd,
    }),
  /** Both providers' states plus every project's scope - seeds the shared store. */
  getAll: (): Promise<{
    states?: IntegrationStates;
    scopes?: ProjectScope[];
    error?: string;
  }> => ipcRenderer.invoke('integrations:getAll'),
  /** Tick/untick what ONE project uses a connection for (Settings → Integrations). */
  setProjectCapability: (
    provider: HostingProviderId,
    projectId: string,
    capability: CapabilityId,
    enabled: boolean,
  ): Promise<IntegrationResult> =>
    ipcRenderer.invoke('integrations:setProjectCapability', {
      provider,
      projectId,
      capability,
      enabled,
    }),
  /**
   * Replace the exportable choices (fallback ticks, per-project ticks, commit
   * identity) from a settings document - the import path. Works while
   * disconnected too: the choices wait for the next connect.
   */
  applySettings: (
    provider: HostingProviderId,
    preferences: IntegrationPreferencesPatch,
  ): Promise<IntegrationResult> =>
    ipcRenderer.invoke('integrations:applySettings', { provider, preferences }),
  /** The account's commit identity - pinned into Git-ticked projects' local config. */
  setIdentity: (
    provider: HostingProviderId,
    email: string,
    name?: string,
  ): Promise<IntegrationResult> =>
    ipcRenderer.invoke('integrations:setIdentity', { provider, email, name }),
  /** Force this checkout's local config back to the account identity
   * (the commit panel's mismatch-warning action). */
  repinIdentity: (cwd: string): Promise<{ ok?: boolean; error?: string }> =>
    ipcRenderer.invoke('integrations:repinIdentity', { cwd }),
  /** Any integrations mutation, from any window (connect/disconnect/ticks). */
  onChanged: (cb: (states: IntegrationStates, scopes: ProjectScope[]) => void): (() => void) => {
    const handler = (
      _e: IpcRendererEvent,
      payload: { states: IntegrationStates; scopes?: ProjectScope[] },
    ): void => cb(payload.states, payload.scopes ?? []);
    ipcRenderer.on('integrations:changed', handler);
    return () => ipcRenderer.removeListener('integrations:changed', handler);
  },
};

/** Open merge / pull requests of the repo at `root` (the Changes dock's
 * MERGE REQUESTS section). `fresh` skips main's short cache. */
export const mergeRequestsBridge = {
  list: (
    root: string,
    opts?: { fresh?: boolean },
  ): Promise<{ context?: MergeRequestsContext; items?: MergeRequest[]; error?: string }> =>
    ipcRenderer.invoke('mergeRequests:list', { root, fresh: opts?.fresh === true }),
  /**
   * The branches a new request can target (the remote's, as last fetched),
   * the remote's default branch and the repository's request template.
   */
  branches: (
    root: string,
  ): Promise<
    | { branches: string[]; defaultBranch: string | null; template: string | null }
    | { error: string; code?: string }
  > => ipcRenderer.invoke('mergeRequests:branches', { root }),
  /** Open a request for `head` against `base` through the connected account. */
  create: (args: {
    root: string;
    head: string;
    base: string;
    title: string;
    description: string;
    draft: boolean;
  }): Promise<{ number: number; url: string } | { error: string; code?: string }> =>
    ipcRenderer.invoke('mergeRequests:create', args),
  /** Whether and how request `number` can be merged now (the merge bar). */
  detail: (
    root: string,
    number: number,
  ): Promise<
    | {
        headSha: string;
        draft: boolean;
        mergeable: boolean;
        pending: boolean;
        blockers: string[];
        methods: ('merge' | 'squash' | 'rebase')[];
        autoMerge: { available: boolean; enabled: boolean };
        deleteBranch: { offered: boolean; checked: boolean };
        rebaseable: boolean;
      }
    | { error: string; code?: string }
  > => ipcRenderer.invoke('mergeRequests:detail', { root, number }),
  /**
   * Merge request `number` at `sha` (the head shown) - or with `auto`, arm
   * merge-when-checks-pass. A moved head is refused (`EMOVED`).
   */
  merge: (args: {
    root: string;
    number: number;
    method: 'merge' | 'squash' | 'rebase';
    sha: string;
    deleteBranch: boolean;
    auto: boolean;
  }): Promise<{ merged: boolean } | { error: string; code?: string }> =>
    ipcRenderer.invoke('mergeRequests:merge', args),
  cancelAutoMerge: (
    root: string,
    number: number,
  ): Promise<{ ok: true } | { error: string; code?: string }> =>
    ipcRenderer.invoke('mergeRequests:cancelAutoMerge', { root, number }),
  /** GitLab: rebase the source branch on its target, on GitLab. */
  rebase: (
    root: string,
    number: number,
  ): Promise<{ ok: true } | { error: string; code?: string }> =>
    ipcRenderer.invoke('mergeRequests:rebase', { root, number }),
  /** Take a draft out of draft. */
  markReady: (
    root: string,
    number: number,
  ): Promise<{ ok: true } | { error: string; code?: string }> =>
    ipcRenderer.invoke('mergeRequests:markReady', { root, number }),
  /** Review threads (on diff lines) and general comments of request `number`. */
  threads: (
    root: string,
    number: number,
  ): Promise<{ threads: RequestThread[] } | { error: string; code?: string }> =>
    ipcRenderer.invoke('mergeRequests:threads', { root, number }),
  /** Reply in a thread, comment on the request, or (un)resolve a thread. */
  writeThread: (
    root: string,
    write:
      | { kind: 'reply'; number: number; threadId: string; body: string }
      | { kind: 'comment'; number: number; body: string }
      | { kind: 'resolve'; number: number; threadId: string; resolved: boolean },
  ): Promise<{ ok: true } | { error: string; code?: string }> =>
    ipcRenderer.invoke('mergeRequests:writeThread', { root, ...write }),
};

/** Clone a repo from a connected account. */
export const hostingReposBridge = {
  /** Every repo the account can reach, grouped by owner. `fresh` skips main's cache. */
  list: (
    provider: 'github' | 'gitlab',
    opts?: { fresh?: boolean },
  ): Promise<{ login?: string; groups?: RepoGroup[]; truncated?: boolean; error?: string }> =>
    ipcRenderer.invoke('repos:list', { provider, fresh: opts?.fresh === true }),
  /**
   * Where a clone would land (native path, or the host's POSIX one with
   * `hostId`) and what is there now.
   */
  target: (
    parent: string,
    name: string | null,
    intoFolder: boolean,
    hostId?: string | null,
  ): Promise<{
    target?: string;
    state?: 'missing' | 'empty' | 'not-empty' | 'file';
    parentState?: 'missing' | 'empty' | 'not-empty' | 'file';
    error?: string;
    code?: string;
  }> =>
    ipcRenderer.invoke('repos:target', {
      parent,
      name,
      intoFolder,
      ...(hostId ? { hostId } : {}),
    }),
  /** Clone; resolves with the checkout's path. `id` names it for `cancelClone`. */
  clone: (req: {
    id: string;
    provider: 'github' | 'gitlab';
    repoPath: string;
    parent: string;
    name: string | null;
    intoFolder: boolean;
    /** Clone ON this host, with its own credentials. */
    hostId?: string;
    /** A host clone's URL kind; SSH by default. */
    transport?: 'ssh' | 'https';
  }): Promise<{ path?: string; error?: string; code?: string }> =>
    ipcRenderer.invoke('repos:clone', req),
  /**
   * Run on's "Clone it there": main reads `projectPath`'s origin itself and
   * clones it onto the host at `parent/name`.
   */
  cloneFromProject: (req: {
    id: string;
    projectPath: string;
    hostId: string;
    parent: string;
    name: string;
    transport?: 'ssh' | 'https';
  }): Promise<{ path?: string; error?: string; code?: string }> =>
    ipcRenderer.invoke('repos:cloneFromProject', req),
  cancelClone: (id: string): Promise<{ ok?: boolean; error?: string }> =>
    ipcRenderer.invoke('repos:cancelClone', { id }),
  /** Where a running clone is (throttled); `id` is the one passed to `clone`. */
  onCloneProgress: (cb: (id: string, progress: CloneProgress) => void): (() => void) => {
    const handler = (_e: IpcRendererEvent, payload: { id: string } & CloneProgress): void => {
      const { id, ...progress } = payload;
      cb(id, progress);
    };
    ipcRenderer.on('repos:cloneProgress', handler);
    return () => ipcRenderer.removeListener('repos:cloneProgress', handler);
  },
};
