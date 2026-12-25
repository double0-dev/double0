import type { IpcRegistrar } from '@main/pro-ipc';
import { ipcMain, type WebContents } from 'electron';
import { spawn } from 'node:child_process';
import { mkdir, readdir, rmdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { isTrustedSender } from '@main/ipc-util';
import {
  NO_PROMPT_ENV,
  runtimeFor,
  runtimeOfHost,
  runtimeReady,
  type HostFs,
  type HostRuntime,
} from '@main/host-runtime';
import { gitHostKeyFailure, hostKeyMessage, isGitAuthFailure } from '@main/git-parse';
import { sshServerOf, trustProviderHostKey } from '../hosts/provider-host-keys';
import {
  cloneProtocolFor,
  describeTokenRejection,
  getIntegrationAuth,
  getIntegrationsGitEnv,
  matchRemote,
  providerEndpoints,
  rereadProjectScopes,
  whenIntegrationsLoaded,
  type HostingProviderId,
} from '../integrations/integrations';
import {
  agentKeyNames,
  cloneErrorMessage,
  cloneOriginOf,
  cloneUrl,
  groupRepos,
  hostCloneAuthMessage,
  isFolderName,
  isRepoPath,
  mapGithubRepos,
  mapGitlabProjects,
  nextPageUrl,
  originHost,
  parseCloneProgress,
  refusedAgentKeysMessage,
  type CloneProgress,
  type HostedRepo,
  type RepoGroup,
} from './model';

export type { CloneProgress, HostedRepo, RepoGroup } from './model';

/**
 * Clone a repository from a connected account.
 * `repos:list` reads every repo the account can reach (all pages, grouped by
 * owner) with the stored token, which never leaves main; `repos:clone` builds
 * the URL from the provider's own host and runs `git clone` with the same
 * auth env app-run git gets; `repos:target` tells the dialog where a clone
 * would land and whether it may.
 */

const FRESH_MS = 60_000;
const TIMEOUT_MS = 20_000;
/** 100 per page: past 1000 repos the list says it is cut and search narrows it. */
const MAX_PAGES = 10;

const LABELS: Record<HostingProviderId, string> = { github: 'GitHub', gitlab: 'GitLab' };

const isProvider = (v: unknown): v is HostingProviderId => v === 'github' || v === 'gitlab';
const isTransport = (v: unknown): v is 'ssh' | 'https' => v === 'ssh' || v === 'https';
/** A host id as hosts-ipc.ts takes it - never an option-shaped string. */
const isHostIdShape = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(v);
/** A folder on a host: absolute POSIX, no NUL - the host's paths are POSIX whatever this machine is. */
const isHostFolder = (v: unknown): v is string =>
  typeof v === 'string' && v.startsWith('/') && v.length <= 4096 && !v.includes('\0');
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
/** An absolute folder the renderer named - no NUL (git and the fs would cut it). */
const isFolderPath = (v: unknown): v is string =>
  isNonEmptyStr(v) && isAbsolute(v) && !v.includes('\0');

export type RepoListAnswer = {
  login?: string;
  groups?: RepoGroup[];
  /** More repos exist than were read. */
  truncated?: boolean;
  error?: string;
};

const listCache = new Map<HostingProviderId, { at: number; answer: RepoListAnswer }>();

/** Test seam. */
export function resetHostingReposState(): void {
  listCache.clear();
  for (const clone of clones.values()) clone.cancel();
  clones.clear();
}

const firstPageUrl = (provider: HostingProviderId, apiBase: string): string =>
  provider === 'github'
    ? `${apiBase}/user/repos?per_page=100&sort=full_name`
    : `${apiBase}/projects?membership=true&simple=true&archived=false&per_page=100&order_by=path&sort=asc`;

export async function listHostedRepos(provider: HostingProviderId): Promise<RepoListAnswer> {
  await whenIntegrationsLoaded();
  const auth = getIntegrationAuth(provider);
  if (!auth) return { error: `${LABELS[provider]} is not connected.` };
  const { apiBase } = providerEndpoints(provider);
  const origin = new URL(apiBase).origin;
  const repos: HostedRepo[] = [];
  let url: string | null = firstPageUrl(provider, apiBase);
  let pages = 0;
  try {
    while (url && pages < MAX_PAGES) {
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${auth.token}`,
          Accept: provider === 'github' ? 'application/vnd.github+json' : 'application/json',
          'User-Agent': 'double0-desktop',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 401) return { error: await describeTokenRejection(provider) };
      if (!res.ok) return { error: `${LABELS[provider]} answered HTTP ${res.status}.` };
      const json: unknown = await res.json().catch(() => null);
      repos.push(...(provider === 'github' ? mapGithubRepos(json) : mapGitlabProjects(json)));
      pages++;
      const next = nextPageUrl(res.headers.get('link'));
      // The token rides on every request: follow a next link only on the
      // provider's own API origin.
      url = next && new URL(next).origin === origin ? next : null;
    }
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return { error: `${LABELS[provider]} did not respond in time.` };
    }
    return { error: `Could not reach ${LABELS[provider]}.` };
  }
  return {
    login: auth.login,
    groups: groupRepos(
      repos.filter((r) => !r.archived),
      auth.login,
    ),
    truncated: url != null,
  };
}

// --- clone -------------------------------------------------------------------

export type FolderState = 'missing' | 'empty' | 'not-empty' | 'file';

/**
 * git's own rule: a clone may land only where nothing is, or in an empty
 * folder. Read on the machine the folder is on (`fs`); a host that is away
 * rejects (EHOSTDOWN) rather than reading as "missing".
 */
async function folderState(
  path: string,
  fs: Pick<HostFs, 'stat' | 'readdir'> = { stat, readdir },
): Promise<FolderState> {
  try {
    const s = await fs.stat(path);
    if (!s.isDirectory()) return 'file';
    return (await fs.readdir(path)).length === 0 ? 'empty' : 'not-empty';
  } catch (err) {
    if ((err as { code?: string }).code === 'EHOSTDOWN') throw err;
    return 'missing';
  }
}

const targetOf = (
  parent: string,
  name: string | null,
  intoFolder: boolean,
  path: Pick<typeof posix, 'resolve' | 'join'> = { resolve, join },
): string => (intoFolder ? path.resolve(parent) : path.join(path.resolve(parent), name ?? ''));

/**
 * The folders a failed clone leaves behind that this clone created, removed
 * from the deepest up - `rmdir` refuses anything that is not empty, so a
 * folder something else wrote into in the meantime stays.
 */
async function removeCreatedFolders(deepest: string, created: string | undefined): Promise<void> {
  if (!created) return;
  let dir = deepest;
  for (;;) {
    try {
      await rmdir(dir);
    } catch {
      return;
    }
    if (resolve(dir) === resolve(created)) return;
    const up = dirname(dir);
    if (up === dir) return;
    dir = up;
  }
}

// Clones in flight, by the renderer's id - Cancel stops one (a local child,
// or an exec on a host).
const clones = new Map<string, { cancel: () => void }>();

type CloneRequest = {
  id: string;
  provider: HostingProviderId;
  repoPath: string;
  parent: string;
  name: string | null;
  intoFolder: boolean;
};

type CloneAnswer = { path: string } | { error: string; code: string };

/** Progress pushes at most this often - git redraws its line far faster. */
const PROGRESS_EVERY_MS = 100;

export async function cloneHostedRepo(
  req: CloneRequest,
  onProgress?: (progress: CloneProgress) => void,
): Promise<CloneAnswer> {
  await whenIntegrationsLoaded();
  if (!getIntegrationAuth(req.provider)) {
    return { error: `${LABELS[req.provider]} is not connected.`, code: 'ENOTCONN' };
  }
  const target = targetOf(req.parent, req.name, req.intoFolder);
  const state = await folderState(target);
  if (state === 'file' || state === 'not-empty') {
    return { error: 'The destination folder is not empty.', code: 'EEXIST' };
  }
  let created: string | undefined;
  try {
    created = await mkdir(req.intoFolder ? target : dirname(target), { recursive: true });
  } catch (err) {
    return {
      error: `Could not create the folder: ${err instanceof Error ? err.message : String(err)}`,
      code: 'EACCES',
    };
  }
  const protocol = cloneProtocolFor(req.provider, target);
  const url = cloneUrl(providerEndpoints(req.provider).host, req.repoPath, protocol);
  const result = await new Promise<{ code: number | null; stderr: string; cancelled: boolean }>(
    (done) => {
      // `--` ends the options: neither the URL nor the path can become one.
      const child = spawn(
        'git',
        ['-c', 'core.quotepath=false', 'clone', '--progress', '--', url, target],
        {
          cwd: dirname(target),
          env: {
            ...process.env,
            ...getIntegrationsGitEnv(target),
            GIT_TERMINAL_PROMPT: '0',
          },
        },
      );
      clones.set(req.id, { cancel: () => child.kill('SIGTERM') });
      let stderr = '';
      let cancelled = false;
      child.stderr?.setEncoding('utf8');
      // `--progress` makes git report even without a terminal; the bar moves
      // on a phase change at once, otherwise at most every 100 ms.
      let sentAt = 0;
      let lastPhase: CloneProgress['phase'] | null = null;
      child.stderr?.on('data', (d: string) => {
        // Progress redraws would push the error lines out of a capped buffer:
        // keep the tail, where git's verdict is.
        stderr = (stderr + d).slice(-64 * 1024);
        const progress = onProgress ? parseCloneProgress(d) : null;
        if (!progress) return;
        const now = Date.now();
        if (progress.phase === lastPhase && now - sentAt < PROGRESS_EVERY_MS) return;
        sentAt = now;
        lastPhase = progress.phase;
        onProgress?.(progress);
      });
      child.on('error', (err) => {
        clones.delete(req.id);
        done({ code: -1, stderr: err.message, cancelled });
      });
      child.on('close', (code, signal) => {
        clones.delete(req.id);
        cancelled = signal != null;
        done({ code, stderr, cancelled });
      });
    },
  );
  if (result.code !== 0) {
    // git removes what it cloned (the whole folder it made, or the contents
    // of an empty one it was given); the parents made above are ours.
    if (created) await removeCreatedFolders(req.intoFolder ? target : dirname(target), created);
    if (result.cancelled) return { error: 'The clone was cancelled.', code: 'ECANCELED' };
    return { error: cloneErrorMessage(result.stderr, LABELS[req.provider]), code: 'EGIT' };
  }
  // The folder is a checkout now (or holds a new child repo): main's scopes
  // re-read remotes so Pipelines, Settings and the identity pin see it.
  void rereadProjectScopes().catch(() => {});
  return { path: target };
}

// --- clones onto a host ------------------------------

/** The host a clone lands on, its runtime and the name Settings gives it. */
type HostTarget = { hostId: string; runtime: HostRuntime; label: string };

type Refusal = { error: string; code: string };

/**
 * Which machine a clone's `parent` is on: null = this one; a host when the
 * request names one or the folder lies under a remote project. A host this
 * machine cannot run on - unknown, or every host while remote sessions are
 * off (none is synced then) - is refused, so nothing ever runs on
 * this machine at a host's path.
 */
async function cloneHostOf(parent: string, hostId: unknown): Promise<HostTarget | null | Refusal> {
  await runtimeReady();
  const byPath = runtimeFor(parent).remote;
  const named = hostId === undefined || hostId === null || hostId === '' ? null : hostId;
  if (!byPath && named === null) return null;
  if (named !== null && !isHostIdShape(named)) return { error: 'Invalid host', code: 'EINVAL' };
  if (byPath && named !== null && byPath.hostId !== named) {
    return { error: 'That folder is on another server.', code: 'EINVAL' };
  }
  const id = named ?? byPath!.hostId;
  const runtime = byPath ? runtimeFor(parent) : runtimeOfHost(id);
  if (!runtime?.remote) {
    const label = byPath?.label?.() || 'the server';
    return { error: `Clone in a terminal on ${label}, then add the folder.`, code: 'EREMOTE' };
  }
  return { hostId: id, runtime, label: runtime.remote.label?.() || id };
}

const isRefusal = (v: unknown): v is Refusal =>
  !!v && typeof v === 'object' && typeof (v as { error?: unknown }).error === 'string';

const unreachable = (label: string): Refusal => ({
  error: `${label} is unreachable.`,
  code: 'EHOSTDOWN',
});

const codeOf = (err: unknown): string | undefined => (err as { code?: string } | null)?.code;

/**
 * The folders a failed clone on a host leaves behind that this clone made,
 * from the deepest up, in one run there - `rmdir` stops at the first that
 * holds anything, exactly like the local `removeCreatedFolders`.
 */
async function removeCreatedOnHost(
  runtime: HostRuntime,
  deepest: string,
  created: string | undefined,
): Promise<void> {
  if (!created) return;
  const dirs: string[] = [];
  for (let dir = deepest; ; dir = posix.dirname(dir)) {
    dirs.push(dir);
    if (dir === created || posix.dirname(dir) === dir) break;
  }
  await runtime
    .exec('sh', ['-c', 'for d do rmdir -- "$d" 2>/dev/null || exit 0; done', 'sh', ...dirs], {
      cwd: '/',
      timeoutMs: 10_000,
    })
    .catch(() => undefined);
}

/**
 * The keys of the agent the host reaches (this computer's, forwarded): [] =
 * an empty agent, null = no agent there or no answer. A refused clone then
 * names the keys that were offered instead of the account's access. `ssh-add
 * -l` exits 1 for an empty agent, 2 for none at all (no forward).
 */
async function forwardedAgentKeys(runtime: HostRuntime): Promise<string[] | null> {
  try {
    const r = await runtime.exec('ssh-add', ['-l'], { cwd: '/', timeoutMs: 5000 });
    if (r.code === 1 && /no identities/i.test(`${r.stdout}\n${r.stderr}`)) return [];
    if (r.code !== 0) return null;
    const names = agentKeyNames(r.stdout);
    return names.length > 0 ? names : null;
  } catch {
    return null;
  }
}

const emptyAgentMessage = (hostLabel: string): string =>
  `${hostLabel} reached this computer's ssh agent, but it holds no keys - add yours with ssh-add, or point IdentityAgent in ~/.ssh/config at the agent that has it.`;

/**
 * `git clone` ON the host: through the host's runtime
 * (the daemon's `exec`), from the host's own login env - its keys, its
 * credential helper, the forwarded agent when that is on. Nothing of this
 * machine's integration auth travels (no token env, no askpass, no ssh
 * wrapper - `env` stays unset, so only the overlay below is sent), and
 * nothing may prompt. `--` ends the options before the URL and the path.
 */
export async function cloneOnHost(
  req: {
    id: string;
    url: string;
    host: HostTarget;
    target: string;
    intoFolder: boolean;
    /** Who the URL names, for the error copy (`GitHub`, `git.example.com`). */
    remoteLabel: string;
  },
  onProgress?: (progress: CloneProgress) => void,
): Promise<CloneAnswer> {
  const { host, target } = req;
  const fs = host.runtime.fs;
  let state: FolderState;
  try {
    state = await folderState(target, fs);
  } catch {
    return unreachable(host.label);
  }
  if (state === 'file' || state === 'not-empty') {
    return { error: 'The destination folder is not empty.', code: 'EEXIST' };
  }
  const deepest = req.intoFolder ? target : posix.dirname(target);
  let created: string | undefined;
  try {
    created = (await fs.mkdir(deepest, { recursive: true })) ?? undefined;
  } catch (err) {
    if (codeOf(err) === 'EHOSTDOWN') return unreachable(host.label);
    return {
      error: `Could not create the folder on ${host.label}: ${err instanceof Error ? err.message : String(err)}`,
      code: 'EACCES',
    };
  }
  // Registered before the host-key step, so Cancel during it stops the clone.
  const abort = new AbortController();
  clones.set(req.id, { cancel: () => abort.abort() });
  // A first clone from a hosting service over ssh: make its pinned host keys
  // known there, or ssh refuses (nothing may prompt). A failure here only
  // leaves the host-key error below.
  await trustProviderHostKey(host.runtime, sshServerOf(req.url));
  if (abort.signal.aborted) {
    clones.delete(req.id);
    if (created) await removeCreatedOnHost(host.runtime, deepest, created);
    return { error: 'The clone was cancelled.', code: 'ECANCELED' };
  }
  let stderr = '';
  let sentAt = 0;
  let lastPhase: CloneProgress['phase'] | null = null;
  let result: { code: number; stderr: string };
  try {
    result = await host.runtime.exec(
      'git',
      ['-c', 'core.quotepath=false', 'clone', '--progress', '--', req.url, target],
      {
        cwd: posix.dirname(target),
        overlayEnv: { GIT_OPTIONAL_LOCKS: '0', ...NO_PROMPT_ENV },
        maxStderr: 64 * 1024,
        signal: abort.signal,
        onStderr: (d) => {
          stderr = (stderr + d).slice(-64 * 1024);
          const progress = onProgress ? parseCloneProgress(d) : null;
          if (!progress) return;
          const now = Date.now();
          if (progress.phase === lastPhase && now - sentAt < PROGRESS_EVERY_MS) return;
          sentAt = now;
          lastPhase = progress.phase;
          onProgress?.(progress);
        },
      },
    );
  } catch (err) {
    // The connection went mid-clone: its outcome is unknown - the
    // user looks before trying again, nothing is re-run or removed blind.
    if (codeOf(err) === 'EHOSTDOWN') {
      return {
        error: `${host.label} became unreachable during the clone - look at ${target} there before trying again.`,
        code: 'EHOSTDOWN',
      };
    }
    if (created) await removeCreatedOnHost(host.runtime, deepest, created);
    return { error: err instanceof Error ? err.message : String(err), code: 'EGIT' };
  } finally {
    clones.delete(req.id);
  }
  if (result.code !== 0) {
    const tail = stderr || result.stderr;
    if (created) await removeCreatedOnHost(host.runtime, deepest, created);
    if (abort.signal.aborted) return { error: 'The clone was cancelled.', code: 'ECANCELED' };
    const hostKey = gitHostKeyFailure(tail);
    if (hostKey) return { error: hostKeyMessage(host.label, hostKey.server), code: 'EHOSTKEY' };
    if (isGitAuthFailure(tail)) {
      const offered = await forwardedAgentKeys(host.runtime);
      if (offered && offered.length === 0) {
        return { error: emptyAgentMessage(host.label), code: 'EAGENTEMPTY' };
      }
      if (offered) {
        return {
          error: refusedAgentKeysMessage(host.label, req.remoteLabel, offered),
          code: 'EAGENTREFUSED',
        };
      }
      return { error: hostCloneAuthMessage(host.label), code: 'EREMOTEAUTH' };
    }
    return { error: cloneErrorMessage(tail, req.remoteLabel), code: 'EGIT' };
  }
  void rereadProjectScopes().catch(() => {});
  return { path: target };
}

/**
 * Run on's "Clone it there": the origin is read from
 * the LOCAL project here - the renderer never sends a URL - and checked
 * (`cloneOriginOf`). A provider origin is cloned from the provider's own
 * host (`transport`, SSH by default); any other is cloned as read.
 */
export async function cloneFromProject(
  req: {
    id: string;
    projectPath: string;
    host: HostTarget;
    target: string;
    transport: 'ssh' | 'https';
  },
  onProgress?: (progress: CloneProgress) => void,
): Promise<CloneAnswer> {
  let read: { code: number; stdout: string };
  try {
    // The URL as configured - never `remote get-url`, which applies this
    // machine's `insteadOf` rewrites (a local alias means nothing there).
    read = await runtimeFor(req.projectPath).exec('git', ['config', '--get', 'remote.origin.url'], {
      cwd: req.projectPath,
      timeoutMs: 10_000,
    });
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err), code: 'EGIT' };
  }
  if (read.code !== 0) return { error: 'The project has no origin remote.', code: 'ENOORIGIN' };
  const origin = cloneOriginOf(read.stdout);
  if (!origin) {
    return {
      error: `The project's origin is not one ${req.host.label} can clone from - it needs an ssh://, https:// or user@host:path URL.`,
      code: 'EINVAL',
    };
  }
  const match = matchRemote(origin);
  if (match && isRepoPath(match.provider, match.repoPath)) {
    return cloneOnHost(
      {
        id: req.id,
        url: cloneUrl(providerEndpoints(match.provider).host, match.repoPath, req.transport),
        host: req.host,
        target: req.target,
        intoFolder: false,
        remoteLabel: LABELS[match.provider],
      },
      onProgress,
    );
  }
  return cloneOnHost(
    {
      id: req.id,
      url: origin,
      host: req.host,
      target: req.target,
      intoFolder: false,
      remoteLabel: originHost(origin) ?? 'the remote',
    },
    onProgress,
  );
}

const CHANNELS = [
  'repos:list',
  'repos:target',
  'repos:clone',
  'repos:cancelClone',
  'repos:cloneFromProject',
] as const;

const progressTo =
  (sender: WebContents | undefined, id: string) =>
  (progress: CloneProgress): void => {
    if (sender && !sender.isDestroyed()) sender.send('repos:cloneProgress', { id, ...progress });
  };

export function registerHostingReposIpc(ipc: IpcRegistrar = ipcMain): () => void {
  ipc.handle('repos:list', async (e, payload: { provider?: unknown; fresh?: unknown }) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender' };
    if (!isProvider(payload?.provider)) return { error: 'Unknown provider' };
    const provider = payload.provider;
    const hit = listCache.get(provider);
    if (payload.fresh !== true && hit && Date.now() - hit.at < FRESH_MS) return hit.answer;
    const answer = await listHostedRepos(provider);
    if (!answer.error) listCache.set(provider, { at: Date.now(), answer });
    return answer;
  });

  // Where a clone would land and whether it may - the dialog asks as the user
  // types, so the path it shows is the one main will use (native separators,
  // or the host's POSIX ones for a clone onto a host).
  ipc.handle(
    'repos:target',
    async (
      e,
      payload: { parent?: unknown; name?: unknown; intoFolder?: unknown; hostId?: unknown },
    ) => {
      if (!isTrustedSender(e)) return { error: 'Untrusted sender', code: 'EACCES' };
      const intoFolder = payload?.intoFolder === true;
      if (!isFolderPath(payload?.parent) || (!intoFolder && !isFolderName(payload?.name))) {
        return { error: 'Invalid path', code: 'EINVAL' };
      }
      const host = await cloneHostOf(payload.parent, payload.hostId);
      if (isRefusal(host)) return host;
      const name = intoFolder ? null : (payload.name as string);
      if (host) {
        if (!isHostFolder(payload.parent)) return { error: 'Invalid path', code: 'EINVAL' };
        const target = targetOf(payload.parent, name, intoFolder, posix);
        try {
          return {
            target,
            state: await folderState(target, host.runtime.fs),
            parentState: await folderState(posix.resolve(payload.parent), host.runtime.fs),
          };
        } catch {
          return unreachable(host.label);
        }
      }
      const target = targetOf(payload.parent, name, intoFolder);
      return {
        target,
        state: await folderState(target),
        parentState: await folderState(resolve(payload.parent)),
      };
    },
  );

  ipc.handle(
    'repos:clone',
    async (
      e,
      payload: {
        id?: unknown;
        provider?: unknown;
        repoPath?: unknown;
        parent?: unknown;
        name?: unknown;
        intoFolder?: unknown;
        hostId?: unknown;
        transport?: unknown;
      },
    ) => {
      if (!isTrustedSender(e)) return { error: 'Untrusted sender', code: 'EACCES' };
      const intoFolder = payload?.intoFolder === true;
      if (
        !isNonEmptyStr(payload?.id) ||
        !isProvider(payload?.provider) ||
        !isRepoPath(payload.provider, payload?.repoPath) ||
        !isFolderPath(payload?.parent) ||
        (!intoFolder && !isFolderName(payload?.name)) ||
        (payload.transport !== undefined && !isTransport(payload.transport))
      ) {
        return { error: 'Invalid clone request', code: 'EINVAL' };
      }
      const host = await cloneHostOf(payload.parent, payload.hostId);
      if (isRefusal(host)) return host;
      if (clones.has(payload.id)) return { error: 'Already cloning', code: 'EBUSY' };
      const id = payload.id;
      const sender = (e as { sender?: WebContents }).sender;
      const name = intoFolder ? null : (payload.name as string);
      if (host) {
        if (!isHostFolder(payload.parent))
          return { error: 'Invalid clone request', code: 'EINVAL' };
        // The URL is built here from the provider's own host; the account is
        // not needed (a public repo, the host's own credentials) and its
        // token never goes to the host.
        return cloneOnHost(
          {
            id,
            url: cloneUrl(
              providerEndpoints(payload.provider).host,
              payload.repoPath,
              isTransport(payload.transport) ? payload.transport : 'ssh',
            ),
            host,
            target: targetOf(payload.parent, name, intoFolder, posix),
            intoFolder,
            remoteLabel: LABELS[payload.provider],
          },
          progressTo(sender, id),
        );
      }
      return cloneHostedRepo(
        {
          id,
          provider: payload.provider,
          repoPath: payload.repoPath,
          parent: payload.parent,
          name,
          intoFolder,
        },
        progressTo(sender, id),
      );
    },
  );

  // Run on's "Clone it there": the origin of a LOCAL
  // project, cloned onto a host. The renderer names the project folder and
  // where on the host; main reads and checks the URL itself.
  ipc.handle(
    'repos:cloneFromProject',
    async (
      e,
      payload: {
        id?: unknown;
        projectPath?: unknown;
        hostId?: unknown;
        parent?: unknown;
        name?: unknown;
        transport?: unknown;
      },
    ) => {
      if (!isTrustedSender(e)) return { error: 'Untrusted sender', code: 'EACCES' };
      if (
        !isNonEmptyStr(payload?.id) ||
        !isFolderPath(payload?.projectPath) ||
        !isHostIdShape(payload?.hostId) ||
        !isHostFolder(payload?.parent) ||
        !isFolderName(payload?.name) ||
        (payload.transport !== undefined && !isTransport(payload.transport))
      ) {
        return { error: 'Invalid clone request', code: 'EINVAL' };
      }
      await runtimeReady();
      if (runtimeFor(payload.projectPath).remote) {
        return { error: 'The project is not on this computer.', code: 'EINVAL' };
      }
      const host = await cloneHostOf(payload.parent, payload.hostId);
      if (isRefusal(host)) return host;
      if (!host) return { error: 'Invalid clone request', code: 'EINVAL' };
      if (clones.has(payload.id)) return { error: 'Already cloning', code: 'EBUSY' };
      const sender = (e as { sender?: WebContents }).sender;
      return cloneFromProject(
        {
          id: payload.id,
          projectPath: payload.projectPath,
          host,
          target: targetOf(payload.parent, payload.name, false, posix),
          transport: isTransport(payload.transport) ? payload.transport : 'ssh',
        },
        progressTo(sender, payload.id),
      );
    },
  );

  ipc.handle('repos:cancelClone', (e, payload: { id?: unknown }) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender' };
    if (!isNonEmptyStr(payload?.id)) return { error: 'Invalid id' };
    clones.get(payload.id)?.cancel();
    return { ok: true };
  });

  return () => {
    for (const channel of CHANNELS) ipc.removeHandler(channel);
    resetHostingReposState();
  };
}
