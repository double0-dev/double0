import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildExportDocument,
  importDocument,
  parseExportDocument,
  type ImportResult,
} from '@renderer/lib/settings/settings-transfer';
import {
  OTHER_OWNER,
  PROJECT_ID,
  SESSION_ID,
  envelope,
  exportedProject,
  exportedSession,
  fakeDb,
  installFakeApi,
} from '@renderer/lib/settings/transfer-fixtures';
import {
  installRendererExtension,
  resetRendererExtensionForTest,
} from '@renderer/lib/extension/registry';
import { LOCAL_OWNER } from '@renderer/lib/local-user';
import { bytesToBase64 } from '@renderer/lib/base64';
import { prepareProjectCommandRow, proDataTransfer } from './transfer';

// Pro's sections of Settings › export / import (transfer.ts), driven through
// core's importDocument / buildExportDocument with the slot installed - the
// path the app takes.

const PRO_TABLE_NAMES = [
  'project_commands',
  'project_browser',
  'project_agent_tools',
  'project_automations',
  'task_boards',
  'task_columns',
  'task_tags',
  'tasks',
  'task_tag_links',
  'task_images',
  'jira_connections',
  'jira_boards',
  'jira_columns',
  'jira_placements',
];

/** Core's fake bridges plus the task-image file store, every Pro table empty. */
function proFakeDb(seed: Record<string, Record<string, unknown>[]> = {}) {
  /** Stored image bytes, keyed like the files on disk: `<taskId>/<imageId>.<ext>`. */
  const images = new Map<string, Uint8Array>();
  const taskImages = {
    read: vi.fn(async (p: { taskId: string; imageId: string; ext: string }) => {
      const bytes = images.get(`${p.taskId}/${p.imageId}.${p.ext}`);
      return bytes ? { bytes, mimeType: 'image/png' } : { error: 'ENOENT' };
    }),
    write: vi.fn(async (p: { taskId: string; imageId: string; ext: string; bytes: Uint8Array }) => {
      images.set(`${p.taskId}/${p.imageId}.${p.ext}`, p.bytes);
      return { ok: true as const };
    }),
  };
  const empty = Object.fromEntries(PRO_TABLE_NAMES.map((table) => [table, []]));
  const fake = fakeDb({ ...empty, ...seed }, { taskImages });
  return { ...fake, api: { ...fake.api, taskImages }, images };
}

const counts = (result: ImportResult): Record<string, number> => result.extension.counts;

let db: ReturnType<typeof proFakeDb>;

beforeEach(() => {
  db = proFakeDb();
  installFakeApi(db);
  installRendererExtension({ railTools: [], dataTransfer: proDataTransfer });
});

afterEach(() => {
  resetRendererExtensionForTest();
});

const SECTIONS = [
  'projectCommands',
  'projectBrowser',
  'projectAgentTools',
  'projectAutomations',
  'taskBoards',
  'taskColumns',
  'taskTags',
  'tasks',
  'taskTagLinks',
  'taskImages',
  'jiraConnections',
  'jiraBoards',
  'jiraColumns',
  'jiraPlacements',
];

describe('buildExportDocument - Pro sections', () => {
  it('carries every Pro section, and the file still parses', async () => {
    const content = await buildExportDocument();
    expect(parseExportDocument(content).errors).toBeUndefined();
    const doc = JSON.parse(content);
    for (const key of SECTIONS) expect(doc, key).toHaveProperty(key);
    expect(proDataTransfer.sections).toEqual(SECTIONS);
  });

  it('reads every Pro table on the DB bridge', async () => {
    // pro/main/db/tables.ts › PRO_TABLES; a table added there without a
    // section in transfer.ts fails this list.
    await buildExportDocument();
    const listed = db.api.db.list.mock.calls.map(([table]) => table).sort();
    expect(listed).toEqual(['projects', 'agent_sessions', ...PRO_TABLE_NAMES].sort());
  });
});

