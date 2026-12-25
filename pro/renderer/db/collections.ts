import { createCollection } from '@tanstack/react-db';
import { z } from 'zod';
import { ipcSync } from '@renderer/lib/local-collection';
import { persist } from '@renderer/lib/collections';

// Pro's collections: the
// saved commands, the per-project browser settings, the Tasks board and Jira, backed by core's DB bridge like
// core's own (lib/collections.ts). Main serves their tables through the
// registry Pro fills (pro/main/db/tables.ts).

// --- Project commands (per-project saved run-commands; see lib/saved-commands) ---

export const projectCommandSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  name: z.string().max(256),
  command: z.string(),
  /** Open a browser tab on the address it prints (older rows: off). */
  openPreview: z.boolean().default(false),
  /**
   * Who added it: null = the user, `agent:<sessionId>` = an agent through
   * `d0 commands add`. Older rows and
   * exports have none.
   */
  addedBy: z.string().max(64).nullable().default(null),
  /** The dock's drag order, ascending (older rows: 0, then createdAt). */
  sortOrder: z.number().default(0),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type ProjectCommand = z.infer<typeof projectCommandSchema>;

export const projectCommandsCollection = createCollection({
  id: 'project_commands',
  schema: projectCommandSchema,
  getKey: (command) => command.id,
  sync: ipcSync<ProjectCommand>('project_commands'),
  onInsert: ({ transaction }) =>
    persist('project_commands insert', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.insert('project_commands', m.modified);
      }
    }),
  onUpdate: ({ transaction }) =>
    persist('project_commands update', async () => {
      // Send only the changed fields - a full row would clobber concurrent
      // edits to other fields arriving from another window.
      for (const m of transaction.mutations) {
        await window.api.db.update('project_commands', m.original.id, m.changes);
      }
    }),
  onDelete: ({ transaction }) =>
    persist('project_commands delete', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.remove('project_commands', m.original.id);
      }
    }),
});

// --- Per-project browser settings (Settings › Browser; see browser/project-browser) ---

/** Keyed by the project's id; no row = the defaults. */
export const projectBrowserSchema = z.object({
  id: z.string().uuid(),
  agentBrowser: z.boolean().default(true),
  agentBrowserEval: z.boolean().default(false),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type ProjectBrowser = z.infer<typeof projectBrowserSchema>;

export const projectBrowserCollection = createCollection({
  id: 'project_browser',
  schema: projectBrowserSchema,
  getKey: (row) => row.id,
  sync: ipcSync<ProjectBrowser>('project_browser'),
  onInsert: ({ transaction }) =>
    persist('project_browser insert', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.insert('project_browser', m.modified);
      }
    }),
  onUpdate: ({ transaction }) =>
    persist('project_browser update', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.update('project_browser', m.original.id, m.changes);
      }
    }),
});

// --- Per-project `d0` switches (Settings › Agent tools; see d0/agent-tools) ---

/** Keyed by the project's id; no row = the defaults. */
export const projectAgentToolsSchema = z.object({
  id: z.string().uuid(),
  commands: z.boolean().default(true),
  workspace: z.boolean().default(true),
  tasks: z.boolean().default(true),
  sessions: z.boolean().default(false),
  devices: z.boolean().default(true),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type ProjectAgentTools = z.infer<typeof projectAgentToolsSchema>;

export const projectAgentToolsCollection = createCollection({
  id: 'project_agent_tools',
  schema: projectAgentToolsSchema,
  getKey: (row) => row.id,
  sync: ipcSync<ProjectAgentTools>('project_agent_tools'),
  onInsert: ({ transaction }) =>
    persist('project_agent_tools insert', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.insert('project_agent_tools', m.modified);
      }
    }),
  onUpdate: ({ transaction }) =>
    persist('project_agent_tools update', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.update('project_agent_tools', m.original.id, m.changes);
      }
    }),
});

// --- The user's automations (Settings › Automations) ---

/**
 * One rule: "when this happens in a session, do that". The words are
 * pro/main/automations/rules-model.ts's; main reads them again before a rule
 * runs. Written here only - no `d0` verb reaches the table.
 */
export const projectAutomationSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  trigger: z.string().max(32),
  action: z.string().max(32),
  commandId: z.string().uuid().nullable().default(null),
  minutes: z.number().int().nullable().default(null),
  enabled: z.boolean().default(true),
  sortOrder: z.number().default(0),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type ProjectAutomation = z.infer<typeof projectAutomationSchema>;

