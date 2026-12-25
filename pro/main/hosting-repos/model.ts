import type { HostingProviderId } from '../integrations/integrations';

/**
 * Clone a repository from a connected account:
 * the pure half - mapping each provider's repo list onto one shape, grouping
 * it by owner, the pagination header, the clone request's validation and the
 * clone URL main builds itself (the renderer never sends a URL: one starting
 * with `-` is a git option, `file://` copies local folders).
 */

/** One repo the connected account can reach. */
export type HostedRepo = {
  provider: HostingProviderId;
  /** `owner/repo` (GitHub) / `group/sub/project` (GitLab) - what the clone names. */
  repoPath: string;
  /** The folder a clone lands in by default: GitHub's name, GitLab's path (no spaces). */
  folderName: string;
  /** What the list shows (GitLab names may hold spaces and capitals). */
  displayName: string;
  /** The group it is listed under: the owner login / namespace path. */
  owner: string;
  description: string | null;
  /** Null when the provider's list does not say (GitLab's simple view). */
  private: boolean | null;
  archived: boolean;
  webUrl: string | null;
  /** ISO time of the last push / activity, for "updated 3d ago". */
  updatedAt: string | null;
};

export type RepoGroup = {
  owner: string;
  /** The account's own repos (its login / personal namespace). */
  personal: boolean;
  repos: HostedRepo[];
};

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** `GET /user/repos` page → repos. Malformed rows fall away. */
export function mapGithubRepos(json: unknown): HostedRepo[] {
  if (!Array.isArray(json)) return [];
  const out: HostedRepo[] = [];
  for (const raw of json) {
    const r = raw as {
      name?: unknown;
      full_name?: unknown;
      owner?: { login?: unknown } | null;
      description?: unknown;
      private?: unknown;
      archived?: unknown;
      html_url?: unknown;
      pushed_at?: unknown;
      updated_at?: unknown;
    } | null;
    const name = str(r?.name);
    const repoPath = str(r?.full_name);
    const owner = str(r?.owner?.login) ?? repoPath?.split('/')[0] ?? null;
    if (!r || !name || !repoPath || !owner || !isRepoPath('github', repoPath)) continue;
    out.push({
      provider: 'github',
      repoPath,
      folderName: name,
      displayName: name,
      owner,
      description: str(r.description),
      private: typeof r.private === 'boolean' ? r.private : null,
      archived: r.archived === true,
      webUrl: str(r.html_url),
      updatedAt: str(r.pushed_at) ?? str(r.updated_at),
    });
  }
  return out;
}

/** `GET /projects?membership=true&simple=true` page → repos. */
export function mapGitlabProjects(json: unknown): HostedRepo[] {
  if (!Array.isArray(json)) return [];
  const out: HostedRepo[] = [];
  for (const raw of json) {
    const r = raw as {
      name?: unknown;
      path?: unknown;
      path_with_namespace?: unknown;
      namespace?: { full_path?: unknown } | null;
      description?: unknown;
      visibility?: unknown;
      archived?: unknown;
      web_url?: unknown;
      last_activity_at?: unknown;
    } | null;
    const path = str(r?.path);
    const repoPath = str(r?.path_with_namespace);
    if (!r || !path || !repoPath || !isRepoPath('gitlab', repoPath)) continue;
    const owner = str(r.namespace?.full_path) ?? repoPath.slice(0, repoPath.lastIndexOf('/'));
    out.push({
      provider: 'gitlab',
      repoPath,
      folderName: path,
      displayName: str(r.name) ?? path,
      owner,
      description: str(r.description),
      private: typeof r.visibility === 'string' ? r.visibility !== 'public' : null,
      archived: r.archived === true,
      webUrl: str(r.web_url),
      updatedAt: str(r.last_activity_at),
    });
  }
  return out;
}

const byName = (a: string, b: string): number =>
  a.localeCompare(b, undefined, { sensitivity: 'base' });

/**
 * Repos grouped by owner: the account's own group first, then the rest by
 * name; repos by name inside each. A repo listed twice (two pages shifted
 * under a concurrent change) is kept once.
 */
export function groupRepos(repos: HostedRepo[], login: string | null): RepoGroup[] {
  const seen = new Set<string>();
  const groups = new Map<string, HostedRepo[]>();
  for (const repo of repos) {
    if (seen.has(repo.repoPath)) continue;
    seen.add(repo.repoPath);
    const list = groups.get(repo.owner);
    if (list) list.push(repo);
    else groups.set(repo.owner, [repo]);
  }
  const own = (owner: string): boolean => !!login && owner.toLowerCase() === login.toLowerCase();
  return [...groups.entries()]
    .map(([owner, list]) => ({
      owner,
      personal: own(owner),
      repos: list.sort((a, b) => byName(a.displayName, b.displayName)),
    }))
    .sort((a, b) => (a.personal !== b.personal ? (a.personal ? -1 : 1) : byName(a.owner, b.owner)));
}

