import { z } from 'zod';

/**
 * A project's sibling on another machine,
 * pure: the copy of the same repository that Run on starts a session
 * in, and that "Move session to …" moves a branch to. One resolver for both,
 * so they never disagree about which project is "the same repo".
 *
 * Matching is by origin URL only:
 * - `exact`: the normalised origins are equal - ssh / https / scp-like forms,
 *   a port, `.git`, a trailing slash and the host's case do not matter;
 * - `possible`: the same `owner/repo` under a different host name (an ssh
 *   alias such as `gh-work:acme/production-pipeline`), or a path that
 *   differs only in case. Shown with its origin, never picked by itself.
 *
 * Plus the per-project memory behind the picker (`double0-project-siblings`,
 * machine-local): the host Run on last used (user decision U4) and the
 * project picked among several on each host.
 */

/**
 * A remote URL as `host/path` - `git@host:x/y.git`, `ssh://git@host:22/x/y`,
 * `https://user@host/x/y.git/` all read `host/x/y`, and `user@host:/srv/x.git`
 * reads as `ssh://user@host/srv/x.git` (`host/srv/x`); the host compared without
 * case (the path keeps it: hosting services differ). Null for anything that is
 * not a URL of a remote (a local folder remote).
 */
export function normalizeRemote(url: string | null | undefined): string | null {
  if (!url) return null;
  const raw = url.trim();
  let host: string;
  let path: string;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(raw);
  // scp-like `user@host:path` - an absolute path too (`host:/srv/git/x.git`
  // is `ssh://host/srv/git/x.git`); never `scheme://` (left to the line above).
  const scp = /^(?:[^@/]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(raw);
  if (scheme) {
    host = scheme[1];
    path = scheme[2];
  } else if (scp && scp[1].length > 1) {
    // A one-letter "host" is a Windows drive (`C:\acme`), a local remote.
    host = scp[1];
    path = scp[2];
  } else {
    return null;
  }
  path = path
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+/, '');
  if (!host || !path) return null;
  return `${host.toLowerCase()}/${path}`;
}

export function sameRemote(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeRemote(a);
  return na !== null && na === normalizeRemote(b);
}

/** `acme/production-pipeline` from a remote URL - how the copy names a repo. */
export function repoNameOf(url: string | null | undefined): string {
  const n = normalizeRemote(url);
  return n ? n.slice(n.indexOf('/') + 1) : 'this repository';
}

/** The folder a clone of `url` takes by default (`production-pipeline`). */
export function repoFolderOf(url: string | null | undefined): string | null {
  const n = normalizeRemote(url);
  const last = n?.split('/').pop();
  return last && /^[A-Za-z0-9_.-]+$/.test(last) && !last.startsWith('-') ? last : null;
}

/**
 * A possible match: not the same remote, but the same repository path under
 * another host name (an ssh alias), or the same path but for its case.
 */
export function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeRemote(a);
  const nb = normalizeRemote(b);
  if (!na || !nb || na === nb) return false;
  const pa = na.slice(na.indexOf('/') + 1);
  const pb = nb.slice(nb.indexOf('/') + 1);
  return pa.toLowerCase() === pb.toLowerCase();
}

export type MatchKind = 'exact' | 'possible';

/** How `origin` compares with the source's; null = another repository. */
export function matchOf(
  source: string | null | undefined,
  origin: string | null | undefined,
): MatchKind | null {
  if (sameRemote(source, origin)) return 'exact';
  if (samePath(source, origin)) return 'possible';
  return null;
}

/** A project on the target machine, as the resolver needs it. */
export type SiblingProject = { id: string; name: string; path: string };

/** What `projects:origins` answered for one folder (main/projects-origins.ts). */
export type FolderOrigin = {
  path: string;
  root: string | null;
  branch: string | null;
  origin: string | null;
  children: { path: string; branch: string | null; origin: string | null }[];
};

export type ScannedFolder = { path: string; origin: string | null };

