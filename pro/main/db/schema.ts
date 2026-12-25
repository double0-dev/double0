import {
  boolean,
  doublePrecision,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { LOCAL_OWNER } from '@main/db/constants';
import { agentSessions, projects } from '@main/db/schema';

// Pro's tables: the saved
// commands, the per-project browser settings, the Tasks board and Jira. They share core's one migration history
// (drizzle.config.ts reads both schema files; the export drops their
// statements from the public copy) and reach IPC through core's table registry
// (main/db/row-schemas.ts › registerTables, pro/main/db/tables.ts).

// Saved run-commands for a project's Commands dock - a name and a command, both
// optional (an empty command opens a plain terminal). Scoped to a project so each
// project has its own list; the FK cascade deletes a project's commands when the
// project is removed. Ordered by createdAt (insertion order) in the UI.
export const projectCommands = pgTable(
  'project_commands',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('projectId')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 256 }).notNull().default(''),
    command: text('command').notNull().default(''),
    // Open a browser tab on the address the command prints when it starts.
    //
    openPreview: boolean('openPreview').notNull().default(false),
    // Who added the row:
    // null = the user, else `agent:<sessionId>` - an agent's `d0 commands add`.
    // No foreign key: a session that is gone reads as "an agent". Keeping the
    // row (or editing it in the app) sets it null; `d0 commands run` runs only
    // rows the user owns.
    addedBy: varchar('addedBy', { length: 64 }),
    // The dock's manual order (drag a row), ascending; ties - every row
    // older than the column reads 0 - fall back to createdAt.
    sortOrder: doublePrecision('sortOrder').notNull().default(0),
    ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
    createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
  },
  // A project delete looks up its commands by projectId (cascade broadcast in
  // db/ipc.ts), and the FK cascade itself scans the same column.
  (table) => [index('project_commands_projectId_idx').on(table.projectId)],
);

// Per-project browser settings (Settings › Browser): whether agents in the
// project's sessions may drive its browser tabs with `d0 browser`, and whether
// they may run their own JavaScript in a page. Keyed by the project's own id,
// one row per project; no row = the defaults (agents yes, eval no). Once
// columns of `projects`; the FK cascade
// deletes the row with its project.
export const projectBrowser = pgTable('project_browser', {
  id: uuid('id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  agentBrowser: boolean('agentBrowser').notNull().default(true),
  agentBrowserEval: boolean('agentBrowserEval').notNull().default(false),
  ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
});

// Per-project switches for the agents' `d0` command:
// which namespaces the
// project's agents may use - `d0 commands` (saved run commands), the
// workspace verbs, the Tasks board and starting other sessions
// (off). Keyed by the project's own id like `project_browser`, one row per
// project; no row = the defaults. Read in main per request; never writable
// through `d0`. The FK cascade deletes the row with its project.
export const projectAgentTools = pgTable('project_agent_tools', {
  id: uuid('id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  commands: boolean('commands').notNull().default(true),
  workspace: boolean('workspace').notNull().default(true),
  tasks: boolean('tasks').notNull().default(true),
  sessions: boolean('sessions').notNull().default(false),
  // `d0 device`: on by default.
  devices: boolean('devices').notNull().default(true),
  ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
});

// Sessions an agent started with `d0 session new`:
// keyed by the child session's
// id, with the session that asked. Main's alone - read for "no nesting" (a
// child may not start or prompt sessions itself), the live-children cap and
// the hourly cap; not on the DB bridge, so no window can write or remove the
// mark. Written BEFORE the launch, under the id main chose, so the child is
// a child from its first instant (its agent starts at once) - hence no
// foreign key on `id`: a row whose session never came or is gone matches
// nothing (every read joins the session). The parent's going only clears
// `parentSessionId`, so a child whose parent was deleted stays a child.
// `projectId` + `createdAt` are the hourly cap's count, which a deleted child
// must not lower (rows past the hour of sessions that are gone are swept).
export const sessionSpawns = pgTable('session_spawns', {
  id: uuid('id').primaryKey(),
  parentSessionId: uuid('parentSessionId').references(() => agentSessions.id, {
    onDelete: 'set null',
  }),
  projectId: uuid('projectId').references(() => projects.id, { onDelete: 'cascade' }),
  ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
});

// The user's automations: per
// project, "when this happens in a session, do that" - a fixed set of
// triggers (`session-finished`, `session-waiting` after `minutes`,
// `pipeline-failed`) and actions (`run-command` of a saved command the user
// owns, `notify`, `send-ci-log`). Written in Settings only - no `d0` verb
// reaches it - and read by main's engine (pro/main/automations/). `commandId`
// names a `project_commands` row with no foreign key: a command removed and
// restored through Undo keeps its rules, and a rule whose command is gone
// does nothing (Settings says so). The FK cascade takes a project's rules.
export const projectAutomations = pgTable(
  'project_automations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('projectId')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    trigger: varchar('trigger', { length: 32 }).notNull(),
    action: varchar('action', { length: 32 }).notNull(),
    commandId: uuid('commandId'),
    minutes: integer('minutes'),
    enabled: boolean('enabled').notNull().default(true),
    sortOrder: doublePrecision('sortOrder').notNull().default(0),
    ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
    createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('project_automations_projectId_idx').on(t.projectId)],
);

// Task boards - one per project in the v1 UI (lazily seeded as "Board" on first
// open of the Tasks tool window), but modeled as a table so a project can grow
// multiple boards later without a migration. Ordered by sortOrder (fractional,
// same drag-midpoint scheme as projects/sessions).
export const taskBoards = pgTable(
  'task_boards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('projectId')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 256 }).notNull().default('Board'),
    sortOrder: doublePrecision('sortOrder').notNull().default(0),
    ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
    createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
  },
  // A project delete looks up its boards by projectId (cascade broadcast in
  // db/ipc.ts), and the FK cascade itself scans the same column.
  (table) => [index('task_boards_projectId_idx').on(table.projectId)],
);