/** The `rel="next"` URL of a `Link` header (both providers paginate this way). */
export function nextPageUrl(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
    if (m) return m[1];
  }
  return null;
}

const SEGMENT = /^[A-Za-z0-9_.-]+$/;

/**
 * A repo path main may put in a clone URL: `owner/repo` on GitHub, any depth
 * of groups on GitLab; no segment that is `.`/`..` or starts with `-`.
 */
export function isRepoPath(provider: HostingProviderId, value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512) return false;
  const segments = value.split('/');
  if (provider === 'github' ? segments.length !== 2 : segments.length < 2) return false;
  return segments.every((s) => SEGMENT.test(s) && s !== '.' && s !== '..' && !s.startsWith('-'));
}

// Characters no folder name may hold on Windows (plus both separators);
// control characters are checked by code below.
const BAD_FOLDER_CHARS = /[<>:"|?*\\/]/;
const hasControlChar = (value: string): boolean => [...value].some((ch) => ch.charCodeAt(0) < 0x20);

/**
 * A single folder name a clone may create: no separators, not `.`/`..`, no
 * leading `-` (git would read the path as an option), nothing Windows refuses.
 */
export function isFolderName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 255 &&
    value.trim() === value &&
    value !== '.' &&
    value !== '..' &&
    !value.startsWith('-') &&
    !value.endsWith('.') &&
    !BAD_FOLDER_CHARS.test(value) &&
    !hasControlChar(value)
  );
}

/** The URL main clones from - built from the provider's own host, never sent in. */
export function cloneUrl(host: string, repoPath: string, protocol: 'https' | 'ssh'): string {
  return protocol === 'ssh' ? `git@${host}:${repoPath}.git` : `https://${host}/${repoPath}.git`;
}

