import { mkdirSync, mkdtempSync, rmSync, watch as realWatch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HostWatches, type WatchChange } from './host-watch';

const scratch: string[] = [];
const open: HostWatches[] = [];
afterEach(() => {
  for (const w of open.splice(0)) w.closeAll();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tree(): string {
  const root = mkdtempSync(join(tmpdir(), 'd0wm-'));
  scratch.push(root);
  mkdirSync(join(root, 'src', 'lib'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'left-pad'), { recursive: true });
  return root;
}

function watches(opts: ConstructorParameters<typeof HostWatches>[1] = {}) {
  const changes: WatchChange[] = [];
  const w = new HostWatches((_owner, c) => changes.push(c), { debounceMs: 20, ...opts });
  open.push(w);
  const paths = () => changes.flatMap((c) => c.paths);
  return { w, changes, paths };
}

// A Mac host watches a tree with ONE recursive watcher (FSEvents) - no
// per-folder budget, no inotify cap, never polling for size.
describe('a macOS host', () => {
  it('asks for one recursive watcher, whatever the tree size', async () => {
    const root = tree();
    const calls: Array<{ path: string; recursive: boolean }> = [];
    const { w } = watches({
      platform: 'darwin',
      watchImpl: ((path: string, opts: { recursive?: boolean }) => {
        calls.push({ path, recursive: opts.recursive === true });
        return realWatch(path, { recursive: false });
      }) as never,
      maxUserWatches: 1,
    });
    expect(await w.open(1, { watchId: 'w1', root, kind: 'tree' })).toEqual({ mode: 'native' });
    expect(calls).toEqual([{ path: root, recursive: true }]);
    expect(w.dirWatchers).toBe(0);
  });

  it.runIf(process.platform === 'darwin')(
    'reports a deep change and never node_modules (real FSEvents)',
    async () => {
      const root = tree();
      const { w, paths } = watches({ platform: 'darwin' });
      await w.open(1, { watchId: 'w1', root, kind: 'tree' });
      await new Promise((r) => setTimeout(r, 300));
      // Written again on each poll until reported (an event right after a
      // watcher starts can be lost on macOS); node_modules churns alongside.
      let n = 0;
      await vi.waitFor(
        () => {
          n += 1;
          writeFileSync(join(root, 'node_modules', 'left-pad', 'index.js'), `x${n}`);
          writeFileSync(join(root, 'src', 'lib', 'deep.ts'), `x${n}`);
          expect(paths()).toContain('src/lib/deep.ts');
        },
        { timeout: 15_000, interval: 150 },
      );
      expect(paths().some((p) => p.startsWith('node_modules'))).toBe(false);
    },
    30_000,
  );
});
