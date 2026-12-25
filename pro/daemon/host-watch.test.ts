import { mkdirSync, mkdtempSync, rmSync, watch as realWatch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostWatches, walkDirs, type WatchChange } from './host-watch';

/**
 * The host's watches over real folders. The platform is injected, so the
 * Linux plan (a watcher per folder, polling past the budget) runs on any
 * test machine - node's non-recursive `fs.watch` is a per-folder watch
 * everywhere. A file the test waits to hear about is written again on every
 * poll (`writeUntilSeen`): on macOS an event written right after a per-folder
 * watcher attaches can be lost, and a longer wait alone did not stop the
 * flake (2026-10-31).
 */
const scratch: string[] = [];
const open: HostWatches[] = [];
afterEach(() => {
  for (const w of open.splice(0)) w.closeAll();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(): string {
  const root = mkdtempSync(join(tmpdir(), 'd0w-'));
  scratch.push(root);
  mkdirSync(join(root, 'src', 'lib'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'left-pad'), { recursive: true });
  mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
  return root;
}

function watches(opts: ConstructorParameters<typeof HostWatches>[1] = {}) {
  const changes: WatchChange[] = [];
  const modes: string[] = [];
  const w = new HostWatches((_owner, c) => changes.push(c), {
    debounceMs: 20,
    onMode: (_o, _id, mode) => modes.push(mode),
    ...opts,
  });
  open.push(w);
  const paths = () => changes.flatMap((c) => c.paths);
  return { w, changes, paths, modes };
}

/**
 * Write `files` again on every poll until each `rel` path is reported. On
 * macOS an event written right after a per-folder watcher attaches can be
 * lost (seen in the watcher tests); a longer wait does not bring it back.
 * The assertion stays as strict: every path must be reported.
 */
async function writeUntilSeen(
  files: string[],
  rels: string[],
  paths: () => string[],
): Promise<void> {
  let n = 0;
  await vi.waitFor(
    () => {
      n += 1;
      for (const f of files) writeFileSync(f, `x${n}`);
      expect(paths()).toEqual(expect.arrayContaining(rels));
    },
    { timeout: 15_000, interval: 150 },
  );
}

/**
 * Wait for `n` folder watchers, poking the tree again on every poll while
 * the count is not there yet: the same lost-event rule as `writeUntilSeen`,
 * for a folder made or removed (failed under a full suite's load at HEAD,
 * never alone - 2026-10-31).
 */
async function untilWatchers(w: HostWatches, n: number, poke: () => void): Promise<void> {
  // Poke again only once the last poke had time to land: a poke removes and
  // remakes the folder, so poking on every poll kept tearing down the folder
  // a slow watcher was attaching to and never settled on the loaded release
  // Mac (30 s timeouts, v0.7.3's check).
  let lastPoke = Date.now();
  await vi.waitFor(
    () => {
      if (w.dirWatchers !== n && Date.now() - lastPoke >= 2000) {
        poke();
        lastPoke = Date.now();
      }
      expect(w.dirWatchers).toBe(n);
    },
    { timeout: 20_000, interval: 250 },
  );
}

describe('walkDirs', () => {
  it('lists the folders outside the ignore set and stops one past the limit', async () => {
    const root = tree();
    const all = await walkDirs(root, 100);
    expect(all.map((d) => d.slice(root.length)).sort()).toEqual(['', '/src', '/src/lib']);
    expect(await walkDirs(root, 1)).toHaveLength(2);
  });
});

describe('a Linux host', () => {
  it('watches every folder and follows a new one as it appears', async () => {
    const root = tree();
    const { w, paths } = watches({ platform: 'linux', maxUserWatches: 1000 });
    expect(await w.open(1, { watchId: 'w1', root, kind: 'tree' })).toEqual({ mode: 'native' });
    expect(w.dirWatchers).toBe(3);
    await new Promise((r) => setTimeout(r, 150));
    await writeUntilSeen([join(root, 'src', 'lib', 'a.ts')], ['src/lib/a.ts'], paths);
    mkdirSync(join(root, 'src', 'new'));
    await untilWatchers(w, 4, () => {
      rmSync(join(root, 'src', 'new'), { recursive: true, force: true });
      mkdirSync(join(root, 'src', 'new'));
    });
    await writeUntilSeen([join(root, 'src', 'new', 'b.ts')], ['src/new/b.ts'], paths);
    // node_modules churn is never reported.
    writeFileSync(join(root, 'node_modules', 'left-pad', 'index.js'), 'x');
    await new Promise((r) => setTimeout(r, 80));
    expect(paths().some((p) => p.startsWith('node_modules'))).toBe(false);
  }, 60_000);

  it('watches a folder again after it was deleted and recreated under the same name', async () => {
    const root = tree();
    const { w, paths } = watches({ platform: 'linux', maxUserWatches: 1000 });
    await w.open(1, { watchId: 'w1', root, kind: 'tree' });
    await new Promise((r) => setTimeout(r, 150));
    rmSync(join(root, 'src'), { recursive: true, force: true });
    // The stale watchers on the deleted folders go.
    await untilWatchers(w, 1, () => {
      mkdirSync(join(root, 'src'), { recursive: true });
      rmSync(join(root, 'src'), { recursive: true, force: true });
    });
    mkdirSync(join(root, 'src', 'lib'), { recursive: true });
    await untilWatchers(w, 3, () => {
      rmSync(join(root, 'src'), { recursive: true, force: true });
      mkdirSync(join(root, 'src', 'lib'), { recursive: true });
    });
    await new Promise((r) => setTimeout(r, 150));
    await writeUntilSeen([join(root, 'src', 'lib', 'again.ts')], ['src/lib/again.ts'], paths);
  }, 60_000);

  it('polls the open folders once the tree is past the budget', async () => {
    const root = tree();
    const { w, paths } = watches({
      platform: 'linux',
      cap: 1,
      pollDelayMs: () => 30,
    });
    expect(await w.open(1, { watchId: 'w1', root, kind: 'tree' })).toEqual({ mode: 'poll' });
    expect(w.dirWatchers).toBe(0);
    w.hint('w1', [join(root, 'src'), join(root, 'node_modules')]);
    await new Promise((r) => setTimeout(r, 60));
    await writeUntilSeen(
      [join(root, 'top.txt'), join(root, 'src', 'in-src.ts')],
      ['top.txt', 'src/in-src.ts'],
      paths,
    );
    // A folder nobody opened is not read.
    writeFileSync(join(root, 'src', 'lib', 'deep.ts'), 'x');
    await new Promise((r) => setTimeout(r, 100));
    expect(paths()).not.toContain('src/lib/deep.ts');
  });

  it('degrades to polling when the kernel refuses a watch', async () => {
    const root = tree();
    const refusing = ((): typeof import('node:fs').watch => {
      let n = 0;
      return ((...args: Parameters<typeof import('node:fs').watch>) => {
        if (++n > 1) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        return realWatch(...args);
      }) as typeof import('node:fs').watch;
    })();
    const { w, modes } = watches({
      platform: 'linux',
      maxUserWatches: 1000,
      watchImpl: refusing,
      pollDelayMs: () => 30,
    });
    await w.open(1, { watchId: 'w1', root, kind: 'tree' });
    expect(w.modeOf('w1')).toBe('poll');
    expect(modes).toEqual(['poll']);
  });

  it('closes a connection s watches with it', async () => {
    const root = tree();
    const { w } = watches({ platform: 'linux', maxUserWatches: 1000 });
    await w.open(7, { watchId: 'a', root, kind: 'tree' });
    await w.open(8, { watchId: 'b', root: join(root, 'src'), kind: 'tree' });
    w.closeOwner(7);
    expect(w.modeOf('a')).toBeNull();
    expect(w.modeOf('b')).toBe('native');
  });
});

describe('a git dir', () => {
  it('is watched shallow and reports paths relative to it', async () => {
    const root = tree();
    const gitDir = join(root, '.git');
    const { w, paths } = watches({ platform: 'linux' });
    await w.open(1, { watchId: 'g', root: gitDir, kind: 'gitdir' });
    // macOS delivers a fresh watcher's first events a moment late.
    await new Promise((r) => setTimeout(r, 150));
    await writeUntilSeen(
      [join(gitDir, 'index'), join(gitDir, 'refs', 'heads', 'main')],
      ['index', 'refs/heads/main'],
      paths,
    );
  }, 60_000);
});
