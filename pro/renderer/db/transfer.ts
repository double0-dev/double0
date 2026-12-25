import type { z } from 'zod';
import type {
  DataTransferApplied,
  DataTransferContext,
  DataTransferSlot,
} from '@renderer/lib/extension/types';
import { issueLines } from '@renderer/lib/settings/settings-transfer';
import { base64ToBytes, bytesToBase64 } from '@renderer/lib/base64';
import { LOCAL_OWNER } from '@renderer/lib/local-user';
import {
  projectAgentToolsSchema,
  projectAutomationSchema,
  projectBrowserSchema,
  projectCommandSchema,
  taskBoardSchema,
  taskColumnSchema,
  taskTagSchema,
  taskTagLinkSchema,
  taskSchema,
  taskImageSchema,
  jiraConnectionSchema,
  jiraBoardSchema,
  jiraColumnSchema,
  jiraPlacementSchema,
  type TaskImage,
} from './collections';
import { extOf, taskImageStore } from '../tasks/image-refs';

/**
 * Pro's sections of the export file (Settings › General › export / import,
 * core's lib/settings/settings-transfer.ts › `RendererExtension.dataTransfer`):
 * run commands, the per-project browser settings, `d0` switches and automations, the task
 * boards with their
 * image attachments, and Jira.
 *
 * Task image attachments travel inline: each `task_images` row is exported
 * with its bytes as base64 `data` (the renderer caps images at 1 MB before
 * storing them, so the file grows by ~1.4 MB per image at most).
 *
 * Jira API tokens stay behind (keychain-encrypted, keyed by connection id in
 * main). The jira_* ROWS do travel - connections (site/email only), boards,
 * columns and placements - so a new machine restores the whole board and
 * just shows each connection as "reconnect" until a token is re-entered.
 */

/** The sections, each a list of one table's rows. */
const SECTIONS = {
  projectCommands: 'project_commands',
  // Per-project browser settings, keyed by the project's id. Files written
  // before they had a table carry them on the project rows (`legacyBrowserRows`).
  projectBrowser: 'project_browser',
  // The per-project `d0` switches,
  // keyed by the project's id like the browser settings.
  projectAgentTools: 'project_agent_tools',
  // The user's automations: each names its project and, for a
  // run, a saved command by id (no foreign key - a command missing here
  // leaves the rule doing nothing until it is back).
  projectAutomations: 'project_automations',
  taskBoards: 'task_boards',
  taskColumns: 'task_columns',
  taskTags: 'task_tags',
  tasks: 'tasks',
  taskTagLinks: 'task_tag_links',
  // `task_images` rows, each with its bytes inlined as base64 `data`.
  taskImages: 'task_images',
  jiraConnections: 'jira_connections',
  jiraBoards: 'jira_boards',
  jiraColumns: 'jira_columns',
  jiraPlacements: 'jira_placements',
} as const;

type Section = keyof typeof SECTIONS;
type ProDoc = Partial<Record<Section, unknown[]>>;

/** Validate one exported per-project run-command row (ownership rewritten too). */
export function prepareProjectCommandRow(
  raw: unknown,
  index: number,
):
  | { row: z.infer<typeof projectCommandSchema>; error?: undefined }
  | { row?: undefined; error: string } {
  const parsed = projectCommandSchema.safeParse(raw);
  if (!parsed.success) {
    const name = (raw as { name?: unknown } | null)?.name;
    const label = typeof name === 'string' ? `“${name}”` : `#${index + 1}`;
    return { error: `command ${label}: ${issueLines(parsed.error).join('; ')}` };
  }
  return { row: { ...parsed.data, ownerId: LOCAL_OWNER } };
}

/**
 * The browser settings an older file carries on its project rows (before
 * they had a table of their own):
 * one row per project whose switches differ from the defaults.
 */
