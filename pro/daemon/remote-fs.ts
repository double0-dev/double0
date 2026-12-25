import { readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Files on a remote host, answered by its daemon.
 * Pure node. The folder listing behind Add project's
 * remote folder picker; the rest of `fs.*` is host-ops.ts.
 */

/** Never listed - the twin of `HIDDEN` in fs.ts (which imports Electron). */
export const HIDDEN_ON_HOST = new Set(['.DS_Store', '.git', 'node_modules', '.svn', '.hg']);

export type HostDirEntry = { name: string; isDir: boolean; isRepo?: boolean };
export type HostDirListing = { path: string; entries: HostDirEntry[] };

/**
 * `path` (`~` / `~/…` against the host's home) realpath'd and listed:
 * folders first, then by name; dot-folders kept (a repo may live in one),
 * the HIDDEN set dropped. `isRepo` marks a folder holding `.git`. The
 * returned path is the realpath - what a project on this host stores
 * (prefix resolution must be exact).
 */
export async function readDirOnHost(
  args: { path: string; dirsOnly: boolean },
  home: string,
): Promise<HostDirListing> {
  let path = args.path;
  if (path === '~') path = home;
  else if (path.startsWith('~/')) path = join(home, path.slice(2));
  const real = await realpath(path);
  const dirents = await readdir(real, { withFileTypes: true });
  const entries: HostDirEntry[] = [];
  for (const d of dirents) {
    if (HIDDEN_ON_HOST.has(d.name)) continue;
    let isDir = d.isDirectory();
    if (d.isSymbolicLink()) {
      try {
        isDir = (await stat(join(real, d.name))).isDirectory();
      } catch {
        continue;
      }
    }
    if (args.dirsOnly && !isDir) continue;
    const entry: HostDirEntry = { name: d.name, isDir };
    if (isDir) {
      try {
        await stat(join(real, d.name, '.git'));
        entry.isRepo = true;
      } catch {
        // Not a checkout.
      }
    }
    entries.push(entry);
  }
  entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
  return { path: real, entries: entries.slice(0, 5000) };
}
