import { z } from 'zod';
import type { TableDef } from '@main/db/row-schemas';
import {
  jiraBoards,
  jiraColumns,
  jiraConnections,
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
 * Pro's tables on core's generic DB bridge,
 * registered through `MainExtension.db`. The row guards follow
 * core's rule (main/db/row-schemas.ts): strict mirrors of the renderer's
 * schemas (pro/renderer/db/collections.ts), so a column added to schema.ts
 * without a key here fails tables.test.ts, not an insert.
 */

const projectCommandInsertSchema = z.strictObject({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  name: z.string().max(256),
  command: z.string(),
  openPreview: z.boolean().optional(),
  // null = the user; `agent:<sessionId>` = added through `d0`.
  // Optional so older rows and exports validate.
  addedBy: z.string().max(64).nullable().optional(),
  // The dock's drag order; optional so older rows and exports validate.
  sortOrder: z.number().optional(),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

// Keyed by the project's id (one row per project); both switches optional so
// a row written with one of them takes the column default for the other.
const projectBrowserInsertSchema = z.strictObject({
  id: z.string().uuid(),
  agentBrowser: z.boolean().optional(),
  agentBrowserEval: z.boolean().optional(),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

// The `d0` switches, keyed by the project's id; each optional so a
// row written with one switch takes the column defaults for the rest.
const projectAgentToolsInsertSchema = z.strictObject({
  id: z.string().uuid(),
  commands: z.boolean().optional(),
  workspace: z.boolean().optional(),
  tasks: z.boolean().optional(),
  sessions: z.boolean().optional(),
  devices: z.boolean().optional(),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

// The user's automations: written in Settings only. The
// trigger / action words and the minutes are checked again by main's engine
// (automations/rules-model.ts) before a rule runs - a row it cannot read
// does nothing.
const projectAutomationInsertSchema = z.strictObject({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  trigger: z.string().max(32),
  action: z.string().max(32),
  commandId: z.string().uuid().nullable().optional(),
  minutes: z.number().int().nullable().optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.number().optional(),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const taskBoardInsertSchema = z.strictObject({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  name: z.string().max(256),
  sortOrder: z.number().optional(),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const taskColumnInsertSchema = z.strictObject({
  id: z.string().uuid(),
  boardId: z.string().uuid(),
  name: z.string().min(1).max(256),
  color: z.string().max(16),
  sortOrder: z.number().optional(),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const taskTagInsertSchema = z.strictObject({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  name: z.string().min(1).max(64),
  color: z.string().max(16),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const taskInsertSchema = z.strictObject({
  id: z.string().uuid(),
  boardId: z.string().uuid(),
  columnId: z.string().uuid().nullable(),
  // Optional so pre-number settings-transfer exports still import (default 0).
  number: z.number().int().optional(),
  title: z.string().min(1).max(256),
  description: z.string(),
  // Optional so pre-path exports still import (null = the project root).
  path: z.string().nullable().optional(),
  // Optional so pre-worktree exports still import (default true).
  worktree: z.boolean().optional(),
  // Optional so pre-branch exports still import (default false).
  branch: z.boolean().optional(),
  sessionId: z.string().uuid().nullable(),
  sortOrder: z.number().optional(),
  archivedAt: z.coerce.date().nullable().optional(),
  // null = the user; `agent:<sessionId>` = added through `d0 tasks add`.
  // Optional so older rows and exports validate.
  addedBy: z.string().max(64).nullable().optional(),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const taskTagLinkInsertSchema = z.strictObject({
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  tagId: z.string().uuid(),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const taskImageInsertSchema = z.strictObject({
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  fileName: z.string().max(256),
  mimeType: z.enum(['image/png', 'image/jpeg']),
  byteSize: z.number().int().optional(),
  width: z.number().int().optional(),
  height: z.number().int().optional(),
  sortOrder: z.number().optional(),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const jiraConnectionInsertSchema = z.strictObject({
  id: z.string().uuid(),
  site: z.string().min(1).max(256),
  email: z.string().min(1).max(256),
  accountId: z.string().max(128).optional(),
  displayName: z.string().max(256).optional(),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const jiraBoardInsertSchema = z.strictObject({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  connectionId: z.string().uuid(),
  projectKey: z.string().min(1).max(64),
  name: z.string().max(256).optional(),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const jiraColumnInsertSchema = z.strictObject({
  id: z.string().uuid(),
  boardId: z.string().uuid(),
  kind: z.enum(['filter', 'local']).optional(),
  name: z.string().min(1).max(256),
  jql: z.string().optional(),
  color: z.string().max(16).optional(),
  sortOrder: z.number().optional(),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const jiraPlacementInsertSchema = z.strictObject({
  id: z.string().uuid(),
  boardId: z.string().uuid(),
  columnId: z.string().uuid().nullable(),
  ticketKey: z.string().min(1).max(64),
  sessionId: z.string().uuid().nullable(),
  sortOrder: z.number().optional(),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

const def = (table: TableDef['table'], insert: z.ZodObject): TableDef => ({
  table,
  insert,
  patch: insert.partial(),
});

export const PRO_TABLES = {
  project_commands: def(projectCommands, projectCommandInsertSchema),
  project_browser: def(projectBrowser, projectBrowserInsertSchema),
  project_agent_tools: def(projectAgentTools, projectAgentToolsInsertSchema),
  project_automations: def(projectAutomations, projectAutomationInsertSchema),
  task_boards: def(taskBoards, taskBoardInsertSchema),
  task_columns: def(taskColumns, taskColumnInsertSchema),
  task_tags: def(taskTags, taskTagInsertSchema),
  task_tag_links: def(taskTagLinks, taskTagLinkInsertSchema),
  task_images: def(taskImages, taskImageInsertSchema),
  tasks: def(tasks, taskInsertSchema),
  jira_connections: def(jiraConnections, jiraConnectionInsertSchema),
  jira_boards: def(jiraBoards, jiraBoardInsertSchema),
  jira_columns: def(jiraColumns, jiraColumnInsertSchema),
  jira_placements: def(jiraPlacements, jiraPlacementInsertSchema),
} satisfies Record<string, TableDef>;

export type ProTableName = keyof typeof PRO_TABLES;