export type Candidate =
  | {
      kind: 'project';
      projectId: string;
      name: string;
      /** The project's folder. */
      path: string;
      /**
       * The checkout the session roots in when it is not the project folder:
       * the child repo of a folder-of-repos project.
       */
      repoPath: string | null;
      /** The checkout's top level (where a handover cuts its worktree). */
      repoRoot: string | null;
      branch: string | null;
      origin: string;
      match: MatchKind;
    }
  | { kind: 'folder'; path: string; origin: string; match: MatchKind };

const rank = (c: Candidate): number =>
  (c.match === 'exact' ? 0 : 2) + (c.kind === 'project' ? 0 : 1);

/**
 * Every place on the target machine that may be the source's repository, in
 * the order the picker lists them: exact before possible, projects before
 * found folders, then by name / path. A folder-of-repos project matches
 * through a child checkout and carries it as `repoPath`; a found folder
 * that IS a project's folder (or lies in one) is left to the project.
 */
export function siblingCandidates(
  sourceOrigin: string | null,
  projects: SiblingProject[],
  origins: FolderOrigin[],
  scan: ScannedFolder[] = [],
): Candidate[] {
  if (!normalizeRemote(sourceOrigin)) return [];
  const byPath = new Map(origins.map((o) => [o.path, o]));
  const out: Candidate[] = [];
  for (const p of projects) {
    const o = byPath.get(p.path);
    if (!o) continue;
    const own = o.origin ? matchOf(sourceOrigin, o.origin) : null;
    if (own) {
      out.push({
        kind: 'project',
        projectId: p.id,
        name: p.name,
        path: p.path,
        repoPath: null,
        repoRoot: o.root,
        branch: o.branch,
        origin: o.origin!,
        match: own,
      });
      continue;
    }
    if (o.root) continue; // a checkout of another repository
    for (const child of o.children) {
      const m = child.origin ? matchOf(sourceOrigin, child.origin) : null;
      if (!m) continue;
      out.push({
        kind: 'project',
        projectId: p.id,
        name: p.name,
        path: p.path,
        repoPath: child.path,
        repoRoot: child.path,
        branch: child.branch,
        origin: child.origin!,
        match: m,
      });
    }
  }
  const covered = (path: string): boolean =>
    projects.some((p) => path === p.path || path.startsWith(`${p.path.replace(/\/+$/, '')}/`));
  const seen = new Set<string>();
  for (const f of scan) {
    if (seen.has(f.path) || covered(f.path) || !f.origin) continue;
    const m = matchOf(sourceOrigin, f.origin);
    if (!m) continue;
    seen.add(f.path);
    out.push({ kind: 'folder', path: f.path, origin: f.origin, match: m });
  }
  return out
    .map((c, i) => ({ c, i }))
    .sort((a, b) => {
      const r = rank(a.c) - rank(b.c);
      if (r !== 0) return r;
      const an = a.c.kind === 'project' ? a.c.name : a.c.path;
      const bn = b.c.kind === 'project' ? b.c.name : b.c.path;
      return an.localeCompare(bn) || a.i - b.i;
    })
    .map(({ c }) => c);
}

export type ProjectCandidate = Extract<Candidate, { kind: 'project' }>;

/** The candidate a project and checkout name (a picked row's identity). */
export const candidateKey = (c: Candidate): string =>
  c.kind === 'project' ? `project:${c.projectId}:${c.repoPath ?? ''}` : `folder:${c.path}`;

/**
 * The sibling to use without asking: the remembered project while it is
 * still an exact candidate, else the one exact project candidate. Several
 * exact ones, or only possible ones / found folders: none - the user picks.
 */
export function pickSibling(
  candidates: Candidate[],
  remembered: string | null | undefined,
): ProjectCandidate | null {
  const exact = candidates.filter(
    (c): c is ProjectCandidate => c.kind === 'project' && c.match === 'exact',
  );
  if (remembered) {
    const hit = exact.find((c) => c.projectId === remembered);
    if (hit) return hit;
  }
  return exact.length === 1 ? exact[0] : null;
}

// --- the per-project memory (`double0-project-siblings`, machine-local) ---------

export const PROJECT_SIBLINGS_KEY = 'double0-project-siblings';

