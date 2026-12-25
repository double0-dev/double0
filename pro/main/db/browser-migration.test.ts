import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterEach, describe, expect, it } from 'vitest';

// The browser switches moved from
// `projects` into `project_browser`. Users' databases hold the old columns
// with their choices in them - this replays the real history on such a
// database and checks that every choice survives the move.

const MIGRATIONS = resolve('src/main/db/migrations');
const FIRST_NEW = readdirSync(MIGRATIONS)
  .filter((f) => f.endsWith('_project-browser-settings'))
  .at(0)!;

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let client: PGlite | undefined;
let scratch: string | undefined;

afterEach(async () => {
  await client?.close();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  client = scratch = undefined;
});

/** A folder holding the migrations before (or from) the move. */
function historyUpTo(beforeMove: boolean): string {
  scratch ??= mkdtempSync(join(tmpdir(), 'double0-browser-migration-'));
  const out = join(scratch, beforeMove ? 'before' : 'all');
  for (const folder of readdirSync(MIGRATIONS)) {
    if (beforeMove && folder >= FIRST_NEW) continue;
    cpSync(join(MIGRATIONS, folder), join(out, folder), { recursive: true });
  }
  return out;
}

describe('the browser settings move', () => {
  it('copies every non-default choice into project_browser and drops the old columns', async () => {
    expect(FIRST_NEW).toBeDefined();
    client = new PGlite();
    const db = drizzle({ client });
    await migrate(db, { migrationsFolder: historyUpTo(true) });
    // A database of the build before: three projects, one per kind of choice.
    await client.query(
      `INSERT INTO projects (id, name, path, "agentBrowser", "agentBrowserEval") VALUES
        ($1, 'acme', '/tmp/acme', true, false),
        ($2, 'production-pipeline', '/tmp/pp', false, false),
        ($3, 'checkout-flow', '/tmp/cf', true, true)`,
      [id(1), id(2), id(3)],
    );

    await migrate(db, { migrationsFolder: historyUpTo(false) });

    const moved = await client.query<{
      id: string;
      agentBrowser: boolean;
      agentBrowserEval: boolean;
    }>(`SELECT id, "agentBrowser", "agentBrowserEval" FROM project_browser ORDER BY id`);
    // The default project gets no row: no row reads as the defaults.
    expect(moved.rows).toEqual([
      { id: id(2), agentBrowser: false, agentBrowserEval: false },
      { id: id(3), agentBrowser: true, agentBrowserEval: true },
    ]);
    const columns = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'projects'`,
    );
    expect(columns.rows.map((c) => c.column_name)).not.toContain('agentBrowser');
    expect(columns.rows.map((c) => c.column_name)).not.toContain('agentBrowserEval');
    // The row goes with its project.
    await client.query(`DELETE FROM projects WHERE id = $1`, [id(3)]);
    const left = await client.query<{ id: string }>(`SELECT id FROM project_browser`);
    expect(left.rows).toEqual([{ id: id(2) }]);
  });
});