describe('run commands', () => {
  const command = {
    id: '44444444-4444-4444-8444-444444444444',
    projectId: PROJECT_ID,
    name: 'dev server',
    command: 'pnpm dev',
    ownerId: OTHER_OWNER,
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
  };

  it('validates a row and rewrites its ownership', () => {
    const result = prepareProjectCommandRow(command, 0);
    expect(result.error).toBeUndefined();
    expect(result.row?.ownerId).toBe(LOCAL_OWNER);
    expect(result.row?.createdAt).toBeInstanceOf(Date);

    const bad = prepareProjectCommandRow({ ...command, projectId: 'not-a-uuid' }, 0);
    expect(bad.error).toContain('“dev server”');
    expect(bad.error).toContain('projectId');
  });

  it('skips a command whose project is missing', async () => {
    const result = await importDocument(envelope({ projectCommands: [command] }));
    expect(counts(result).commandsCreated).toBe(0);
    expect(result.errors.join()).toContain('dev server');
  });

  it('imports a command with its project and reports it in the summary', async () => {
    const result = await importDocument(
      envelope({ projects: [exportedProject()], projectCommands: [command] }),
    );
    expect(counts(result).commandsCreated).toBe(1);
    expect(result.extension.summary).toContain('Run commands: 1 added, 0 updated.');
    expect(result.skippedSections).toEqual([]);
  });
});

// --- browser settings (their own table) --------------------

describe('browser settings', () => {
  const STAMP = '2026-06-01T00:00:00.000Z';
  const row = (over: Record<string, unknown> = {}) => ({
    id: PROJECT_ID,
    agentBrowser: false,
    agentBrowserEval: false,
    ownerId: OTHER_OWNER,
    createdAt: STAMP,
    updatedAt: STAMP,
    ...over,
  });

  it('imports a row of the section with its project, ownership rewritten', async () => {
    const result = await importDocument(
      envelope({ projects: [exportedProject()], projectBrowser: [row()] }),
    );
    expect(counts(result).browserSettingsSaved).toBe(1);
    expect(db.tables.project_browser).toEqual([
      expect.objectContaining({ id: PROJECT_ID, agentBrowser: false, ownerId: LOCAL_OWNER }),
    ]);
    expect(result.extension.summary).toContain('Browser settings restored: 1 projects.');
  });

  // A file written before the move carries the switches on its project rows:
  // a user who had switched agents off must not get them back on by importing.
  it("restores an older file's switches from its project rows", async () => {
    const result = await importDocument(
      envelope({
        projects: [exportedProject({ agentBrowser: false, agentBrowserEval: true })],
      }),
    );
    expect(result.errors).toEqual([]);
    expect(db.tables.projects[0]).not.toHaveProperty('agentBrowser');
    expect(db.tables.project_browser).toEqual([
      expect.objectContaining({ id: PROJECT_ID, agentBrowser: false, agentBrowserEval: true }),
    ]);
  });

  it('writes no row for an older project at the defaults, and lets the section win', async () => {
    const plain = await importDocument(
      envelope({ projects: [exportedProject({ agentBrowser: true, agentBrowserEval: false })] }),
    );
    expect(counts(plain).browserSettingsSaved).toBe(0);
    expect(db.tables.project_browser).toEqual([]);
    expect(plain.extension.summary.join()).not.toContain('Browser settings');

    await importDocument(
      envelope({
        projects: [exportedProject({ agentBrowser: false })],
        projectBrowser: [row({ agentBrowser: true, agentBrowserEval: true })],
      }),
    );
    expect(db.tables.project_browser).toEqual([
      expect.objectContaining({ agentBrowser: true, agentBrowserEval: true }),
    ]);
  });

  it('skips a row whose project is missing', async () => {
    const result = await importDocument(envelope({ projectBrowser: [row()] }));
    expect(counts(result).browserSettingsSaved).toBe(0);
    expect(result.errors.join()).toContain(PROJECT_ID);
  });
});

// --- the `d0` switches ------------------

