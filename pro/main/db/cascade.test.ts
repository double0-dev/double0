import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentSessions, projects } from '@main/db/schema';
import { tableOf } from '@main/db/row-schemas';
import { registerTables } from '@main/db/row-schemas';
import { PRO_TABLES } from './tables';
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

const { removeTaskImageDirs } = vi.hoisted(() => ({
  removeTaskImageDirs: vi.fn(async () => undefined),
}));
vi.mock('../tasks/task-images', () => ({ removeTaskImageDirs }));

const { proDeleteCascade } = await import('./cascade');
registerTables(PRO_TABLES);

// Core's db:delete asks this before it deletes (main/db/ipc.ts): every row an
// FK cascade takes must be listed, or each window keeps a ghost row until a
// restart; every row a set-null FK changes must come back as an update.

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const P = id(1);
const S = id(2);
const K = id(3);
const B = id(4);
const C = id(5);
const T = id(6);
const G = id(7);
const L = id(8);
const I = id(9);
const J = id(10);
const JB = id(11);
const JC = id(12);
const JP = id(13);
const RULE = id(14);

let client: PGlite;
let db: ReturnType<typeof drizzle>;

beforeEach(async () => {
  removeTaskImageDirs.mockClear();
  client = new PGlite();
  db = drizzle({ client });
  // The real migration history, so the FKs are the ones users have.
  await migrate(db, { migrationsFolder: resolve('src/main/db/migrations') });
  await db.insert(projects).values({ id: P, name: 'production-pipeline', path: '/tmp/acme' });
  await db.insert(agentSessions).values({ id: S, label: 'Fix flaky tests', projectId: P });
  await db
    .insert(projectCommands)
    .values({ id: K, projectId: P, name: 'dev', command: 'pnpm dev' });
  await db.insert(projectBrowser).values({ id: P, agentBrowser: false });
  await db.insert(projectAgentTools).values({ id: P, commands: false });
  await db
    .insert(projectAutomations)
    .values({ id: RULE, projectId: P, trigger: 'session-finished', action: 'notify' });
  await db.insert(taskBoards).values({ id: B, projectId: P });
  await db.insert(taskColumns).values({ id: C, boardId: B, name: 'In Progress' });
  await db
    .insert(tasks)
    .values({ id: T, boardId: B, columnId: C, title: 'Wire up the drawer', sessionId: S });
  await db.insert(taskTags).values({ id: G, projectId: P, name: 'bug' });
  await db.insert(taskTagLinks).values({ id: L, taskId: T, tagId: G });
  await db
    .insert(taskImages)
    .values({ id: I, taskId: T, fileName: 'shot.png', mimeType: 'image/png' });
  await db
    .insert(jiraConnections)
    .values({ id: J, site: 'acme.atlassian.net', email: 'emmaw@example.com' });
  await db.insert(jiraBoards).values({ id: JB, projectId: P, connectionId: J, projectKey: 'PROD' });
  await db.insert(jiraColumns).values({ id: JC, boardId: JB, name: 'My tasks' });
  await db
    .insert(jiraPlacements)
    .values({ id: JP, boardId: JB, columnId: JC, ticketKey: 'PROD-142', sessionId: S });
});

afterEach(async () => {
  await client.close();
});

/** Plan, delete the row the way core's db:delete does, then run `after`. */
async function deleteRow(table: string, rowId: string) {
  const plan = await proDeleteCascade(db as never, table, rowId);
  const target = tableOf(table) as typeof projects;
  await db.delete(target).where(eq(target.id, rowId));
  const updates = (await plan.after?.()) ?? [];
  return { deletes: plan.deletes, updates };
}

const pairs = (rows: { table: string; id?: string; row?: unknown }[]): string[] =>
  rows
    .map((r) => `${r.table}:${r.id ?? (r.row as { id: string }).id}`)
    .sort((a, b) => a.localeCompare(b));

describe('proDeleteCascade', () => {
  it('lists every Pro row a project delete takes, and removes its task images', async () => {
    const { deletes, updates } = await deleteRow('projects', P);
    expect(pairs(deletes)).toEqual(
      pairs([
        { table: 'project_commands', id: K },
        { table: 'project_browser', id: P },
        { table: 'project_agent_tools', id: P },
        { table: 'project_automations', id: RULE },
        { table: 'task_tag_links', id: L },
        { table: 'task_images', id: I },
        { table: 'tasks', id: T },
        { table: 'task_columns', id: C },
        { table: 'task_boards', id: B },
        { table: 'task_tags', id: G },
        { table: 'jira_placements', id: JP },
        { table: 'jira_columns', id: JC },
        { table: 'jira_boards', id: JB },
      ]),
    );
    expect(updates).toEqual([]);
    expect(removeTaskImageDirs).toHaveBeenCalledWith([T]);
    // The listed rows are really gone - the plan matches the database.
    expect(await db.select().from(tasks)).toEqual([]);
    expect(await db.select().from(jiraPlacements)).toEqual([]);
    expect(await db.select().from(projectBrowser)).toEqual([]);
    expect(await db.select().from(projectAgentTools)).toEqual([]);
    expect(await db.select().from(projectAutomations)).toEqual([]);
  });

  it('re-broadcasts the task and placement a session delete un-links', async () => {
    const { deletes, updates } = await deleteRow('agent_sessions', S);
    expect(deletes).toEqual([]);
    expect(pairs(updates)).toEqual(
      pairs([
        { table: 'tasks', row: { id: T } },
        { table: 'jira_placements', row: { id: JP } },
      ]),
    );
    for (const u of updates) expect((u.row as { sessionId: unknown }).sessionId).toBeNull();
    expect(removeTaskImageDirs).not.toHaveBeenCalled();
  });

  it('keeps a task whose column goes, with its column cleared', async () => {
    const { deletes, updates } = await deleteRow('task_columns', C);
    expect(deletes).toEqual([]);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ table: 'tasks', row: { id: T, columnId: null } });
  });

  it('takes the links of a deleted tag from the tag side', async () => {
    const { deletes } = await deleteRow('task_tags', G);
    expect(deletes).toEqual([{ table: 'task_tag_links', id: L }]);
  });

  it("takes a connection's boards, their columns and placements", async () => {
    const { deletes } = await deleteRow('jira_connections', J);
    expect(pairs(deletes)).toEqual(
      pairs([
        { table: 'jira_placements', id: JP },
        { table: 'jira_columns', id: JC },
        { table: 'jira_boards', id: JB },
      ]),
    );
  });

  it("takes a deleted task's images and links, files included", async () => {
    const { deletes } = await deleteRow('tasks', T);
    expect(pairs(deletes)).toEqual(
      pairs([
        { table: 'task_tag_links', id: L },
        { table: 'task_images', id: I },
      ]),
    );
    expect(removeTaskImageDirs).toHaveBeenCalledWith([T]);
  });
});
