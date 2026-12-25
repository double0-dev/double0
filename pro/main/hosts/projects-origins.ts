import { isAbsolute } from 'node:path';
import { findChildRepos } from '../../../src/main/child-repos';
import {
  localRuntime,
  runtimeFor,
  runtimeReady,
  type HostRuntime,
} from '../../../src/main/host-runtime';
import { isTrustedSender } from '../../../src/main/ipc-util';
import { isWithin } from '../../../src/main/path-within';
import type { IpcRegistrar } from '../../../src/main/pro-ipc';

/**
 * Which repository each project folder is a checkout of, on any machine
 * - what Run on and the
 * handover match a local project's sibling on a host by.
 *
 * - `projects:origins { hostId | null, paths }`: per folder its checkout's
 *   top level, branch and `origin`, and for a folder that is no checkout its
 *   child checkouts (child-repos.ts rules: one level, dot-folders and
 *   `node_modules` skipped, 64 at most). On a host it is ONE `exec` of a
 *   POSIX `sh` script fed on stdin - never a run per folder over the bridge;
 *   here a loop of git runs.
 * - `projects:scanHost { hostId }`: the bounded look for a clone nobody added
 *   as a project yet: the home and the usual source
 *   folders, two levels below each, at most 300 folders looked at, 10 s.
 *
 * Read-only git runs only; nothing is written anywhere.
 */

/** One checkout below a folder-of-repos project. */
export type ChildOrigin = { path: string; branch: string | null; origin: string | null };

export type FolderOrigin = {
  path: string;
  /** The checkout's top level; null when the folder is no checkout (or is gone). */
  root: string | null;
  branch: string | null;
  origin: string | null;
  /** For a folder that is no checkout: the checkouts directly under it. */
  children: ChildOrigin[];
};

export type ScannedFolder = { path: string; origin: string | null };

/** At most this many folders per `projects:origins` call. */
export const MAX_ORIGIN_PATHS = 200;
/** The same cap child-repos.ts applies to a folder-of-repos project. */
export const MAX_CHILDREN = 64;
/** One call's budget on a host. */
export const ORIGINS_TIMEOUT_MS = 10_000;

/** Where a clone is looked for, relative to the home ('' = the home itself). */
export const SCAN_ROOTS = ['', 'src', 'code', 'projects', 'dev', 'work', 'git'] as const;
/** Folders looked at, at most, across every root. */
export const SCAN_MAX_FOLDERS = 300;
/** The whole look's budget. */
export const SCAN_TIMEOUT_MS = 10_000;

const FS = '\x1f';
const RS = '\x1e';

/**
 * Each argument's checkout and origin, printed as records: `P` for the
 * folder, then a `C` per child checkout when it is none. Unit / record
 * separators, as git.ts's log format - a path holding one is garbled, never
 * a frame broken.
 */
export const ORIGINS_SCRIPT = `
for p do
  if [ -d "$p" ] && top=$(git -C "$p" rev-parse --show-toplevel 2>/dev/null); then
    br=$(git -C "$p" symbolic-ref --short -q HEAD 2>/dev/null) || br=''
    o=$(git -C "$p" config --get remote.origin.url 2>/dev/null) || o=''
    printf 'P\\037%s\\037%s\\037%s\\037%s\\036' "$p" "$top" "$br" "$o"
    continue
  fi
  printf 'P\\037%s\\037\\037\\037\\036' "$p"
  [ -d "$p" ] || continue
  n=0
  for c in "$p"/*; do
    [ -d "$c" ] || continue
    [ "\${c##*/}" = node_modules ] && continue
    [ -e "$c/.git" ] || continue
    n=$((n + 1))
    [ "$n" -gt ${MAX_CHILDREN} ] && break
    br=$(git -C "$c" symbolic-ref --short -q HEAD 2>/dev/null) || br=''
    o=$(git -C "$c" config --get remote.origin.url 2>/dev/null) || o=''
    printf 'C\\037%s\\037%s\\037%s\\036' "$c" "$br" "$o"
  done
done
`;

/**
 * The bounded clone search. Arguments: the folder budget, then the
 * roots relative to $HOME. Two levels below each root; a checkout is not
 * looked into; symlinks and dot-folders are not followed; the home's own
 * children that are roots themselves are left to their own turn, so no
 * folder is counted twice. `T` = the budget ran out.
 */
