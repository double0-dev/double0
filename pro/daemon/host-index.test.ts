import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { indexFolder } from './host-index';

/**
 * Search Everywhere's walk as a remote daemon runs it (`fsIndex`), over a
 * real throwaway tree: the hidden names, `.worktree`, symlinks, unreadable
 * folders, the file and byte caps.
 */

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'double0-host-index-'));
});

afterEach(() => {
  try {
    chmodSync(join(root, 'locked'), 0o755);
  } catch {
    // Not every test locks a folder.
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function file(rel: string): void {
  const parts = rel.split('/');
  if (parts.length > 1) mkdirSync(join(root, ...parts.slice(0, -1)), { recursive: true });
  writeFileSync(join(root, ...parts), '');
}

const MAX = { max: 20_000, maxBytes: 4 * 1024 * 1024 };

describe('fsIndex on the host', () => {
  it('lists files relative to the root, skipping what the explorer hides and session worktrees', async () => {
    for (const f of [
      'README.md',
      'src/app.ts',
      'src/lib/util.ts',
      '.git/HEAD',
      'node_modules/x/index.js',
      '.worktree/fix-login/src/app.ts',
      '.DS_Store',
      '.env',
    ]) {
      file(f);
    }
    const res = await indexFolder({ root, ...MAX });
    expect('files' in res && [...res.files].sort()).toEqual(
      ['.env', 'README.md', 'src/app.ts', 'src/lib/util.ts'].sort(),
    );
    expect(res).toMatchObject({ truncated: false });
  });

  // POSIX permissions and symlinks: not on Windows (a host is never Windows).
  it.skipIf(process.platform === 'win32')(
    'skips symlinks (no cycles) and unreadable folders without failing the walk',
    async () => {
      file('a/real.txt');
      symlinkSync(join(root, 'a'), join(root, 'loop'));
      symlinkSync(join(root, 'a', 'real.txt'), join(root, 'link.txt'));
      file('locked/secret.txt');
      chmodSync(join(root, 'locked'), 0o000);
      const res = await indexFolder({ root: `${root}/`, ...MAX });
      expect(res).toEqual({ files: ['a/real.txt'], truncated: false });
    },
  );

  it('stops at the file cap and says it was cut', async () => {
    for (let i = 0; i < 5; i++) file(`f${i}.txt`);
    const res = await indexFolder({ root, max: 3, maxBytes: MAX.maxBytes });
    expect(res).toMatchObject({ truncated: true });
    expect('files' in res && res.files).toHaveLength(3);
    // Exactly at the cap with nothing more is not cut.
    expect(await indexFolder({ root, max: 5, maxBytes: MAX.maxBytes })).toMatchObject({
      truncated: false,
    });
  });

  it('stops before the reply passes its byte budget', async () => {
    for (let i = 0; i < 10; i++) file(`${'x'.repeat(40)}-${i}.txt`);
    const res = await indexFolder({ root, max: 20_000, maxBytes: 200 });
    expect(res).toMatchObject({ truncated: true });
    const files = 'files' in res ? res.files : [];
    expect(Buffer.byteLength(JSON.stringify(files))).toBeLessThanOrEqual(200);
    expect(files.length).toBeGreaterThan(0);
  });

  it('answers the error of a root that is missing', async () => {
    expect(await indexFolder({ root: join(root, 'gone'), ...MAX })).toMatchObject({
      err: { code: 'ENOENT' },
    });
  });
});
