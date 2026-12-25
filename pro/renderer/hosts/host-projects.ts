import { projectsCollection } from '@renderer/lib/collections';
import { folderName } from '@renderer/lib/path-within';
import { LOCAL_OWNER } from '@renderer/lib/local-user';
import { createProject, linkProject } from '@renderer/lib/project-actions';
import { getHost } from './hosts-store';
import { projectPathConflict } from '../../../src/main/host-of-path';

/** `/home/emmaw/src/acme` as `~/src/acme` when it is under the host's home. */
export function tildePath(path: string, home: string | null | undefined): string {
  if (!home) return path;
  const h = home.replace(/\/+$/, '');
  if (path === h) return '~';
  return path.startsWith(`${h}/`) ? `~${path.slice(h.length)}` : path;
}

const trimmed = (path: string): string => path.replace(/\/+$/, '') || '/';

/** The project on `hostId` whose folder is exactly `path`, if any. */
export function hostProjectAt(
  hostId: string,
  path: string,
): { id: string; name: string; linkedProjectId: string | null } | null {
  const same = projectsCollection.toArray.find(
    (p) => p.hostId === hostId && !!p.path && trimmed(p.path) === trimmed(path),
  );
  return same
    ? { id: same.id, name: same.name, linkedProjectId: same.linkedProjectId ?? null }
    : null;
}

/**
 * The name a project made for a plain terminal on a host gets: the host's
 * own label for its home folder ("hetzner main", never "root" or "emmaw"),
 * else the folder's name.
 */
export function plainProjectName(
  hostLabel: string,
  path: string,
  home: string | null | undefined,
): string {
  return home && trimmed(path) === trimmed(home) ? hostLabel : folderName(path);
}

/**
 * Add a host folder as a project there (the same rules as Add project: a
 * folder inside / around another machine's project is refused; one that is
 * a project there already is that project, under its own name). Returns the
 * project's id, or the reason. `name` defaults to the folder's name.
 */
export function addHostProject(
  hostId: string,
  path: string,
  opts: {
    name?: string;
    /**
     * The project of this machine it is made for (Run on): listed under it
     * (lib/projects/linked.ts). An existing host project without a link gets
     * it; one linked elsewhere keeps its own.
     */
    linkedTo?: string | null;
  } = {},
): { projectId: string } | { error: string } {
  const { name, linkedTo } = opts;
  // Already a project there: that one is the sibling, never a second row.
  const same = hostProjectAt(hostId, path);
  if (same) {
    if (linkedTo && !same.linkedProjectId) linkProject(same.id, linkedTo);
    return { projectId: same.id };
  }
  const why = projectPathConflict(
    path,
    hostId,
    projectsCollection.toArray,
    (id) => getHost(id)?.label ?? 'another server',
  );
  if (why) return { error: why };
  try {
    const projectId = createProject({
      name: name?.trim() || folderName(path),
      description: null,
      path,
      hostId,
      linkedProjectId: linkedTo ?? null,
      ownerId: LOCAL_OWNER,
    });
    return projectId ? { projectId } : { error: 'Could not add the project.' };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