export const SCAN_SCRIPT = `
max=$1
shift
n=0
roots=
for r do roots="$roots/$r/"; done
visit() {
  n=$((n + 1))
  if [ "$n" -gt "$max" ]; then printf 'T\\036'; exit 0; fi
  [ -e "$1/.git" ] || return 1
  o=$(git -C "$1" config --get remote.origin.url 2>/dev/null) || o=''
  printf 'F\\037%s\\037%s\\036' "$1" "$o"
  return 0
}
for r do
  if [ -n "$r" ]; then d="$HOME/$r"; else d="$HOME"; fi
  [ -d "$d" ] && [ ! -L "$d" ] || continue
  for a in "$d"/*; do
    [ -d "$a" ] && [ ! -L "$a" ] || continue
    name=\${a##*/}
    [ "$name" = node_modules ] && continue
    if [ -z "$r" ]; then
      case "$roots" in *"/$name/"*) continue ;; esac
    fi
    visit "$a" && continue
    for b in "$a"/*; do
      [ -d "$b" ] && [ ! -L "$b" ] || continue
      [ "\${b##*/}" = node_modules ] && continue
      visit "$b"
    done
  done
done
`;

const orNull = (v: string | undefined): string | null => (v ? v : null);

/** `ORIGINS_SCRIPT`'s records → one entry per asked folder (in the order asked). */
export function parseOrigins(stdout: string): FolderOrigin[] {
  const out: FolderOrigin[] = [];
  for (const record of stdout.split(RS)) {
    const f = record.split(FS);
    if (f[0] === 'P' && f.length >= 5) {
      out.push({
        path: f[1],
        root: orNull(f[2]),
        branch: orNull(f[3]),
        origin: orNull(f[4].trim()),
        children: [],
      });
    } else if (f[0] === 'C' && f.length >= 4 && out.length > 0) {
      const parent = out[out.length - 1];
      if (parent.children.length < MAX_CHILDREN) {
        parent.children.push({ path: f[1], branch: orNull(f[2]), origin: orNull(f[3].trim()) });
      }
    }
  }
  return out;
}

/** `SCAN_SCRIPT`'s records, de-duplicated. */
export function parseScan(stdout: string): { folders: ScannedFolder[]; truncated: boolean } {
  const seen = new Set<string>();
  const folders: ScannedFolder[] = [];
  let truncated = false;
  for (const record of stdout.split(RS)) {
    const f = record.split(FS);
    if (f[0] === 'T') truncated = true;
    if (f[0] !== 'F' || f.length < 3 || seen.has(f[1])) continue;
    seen.add(f[1]);
    folders.push({ path: f[1], origin: orNull(f[2].trim()) });
  }
  return { folders, truncated };
}

/** A connected host to run on: its runtime, a folder that exists there (the home) and its name. */
export type OriginsHost = { runtime: HostRuntime; home: string; label: string };

export type ProjectsOriginsDeps = {
  /** The host to run on, or why not (unknown, not connected). */
  host: (hostId: string) => OriginsHost | { error: string; code: string };
  /** The project folders on a host - a scanned clone under one is no news. */
  hostProjectRoots: (hostId: string) => string[];
  /** A git run on THIS machine (git.ts › runGit in the app). */
  runGit?: (cwd: string, args: string[]) => Promise<{ code: number; stdout: string }>;
};

const defaultGit = (cwd: string, args: string[]) =>
  localRuntime.exec('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    timeoutMs: ORIGINS_TIMEOUT_MS,
  });

async function localOrigin(
  path: string,
  git: NonNullable<ProjectsOriginsDeps['runGit']>,
): Promise<FolderOrigin> {
  const read = async (cwd: string, args: string[]): Promise<string | null> => {
    const r = await git(cwd, args).catch(() => null);
    return r && r.code === 0 ? r.stdout.trim() || null : null;
  };
  const root = await read(path, ['rev-parse', '--show-toplevel']);
  if (root) {
    return {
      path,
      root,
      branch: await read(path, ['symbolic-ref', '--short', '-q', 'HEAD']),
      origin: await read(path, ['config', '--get', 'remote.origin.url']),
      children: [],
    };
  }
  const children: ChildOrigin[] = [];
  for (const child of await findChildRepos(path)) {
    children.push({
      path: child.path,
      branch: await read(child.path, ['symbolic-ref', '--short', '-q', 'HEAD']),
      origin: await read(child.path, ['config', '--get', 'remote.origin.url']),
    });
  }
  return { path, root: null, branch: null, origin: null, children };
}