export const projectAutomationsCollection = createCollection({
  id: 'project_automations',
  schema: projectAutomationSchema,
  getKey: (row) => row.id,
  sync: ipcSync<ProjectAutomation>('project_automations'),
  onInsert: ({ transaction }) =>
    persist('project_automations insert', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.insert('project_automations', m.modified);
      }
    }),
  onUpdate: ({ transaction }) =>
    persist('project_automations update', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.update('project_automations', m.original.id, m.changes);
      }
    }),
  onDelete: ({ transaction }) =>
    persist('project_automations delete', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.remove('project_automations', m.original.id);
      }
    }),
});

// --- Tasks (per-project kanban boards; see lib/tasks-context + tasks-provider) ---

export const taskBoardSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  name: z.string().max(256),
  sortOrder: z.number().default(0),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type TaskBoard = z.infer<typeof taskBoardSchema>;

export const taskColumnSchema = z.object({
  id: z.string().uuid(),
  boardId: z.string().uuid(),
  name: z.string().min(1).max(256),
  color: z.string().max(16),
  sortOrder: z.number().default(0),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type TaskColumn = z.infer<typeof taskColumnSchema>;

export const taskTagSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  name: z.string().min(1).max(64),
  color: z.string().max(16),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type TaskTag = z.infer<typeof taskTagSchema>;

export const taskSchema = z.object({
  id: z.string().uuid(),
  boardId: z.string().uuid(),
  // null ⇒ archived (archivedAt set) - the Archived rail is a state, not a column.
  columnId: z.string().uuid().nullable(),
  // Per-board ticket number (#41); 0 = legacy row without one (hidden in UI).
  number: z.number().int().default(0),
  title: z.string().min(1).max(256),
  description: z.string(),
  // Absolute folder this card's session runs in; null = the project root.
  // Defaulted so rows predating the column validate.
  path: z.string().nullable().default(null),
  // Whether "Create session" cuts an isolated worktree + branch for this card,
  // or runs the agent straight in the working folder. Defaulted so rows
  // predating the column keep the old (always-worktree) behaviour.
  worktree: z.boolean().default(true),
  // Without a worktree: switch the working folder to a new branch named after
  // the card before the session starts. Defaulted so older rows validate.
  branch: z.boolean().default(false),
  // Agent session launched from this card ("Create session"); cleared by the DB
  // set-null backstop when the session is deleted.
  sessionId: z.string().uuid().nullable(),
  sortOrder: z.number().default(0),
  archivedAt: z.coerce.date().nullable(),
  /**
   * Who added it: null = the user, `agent:<sessionId>` = an agent through
   * `d0 tasks add`. Older rows
   * and exports have none.
   */
  addedBy: z.string().max(64).nullable().default(null),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type Task = z.infer<typeof taskSchema>;

// Task ↔ tag assignments (a task can carry several tags); unique per pair.
export const taskTagLinkSchema = z.object({
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  tagId: z.string().uuid(),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type TaskTagLink = z.infer<typeof taskTagLinkSchema>;

// An image attached to a task. Metadata only - the bytes live on disk under the
// app's userData dir and are read on demand (see lib/task-images.ts), so the
// board's live queries stay small.
export const taskImageSchema = z.object({
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  fileName: z.string().max(256),
  mimeType: z.enum(['image/png', 'image/jpeg']),
  byteSize: z.number().int().default(0),
  width: z.number().int().default(0),
  height: z.number().int().default(0),
  sortOrder: z.number().default(0),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type TaskImage = z.infer<typeof taskImageSchema>;

export const taskBoardsCollection = createCollection({
  id: 'task_boards',
  schema: taskBoardSchema,
  getKey: (board) => board.id,
  sync: ipcSync<TaskBoard>('task_boards'),
  onInsert: ({ transaction }) =>
    persist('task_boards insert', async () => {
      for (const m of transaction.mutations) await window.api.db.insert('task_boards', m.modified);
    }),
  onUpdate: ({ transaction }) =>
    persist('task_boards update', async () => {
      // Send only the changed fields - a full row would clobber concurrent
      // edits to other fields arriving from another window.
      for (const m of transaction.mutations) {
        await window.api.db.update('task_boards', m.original.id, m.changes);
      }
    }),
  onDelete: ({ transaction }) =>
    persist('task_boards delete', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.remove('task_boards', m.original.id);
      }
    }),
});

export const taskColumnsCollection = createCollection({
  id: 'task_columns',
  schema: taskColumnSchema,
  getKey: (column) => column.id,
  sync: ipcSync<TaskColumn>('task_columns'),
  onInsert: ({ transaction }) =>
    persist('task_columns insert', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.insert('task_columns', m.modified);
      }
    }),
  onUpdate: ({ transaction }) =>
    persist('task_columns update', async () => {
      // Send only the changed fields - a full row would clobber concurrent
      // edits to other fields arriving from another window.
      for (const m of transaction.mutations) {
        await window.api.db.update('task_columns', m.original.id, m.changes);
      }
    }),
  onDelete: ({ transaction }) =>
    persist('task_columns delete', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.remove('task_columns', m.original.id);
      }
    }),
});

export const taskTagsCollection = createCollection({
  id: 'task_tags',
  schema: taskTagSchema,
  getKey: (tag) => tag.id,
  sync: ipcSync<TaskTag>('task_tags'),
  onInsert: ({ transaction }) =>
    persist('task_tags insert', async () => {
      for (const m of transaction.mutations) await window.api.db.insert('task_tags', m.modified);
    }),
  onUpdate: ({ transaction }) =>
    persist('task_tags update', async () => {
      // Send only the changed fields - a full row would clobber concurrent
      // edits to other fields arriving from another window.
      for (const m of transaction.mutations) {
        await window.api.db.update('task_tags', m.original.id, m.changes);
      }
    }),
  onDelete: ({ transaction }) =>
    persist('task_tags delete', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.remove('task_tags', m.original.id);
      }
    }),
});