export function legacyBrowserRows(projects: unknown): Record<string, unknown>[] {
  if (!Array.isArray(projects)) return [];
  const rows: Record<string, unknown>[] = [];
  for (const raw of projects) {
    if (!raw || typeof raw !== 'object') continue;
    const { id, agentBrowser, agentBrowserEval } = raw as Record<string, unknown>;
    if (typeof id !== 'string') continue;
    if (agentBrowser !== false && agentBrowserEval !== true) continue;
    const now = new Date();
    rows.push({
      id,
      agentBrowser: agentBrowser !== false,
      agentBrowserEval: agentBrowserEval === true,
      ownerId: LOCAL_OWNER,
      createdAt: now,
      updatedAt: now,
    });
  }
  return rows;
}

/**
 * A `task_images` row with its bytes inlined. A row whose file can't be read
 * (an interrupted write, a hand-cleaned userData dir) goes out WITHOUT `data`
 * and is reported on import - the metadata alone would only make a broken
 * thumbnail on the other machine.
 */
async function exportTaskImage(row: unknown): Promise<unknown> {
  const parsed = taskImageSchema.safeParse(row);
  if (!parsed.success) return row;
  const image = parsed.data;
  const res = await taskImageStore()?.read({
    taskId: image.taskId,
    imageId: image.id,
    ext: extOf(image),
  });
  return res?.bytes ? { ...(row as object), data: bytesToBase64(res.bytes) } : row;
}

/** Every Pro table, images with their bytes. */
async function collect(): Promise<Record<string, unknown>> {
  const entries = await Promise.all(
    (Object.entries(SECTIONS) as [Section, string][]).map(async ([section, table]) => {
      const rows = (await window.api.db.list(table)) as unknown[];
      return [
        section,
        section === 'taskImages' ? await Promise.all(rows.map(exportTaskImage)) : rows,
      ];
    }),
  );
  return Object.fromEntries(entries);
}

/** The arrays of a parsed file under Pro's section keys (anything else is skipped). */
function sectionsOf(doc: Record<string, unknown>): ProDoc {
  const out: ProDoc = {};
  for (const section of Object.keys(SECTIONS) as Section[]) {
    const value = doc[section];
    if (Array.isArray(value)) out[section] = value;
  }
  return out;
}

/**
 * Import Pro's sections, after core's projects and sessions: upsert by id in
 * FK order, skip (and report) a row whose parent exists neither locally nor
 * in the file.
 */
