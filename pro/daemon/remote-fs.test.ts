import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readDirOnHost } from './remote-fs';

/** The host folder listing behind Add project's remote folder picker, on a real folder. */
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'double0-remote-fs-'));
  mkdirSync(join(home, 'acme', '.git'), { recursive: true });
  mkdirSync(join(home, 'notes'));
  mkdirSync(join(home, '.config'));
  mkdirSync(join(home, 'node_modules'));
  writeFileSync(join(home, 'README.md'), '');
  symlinkSync(join(home, 'acme'), join(home, 'acme-link'));
});

afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));

describe('readDirOnHost', () => {
  it('lists folders first, marks checkouts, drops the hidden set, answers the realpath', async () => {
    const r = await readDirOnHost({ path: '~', dirsOnly: false }, home);
    // Stored as the project path: must be exact for prefix resolution.
    expect(r.path).toBe(realpathSync(home));
    expect(r.entries).toEqual([
      { name: '.config', isDir: true },
      { name: 'acme', isDir: true, isRepo: true },
      { name: 'acme-link', isDir: true, isRepo: true },
      { name: 'notes', isDir: true },
      { name: 'README.md', isDir: false },
    ]);
  });

  it('lists folders only when asked, and resolves ~/x', async () => {
    const r = await readDirOnHost({ path: '~/acme-link', dirsOnly: true }, home);
    expect(r.path).toBe(realpathSync(join(home, 'acme')));
    expect(r.entries).toEqual([]);
    expect(
      (await readDirOnHost({ path: home, dirsOnly: true }, home)).entries.map((e) => e.name),
    ).not.toContain('README.md');
  });

  it('rejects a folder that is not there', async () => {
    await expect(readDirOnHost({ path: '~/gone', dirsOnly: true }, home)).rejects.toThrow();
  });
});