describe('agent tools settings', () => {
  const STAMP = '2026-06-01T00:00:00.000Z';
  const row = (over: Record<string, unknown> = {}) => ({
    id: PROJECT_ID,
    commands: false,
    ownerId: OTHER_OWNER,
    createdAt: STAMP,
    updatedAt: STAMP,
    ...over,
  });

  it('imports a row with its project, the missing switches at their defaults', async () => {
    const result = await importDocument(
      envelope({ projects: [exportedProject()], projectAgentTools: [row()] }),
    );
    expect(counts(result).agentToolsSaved).toBe(1);
    expect(db.tables.project_agent_tools).toEqual([
      expect.objectContaining({
        id: PROJECT_ID,
        commands: false,
        workspace: true,
        tasks: true,
        sessions: false,
        ownerId: LOCAL_OWNER,
      }),
    ]);
    expect(result.extension.summary).toContain('Agent tools settings restored: 1 projects.');
  });

  it("imports the project's automations as written, and skips one whose project is missing", async () => {
    const rule = {
      id: '55555555-5555-4555-8555-555555555555',
      projectId: PROJECT_ID,
      trigger: 'session-waiting',
      action: 'notify',
      minutes: 15,
      enabled: true,
      ownerId: OTHER_OWNER,
      createdAt: STAMP,
      updatedAt: STAMP,
    };
    const result = await importDocument(
      envelope({
        projects: [exportedProject()],
        projectAutomations: [
          rule,
          { ...rule, id: '66666666-6666-4666-8666-666666666666', projectId: OTHER_OWNER },
        ],
      }),
    );
    expect(counts(result).automationsCreated).toBe(1);
    expect(db.tables.project_automations).toEqual([
      expect.objectContaining({
        id: rule.id,
        trigger: 'session-waiting',
        minutes: 15,
        commandId: null,
        // A rule runs by itself: an imported one waits for the user to turn it on.
        enabled: false,
        ownerId: LOCAL_OWNER,
      }),
    ]);
    expect(result.extension.summary.join(' ')).toMatch(/all turned off/);
    expect(result.errors.join()).toContain('66666666');
  });

  it('skips a row whose project is missing', async () => {
    const result = await importDocument(envelope({ projectAgentTools: [row()] }));
    expect(counts(result).agentToolsSaved).toBe(0);
    expect(result.errors.join()).toContain(PROJECT_ID);
  });

  it("imports an older command row (no addedBy) as the user's", async () => {
    const result = await importDocument(
      envelope({
        projects: [exportedProject()],
        projectCommands: [
          {
            id: '44444444-4444-4444-8444-444444444444',
            projectId: PROJECT_ID,
            name: 'dev server',
            command: 'pnpm dev',
            ownerId: OTHER_OWNER,
            createdAt: STAMP,
            updatedAt: STAMP,
          },
        ],
      }),
    );
    expect(result.errors).toEqual([]);
    expect(db.tables.project_commands).toEqual([expect.objectContaining({ addedBy: null })]);
  });
});

// --- importing the task board tables ------------------------------------------

const BOARD_ID = '55555555-5555-4555-8555-555555555555';
const COLUMN_ID = '66666666-6666-4666-8666-666666666666';
const TAG_ID = '77777777-7777-4777-8777-777777777777';
const TASK_ID = '88888888-8888-4888-8888-888888888888';
const STAMPS = { createdAt: '2026-06-01T00:00:00.000Z', updatedAt: '2026-06-01T00:00:00.000Z' };

const exportedBoard = (over: Record<string, unknown> = {}) => ({
  id: BOARD_ID,
  projectId: PROJECT_ID,
  name: 'Board',
  sortOrder: 0,
  ownerId: OTHER_OWNER,
  ...STAMPS,
  ...over,
});

const exportedColumn = (over: Record<string, unknown> = {}) => ({
  id: COLUMN_ID,
  boardId: BOARD_ID,
  name: 'In Progress',
  color: '#a1a1aa',
  sortOrder: 0,
  ownerId: OTHER_OWNER,
  ...STAMPS,
  ...over,
});

const exportedTag = (over: Record<string, unknown> = {}) => ({
  id: TAG_ID,
  projectId: PROJECT_ID,
  name: 'bug',
  color: '#a78bfa',
  ownerId: OTHER_OWNER,
  ...STAMPS,
  ...over,
});