async function apply(
  raw: Record<string, unknown>,
  { existingProjects, existingSessions }: DataTransferContext,
): Promise<DataTransferApplied> {
  const doc = sectionsOf(raw);
  const db = window.api.db;
  const errors: string[] = [];
  const counts = {
    commandsCreated: 0,
    commandsUpdated: 0,
    browserSettingsSaved: 0,
    agentToolsSaved: 0,
    automationsCreated: 0,
    automationsUpdated: 0,
    taskItemsCreated: 0,
    taskItemsUpdated: 0,
    taskImagesSaved: 0,
    jiraItemsCreated: 0,
    jiraItemsUpdated: 0,
  };

  // Per-project run commands: upsert by id; like sessions, a command whose
  // project exists neither locally nor in the file is skipped (FK).
  const existingCommands = new Set(
    ((await db.list('project_commands')) as { id: string }[]).map((c) => c.id),
  );
  for (const [index, raw] of (doc.projectCommands ?? []).entries()) {
    const { row, error } = prepareProjectCommandRow(raw, index);
    if (!row) {
      errors.push(error);
      continue;
    }
    if (!existingProjects.has(row.projectId)) {
      errors.push(`command “${row.name}”: its project ${row.projectId} doesn’t exist`);
      continue;
    }
    try {
      if (existingCommands.has(row.id)) {
        const { id, ...patch } = row;
        await db.update('project_commands', id, patch);
        counts.commandsUpdated++;
      } else {
        await db.insert('project_commands', row);
        existingCommands.add(row.id);
        counts.commandsCreated++;
      }
    } catch (err) {
      errors.push(
        `command “${row.name}”: ${err instanceof Error ? err.message : 'database error'}`,
      );
    }
  }

  // Browser settings: upsert by project id, the file's section first; an
  // older file's project rows fill in the projects the section does not name.
  const existingBrowser = new Set(
    ((await db.list('project_browser')) as { id: string }[]).map((r) => r.id),
  );
  const sectionRows = doc.projectBrowser ?? [];
  const named = new Set(sectionRows.map((r) => (r as { id?: unknown } | null)?.id));
  const browserRows = [
    ...sectionRows,
    ...legacyBrowserRows(raw.projects).filter((r) => !named.has(r.id)),
  ];
  for (const [index, entry] of browserRows.entries()) {
    const parsed = projectBrowserSchema.safeParse(entry);
    if (!parsed.success) {
      errors.push(`browser settings #${index + 1}: ${issueLines(parsed.error).join('; ')}`);
      continue;
    }
    const row = { ...parsed.data, ownerId: LOCAL_OWNER };
    if (!existingProjects.has(row.id)) {
      errors.push(`browser settings: their project ${row.id} doesn’t exist`);
      continue;
    }
    try {
      if (existingBrowser.has(row.id)) {
        const { id, ...patch } = row;
        await db.update('project_browser', id, patch);
      } else {
        await db.insert('project_browser', row);
        existingBrowser.add(row.id);
      }
      counts.browserSettingsSaved++;
    } catch (err) {
      errors.push(
        `browser settings of ${row.id}: ${err instanceof Error ? err.message : 'database error'}`,
      );
    }
  }

  // The `d0` switches: upsert by project id, as the browser settings.
  const existingAgentTools = new Set(
    ((await db.list('project_agent_tools')) as { id: string }[]).map((r) => r.id),
  );
  for (const [index, entry] of (doc.projectAgentTools ?? []).entries()) {
    const parsed = projectAgentToolsSchema.safeParse(entry);
    if (!parsed.success) {
      errors.push(`agent tools settings #${index + 1}: ${issueLines(parsed.error).join('; ')}`);
      continue;
    }
    const row = { ...parsed.data, ownerId: LOCAL_OWNER };
    if (!existingProjects.has(row.id)) {
      errors.push(`agent tools settings: their project ${row.id} doesn’t exist`);
      continue;
    }
    try {
      if (existingAgentTools.has(row.id)) {
        const { id, ...patch } = row;
        await db.update('project_agent_tools', id, patch);
      } else {
        await db.insert('project_agent_tools', row);
        existingAgentTools.add(row.id);
      }
      counts.agentToolsSaved++;
    } catch (err) {
      errors.push(
        `agent tools settings of ${row.id}: ${err instanceof Error ? err.message : 'database error'}`,
      );
    }
  }

  // The automations: upsert by id, each with its project.
  const existingAutomations = new Set(
    ((await db.list('project_automations')) as { id: string }[]).map((r) => r.id),
  );
  for (const [index, entry] of (doc.projectAutomations ?? []).entries()) {
    const parsed = projectAutomationSchema.safeParse(entry);
    if (!parsed.success) {
      errors.push(`automation #${index + 1}: ${issueLines(parsed.error).join('; ')}`);
      continue;
    }
    // A rule runs by itself: one that arrives in a file comes in turned off,
    // for the user to read and turn on.
    const row = { ...parsed.data, enabled: false, ownerId: LOCAL_OWNER };
    if (!existingProjects.has(row.projectId)) {
      errors.push(`automation ${row.id}: its project ${row.projectId} doesn’t exist`);
      continue;
    }
    try {
      if (existingAutomations.has(row.id)) {
        const { id, ...patch } = row;
        await db.update('project_automations', id, patch);
        counts.automationsUpdated++;
      } else {
        await db.insert('project_automations', row);
        existingAutomations.add(row.id);
        counts.automationsCreated++;
      }
    } catch (err) {
      errors.push(`automation ${row.id}: ${err instanceof Error ? err.message : 'database error'}`);
    }
  }

  // Task boards / columns / tags / tasks: upsert by id in FK order (boards and
  // tags need their project, columns and tasks their board). Rows with a missing
  // required parent are skipped; a task's optional refs (column/tag/session) are
  // nulled when the target exists neither locally nor in the file, matching the
  // DB's set-null FKs.
  const upsertTaskItem = async (
    table: 'task_boards' | 'task_columns' | 'task_tags' | 'tasks',
    row: { id: string } & Record<string, unknown>,
    existing: Set<string>,
    label: string,
  ): Promise<void> => {
    try {
      if (existing.has(row.id)) {
        const { id, ...patch } = row;
        await db.update(table, id, patch);
        counts.taskItemsUpdated++;
      } else {
        await db.insert(table, row);
        existing.add(row.id);
        counts.taskItemsCreated++;
      }
    } catch (err) {
      errors.push(`${label}: ${err instanceof Error ? err.message : 'database error'}`);
    }
  };

  const existingBoards = new Set(
    ((await db.list('task_boards')) as { id: string }[]).map((b) => b.id),
  );
  for (const [index, raw] of (doc.taskBoards ?? []).entries()) {
    const parsed = taskBoardSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(`board #${index + 1}: ${issueLines(parsed.error).join('; ')}`);
      continue;
    }
    const row = { ...parsed.data, ownerId: LOCAL_OWNER };
    if (!existingProjects.has(row.projectId)) {
      errors.push(`board “${row.name}”: its project ${row.projectId} doesn’t exist`);
      continue;
    }
    await upsertTaskItem('task_boards', row, existingBoards, `board “${row.name}”`);
  }

  const existingTags = new Set(((await db.list('task_tags')) as { id: string }[]).map((t) => t.id));
  for (const [index, raw] of (doc.taskTags ?? []).entries()) {
    const parsed = taskTagSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(`tag #${index + 1}: ${issueLines(parsed.error).join('; ')}`);
      continue;
    }
    const row = { ...parsed.data, ownerId: LOCAL_OWNER };
    if (!existingProjects.has(row.projectId)) {
      errors.push(`tag “${row.name}”: its project ${row.projectId} doesn’t exist`);
      continue;
    }
    await upsertTaskItem('task_tags', row, existingTags, `tag “${row.name}”`);
  }

  const existingColumns = new Set(
    ((await db.list('task_columns')) as { id: string }[]).map((c) => c.id),
  );
  for (const [index, raw] of (doc.taskColumns ?? []).entries()) {
    const parsed = taskColumnSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(`column #${index + 1}: ${issueLines(parsed.error).join('; ')}`);
      continue;
    }
    const row = { ...parsed.data, ownerId: LOCAL_OWNER };
    if (!existingBoards.has(row.boardId)) {
      errors.push(`column “${row.name}”: its board ${row.boardId} doesn’t exist`);
      continue;
    }
    await upsertTaskItem('task_columns', row, existingColumns, `column “${row.name}”`);
  }

  const existingTasks = new Set(((await db.list('tasks')) as { id: string }[]).map((t) => t.id));
  // Tag assignments carried by pre-multi-tag exports as `tasks[].tagId` -
  // synthesized into links after the link import (deduped by pair there).
  const legacyTagPairs: { taskId: string; tagId: string }[] = [];
  for (const [index, raw] of (doc.tasks ?? []).entries()) {
    const parsed = taskSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(`task #${index + 1}: ${issueLines(parsed.error).join('; ')}`);
      continue;
    }
    const row = { ...parsed.data, ownerId: LOCAL_OWNER };
    if (!existingBoards.has(row.boardId)) {
      errors.push(`task “${row.title}”: its board ${row.boardId} doesn’t exist`);
      continue;
    }
    if (row.columnId != null && !existingColumns.has(row.columnId)) row.columnId = null;
    if (row.sessionId != null && !existingSessions.has(row.sessionId)) row.sessionId = null;
    await upsertTaskItem('tasks', row, existingTasks, `task “${row.title}”`);
    const legacyTagId = (raw as { tagId?: unknown } | null)?.tagId;
    if (typeof legacyTagId === 'string' && existingTags.has(legacyTagId)) {
      legacyTagPairs.push({ taskId: row.id, tagId: legacyTagId });
    }
  }

  // Task↔tag links: upsert by id, dedupe by (taskId, tagId) pair, skip rows
  // whose task or tag didn't make it in.
  const existingLinks = (await db.list('task_tag_links')) as {
    id: string;
    taskId: string;
    tagId: string;
  }[];
  const existingLinkIds = new Set(existingLinks.map((l) => l.id));
  const seenPairs = new Set(existingLinks.map((l) => `${l.taskId}:${l.tagId}`));
  const importLink = async (taskId: string, tagId: string, id?: string): Promise<void> => {
    if (!existingTasks.has(taskId) || !existingTags.has(tagId)) return;
    if (seenPairs.has(`${taskId}:${tagId}`)) return;
    seenPairs.add(`${taskId}:${tagId}`);
    const now = new Date();
    try {
      await db.insert('task_tag_links', {
        id: id && !existingLinkIds.has(id) ? id : crypto.randomUUID(),
        taskId,
        tagId,
        ownerId: LOCAL_OWNER,
        createdAt: now,
        updatedAt: now,
      });
      counts.taskItemsCreated++;
    } catch (err) {
      errors.push(`tag link: ${err instanceof Error ? err.message : 'database error'}`);
    }
  };
  for (const [index, raw] of (doc.taskTagLinks ?? []).entries()) {
    const parsed = taskTagLinkSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(`tag link #${index + 1}: ${issueLines(parsed.error).join('; ')}`);
      continue;
    }
    await importLink(parsed.data.taskId, parsed.data.tagId, parsed.data.id);
  }
  for (const pair of legacyTagPairs) await importLink(pair.taskId, pair.tagId);

  // Task images: bytes first, row second - the same "no row without a file"
  // rule as the details dialog, so a failed write leaves nothing to point at.
  // Skipped (and reported) when the task didn't make it or the entry carries
  // no usable `data`.
  const existingImages = new Set(
    ((await db.list('task_images')) as { id: string }[]).map((i) => i.id),
  );
  for (const [index, raw] of (doc.taskImages ?? []).entries()) {
    const parsed = taskImageSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(`image #${index + 1}: ${issueLines(parsed.error).join('; ')}`);
      continue;
    }
    const row: TaskImage = { ...parsed.data, ownerId: LOCAL_OWNER };
    const label = `image “${row.fileName}”`;
    if (!existingTasks.has(row.taskId)) {
      errors.push(`${label}: its task ${row.taskId} doesn’t exist`);
      continue;
    }
    const data = (raw as { data?: unknown }).data;
    const bytes = typeof data === 'string' ? base64ToBytes(data) : null;
    if (!bytes?.length) {
      errors.push(`${label}: the file carries no image data`);
      continue;
    }
    const written = await taskImageStore()?.write({
      taskId: row.taskId,
      imageId: row.id,
      ext: extOf(row),
      bytes,
    });
    if (!written || written.error) {
      errors.push(`${label}: ${written?.error ?? 'could not store the image'}`);
      continue;
    }
    try {
      if (existingImages.has(row.id)) {
        const { id, ...patch } = row;
        await db.update('task_images', id, patch);
      } else {
        await db.insert('task_images', row);
        existingImages.add(row.id);
      }
      counts.taskImagesSaved++;
    } catch (err) {
      errors.push(`${label}: ${err instanceof Error ? err.message : 'database error'}`);
    }
  }

  // Jira: connections → boards → columns → placements, upsert by id in FK
  // order. Tokens never travel - an imported connection lands in the
  // "reconnect" state until a token is re-entered on this machine. A
  // placement's optional refs (column/session) are nulled when the target
  // exists neither locally nor in the file, matching the DB's set-null FKs.
  const upsertJiraItem = async (
    table: 'jira_connections' | 'jira_boards' | 'jira_columns' | 'jira_placements',
    row: { id: string } & Record<string, unknown>,
    existing: Set<string>,
    label: string,
  ): Promise<void> => {
    try {
      if (existing.has(row.id)) {
        const { id, ...patch } = row;
        await db.update(table, id, patch);
        counts.jiraItemsUpdated++;
      } else {
        await db.insert(table, row);
        existing.add(row.id);
        counts.jiraItemsCreated++;
      }
    } catch (err) {
      errors.push(`${label}: ${err instanceof Error ? err.message : 'database error'}`);
    }
  };

  const existingJiraConnections = new Set(
    ((await db.list('jira_connections')) as { id: string }[]).map((c) => c.id),
  );
  for (const [index, raw] of (doc.jiraConnections ?? []).entries()) {
    const parsed = jiraConnectionSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(`jira connection #${index + 1}: ${issueLines(parsed.error).join('; ')}`);
      continue;
    }
    const row = { ...parsed.data, ownerId: LOCAL_OWNER };
    await upsertJiraItem(
      'jira_connections',
      row,
      existingJiraConnections,
      `jira connection “${row.site}”`,
    );
  }

  const existingJiraBoards = new Set(
    ((await db.list('jira_boards')) as { id: string }[]).map((b) => b.id),
  );
  for (const [index, raw] of (doc.jiraBoards ?? []).entries()) {
    const parsed = jiraBoardSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(`jira board #${index + 1}: ${issueLines(parsed.error).join('; ')}`);
      continue;
    }
    const row = { ...parsed.data, ownerId: LOCAL_OWNER };
    if (!existingProjects.has(row.projectId)) {
      errors.push(`jira board “${row.projectKey}”: its project ${row.projectId} doesn’t exist`);
      continue;
    }
    if (!existingJiraConnections.has(row.connectionId)) {
      errors.push(
        `jira board “${row.projectKey}”: its connection ${row.connectionId} doesn’t exist`,
      );
      continue;
    }
    await upsertJiraItem('jira_boards', row, existingJiraBoards, `jira board “${row.projectKey}”`);
  }

  const existingJiraColumns = new Set(
    ((await db.list('jira_columns')) as { id: string }[]).map((c) => c.id),
  );
  for (const [index, raw] of (doc.jiraColumns ?? []).entries()) {
    const parsed = jiraColumnSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(`jira column #${index + 1}: ${issueLines(parsed.error).join('; ')}`);
      continue;
    }
    const row = { ...parsed.data, ownerId: LOCAL_OWNER };
    if (!existingJiraBoards.has(row.boardId)) {
      errors.push(`jira column “${row.name}”: its board ${row.boardId} doesn’t exist`);
      continue;
    }
    await upsertJiraItem('jira_columns', row, existingJiraColumns, `jira column “${row.name}”`);
  }

  const existingJiraPlacements = new Set(
    ((await db.list('jira_placements')) as { id: string }[]).map((p) => p.id),
  );
  for (const [index, raw] of (doc.jiraPlacements ?? []).entries()) {
    const parsed = jiraPlacementSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(`jira placement #${index + 1}: ${issueLines(parsed.error).join('; ')}`);
      continue;
    }
    const row = { ...parsed.data, ownerId: LOCAL_OWNER };
    if (!existingJiraBoards.has(row.boardId)) {
      errors.push(`jira placement ${row.ticketKey}: its board ${row.boardId} doesn’t exist`);
      continue;
    }
    if (row.columnId != null && !existingJiraColumns.has(row.columnId)) row.columnId = null;
    if (row.sessionId != null && !existingSessions.has(row.sessionId)) row.sessionId = null;
    await upsertJiraItem(
      'jira_placements',
      row,
      existingJiraPlacements,
      `jira placement ${row.ticketKey}`,
    );
  }

  return {
    counts,
    summary: [
      `Run commands: ${counts.commandsCreated} added, ${counts.commandsUpdated} updated.`,
      ...(counts.browserSettingsSaved
        ? [`Browser settings restored: ${counts.browserSettingsSaved} projects.`]
        : []),
      ...(counts.agentToolsSaved
        ? [`Agent tools settings restored: ${counts.agentToolsSaved} projects.`]
        : []),
      ...(counts.automationsCreated || counts.automationsUpdated
        ? [
            `Automations: ${counts.automationsCreated} added, ${counts.automationsUpdated} updated - all turned off; turn on the ones you want in Settings › Automations.`,
          ]
        : []),
      `Tasks: ${counts.taskItemsCreated} added, ${counts.taskItemsUpdated} updated.`,
      `Task images restored: ${counts.taskImagesSaved}.`,
      `Jira: ${counts.jiraItemsCreated} added, ${counts.jiraItemsUpdated} updated.`,
    ],
    errors,
  };
}

export const proDataTransfer: DataTransferSlot = {
  sections: Object.keys(SECTIONS),
  describes: 'run commands, task boards with their images, Jira boards',
  collect,
  apply,
};
