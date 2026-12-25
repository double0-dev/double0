import { readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import type { FsIndexArgs, FsIndexResult } from '../../src/main/daemon/protocol';

/**
 * Search Everywhere's walk, run on a remote host:
 * one `fsIndex` call per project instead of a `readdir` per folder
 * over the bridge. The local walk's semantics (search.ts): depth-first over
 * an explicit stack, the explorer's hidden names skipped, symlinks skipped
 * (a Dirent of one is neither a file nor a folder - and no cycles), an
 * unreadable folder skipped - plus `.worktree` (session
 * worktrees are other sessions, and the tree watches skip them too).
 *
 * Paths are RELATIVE to `root` with `/` separators; the walk stops at `max`
 * files or `maxBytes` of JSON and says `truncated`. Pure node.
 */

/** The explorer's HIDDEN set (fs.ts) plus `.worktree` - the host walk only. */
export const INDEX_HIDDEN: ReadonlySet<string> = new Set([
  '.DS_Store',
  '.git',
  'node_modules',
  '.svn',
  '.hg',
  '.worktree',
]);

type ReadDir = (path: string) => Promise<Dirent[]>;

const readDirents: ReadDir = (path) => readdir(path, { withFileTypes: true });

export async function indexFolder(
  a: FsIndexArgs,
  read: ReadDir = readDirents,
): Promise<FsIndexResult> {
  const root = a.root.length > 1 ? a.root.replace(/\/+$/, '') : a.root;
  let first: Dirent[];
  try {
    first = await read(root);
  } catch (err) {
    // The project folder itself: missing or unreadable is the caller's to say.
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return {
      err: {
        message: err instanceof Error ? err.message : String(err),
        ...(typeof code === 'string' ? { code } : {}),
      },
    };
  }
  const files: string[] = [];
  // `[]` and the commas: what the reply's array costs beside its strings.
  let bytes = 2;
  const stack: Array<{ rel: string; dirents: Dirent[] | null }> = [{ rel: '', dirents: first }];
  while (stack.length > 0) {
    const { rel, dirents: known } = stack.pop()!;
    let dirents = known;
    if (!dirents) {
      try {
        dirents = await read(`${root}/${rel}`);
      } catch {
        continue; // unreadable (permissions, vanished mid-walk) - skip, don't abort
      }
    }
    for (const d of dirents) {
      if (INDEX_HIDDEN.has(d.name)) continue;
      const path = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        stack.push({ rel: path, dirents: null });
      } else if (d.isFile()) {
        const cost = Buffer.byteLength(JSON.stringify(path)) + 1;
        if (files.length >= a.max || bytes + cost > a.maxBytes) {
          return { files, truncated: true };
        }
        files.push(path);
        bytes += cost;
      }
    }
  }
  return { files, truncated: false };
}
