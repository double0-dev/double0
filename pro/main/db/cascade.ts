import { eq, inArray } from 'drizzle-orm';
import type { DeleteCascade, DeleteCascadePlan } from '@main/db/delete-cascade';
import { removeTaskImageDirs } from '../tasks/task-images';
import {
  jiraBoards,
  jiraColumns,
  jiraPlacements,
  projectAgentTools,
  projectAutomations,
  projectBrowser,
  projectCommands,
  taskBoards,
  taskColumns,
  taskImages,
  taskTagLinks,
  taskTags,
  tasks,
} from './schema';

/**
 * The delete cascades into Pro's tables (core's db:delete asks this before it
 * deletes - main/db/ipc.ts › DeleteCascade). FK cascades happen inside the DB,
 * but each window's collections only hear what is broadcast, so every row a
 * cascade takes is listed here and replayed as an explicit delete.
 *
 * Multi-level: a project delete takes its commands, browser settings, `d0` switches,
 * automations, tags,
 * boards and Jira boards, and through boards their columns, tasks and placements; a board
 * delete takes its columns and tasks; tag-task links go from both sides.
 * Set-null FKs (a task's column / session, a placement's column / session)
 * keep the row, which is re-broadcast as an update once the delete is done.
 */
export const proDeleteCascade: DeleteCascade = async (db, table, id) => {
  const isProject = table === 'projects';
  const ids = async (rows: Promise<{ id: string }[]>): Promise<string[]> =>
    (await rows).map((r) => r.id);

  const cascadedCommandIds = isProject
    ? await ids(
        db
          .select({ id: projectCommands.id })
          .from(projectCommands)
          .where(eq(projectCommands.projectId, id)),
      )
    : [];
  // A project's browser settings row carries the project's own id.
  const cascadedBrowserIds = isProject
    ? await ids(
        db.select({ id: projectBrowser.id }).from(projectBrowser).where(eq(projectBrowser.id, id)),
      )
    : [];
  // So does its `d0` switches row.
  const cascadedAgentToolsIds = isProject
    ? await ids(
        db
          .select({ id: projectAgentTools.id })
          .from(projectAgentTools)
          .where(eq(projectAgentTools.id, id)),
      )
    : [];
  // And its automations.
  const cascadedAutomationIds = isProject
    ? await ids(
        db
          .select({ id: projectAutomations.id })
          .from(projectAutomations)
          .where(eq(projectAutomations.projectId, id)),
      )
    : [];
  const cascadedBoardIds = isProject
    ? await ids(
        db.select({ id: taskBoards.id }).from(taskBoards).where(eq(taskBoards.projectId, id)),
      )
    : [];
  const cascadedTagIds = isProject
    ? await ids(db.select({ id: taskTags.id }).from(taskTags).where(eq(taskTags.projectId, id)))
    : [];
  // Boards whose columns/tasks are about to go - the deleted board itself, or
  // every board of a deleted project.
  const doomedBoardIds = table === 'task_boards' ? [id] : cascadedBoardIds;
  const cascadedColumnIds = doomedBoardIds.length
    ? await ids(
        db
          .select({ id: taskColumns.id })
          .from(taskColumns)
          .where(inArray(taskColumns.boardId, doomedBoardIds)),
      )
    : [];
  const cascadedTaskIds = doomedBoardIds.length
    ? await ids(
        db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.boardId, doomedBoardIds)),
      )
    : [];
  // Tag-task links cascade from BOTH sides: a deleted task (direct, or via a
  // board/project) and a deleted tag (direct, or via its project) both take
  // their link rows.
  const doomedTaskIds = table === 'tasks' ? [id] : cascadedTaskIds;
  const doomedTagIds = table === 'task_tags' ? [id] : cascadedTagIds;
  // Attached images go with their task. The rows cascade in the DB; the files
  // on disk have no cascade, so they're removed after the delete - this is the
  // one chokepoint every task delete passes through, whether it came from the
  // card, the board, or a whole project going away.
  const cascadedImageIds = doomedTaskIds.length
    ? await ids(
        db
          .select({ id: taskImages.id })
          .from(taskImages)
          .where(inArray(taskImages.taskId, doomedTaskIds)),
      )
    : [];
  const cascadedLinkIds = new Set<string>();
  if (doomedTaskIds.length) {
    const rows = await db
      .select({ id: taskTagLinks.id })
      .from(taskTagLinks)
      .where(inArray(taskTagLinks.taskId, doomedTaskIds));
    for (const r of rows) cascadedLinkIds.add(r.id);
  }
  if (doomedTagIds.length) {
    const rows = await db
      .select({ id: taskTagLinks.id })
      .from(taskTagLinks)
      .where(inArray(taskTagLinks.tagId, doomedTagIds));
    for (const r of rows) cascadedLinkIds.add(r.id);
  }
  // Jira: a project delete takes its boards, a connection delete takes the
  // boards wired to it; through boards go their columns and placements.
  const cascadedJiraBoardIds = isProject
    ? await ids(
        db.select({ id: jiraBoards.id }).from(jiraBoards).where(eq(jiraBoards.projectId, id)),
      )
    : table === 'jira_connections'
      ? await ids(
          db.select({ id: jiraBoards.id }).from(jiraBoards).where(eq(jiraBoards.connectionId, id)),
        )
      : [];
  const doomedJiraBoardIds = table === 'jira_boards' ? [id] : cascadedJiraBoardIds;
  const cascadedJiraColumnIds = doomedJiraBoardIds.length
    ? await ids(
        db
          .select({ id: jiraColumns.id })
          .from(jiraColumns)
          .where(inArray(jiraColumns.boardId, doomedJiraBoardIds)),
      )
    : [];
  const cascadedJiraPlacementIds = doomedJiraBoardIds.length
    ? await ids(
        db
          .select({ id: jiraPlacements.id })
          .from(jiraPlacements)
          .where(inArray(jiraPlacements.boardId, doomedJiraBoardIds)),
      )
    : [];
  // Set-null backstops on placements (columnId / sessionId): deleting a local
  // column un-buckets its tickets, deleting a session unlinks it - either way
  // the placement row survives and is re-broadcast as an update.
  const nulledPlacementIds =
    table === 'jira_columns'
      ? await ids(
          db
            .select({ id: jiraPlacements.id })
            .from(jiraPlacements)
            .where(eq(jiraPlacements.columnId, id)),
        )
      : table === 'agent_sessions'
        ? await ids(
            db
              .select({ id: jiraPlacements.id })
              .from(jiraPlacements)
              .where(eq(jiraPlacements.sessionId, id)),
          )
        : [];
  // Set-null backstops on tasks (columnId / sessionId): the renderer normally
  // clears these itself before deleting the parent, but if it didn't,
  // re-broadcast the nulled task rows as updates after the delete.
  const nulledTaskIds =
    table === 'task_columns'
      ? await ids(db.select({ id: tasks.id }).from(tasks).where(eq(tasks.columnId, id)))
      : table === 'agent_sessions'
        ? await ids(db.select({ id: tasks.id }).from(tasks).where(eq(tasks.sessionId, id)))
        : [];

  const deletes: DeleteCascadePlan['deletes'] = [
    ...cascadedCommandIds.map((rowId) => ({ table: 'project_commands', id: rowId })),
    ...cascadedBrowserIds.map((rowId) => ({ table: 'project_browser', id: rowId })),
    ...cascadedAgentToolsIds.map((rowId) => ({ table: 'project_agent_tools', id: rowId })),
    ...cascadedAutomationIds.map((rowId) => ({ table: 'project_automations', id: rowId })),
    ...[...cascadedLinkIds].map((rowId) => ({ table: 'task_tag_links', id: rowId })),
    ...cascadedImageIds.map((rowId) => ({ table: 'task_images', id: rowId })),
    ...cascadedTaskIds.map((rowId) => ({ table: 'tasks', id: rowId })),
    ...cascadedColumnIds.map((rowId) => ({ table: 'task_columns', id: rowId })),
    ...cascadedBoardIds.map((rowId) => ({ table: 'task_boards', id: rowId })),
    ...cascadedTagIds.map((rowId) => ({ table: 'task_tags', id: rowId })),
    ...cascadedJiraPlacementIds.map((rowId) => ({ table: 'jira_placements', id: rowId })),
    ...cascadedJiraColumnIds.map((rowId) => ({ table: 'jira_columns', id: rowId })),
    ...cascadedJiraBoardIds.map((rowId) => ({ table: 'jira_boards', id: rowId })),
  ];

  return {
    deletes,
    after: async () => {
      if (doomedTaskIds.length) void removeTaskImageDirs(doomedTaskIds);
      const updates: { table: string; row: unknown }[] = [];
      if (nulledTaskIds.length) {
        for (const row of await db.select().from(tasks).where(inArray(tasks.id, nulledTaskIds))) {
          updates.push({ table: 'tasks', row });
        }
      }
      if (nulledPlacementIds.length) {
        const rows = await db
          .select()
          .from(jiraPlacements)
          .where(inArray(jiraPlacements.id, nulledPlacementIds));
        for (const row of rows) updates.push({ table: 'jira_placements', row });
      }
      return updates;
    },
  };
};