const exportedTask = (over: Record<string, unknown> = {}) => ({
  id: TASK_ID,
  boardId: BOARD_ID,
  columnId: COLUMN_ID,
  number: 1,
  title: 'Wire up the numstat drawer',
  description: '',
  sessionId: null,
  sortOrder: 0,
  archivedAt: null,
  ownerId: OTHER_OWNER,
  ...STAMPS,
  ...over,
});

/** The whole board hierarchy, in one file. */
const fullBoard = (over: Record<string, unknown> = {}) => ({
  projects: [exportedProject()],
  taskBoards: [exportedBoard()],
  taskColumns: [exportedColumn()],
  taskTags: [exportedTag()],
  tasks: [exportedTask()],
  ...over,
});

describe('importDocument - task tables', () => {
  it('imports the whole hierarchy in FK order', async () => {
    const result = await importDocument(envelope(fullBoard()));
    expect(result.errors).toEqual([]);
    // board + column + tag + task
    expect(counts(result).taskItemsCreated).toBe(4);
    expect(db.tables.task_boards).toHaveLength(1);
    expect(db.tables.task_columns).toHaveLength(1);
    expect(db.tables.task_tags).toHaveLength(1);
    expect(db.tables.tasks).toHaveLength(1);
  });

  it("imports an older task (no addedBy) as the user's, and keeps an agent's mark", async () => {
    const agent = 'agent:99999999-9999-4999-8999-999999999999';
    const second = '88888888-8888-4888-8888-888888888889';
    const result = await importDocument(
      envelope(
        fullBoard({
          tasks: [exportedTask(), exportedTask({ id: second, number: 2, addedBy: agent })],
        }),
      ),
    );
    expect(result.errors).toEqual([]);
    expect(db.tables.tasks.map((t) => t.addedBy)).toEqual([null, agent]);
  });

  it('rewrites ownership on every task row', async () => {
    await importDocument(envelope(fullBoard()));
    for (const table of ['task_boards', 'task_columns', 'task_tags', 'tasks']) {
      expect(db.tables[table][0].ownerId, table).toBe(LOCAL_OWNER);
    }
  });

  it('skips a board whose project is missing', async () => {
    const result = await importDocument(envelope({ taskBoards: [exportedBoard()] }));
    expect(counts(result).taskItemsCreated).toBe(0);
    expect(result.errors.join()).toContain('its project');
  });

  it('skips a column whose board is missing', async () => {
    const result = await importDocument(
      envelope({ projects: [exportedProject()], taskColumns: [exportedColumn()] }),
    );
    expect(result.errors.join()).toContain('In Progress');
    expect(result.errors.join()).toContain('board');
  });

  it('skips a task whose board is missing', async () => {
    const result = await importDocument(
      envelope({ projects: [exportedProject()], tasks: [exportedTask()] }),
    );
    expect(result.errors.join()).toContain('Wire up the numstat drawer');
  });

  it('updates task rows that already exist', async () => {
    db.tables.projects.push({ id: PROJECT_ID });
    db.tables.task_boards.push({ id: BOARD_ID, name: 'old' });
    const result = await importDocument(envelope({ taskBoards: [exportedBoard()] }));
    expect(counts(result)).toMatchObject({ taskItemsCreated: 0, taskItemsUpdated: 1 });
  });
});

describe('importDocument - a task’s optional references', () => {
  it('nulls a columnId whose column did not come along', async () => {
    // Mirrors the DB's set-null FK: the card lands in the board's backlog
    // rather than being dropped.
    const result = await importDocument(
      envelope(fullBoard({ taskColumns: [], tasks: [exportedTask()] })),
    );
    expect(result.errors).toEqual([]);
    expect(db.tables.tasks[0].columnId).toBeNull();
  });

  it('nulls a sessionId whose session did not come along', async () => {
    await importDocument(envelope(fullBoard({ tasks: [exportedTask({ sessionId: SESSION_ID })] })));
    expect(db.tables.tasks[0].sessionId).toBeNull();
  });

  it('keeps a sessionId whose session is in the same file', async () => {
    await importDocument(
      envelope(
        fullBoard({
          sessions: [exportedSession()],
          tasks: [exportedTask({ sessionId: SESSION_ID })],
        }),
      ),
    );
    expect(db.tables.tasks[0].sessionId).toBe(SESSION_ID);
  });

  it('keeps a columnId whose column is in the same file', async () => {
    await importDocument(envelope(fullBoard()));
    expect(db.tables.tasks[0].columnId).toBe(COLUMN_ID);
  });
});