const entrySchema = z.object({
  lastHost: z.string().min(1).optional(),
  picks: z.record(z.string(), z.string().min(1)).catch({}).default({}),
  /** Hosts this project runs on as a plain terminal (no git); any other host = its repository. */
  plainHosts: z.array(z.string().min(1)).optional().catch(undefined),
});
const memorySchema = z.record(z.string(), entrySchema.catch({ picks: {} }));

export type SiblingMemoryEntry = {
  lastHost?: string;
  picks: Record<string, string>;
  plainHosts?: string[];
};
export type SiblingMemory = Record<string, SiblingMemoryEntry>;

/** Stored string → the memory; anything malformed reads as nothing remembered. */
export function decodeSiblingMemory(raw: string | null): SiblingMemory {
  try {
    const parsed = memorySchema.safeParse(JSON.parse(raw ?? ''));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/** At most this many projects remembered - the oldest written fall off first. */
export const MAX_SIBLING_ENTRIES = 200;

function withEntry(
  memory: SiblingMemory,
  projectId: string,
  update: (e: SiblingMemoryEntry) => SiblingMemoryEntry,
): SiblingMemory {
  const { [projectId]: current, ...rest } = memory;
  const next = update(current ?? { picks: {} });
  const keys = Object.keys(rest);
  const kept =
    keys.length >= MAX_SIBLING_ENTRIES
      ? Object.fromEntries(
          keys.slice(keys.length - MAX_SIBLING_ENTRIES + 1).map((k) => [k, rest[k]]),
        )
      : rest;
  return { ...kept, [projectId]: next };
}

/** Run on used `hostId` for this project (null = This computer clears it). */
export function rememberRunOn(
  memory: SiblingMemory,
  projectId: string,
  hostId: string | null,
): SiblingMemory {
  return withEntry(memory, projectId, (e) => ({
    picks: e.picks,
    ...(hostId ? { lastHost: hostId } : {}),
    ...(e.plainHosts ? { plainHosts: e.plainHosts } : {}),
  }));
}

/**
 * Whether this project runs on `hostId` as a plain terminal in a folder there
 * (no git, no clone) or with its repository - New Session's choice, the
 * repository by default (decided 2026-11-01).
 */
export function rememberPlainChoice(
  memory: SiblingMemory,
  projectId: string,
  hostId: string,
  plain: boolean,
): SiblingMemory {
  return withEntry(memory, projectId, (e) => {
    const others = (e.plainHosts ?? []).filter((h) => h !== hostId);
    const plainHosts = plain ? [...others, hostId] : others;
    return {
      picks: e.picks,
      ...(e.lastHost ? { lastHost: e.lastHost } : {}),
      ...(plainHosts.length > 0 ? { plainHosts } : {}),
    };
  });
}

/** The choice above as remembered: false (the repository) unless plain was picked. */
export function runsPlainOn(memory: SiblingMemory, projectId: string, hostId: string): boolean {
  return memory[projectId]?.plainHosts?.includes(hostId) ?? false;
}

/** The project picked on `hostId` among several (null forgets it). */
export function rememberPick(
  memory: SiblingMemory,
  projectId: string,
  hostId: string,
  hostProjectId: string | null,
): SiblingMemory {
  return withEntry(memory, projectId, (e) => {
    const picks = { ...e.picks };
    if (hostProjectId) picks[hostId] = hostProjectId;
    else delete picks[hostId];
    return { ...e, picks };
  });
}

/**
 * The host New Session opens on for this project: the last Run on host while
 * it is still a known host, else This computer (null).
 */
export function initialRunOn(
  memory: SiblingMemory,
  projectId: string | null,
  knownHostIds: readonly string[],
): string | null {
  const last = projectId ? memory[projectId]?.lastHost : undefined;
  return last && knownHostIds.includes(last) ? last : null;
}

export function readSiblingMemory(): SiblingMemory {
  try {
    return decodeSiblingMemory(window.localStorage.getItem(PROJECT_SIBLINGS_KEY));
  } catch {
    return {};
  }
}

export function writeSiblingMemory(memory: SiblingMemory): void {
  try {
    window.localStorage.setItem(PROJECT_SIBLINGS_KEY, JSON.stringify(memory));
  } catch {
    // Storage unavailable: the picker simply starts on This computer next time.
  }
}
