import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  listenerPids,
  listenerVerdict,
  parseLsofPids,
  parsePsParents,
  parseSsPids,
  processParents,
} from './server-owner';

describe('parsers', () => {
  it('reads lsof -t pids', () => {
    expect(parseLsofPids('4321\n4321\n987\n\n')).toEqual([4321, 987]);
    expect(parseLsofPids('')).toEqual([]);
  });

  it('reads every pid of an ss line', () => {
    const out =
      'LISTEN 0 511 127.0.0.1:5173 0.0.0.0:* users:(("node",pid=4321,fd=23))\n' +
      'LISTEN 0 511 [::1]:5173 [::]:* users:(("node",pid=4321,fd=24),("node",pid=99,fd=3))\n';
    expect(parseSsPids(out)).toEqual([4321, 99]);
    // Another user's listener: ss shows no users column.
    expect(parseSsPids('LISTEN 0 4096 127.0.0.1:5432 0.0.0.0:*\n')).toEqual([]);
  });

  it('reads ps pid/ppid pairs', () => {
    expect([...parsePsParents('    1     0\n  412     1\n 5000   412\nPID PPID\n')]).toEqual([
      [1, 0],
      [412, 1],
      [5000, 412],
    ]);
  });
});

describe('listenerVerdict', () => {
  // shell 100 (tab a) → pnpm 101 → vite 102; shell 200 (tab b, an agent).
  const parents = new Map([
    [100, 50],
    [101, 100],
    [102, 101],
    [200, 50],
    [201, 200],
    [300, 1],
  ]);
  const shells = new Map([
    ['a', 100],
    ['b', 200],
  ]);

  it('is fine for the terminal whose program listens', () => {
    expect(listenerVerdict('a', [102], parents, shells)).toBe('ok');
  });

  it('is another terminal’s server for a tab that only named it', () => {
    expect(listenerVerdict('b', [102], parents, shells)).toBe('other');
  });

  it('is fine for a server no terminal started (Docker, a login item)', () => {
    // Docker publishes ports from its own daemon: the tab that ran
    // `docker compose up` is no ancestor of the listener.
    expect(listenerVerdict('b', [300], parents, shells)).toBe('ok');
  });

  it('is fine when any listener is this terminal’s', () => {
    expect(listenerVerdict('b', [102, 201], parents, shells)).toBe('ok');
  });

  it('is fine when the lookup could not tell', () => {
    expect(listenerVerdict('b', null, parents, shells)).toBe('ok');
    expect(listenerVerdict('b', [], parents, shells)).toBe('ok');
    expect(listenerVerdict('b', [102], null, shells)).toBe('ok');
  });

  it('survives a cycle in the parent table', () => {
    const loop = new Map([
      [7, 8],
      [8, 7],
    ]);
    expect(listenerVerdict('a', [7], loop, shells)).toBe('ok');
  });
});

describe.runIf(process.platform === 'darwin' || process.platform === 'linux')(
  'on this machine',
  () => {
    let server: Server | null = null;
    afterEach(async () => {
      await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
      server = null;
    });

    it('finds this process listening and walks up to its parent', async () => {
      server = createServer((s) => s.destroy());
      await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      // On a loaded machine `ps` can outlast its 3 s and answer null: ask again.
      const parents = await vi.waitFor(
        async () => {
          const map = await processParents();
          expect(map).not.toBeNull();
          return map;
        },
        { timeout: 18_000 },
      );
      const listeners = await listenerPids(port);
      // A machine without lsof / ss answers null, which reads as "fine".
      if (listeners !== null) expect(listeners).toContain(process.pid);
      expect(parents?.get(process.pid)).toBe(process.ppid);
      if (listeners !== null) {
        const shells = new Map([
          ['mine', process.ppid],
          ['other', -1],
        ]);
        expect(listenerVerdict('mine', listeners, parents, shells)).toBe('ok');
        expect(listenerVerdict('other', listeners, parents, new Map([['tab', process.ppid]]))).toBe(
          'other',
        );
      }
    });
  },
);