/** What `git clone` printed, as a sentence that says what went wrong. */
export function cloneErrorMessage(stderr: string, providerLabel: string): string {
  if (
    /Authentication failed|could not read Username|terminal prompts disabled|Permission denied \(publickey/i.test(
      stderr,
    )
  ) {
    return `${providerLabel} refused the credentials - check the account in Settings › Integrations, and that Git is on for this project.`;
  }
  if (/Repository not found|not found|does not appear to be a git repository/i.test(stderr)) {
    return 'Repository not found, or this account has no access to it.';
  }
  if (/already exists and is not an empty directory/i.test(stderr)) {
    return 'The destination folder is not empty.';
  }
  if (/Could not resolve host|unable to access|Connection (timed out|refused)/i.test(stderr)) {
    return `Could not reach ${providerLabel} - check the connection and try again.`;
  }
  const last = stderr
    .split(/\r?\n|\r/)
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  return last ? last.replace(/^(fatal|error):\s*/i, '') : 'The clone failed.';
}

/** Where a clone is, for the dialog's bar: git's phase, its own percent and the whole. */
export type CloneProgress = {
  phase: 'preparing' | 'receiving' | 'resolving' | 'checkout';
  /** The phase's own percent, as git prints it. */
  percent: number;
  /** The whole clone, 0-100: each phase weighted by its usual share of the time. */
  overall: number;
};

// git's phases, in order, with the share of the bar each one fills. The
// server's Enumerating / Counting / Compressing come before any byte moves.
const PHASES: { match: RegExp; phase: CloneProgress['phase']; from: number; to: number }[] = [
  { match: /^(?:remote:\s*)?Enumerating objects/, phase: 'preparing', from: 0, to: 2 },
  { match: /^(?:remote:\s*)?Counting objects/, phase: 'preparing', from: 2, to: 5 },
  { match: /^(?:remote:\s*)?Compressing objects/, phase: 'preparing', from: 5, to: 10 },
  { match: /^Receiving objects/, phase: 'receiving', from: 10, to: 85 },
  { match: /^Resolving deltas/, phase: 'resolving', from: 85, to: 95 },
  { match: /^Updating files/, phase: 'checkout', from: 95, to: 100 },
];

/**
 * The latest progress line in a chunk of `git clone --progress` stderr. git
 * redraws one line per phase with `\r`, so the last line naming a percent
 * wins; null when the chunk carries none (a "Cloning into" line, a warning).
 */
export function parseCloneProgress(chunk: string): CloneProgress | null {
  const lines = chunk.split(/[\r\n]+/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    const pct = /:\s+(\d{1,3})%/.exec(line);
    if (!pct) continue;
    const step = PHASES.find((p) => p.match.test(line));
    if (!step) continue;
    const percent = Math.min(100, Number(pct[1]));
    return {
      phase: step.phase,
      percent,
      overall: Math.round(step.from + ((step.to - step.from) * percent) / 100),
    };
  }
  return null;
}

// --- clones onto a host -----------------------------------------

const ORIGIN_HOST = String.raw`(?:[A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9A-Fa-f:.]+\])`;
const SCHEME_ORIGIN = new RegExp(
  String.raw`^(ssh|https):\/\/(?:([A-Za-z0-9._~%+-]+)(?::[^@/\s]*)?@)?(${ORIGIN_HOST})(:\d{1,5})?(\/\S+)$`,
  'i',
);
const SCP_ORIGIN = new RegExp(
  String.raw`^(?:([A-Za-z0-9._~+-]+)@)?(${ORIGIN_HOST}):(?!\/\/)(\S+)$`,
);

/**
 * The origin a server may clone from, as read from a LOCAL project
 * (`repos:cloneFromProject`): `ssh://`, `https://` or
 * scp-like `user@host:path` - never `ext::` (runs a command), `file://` or a
 * local path (this machine's folders mean nothing there), nor anything that
 * starts with `-` (git would read an option). An https origin loses any
 * user and password in it and an ssh one its password: a token written into
 * a remote URL stays on this computer. Null = refused.
 */
export function cloneOriginOf(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const url = raw.trim();
  if (!url || url.length > 2048 || url.startsWith('-')) return null;
  if ([...url].some((ch) => ch.charCodeAt(0) < 0x21 || ch.charCodeAt(0) === 0x7f)) return null;
  if (/^ext::/i.test(url) || /^file:/i.test(url)) return null;
  const scheme = SCHEME_ORIGIN.exec(url);
  if (scheme) {
    const [, proto, user, host, port = '', path] = scheme;
    if (user?.startsWith('-')) return null;
    const who = proto.toLowerCase() === 'ssh' && user ? `${user}@` : '';
    return `${proto.toLowerCase()}://${who}${host}${port}${path}`;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return null; // git://, http://, any other scheme
  const scp = SCP_ORIGIN.exec(url);
  // A one-letter "host" is a Windows drive (`C:\acme`), a local folder.
  if (!scp || scp[2].length < 2 || scp[3].startsWith('-') || scp[1]?.startsWith('-')) return null;
  return url;
}

/** The server named in a clone origin (`github.com` from `git@github.com:acme/x.git`). */
export function originHost(url: string): string | null {
  const scheme = SCHEME_ORIGIN.exec(url);
  if (scheme) return scheme[3];
  const scp = SCP_ORIGIN.exec(url);
  return scp ? scp[2] : null;
}

/**
 * The keys a forwarded agent offers, by name, from `ssh-add -l` run on the
 * host (`256 SHA256:… comment words (ED25519)` per line): the comment, else
 * the type and the fingerprint's start. Listing needs no approval in an agent
 * that confirms each use (such agents ask only to sign).
 */
export function agentKeyNames(list: string): string[] {
  const names: string[] = [];
  for (const line of list.split('\n')) {
    const m = /^\d+\s+(\S+)\s*(.*?)\s*\(([^)]+)\)\s*$/.exec(line.trim());
    if (!m) continue;
    const [, fingerprint, comment, type] = m;
    names.push(
      comment && comment !== 'no comment' ? comment : `${type} key ${fingerprint.slice(0, 15)}…`,
    );
  }
  return names;
}

/**
 * A host clone refused although this computer's agent WAS forwarded and holds
 * keys: none of them is one the remote accepts for the repository. Says which
 * were offered and the usual cause - the key that works here lives in a file
 * (`~/.ssh/id_rsa`), and files are never forwarded (2026-11-01: an agent
 * holding only the server's own login key). Names no agent product - the
 * user's agent may be any (user decision).
 */
export function refusedAgentKeysMessage(
  hostLabel: string,
  remoteLabel: string,
  names: readonly string[],
): string {
  const quoted = names.map((n) => `"${n}"`).join(', ');
  const which = names.length === 1 ? `the key ${quoted}` : `the keys ${quoted}`;
  return `${remoteLabel} refused ${which} that ${hostLabel} got from this computer's ssh agent. Keys kept only in files (like ~/.ssh/id_rsa) are not forwarded - add the key that works for ${remoteLabel} to your ssh agent, or add the offered key to your ${remoteLabel} account.`;
}

/** What a host says when git there was refused. */
export function hostCloneAuthMessage(hostLabel: string): string {
  return `${hostLabel}'s credentials were refused - turn on Forward SSH agent for ${hostLabel}, or add a key there.`;
}