/** Each folder's checkout and origin on the machine named (null = this one). */
export async function readOrigins(
  deps: ProjectsOriginsDeps,
  hostId: string | null,
  paths: string[],
): Promise<{ origins: FolderOrigin[] } | { error: string; code: string }> {
  if (hostId === null) {
    await runtimeReady();
    const git = deps.runGit ?? defaultGit;
    const origins: FolderOrigin[] = [];
    for (const path of paths) {
      // A folder under a remote project is not this machine's to read.
      if (runtimeFor(path).remote) {
        origins.push({ path, root: null, branch: null, origin: null, children: [] });
        continue;
      }
      origins.push(await localOrigin(path, git));
    }
    return { origins };
  }
  const host = deps.host(hostId);
  if ('error' in host) return host;
  if (paths.length === 0) return { origins: [] };
  try {
    const r = await host.runtime.exec('sh', ['-s', '--', ...paths], {
      cwd: host.home,
      input: ORIGINS_SCRIPT,
      timeoutMs: ORIGINS_TIMEOUT_MS,
      timeoutMessage: `${host.label} did not answer`,
      maxStdout: 4 * 1024 * 1024,
    });
    const byPath = new Map(parseOrigins(r.stdout).map((o) => [o.path, o]));
    return {
      origins: paths.map(
        (path) =>
          byPath.get(path) ?? { path, root: null, branch: null, origin: null, children: [] },
      ),
    };
  } catch (err) {
    return errorOf(err, host.label);
  }
}

/** The bounded clone search on a host, minus folders already in one of its projects. */
export async function scanHost(
  deps: ProjectsOriginsDeps,
  hostId: string,
): Promise<{ folders: ScannedFolder[]; truncated: boolean } | { error: string; code: string }> {
  const host = deps.host(hostId);
  if ('error' in host) return host;
  try {
    const r = await host.runtime.exec('sh', ['-s', '--', String(SCAN_MAX_FOLDERS), ...SCAN_ROOTS], {
      cwd: host.home,
      input: SCAN_SCRIPT,
      timeoutMs: SCAN_TIMEOUT_MS,
      timeoutMessage: `${host.label} did not answer`,
      maxStdout: 1024 * 1024,
    });
    const roots = deps.hostProjectRoots(hostId);
    const scan = parseScan(r.stdout);
    return {
      folders: scan.folders.filter((f) => !roots.some((root) => isWithin(f.path, root))),
      truncated: scan.truncated,
    };
  } catch (err) {
    return errorOf(err, host.label);
  }
}

function errorOf(err: unknown, label: string): { error: string; code: string } {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'EHOSTDOWN') return { error: `${label} is unreachable`, code: 'EHOSTDOWN' };
  const message = err instanceof Error ? err.message : String(err);
  if (/did not answer/.test(message)) return { error: message, code: 'ETIMEDOUT' };
  return { error: message, code: typeof code === 'string' ? code : 'EIO' };
}

const HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const isHostId = (v: unknown): v is string => typeof v === 'string' && HOST_ID_RE.test(v);

/** A folder the renderer named: absolute (POSIX on a host), no NUL, bounded. */
const isFolder = (v: unknown, onHost: boolean): v is string =>
  typeof v === 'string' &&
  v.length > 0 &&
  v.length <= 4096 &&
  !v.includes('\0') &&
  (onHost ? v.startsWith('/') : isAbsolute(v));

const CHANNELS = ['projects:origins', 'projects:scanHost'] as const;

export function registerProjectsOriginsIpc(
  deps: ProjectsOriginsDeps,
  ipc: IpcRegistrar,
): () => void {
  ipc.handle('projects:origins', async (event, payload: { hostId?: unknown; paths?: unknown }) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender', code: 'EACCES' };
    const hostId = payload?.hostId ?? null;
    if (hostId !== null && !isHostId(hostId)) return { error: 'Invalid host', code: 'EINVAL' };
    const paths = payload?.paths;
    if (
      !Array.isArray(paths) ||
      paths.length > MAX_ORIGIN_PATHS ||
      !paths.every((p) => isFolder(p, hostId !== null))
    ) {
      return { error: 'Invalid paths', code: 'EINVAL' };
    }
    return readOrigins(deps, hostId, [...new Set(paths as string[])]);
  });

  ipc.handle('projects:scanHost', async (event, payload: { hostId?: unknown }) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender', code: 'EACCES' };
    if (!isHostId(payload?.hostId)) return { error: 'Invalid host', code: 'EINVAL' };
    return scanHost(deps, payload.hostId);
  });

  return () => {
    for (const channel of CHANNELS) ipc.removeHandler(channel);
  };
}
