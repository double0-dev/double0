/**
 * `d0 open <file>[:line[:col]]`:
 * which file an agent may open. The path is resolved against the caller's
 * folder when it is not absolute (the client sends it absolute, made against
 * the shell's own folder), and must be a file inside the session's folder -
 * checked on the machine the session runs on, through the real paths of both,
 * so a symlink out of the folder (or a `..`) opens nothing. A host session's
 * file is read on that host; a path this machine would read as another
 * host's is refused. Pure over its deps.
 */
import type { PlatformPath } from 'node:path';
import { isWithin } from '../../../src/main/path-within';

export type OpenTarget = { path: string; line?: number; column?: number };

/** `<path>[:line[:col]]` split; null when there is no path. */
export function parseOpenArg(arg: string): OpenTarget | null {
  const m = /^(.*?)(?::(\d+))?(?::(\d+))?$/.exec(arg.trim());
  const path = m?.[1] ?? '';
  if (!path) return null;
  const line = m?.[2] ? Number(m[2]) : undefined;
  const column = m?.[3] ? Number(m[3]) : undefined;
  return {
    path,
    ...(line && line > 0 ? { line } : {}),
    ...(line && column && column > 0 ? { column } : {}),
  };
}

export type OpenDeps = {
  /** The path grammar of the session's machine (POSIX for a host). */
  path: Pick<PlatformPath, 'isAbsolute' | 'resolve' | 'relative'>;
  /** The real path on the session's machine; throws when it does not exist. */
  realpath: (p: string) => Promise<string>;
  /** Whether `p` (followed) is a regular file there. */
  isFile: (p: string) => Promise<boolean>;
  /** The host a path belongs to as this machine reads it (null = this machine). */
  hostOfPath: (p: string) => string | null;
};

export type OpenVerdict =
  | { ok: true; path: string; line?: number; column?: number }
  | { ok: false; code: 1 | 2; err: string };

/**
 * May the caller open `arg`? `folder` is the session's (its root, worktree or
 * the project's), `hostId` the session's host (null = this machine).
 */
export async function vetOpen(
  arg: string,
  folder: string | null,
  hostId: string | null,
  deps: OpenDeps,
): Promise<OpenVerdict> {
  const target = parseOpenArg(arg);
  if (!target) return { ok: false, code: 1, err: 'name a file: d0 open <file>[:line[:col]]' };
  if (!folder) return { ok: false, code: 2, err: 'this session has no folder' };
  if (/[\0\n\r]/.test(target.path)) return { ok: false, code: 1, err: 'not a file path' };
  const path = deps.path.isAbsolute(target.path)
    ? deps.path.resolve(target.path)
    : deps.path.resolve(folder, target.path);
  const outside: OpenVerdict = {
    ok: false,
    code: 2,
    err: "only files in this session's folder open from d0",
  };
  // The machine the path names must be the session's: a local session never
  // opens a host's folder that happens to share a prefix, nor the other way.
  if (deps.hostOfPath(path) !== hostId) return outside;
  let real: string;
  let realFolder: string;
  try {
    realFolder = await deps.realpath(folder);
  } catch {
    return { ok: false, code: 1, err: "this session's folder is not there" };
  }
  try {
    real = await deps.realpath(path);
  } catch {
    // Nothing to open - but a path outside the folder learns no more than that.
    return isWithin(path, folder) || isWithin(path, realFolder)
      ? { ok: false, code: 1, err: `no such file: ${target.path}` }
      : outside;
  }
  // The real paths decide: a `..`, or a symlink inside the folder that points
  // out of it, opens nothing; a shell whose folder is a symlink's target
  // (macOS's /tmp is /private/tmp) still opens the session's files.
  if (!isWithin(real, realFolder)) return outside;
  if (!(await deps.isFile(real).catch(() => false)))
    return { ok: false, code: 1, err: `not a file: ${target.path}` };
  // Opened under the session's own spelling of its folder, which the
  // workspace (its explorer, its editors) knows the file by. The editor
  // reads the path again later: a symlink swapped in between (check, then
  // use) would open what it points to. Accepted - only a process of the
  // user can swap it, and such a process can read the file itself;
  // the check is for the agent's sake, not a boundary
  // against the user's own programs.
  const shown = isWithin(path, folder)
    ? path
    : deps.path.resolve(folder, deps.path.relative(realFolder, real));
  return {
    ok: true,
    path: shown,
    ...(target.line ? { line: target.line } : {}),
    ...(target.column ? { column: target.column } : {}),
  };
}
