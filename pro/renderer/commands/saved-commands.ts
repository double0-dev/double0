import { useMemo } from 'react';
import { eq, useLiveQuery } from '@tanstack/react-db';
import { projectCommandsCollection, type ProjectCommand } from '../db/collections';
import { LOCAL_OWNER } from '@renderer/lib/local-user';
import { commandReorderWrites, nextCommandSortOrder, sortCommands } from './command-order';

/**
 * Saved run-commands for the Commands dock - now scoped to a project. Each project
 * owns its own list (a name and a command, both optional; an empty command opens a
 * plain terminal without running anything). Persisted in the embedded database
 * (`project_commands` table, backed by `projectCommandsCollection`), so switching
 * projects shows that project's commands and deleting a project cascades its
 * commands away with it.
 */
export type { ProjectCommand } from '../db/collections';

/** Live list of a project's commands, in the user's drag order (oldest first
 * among ties). Returns an empty list for a session with no project. */
export function useProjectCommands(projectId: string | null | undefined): ProjectCommand[] {
  const { data } = useLiveQuery((q) =>
    q
      .from({ command: projectCommandsCollection })
      .where(({ command }) => eq(command.ownerId, LOCAL_OWNER)),
  );
  return useMemo(() => {
    if (!projectId) return [];
    return sortCommands(data.filter((c) => c.projectId === projectId));
  }, [data, projectId]);
}

/** Append a new command to a project (name/command both optional) and return it. */
export function addProjectCommand(
  projectId: string,
  input: { name?: string; command?: string; openPreview?: boolean },
): ProjectCommand {
  const now = new Date();
  const command: ProjectCommand = {
    id: crypto.randomUUID(),
    projectId,
    name: input.name?.trim() ?? '',
    command: input.command ?? '',
    openPreview: input.openPreview ?? false,
    addedBy: null,
    // Last in the dock.
    sortOrder: nextCommandSortOrder(
      projectCommandsCollection.toArray.filter((c) => c.projectId === projectId),
    ),
    ownerId: LOCAL_OWNER,
    createdAt: now,
    updatedAt: now,
  };
  projectCommandsCollection.insert(command);
  return command;
}

/**
 * Persist a drag in the dock: drop `id` at `targetIndex` of `sorted` (the
 * list as shown). The writes broadcast, so every window's dock follows.
 */
export function reorderProjectCommand(
  sorted: readonly ProjectCommand[],
  id: string,
  targetIndex: number,
): void {
  for (const w of commandReorderWrites(sorted, id, targetIndex))
    projectCommandsCollection.update(w.id, (draft) => {
      draft.sortOrder = w.sortOrder;
    });
}

export function updateProjectCommand(
  id: string,
  patch: { name?: string; command?: string; openPreview?: boolean },
): void {
  projectCommandsCollection.update(id, (draft) => {
    // An edit in the app is the user's: an agent-added row becomes theirs.
    //
    if (draft.addedBy != null) draft.addedBy = null;
    if (patch.name !== undefined) draft.name = patch.name.trim();
    if (patch.command !== undefined) draft.command = patch.command;
    if (patch.openPreview !== undefined) draft.openPreview = patch.openPreview;
  });
}

export function removeProjectCommand(id: string): void {
  projectCommandsCollection.delete(id);
}

/** A display label for a command: its name, else the command, else "Blank terminal". */
export function savedCommandLabel(cmd: Pick<ProjectCommand, 'name' | 'command'>): string {
  return cmd.name || cmd.command || 'Blank terminal';
}