describe('importDocument - task ↔ tag links', () => {
  const link = (over: Record<string, unknown> = {}) => ({
    id: '99999999-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    taskId: TASK_ID,
    tagId: TAG_ID,
    ownerId: OTHER_OWNER,
    ...STAMPS,
    ...over,
  });

  it('imports a link whose task and tag both landed', async () => {
    const result = await importDocument(envelope(fullBoard({ taskTagLinks: [link()] })));
    expect(result.errors).toEqual([]);
    expect(db.tables.task_tag_links).toHaveLength(1);
    expect(db.tables.task_tag_links[0]).toMatchObject({ taskId: TASK_ID, tagId: TAG_ID });
  });

  it('silently drops a link whose task never made it', async () => {
    await importDocument(envelope(fullBoard({ tasks: [], taskTagLinks: [link()] })));
    expect(db.tables.task_tag_links).toHaveLength(0);
  });

  it('silently drops a link whose tag never made it', async () => {
    await importDocument(envelope(fullBoard({ taskTags: [], taskTagLinks: [link()] })));
    expect(db.tables.task_tag_links).toHaveLength(0);
  });

  it('dedupes repeated (task, tag) pairs in the file', async () => {
    await importDocument(
      envelope(
        fullBoard({
          taskTagLinks: [link(), link({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' })],
        }),
      ),
    );
    expect(db.tables.task_tag_links).toHaveLength(1);
  });

  it('does not re-add a pair that already exists locally', async () => {
    db.tables.task_tag_links.push({ id: 'existing', taskId: TASK_ID, tagId: TAG_ID });
    await importDocument(envelope(fullBoard({ taskTagLinks: [link()] })));
    expect(db.tables.task_tag_links).toHaveLength(1);
  });

  it('mints a fresh id when the exported one is already taken', async () => {
    db.tables.task_tag_links.push({ id: link().id, taskId: 'other', tagId: 'other' });
    await importDocument(envelope(fullBoard({ taskTagLinks: [link()] })));
    const added = db.tables.task_tag_links.find((l) => l.taskId === TASK_ID);
    expect(added?.id).not.toBe(link().id);
  });

  it('migrates a pre-multi-tag export’s tasks[].tagId into a link', async () => {
    // Older exports carried one tag per task on the task row itself.
    await importDocument(envelope(fullBoard({ tasks: [{ ...exportedTask(), tagId: TAG_ID }] })));
    expect(db.tables.task_tag_links).toHaveLength(1);
    expect(db.tables.task_tag_links[0]).toMatchObject({ taskId: TASK_ID, tagId: TAG_ID });
  });

  it('ignores a legacy tagId pointing at a tag that is not there', async () => {
    await importDocument(
      envelope(fullBoard({ taskTags: [], tasks: [{ ...exportedTask(), tagId: TAG_ID }] })),
    );
    expect(db.tables.task_tag_links).toHaveLength(0);
  });
});

// --- task image attachments ------------------------------------------------------

const IMAGE_ID = 'cccccccc-1111-4111-8111-111111111111';
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 250, 251, 252]);

const exportedImage = (over: Record<string, unknown> = {}) => ({
  id: IMAGE_ID,
  taskId: TASK_ID,
  fileName: 'mockup.png',
  mimeType: 'image/png',
  byteSize: PNG.length,
  width: 4,
  height: 4,
  sortOrder: 0,
  ownerId: OTHER_OWNER,
  ...STAMPS,
  ...over,
});

describe('buildExportDocument - task images', () => {
  it('inlines each image’s bytes as base64 next to its row', async () => {
    db.tables.task_images.push(exportedImage());
    db.images.set(`${TASK_ID}/${IMAGE_ID}.png`, PNG);
    const doc = JSON.parse(await buildExportDocument());
    expect(doc.taskImages).toHaveLength(1);
    expect(doc.taskImages[0]).toMatchObject({ id: IMAGE_ID, data: bytesToBase64(PNG) });
    expect(db.api.taskImages.read).toHaveBeenCalledWith({
      taskId: TASK_ID,
      imageId: IMAGE_ID,
      ext: 'png',
    });
  });

  it('keeps the row but no data when the file is gone', async () => {
    // Metadata alone would only make a broken thumbnail elsewhere - import
    // reports it instead of creating that row.
    db.tables.task_images.push(exportedImage());
    const doc = JSON.parse(await buildExportDocument());
    expect(doc.taskImages[0].id).toBe(IMAGE_ID);
    expect(doc.taskImages[0]).not.toHaveProperty('data');
  });
});

describe('importDocument - task images', () => {
  const withImage = (over: Record<string, unknown> = {}) =>
    fullBoard({ taskImages: [{ ...exportedImage(), data: bytesToBase64(PNG), ...over }] });

  it('stores the bytes, then the row, rewriting ownership', async () => {
    const result = await importDocument(envelope(withImage()));
    expect(result.errors).toEqual([]);
    expect(counts(result).taskImagesSaved).toBe(1);
    expect(db.images.get(`${TASK_ID}/${IMAGE_ID}.png`)).toEqual(PNG);
    expect(db.tables.task_images).toHaveLength(1);
    expect(db.tables.task_images[0]).toMatchObject({ id: IMAGE_ID, ownerId: LOCAL_OWNER });
    expect(db.tables.task_images[0]).not.toHaveProperty('data');
    // "No row without a file": the write must land before the insert.
    const writeOrder = db.api.taskImages.write.mock.invocationCallOrder[0];
    const insertOrder = db.api.db.insert.mock.invocationCallOrder.at(-1)!;
    expect(writeOrder).toBeLessThan(insertOrder);
  });

  it('skips an image whose task did not come along', async () => {
    const result = await importDocument(envelope(withImage({ taskId: SESSION_ID })));
    expect(counts(result).taskImagesSaved).toBe(0);
    expect(db.tables.task_images).toHaveLength(0);
    expect(result.errors.join()).toContain('mockup.png');
    expect(result.errors.join()).toContain('its task');
  });

  it('skips an entry that carries no usable image data, naming the file', async () => {
    for (const data of [undefined, 'not base64!', '']) {
      db = proFakeDb();
      installFakeApi(db);
      const result = await importDocument(envelope(withImage({ data })));
      expect(counts(result).taskImagesSaved, String(data)).toBe(0);
      expect(db.tables.task_images, String(data)).toHaveLength(0);
      expect(result.errors.join(), String(data)).toContain('mockup.png');
      expect(result.errors.join(), String(data)).toContain('no image data');
    }
  });

  it('leaves no row behind when the bytes cannot be stored', async () => {
    db.api.taskImages.write.mockResolvedValueOnce({ error: 'disk is full' } as never);
    const result = await importDocument(envelope(withImage()));
    expect(counts(result).taskImagesSaved).toBe(0);
    expect(db.tables.task_images).toHaveLength(0);
    expect(result.errors.join()).toContain('disk is full');
  });

  it('updates an image row that already exists, matched by id', async () => {
    db.tables.projects.push({ id: PROJECT_ID });
    db.tables.task_boards.push({ id: BOARD_ID });
    db.tables.tasks.push({ id: TASK_ID });
    db.tables.task_images.push({ id: IMAGE_ID, fileName: 'old.png' });
    const result = await importDocument(
      envelope({ taskImages: [{ ...exportedImage(), data: bytesToBase64(PNG) }] }),
    );
    expect(counts(result).taskImagesSaved).toBe(1);
    expect(db.tables.task_images).toHaveLength(1);
    expect(db.tables.task_images[0].fileName).toBe('mockup.png');
    expect(db.images.get(`${TASK_ID}/${IMAGE_ID}.png`)).toEqual(PNG);
  });

  it('round-trips an attachment onto an empty machine', async () => {
    const source = proFakeDb({
      projects: [{ ...exportedProject(), ownerId: LOCAL_OWNER }],
      task_boards: [{ ...exportedBoard(), ownerId: LOCAL_OWNER }],
      tasks: [{ ...exportedTask(), columnId: null, ownerId: LOCAL_OWNER }],
      task_images: [{ ...exportedImage(), ownerId: LOCAL_OWNER }],
    });
    source.images.set(`${TASK_ID}/${IMAGE_ID}.png`, PNG);
    installFakeApi(source);
    const file = await buildExportDocument();

    const target = proFakeDb();
    installFakeApi(target);
    const result = await importDocument(file);
    expect(result.errors).toEqual([]);
    expect(counts(result).taskImagesSaved).toBe(1);
    expect(target.images.get(`${TASK_ID}/${IMAGE_ID}.png`)).toEqual(PNG);
    expect(target.tables.task_images[0]).toMatchObject({ id: IMAGE_ID, fileName: 'mockup.png' });
  });
});

// --- the Jira board tables --------------------------------------------------------

const CONNECTION_ID = 'dddddddd-1111-4111-8111-111111111111';
const JIRA_BOARD_ID = 'dddddddd-2222-4222-8222-222222222222';
const JIRA_COLUMN_ID = 'dddddddd-3333-4333-8333-333333333333';
const PLACEMENT_ID = 'dddddddd-4444-4444-8444-444444444444';

const exportedConnection = (over: Record<string, unknown> = {}) => ({
  id: CONNECTION_ID,
  site: 'acme.atlassian.net',
  email: 'emmaw@example.com',
  accountId: '',
  displayName: 'Emma Wilson',
  ownerId: OTHER_OWNER,
  ...STAMPS,
  ...over,
});

const exportedJiraBoard = (over: Record<string, unknown> = {}) => ({
  id: JIRA_BOARD_ID,
  projectId: PROJECT_ID,
  connectionId: CONNECTION_ID,
  projectKey: 'ACME',
  name: 'Acme delivery',
  ownerId: OTHER_OWNER,
  ...STAMPS,
  ...over,
});

const exportedJiraColumn = (over: Record<string, unknown> = {}) => ({
  id: JIRA_COLUMN_ID,
  boardId: JIRA_BOARD_ID,
  kind: 'local',
  name: 'Working on',
  jql: '',
  color: '#a78bfa',
  sortOrder: 0,
  ownerId: OTHER_OWNER,
  ...STAMPS,
  ...over,
});

const exportedPlacement = (over: Record<string, unknown> = {}) => ({
  id: PLACEMENT_ID,
  boardId: JIRA_BOARD_ID,
  columnId: JIRA_COLUMN_ID,
  ticketKey: 'ACME-42',
  sessionId: null,
  sortOrder: 0,
  ownerId: OTHER_OWNER,
  ...STAMPS,
  ...over,
});

/** A custom board with one local column and a ticket placed in it. */
const fullJira = (over: Record<string, unknown> = {}) => ({
  projects: [exportedProject()],
  jiraConnections: [exportedConnection()],
  jiraBoards: [exportedJiraBoard()],
  jiraColumns: [exportedJiraColumn()],
  jiraPlacements: [exportedPlacement()],
  ...over,
});

describe('importDocument - jira tables', () => {
  it('imports connection → board → columns → placements in FK order', async () => {
    const result = await importDocument(envelope(fullJira()));
    expect(result.errors).toEqual([]);
    expect(counts(result).jiraItemsCreated).toBe(4);
    expect(db.tables.jira_connections).toHaveLength(1);
    expect(db.tables.jira_boards).toHaveLength(1);
    expect(db.tables.jira_columns).toHaveLength(1);
    expect(db.tables.jira_placements).toHaveLength(1);
  });

  it('rewrites ownership on every jira row', async () => {
    await importDocument(envelope(fullJira()));
    for (const table of ['jira_connections', 'jira_boards', 'jira_columns', 'jira_placements']) {
      expect(db.tables[table][0].ownerId, table).toBe(LOCAL_OWNER);
    }
  });

  it('skips a board whose connection is missing', async () => {
    const result = await importDocument(envelope(fullJira({ jiraConnections: [] })));
    expect(db.tables.jira_boards).toHaveLength(0);
    expect(result.errors.join()).toContain('ACME');
    expect(result.errors.join()).toContain('its connection');
  });

  it('skips a board whose project is missing', async () => {
    const result = await importDocument(envelope(fullJira({ projects: [] })));
    expect(db.tables.jira_boards).toHaveLength(0);
    expect(result.errors.join()).toContain('its project');
  });

  it('skips a column whose board is missing', async () => {
    const result = await importDocument(envelope(fullJira({ jiraBoards: [] })));
    expect(db.tables.jira_columns).toHaveLength(0);
    expect(result.errors.join()).toContain('Working on');
  });

  it('nulls a placement’s column or session that did not come along', async () => {
    // Mirrors the set-null FKs: the ticket stays on the board (unbucketed)
    // rather than vanishing.
    await importDocument(
      envelope(
        fullJira({
          jiraColumns: [],
          jiraPlacements: [exportedPlacement({ sessionId: SESSION_ID })],
        }),
      ),
    );
    expect(db.tables.jira_placements[0]).toMatchObject({ columnId: null, sessionId: null });
  });

  it('keeps a placement’s column and session when they are in the same file', async () => {
    await importDocument(
      envelope(
        fullJira({
          sessions: [exportedSession()],
          jiraPlacements: [exportedPlacement({ sessionId: SESSION_ID })],
        }),
      ),
    );
    expect(db.tables.jira_placements[0]).toMatchObject({
      columnId: JIRA_COLUMN_ID,
      sessionId: SESSION_ID,
    });
  });

  it('updates jira rows that already exist', async () => {
    db.tables.projects.push({ id: PROJECT_ID });
    db.tables.jira_connections.push({ id: CONNECTION_ID, site: 'old.atlassian.net' });
    db.tables.jira_boards.push({ id: JIRA_BOARD_ID, name: 'old' });
    const result = await importDocument(
      envelope({ jiraConnections: [exportedConnection()], jiraBoards: [exportedJiraBoard()] }),
    );
    expect(counts(result)).toMatchObject({ jiraItemsCreated: 0, jiraItemsUpdated: 2 });
    expect(db.tables.jira_boards[0].name).toBe('Acme delivery');
  });

  it('round-trips a custom board onto an empty machine - token not included', async () => {
    const source = proFakeDb({
      projects: [{ ...exportedProject(), ownerId: LOCAL_OWNER }],
      jira_connections: [{ ...exportedConnection(), ownerId: LOCAL_OWNER }],
      jira_boards: [{ ...exportedJiraBoard(), ownerId: LOCAL_OWNER }],
      jira_columns: [{ ...exportedJiraColumn(), ownerId: LOCAL_OWNER }],
      jira_placements: [{ ...exportedPlacement(), ownerId: LOCAL_OWNER }],
    });
    installFakeApi(source);
    const file = await buildExportDocument();
    // The connection row never held the API token (main keeps it encrypted,
    // keyed by connection id) - so neither does the file.
    expect(file).not.toMatch(/token/i);

    const target = proFakeDb();
    installFakeApi(target);
    const result = await importDocument(file);
    expect(result.errors).toEqual([]);
    expect(counts(result).jiraItemsCreated).toBe(4);
    expect(target.tables.jira_columns[0]).toMatchObject({ name: 'Working on', kind: 'local' });
    expect(target.tables.jira_placements[0]).toMatchObject({
      ticketKey: 'ACME-42',
      columnId: JIRA_COLUMN_ID,
    });
  });
});