export const taskTagLinksCollection = createCollection({
  id: 'task_tag_links',
  schema: taskTagLinkSchema,
  getKey: (link) => link.id,
  sync: ipcSync<TaskTagLink>('task_tag_links'),
  onInsert: ({ transaction }) =>
    persist('task_tag_links insert', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.insert('task_tag_links', m.modified);
      }
    }),
  onUpdate: ({ transaction }) =>
    persist('task_tag_links update', async () => {
      // Send only the changed fields - a full row would clobber concurrent
      // edits to other fields arriving from another window.
      for (const m of transaction.mutations) {
        await window.api.db.update('task_tag_links', m.original.id, m.changes);
      }
    }),
  onDelete: ({ transaction }) =>
    persist('task_tag_links delete', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.remove('task_tag_links', m.original.id);
      }
    }),
});

export const taskImagesCollection = createCollection({
  id: 'task_images',
  schema: taskImageSchema,
  getKey: (image) => image.id,
  sync: ipcSync<TaskImage>('task_images'),
  onInsert: ({ transaction }) =>
    persist('task_images insert', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.insert('task_images', m.modified);
      }
    }),
  onUpdate: ({ transaction }) =>
    persist('task_images update', async () => {
      // Send only the changed fields - a full row would clobber concurrent
      // edits to other fields arriving from another window.
      for (const m of transaction.mutations) {
        await window.api.db.update('task_images', m.original.id, m.changes);
      }
    }),
  onDelete: ({ transaction }) =>
    persist('task_images delete', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.remove('task_images', m.original.id);
      }
    }),
});

export const tasksCollection = createCollection({
  id: 'tasks',
  schema: taskSchema,
  getKey: (task) => task.id,
  sync: ipcSync<Task>('tasks'),
  onInsert: ({ transaction }) =>
    persist('tasks insert', async () => {
      for (const m of transaction.mutations) await window.api.db.insert('tasks', m.modified);
    }),
  onUpdate: ({ transaction }) =>
    persist('tasks update', async () => {
      // Send only the changed fields - a full row would clobber concurrent
      // edits to other fields arriving from another window.
      for (const m of transaction.mutations) {
        await window.api.db.update('tasks', m.original.id, m.changes);
      }
    }),
  onDelete: ({ transaction }) =>
    persist('tasks delete', async () => {
      for (const m of transaction.mutations) await window.api.db.remove('tasks', m.original.id);
    }),
});

