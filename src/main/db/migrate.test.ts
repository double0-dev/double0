import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import * as schema from './schema';
import { runMigrations } from './migrate';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), 'double0-migrate-'));
  dirs.push(d);
  return d;
}

function addMigration(folder: string, name: string, sql: string): void {
  mkdirSync(join(folder, name), { recursive: true });
  writeFileSync(join(folder, name, 'migration.sql'), sql);
}

describe('runMigrations', () => {
  it('applies a new migration when the id sequence is behind the recorded ids', async () => {
    const root = scratch();
    const folder = join(root, 'migrations');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir);
    addMigration(folder, '20260101000000_first', 'CREATE TABLE "a" ("id" integer);');

    const client = new PGlite();
    const db = drizzle({ client, schema });
    const opts = { dataDir, migrationsFolder: folder };
    await runMigrations(db, opts);

    // The drift found in a real dev DB: a row whose id the sequence never
    // handed out, so the next insert reuses it.
    await client.query(
      `insert into drizzle.__drizzle_migrations (id, hash, created_at, name) values (5, 'x', 1, 'old')`,
    );
    const seq = await client.query<{ last_value: number }>(
      'select last_value from drizzle.__drizzle_migrations_id_seq',
    );
    expect(Number(seq.rows[0].last_value)).toBeLessThan(5);

    addMigration(folder, '20260201000000_second', 'ALTER TABLE "a" ADD COLUMN "b" text;');
    await runMigrations(db, opts);

    const rows = await client.query<{ id: number; name: string }>(
      `select id, name from drizzle.__drizzle_migrations where name = '20260201000000_second'`,
    );
    expect(rows.rows).toEqual([{ id: 6, name: '20260201000000_second' }]);
    const cols = await client.query(
      `select 1 from information_schema.columns where table_name = 'a' and column_name = 'b'`,
    );
    expect(cols.rows).toHaveLength(1);
    await client.close();
  });
});