// Board columns (Backlog / In Progress / Review / Done by default). `color`
// drives the header dot. Deleting a column archives its tasks first in the
// renderer (explicit updates), so the set-null FK on tasks.columnId is only a
// backstop.
export const taskColumns = pgTable(
  'task_columns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('boardId')
      .notNull()
      .references(() => taskBoards.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 256 }).notNull(),
    color: varchar('color', { length: 16 }).notNull().default('#a1a1aa'),
    sortOrder: doublePrecision('sortOrder').notNull().default(0),
    ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
    createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('task_columns_boardId_idx').on(table.boardId)],
);

// Project-scoped tag palette for tasks (one tag per task via tasks.tagId).
export const taskTags = pgTable(
  'task_tags',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('projectId')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 64 }).notNull(),
    color: varchar('color', { length: 16 }).notNull().default('#a78bfa'),
    ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
    createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('task_tags_projectId_idx').on(table.projectId)],
);

// Task cards. `columnId` is null for archived tasks (archivedAt set) - the
// Archived rail is a state, not a column. `sessionId` links the card to the
// agent session launched from it ("Create session"); set-null keeps the card
// when the session is deleted. sortOrder orders cards within a column
// (fractional drag-midpoint scheme). Tags attach via task_tag_links (a task
// can carry any number of tags).
export const tasks = pgTable(
  'tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('boardId')
      .notNull()
      .references(() => taskBoards.id, { onDelete: 'cascade' }),
    columnId: uuid('columnId').references(() => taskColumns.id, { onDelete: 'set null' }),
    // Per-board ticket number (#41) - assigned max+1 on create, never reused
    // while the highest-numbered task exists; 0 = legacy row (hidden in UI).
    number: integer('number').notNull().default(0),
    title: varchar('title', { length: 256 }).notNull(),
    description: text('description').notNull().default(''),
    // Absolute folder the task's session runs in, or null for the project root.
    // A project can hold several independent repos (a folder-of-repos checkout);
    // this is what lets a card target one of them, so the session's worktree is
    // cut from THAT repo and its Changes view shows THAT repo (see
    // renderer lib/launch-session.ts).
    path: text('path'),
    // Whether "Create session" cuts an isolated worktree + branch for this card,
    // or runs the agent straight in the working folder above (design
    // `Label/Tasks · Worktree option`). Forced off at launch when the working
    // folder isn't inside a git repo at all. The column default stays true for
    // rows predating it; a new task stores false (the dialog's default).
    worktree: boolean('worktree').notNull().default(true),
    // Without a worktree: whether "Create session" first switches the working
    // folder to a new branch named after the card (`git switch -c`). Never on
    // together with `worktree` - a worktree always brings its own branch.
    branch: boolean('branch').notNull().default(false),
    sessionId: uuid('sessionId').references(() => agentSessions.id, { onDelete: 'set null' }),
    sortOrder: doublePrecision('sortOrder').notNull().default(0),
    archivedAt: timestamp('archivedAt', { withTimezone: true }),
    // Who added the card: null =
    // the user, else `agent:<sessionId>` - an agent's `d0 tasks add`. No
    // foreign key: a session that is gone reads as "an agent". An edit in the
    // app sets it null.
    addedBy: varchar('addedBy', { length: 64 }),
    ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
    createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('tasks_boardId_idx').on(table.boardId),
    index('tasks_columnId_idx').on(table.columnId),
  ],
);

// Task ↔ tag assignments (many-to-many; a task can carry several tags). Rows
// have their own uuid PK so the generic db IPC (keyed by `id`) applies; the
// (taskId, tagId) pair is unique. Deleting a task OR a tag cascade-deletes its
// links - db/ipc.ts replays those as broadcasts.
export const taskTagLinks = pgTable(
  'task_tag_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('taskId')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    tagId: uuid('tagId')
      .notNull()
      .references(() => taskTags.id, { onDelete: 'cascade' }),
    ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
    createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('task_tag_links_taskId_idx').on(table.taskId),
    index('task_tag_links_tagId_idx').on(table.tagId),
    uniqueIndex('task_tag_links_taskId_tagId_uniq').on(table.taskId, table.tagId),
  ],
);

