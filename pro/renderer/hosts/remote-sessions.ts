/**
 * Opening a session another computer started on a shared host.
 * The host keeps a manifest
 * per session (main/hosts/session-manifests.ts); this computer adds the row
 * under ITS project on that host with the same session id, so the tabs adopt
 * the terminals that already run there - nothing is spawned twice, nothing
 * is copied.
 */
import { isWithin } from '@renderer/lib/path-within';
import type { RemoteSessionManifestPayload } from '../../preload/hosts';

export type RemoteSessionManifest = RemoteSessionManifestPayload;

type ProjectLike = { id: string; path: string | null; hostId?: string | null };

export type ImportPlan =
  | { kind: 'open'; manifest: RemoteSessionManifest; projectId: string }
  | { kind: 'here'; manifest: RemoteSessionManifest }
  | { kind: 'no-project'; manifest: RemoteSessionManifest; folder: string | null }
  /** Its folders leave the project it names - never opened (they would run on this machine). */
  | { kind: 'refused'; manifest: RemoteSessionManifest };

/** A host path with no `.` / `..` segment. */
const plain = (p: string): boolean =>
  p.startsWith('/') && !p.split('/').some((seg) => seg === '.' || seg === '..');

/**
 * Every folder the session's shells would use lies inside `projectPath` (and
 * its root inside its worktree). A shell's folder outside every remote
 * project root resolves to THIS machine (terminal.ts), so a manifest naming
 * one would start a local shell typing the host's start command.
 */
export function foldersConfined(m: RemoteSessionManifest, projectPath: string): boolean {
  for (const p of [m.worktreePath, m.rootPath]) {
    if (p === null) continue;
    if (!plain(p) || !isWithin(p, projectPath)) return false;
  }
  if (m.worktreePath && m.rootPath && !isWithin(m.rootPath, m.worktreePath)) return false;
  return true;
}

/**
 * What to do with each live session on `hostId`: already on this computer
 * (`here`), openable under the project on that host whose folder holds it -
 * the deepest one (`open`), or not until a project for its folder is added
 * (`no-project`).
 */
export function planRemoteSessions(
  manifests: RemoteSessionManifest[],
  opts: { hostId: string; projects: ProjectLike[]; localSessionIds: Set<string> },
): ImportPlan[] {
  return manifests.map((manifest) => {
    if (opts.localSessionIds.has(manifest.id)) return { kind: 'here', manifest };
    const folder = manifest.worktreePath ?? manifest.rootPath ?? manifest.projectPath;
    const project = folder
      ? opts.projects
          .filter((p) => p.hostId === opts.hostId && p.path && isWithin(folder, p.path))
          .sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0))[0]
      : undefined;
    if (!project?.path)
      return { kind: 'no-project', manifest, folder: manifest.projectPath ?? folder };
    return foldersConfined(manifest, project.path)
      ? { kind: 'open', manifest, projectId: project.id }
      : { kind: 'refused', manifest };
  });
}

/** The row this computer adds for an openable session - the host's id, its folders. */
export function importedSessionRow(
  plan: Extract<ImportPlan, { kind: 'open' }>,
  ownerId: string,
  now: Date = new Date(),
) {
  const m = plan.manifest;
  return {
    id: m.id,
    label: m.label,
    // The name it has there; a title report may rename it like any session.
    autoNamed: false,
    detail: '',
    agent: m.agent,
    startCommand: m.startCommand,
    runOnNewTerminal: m.runOnNewTerminal,
    // A chat session: its agent runs in the host's daemon, and
    // this computer's chat view reads the same log there.
    runtime: m.runtime === 'acp' ? ('acp' as const) : null,
    // The status follows the host's markers once the tabs attach.
    status: 'idle' as const,
    worktreePath: m.worktreePath,
    rootPath: m.rootPath,
    sortOrder: -now.getTime(),
    projectId: plan.projectId,
    ownerId,
    createdAt: now,
    updatedAt: now,
  };
}