// --- Jira (connections / per-project boards / columns / ticket placements) ----
// Tickets themselves are never rows - they're fetched live from Jira
// (window.api.jira) and joined by key. These tables carry the local state:
// which sites are connected (tokens live main-side, keyed by connection id),
// which board a project shows, the board's columns, and per-ticket bucket +
// session links.

export const jiraConnectionSchema = z.object({
  id: z.string().uuid(),
  site: z.string().max(256),
  email: z.string().max(256),
  accountId: z.string().max(128).default(''),
  displayName: z.string().max(256).default(''),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type JiraConnection = z.infer<typeof jiraConnectionSchema>;

export const jiraConnectionsCollection = createCollection({
  id: 'jira_connections',
  schema: jiraConnectionSchema,
  getKey: (connection) => connection.id,
  sync: ipcSync<JiraConnection>('jira_connections'),
  onInsert: ({ transaction }) =>
    persist('jira_connections insert', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.insert('jira_connections', m.modified);
      }
    }),
  onUpdate: ({ transaction }) =>
    persist('jira_connections update', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.update('jira_connections', m.original.id, m.changes);
      }
    }),
  onDelete: ({ transaction }) =>
    persist('jira_connections delete', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.remove('jira_connections', m.original.id);
      }
    }),
});

export const jiraBoardSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  connectionId: z.string().uuid(),
  projectKey: z.string().max(64),
  name: z.string().max(256).default(''),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type JiraBoard = z.infer<typeof jiraBoardSchema>;

export const jiraBoardsCollection = createCollection({
  id: 'jira_boards',
  schema: jiraBoardSchema,
  getKey: (board) => board.id,
  sync: ipcSync<JiraBoard>('jira_boards'),
  onInsert: ({ transaction }) =>
    persist('jira_boards insert', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.insert('jira_boards', m.modified);
      }
    }),
  onUpdate: ({ transaction }) =>
    persist('jira_boards update', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.update('jira_boards', m.original.id, m.changes);
      }
    }),
  onDelete: ({ transaction }) =>
    persist('jira_boards delete', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.remove('jira_boards', m.original.id);
      }
    }),
});

export const jiraColumnSchema = z.object({
  id: z.string().uuid(),
  boardId: z.string().uuid(),
  kind: z.enum(['filter', 'local']).default('filter'),
  name: z.string().max(256),
  jql: z.string().default(''),
  color: z.string().max(16).default('#a1a1aa'),
  sortOrder: z.number().default(0),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type JiraColumn = z.infer<typeof jiraColumnSchema>;

export const jiraColumnsCollection = createCollection({
  id: 'jira_columns',
  schema: jiraColumnSchema,
  getKey: (column) => column.id,
  sync: ipcSync<JiraColumn>('jira_columns'),
  onInsert: ({ transaction }) =>
    persist('jira_columns insert', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.insert('jira_columns', m.modified);
      }
    }),
  onUpdate: ({ transaction }) =>
    persist('jira_columns update', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.update('jira_columns', m.original.id, m.changes);
      }
    }),
  onDelete: ({ transaction }) =>
    persist('jira_columns delete', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.remove('jira_columns', m.original.id);
      }
    }),
});

export const jiraPlacementSchema = z.object({
  id: z.string().uuid(),
  boardId: z.string().uuid(),
  // Set = claimed by that local bucket; null = only carrying the session link.
  columnId: z.string().uuid().nullable(),
  ticketKey: z.string().max(64),
  sessionId: z.string().uuid().nullable(),
  sortOrder: z.number().default(0),
  ownerId: z.string().uuid(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});

export type JiraPlacement = z.infer<typeof jiraPlacementSchema>;

export const jiraPlacementsCollection = createCollection({
  id: 'jira_placements',
  schema: jiraPlacementSchema,
  getKey: (placement) => placement.id,
  sync: ipcSync<JiraPlacement>('jira_placements'),
  onInsert: ({ transaction }) =>
    persist('jira_placements insert', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.insert('jira_placements', m.modified);
      }
    }),
  onUpdate: ({ transaction }) =>
    persist('jira_placements update', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.update('jira_placements', m.original.id, m.changes);
      }
    }),
  onDelete: ({ transaction }) =>
    persist('jira_placements delete', async () => {
      for (const m of transaction.mutations) {
        await window.api.db.remove('jira_placements', m.original.id);
      }
    }),
});