// Images attached to a task card (PNG/JPG only, shrunk to ≤1 MB in the renderer
// before they get here - see lib/image-compress.ts). Only the METADATA lives in
// the DB; the bytes sit on disk under
// `<userData>/task-images/<taskId>/<id>.<ext>` (main/task-images.ts), so the
// board's live queries never carry blobs. `fileName` is the name the user
// dropped/picked, kept for the tooltip and for naming the copy that lands in a
// session's worktree. Deleting the task cascade-deletes these rows; the renderer
// deletes the files alongside it.
export const taskImages = pgTable(
  'task_images',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    taskId: uuid('taskId')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    fileName: varchar('fileName', { length: 256 }).notNull(),
    // 'image/png' | 'image/jpeg' - the stored file's type after compression,
    // which is not necessarily the type the user picked (a heavy PNG without
    // transparency is re-encoded as JPEG to fit the budget).
    mimeType: varchar('mimeType', { length: 32 }).notNull(),
    byteSize: integer('byteSize').notNull().default(0),
    width: integer('width').notNull().default(0),
    height: integer('height').notNull().default(0),
    sortOrder: doublePrecision('sortOrder').notNull().default(0),
    ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
    createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('task_images_taskId_idx').on(table.taskId)],
);

// Jira Cloud connections - one row per site (site + email). The API token
// never touches the DB: it lives encrypted on disk keyed by this row's id
// (main/jira.ts), so settings export and the synced tables stay secret-free.
export const jiraConnections = pgTable('jira_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  // Bare host, e.g. "acme.atlassian.net" - normalized in the renderer.
  site: varchar('site', { length: 256 }).notNull(),
  email: varchar('email', { length: 256 }).notNull(),
  // From /myself at connect time; display-only.
  accountId: varchar('accountId', { length: 128 }).notNull().default(''),
  displayName: varchar('displayName', { length: 256 }).notNull().default(''),
  ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
  createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
});

// A project's Jira board: which connection and which Jira project the Tasks
// tool window shows for it. One per project in the v1 UI (the Settings
// PROJECTS picker enforces it); modeled as a table so several boards per
// project stay possible without a migration.
export const jiraBoards = pgTable(
  'jira_boards',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('projectId')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    connectionId: uuid('connectionId')
      .notNull()
      .references(() => jiraConnections.id, { onDelete: 'cascade' }),
    // The Jira project key ("PROD") - the scope every column query runs in.
    projectKey: varchar('projectKey', { length: 64 }).notNull(),
    name: varchar('name', { length: 256 }).notNull().default(''),
    ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
    createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
  },
  // Deletes of a project OR a connection look up boards by these columns for
  // the cascade broadcast in db/ipc.ts; the FK cascades scan them too.
  (table) => [
    index('jira_boards_projectId_idx').on(table.projectId),
    index('jira_boards_connectionId_idx').on(table.connectionId),
  ],
);

// Jira board columns. kind 'filter' = a JQL query rendered read-only (jql
// set; tickets can't be dropped in); kind 'local' = a user bucket tickets
// are dragged into (color drives the header dot and the duplicate-tint on
// feed cards). sortOrder = the fractional drag-midpoint scheme.
export const jiraColumns = pgTable(
  'jira_columns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('boardId')
      .notNull()
      .references(() => jiraBoards.id, { onDelete: 'cascade' }),
    kind: varchar('kind', { length: 16 }).notNull().default('filter'),
    name: varchar('name', { length: 256 }).notNull(),
    jql: text('jql').notNull().default(''),
    color: varchar('color', { length: 16 }).notNull().default('#a1a1aa'),
    sortOrder: doublePrecision('sortOrder').notNull().default(0),
    ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
    createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('jira_columns_boardId_idx').on(table.boardId)],
);

// Per-ticket local state on a board - the ticket itself is never a row, the
// key is the join. `columnId` set = the ticket is claimed by that LOCAL
// bucket (it keeps showing in matching filter columns, tinted the bucket's
// color - the duplicate+tint model); null = not
// bucketed (the row then only carries the session link). Unique per
// (board, ticket) so a ticket lives in at most one bucket. set-null FKs keep
// the row when a column or session goes: deleting a local column un-buckets
// its tickets without losing their session links.
export const jiraPlacements = pgTable(
  'jira_placements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    boardId: uuid('boardId')
      .notNull()
      .references(() => jiraBoards.id, { onDelete: 'cascade' }),
    columnId: uuid('columnId').references(() => jiraColumns.id, { onDelete: 'set null' }),
    ticketKey: varchar('ticketKey', { length: 64 }).notNull(),
    sessionId: uuid('sessionId').references(() => agentSessions.id, { onDelete: 'set null' }),
    sortOrder: doublePrecision('sortOrder').notNull().default(0),
    ownerId: uuid('ownerId').notNull().default(LOCAL_OWNER),
    createdAt: timestamp('createdAt', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updatedAt', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('jira_placements_boardId_idx').on(table.boardId),
    index('jira_placements_columnId_idx').on(table.columnId),
    uniqueIndex('jira_placements_boardId_ticketKey_uniq').on(table.boardId, table.ticketKey),
  ],
);
