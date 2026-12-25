import { describe, expect, it } from 'vitest';
import { CORE_TABLES } from '@main/db/row-schemas';
import { describeTableParity } from '@main/db/table-parity';
import { PRO_TABLES, type ProTableName } from './tables';

// Pro's tables on core's DB bridge owe the same strictness as core's
// (main/db/table-parity.ts): a column added to pro/main/db/schema.ts without
// its key here would make every insert carrying it roll back silently.

describe('Pro tables', () => {
  it('never shadow a core table', () => {
    for (const name of Object.keys(PRO_TABLES)) expect(CORE_TABLES).not.toHaveProperty(name);
  });
});

describeTableParity(PRO_TABLES, (name) => validRow(name as ProTableName));

describe('column-specific constraints', () => {
  it('only allows the image types the compressor produces', () => {
    const row = validRow('task_images');
    const { insert } = PRO_TABLES.task_images;
    expect(insert.safeParse({ ...row, mimeType: 'image/png' }).success).toBe(true);
    expect(insert.safeParse({ ...row, mimeType: 'image/webp' }).success).toBe(false);
  });

  it('takes a command row with or without who added it (older rows have none)', () => {
    const { insert } = PRO_TABLES.project_commands;
    const row = validRow('project_commands');
    expect(insert.safeParse(row).success).toBe(true);
    expect(insert.safeParse({ ...row, addedBy: null }).success).toBe(true);
    expect(insert.safeParse({ ...row, addedBy: `agent:${UUID}` }).success).toBe(true);
    expect(insert.safeParse({ ...row, addedBy: 'x'.repeat(65) }).success).toBe(false);
  });

  it('rejects an empty task title', () => {
    expect(PRO_TABLES.tasks.insert.safeParse({ ...validRow('tasks'), title: '' }).success).toBe(
      false,
    );
  });
});

// --- fixtures -----------------------------------------------------------------

const UUID = '00000000-0000-4000-8000-000000000001';
const NOW = new Date('2026-08-06T10:00:00.000Z');
const base = { id: UUID, ownerId: UUID, createdAt: NOW, updatedAt: NOW };

/** A minimal row that must pass its table's insert schema. */
function validRow(name: ProTableName): Record<string, unknown> {
  switch (name) {
    case 'project_commands':
      return { ...base, projectId: UUID, name: 'dev', command: 'pnpm dev' };
    case 'project_browser':
      return { ...base, agentBrowser: false };
    case 'project_agent_tools':
      return { ...base, commands: false };
    case 'project_automations':
      return { ...base, projectId: UUID, trigger: 'session-finished', action: 'notify' };
    case 'task_boards':
      return { ...base, projectId: UUID, name: 'Board' };
    case 'task_columns':
      return { ...base, boardId: UUID, name: 'In Progress', color: '#a1a1aa' };
    case 'task_tags':
      return { ...base, projectId: UUID, name: 'bug', color: '#a78bfa' };
    case 'task_tag_links':
      return { ...base, taskId: UUID, tagId: UUID };
    case 'task_images':
      return { ...base, taskId: UUID, fileName: 'screenshot.png', mimeType: 'image/png' };
    case 'tasks':
      return {
        ...base,
        boardId: UUID,
        columnId: UUID,
        title: 'Wire up the numstat drawer',
        description: '',
        sessionId: null,
      };
    case 'jira_connections':
      return { ...base, site: 'acme.atlassian.net', email: 'emmaw@example.com' };
    case 'jira_boards':
      return { ...base, projectId: UUID, connectionId: UUID, projectKey: 'PROD' };
    case 'jira_columns':
      return { ...base, boardId: UUID, name: 'My tasks' };
    case 'jira_placements':
      return { ...base, boardId: UUID, columnId: UUID, ticketKey: 'PROD-142', sessionId: null };
  }
}
