import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '../../../src/main/ipc-util';
import nodePath from 'node:path';
import { readFileSync } from 'node:fs';
import {
  localRuntime,
  setHostRuntimeLookup,
  setLocalPathForTest,
  setRuntimeResolver,
  type HostRuntime,
} from '../../../src/main/host-runtime';
import { unreachableRuntime } from './remote-runtime';

/**
 * fs.ts on a remote host:
 * the handlers run against a runtime that says it is remote (backed by real
 * scratch files): deletes go to the host's trash, Show in folder is refused,
 * a watch answers the host's mode, and a polling watch reads the folders the
 * explorer opened.
 */
const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
const osTrash: string[] = [];
const shown: string[] = [];

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('../../../src/main/file-manager', () => ({ linuxHasFileManager: async () => true }));
vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), 'double0-fs-remote-test-userdata') },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    on: vi.fn(),
    handle: (channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      handlers.set(channel, fn);
    },
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  shell: {
    trashItem: async (path: string) => {
      osTrash.push(path);
    },
    showItemInFolder: (path: string) => {
      shown.push(path);
    },
  },
}));

const { registerFsIpc } = await import('../../../src/main/fs');

const event = (() => {
  const mainFrame = { url: `${APP_ORIGIN}/index.html` };
  return {
    senderFrame: mainFrame,
    sender: { mainFrame, id: 3, isDestroyed: () => false, send: vi.fn() },
  };
})();
const invoke = async <T = Record<string, unknown>>(channel: string, payload: unknown): Promise<T> =>
  (await handlers.get(channel)!(event, payload)) as T;

const hostTrash: string[] = [];
const hints: string[][] = [];
/** What the next remote watch does: arm as polling, or be refused by the host. */
const nextWatch = { refuse: false, down: false, emitter: null as EventEmitter | null };
let root: string;
let dispose: () => void;
let restore: () => void;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'd0-fs-remote-')));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'a.ts'), 'x');
  const remote: HostRuntime = {
    ...localRuntime,
    remote: { hostId: 'build-box' },
    trash: async (path) => {
      hostTrash.push(path);
      rmSync(path, { force: true });
    },
    watch: () => {
      const refused = nextWatch.down
        ? Object.assign(new Error('Host is unreachable'), { code: 'EHOSTDOWN' })
        : Object.assign(new Error('no such folder'), { code: 'ENOENT' });
      const w = Object.assign(new EventEmitter(), {
        close: () => undefined,
        mode: 'poll' as const,
        hints: [] as string[],
        hint: (dirs: string[]) => hints.push(dirs),
        ready:
          nextWatch.refuse || nextWatch.down
            ? Promise.reject(refused)
            : Promise.resolve('poll' as const),
      });
      w.ready.catch(() => undefined);
      nextWatch.emitter = w;
      return w as unknown as ReturnType<HostRuntime['watch']>;
    },
  };
  restore = setRuntimeResolver((path) =>
    path?.startsWith('/gone-host/')
      ? unreachableRuntime('other-box')
      : path?.startsWith(root)
        ? remote
        : localRuntime,
  );
  dispose = registerFsIpc();
});

afterAll(() => {
  dispose();
  restore();
  rmSync(root, { recursive: true, force: true });
});

describe('the explorer on a remote host', () => {
  it("deletes into the host's trash", async () => {
    writeFileSync(join(root, 'gone.txt'), 'x');
    expect(await invoke('fs:delete', { path: join(root, 'gone.txt') })).toEqual({ ok: true });
    expect(hostTrash).toEqual([join(root, 'gone.txt')]);
    expect(osTrash).toEqual([]);
  });

  it('refuses Show in folder - nothing of the host is on this machine', async () => {
    expect(await invoke('fs:showInFolder', { path: join(root, 'src', 'a.ts') })).toEqual({
      error: 'That file is on a remote host',
      code: 'EREMOTE',
    });
    expect(shown).toEqual([]);
  });

  it("answers a watch with the host's mode, and hints the folders the explorer opens", async () => {
    expect(await invoke('fs:watch', { root })).toEqual({ ok: true, mode: 'poll' });
    // A second view of the same root shares the watch - and hears its mode too.
    expect(await invoke('fs:watch', { root })).toEqual({ ok: true, mode: 'poll' });
    await invoke('fs:readDir', { path: join(root, 'src') });
    await invoke('fs:readDir', { path: root });
    expect(hints.at(-1)).toEqual([join(root, 'src'), root]);
    await invoke('fs:unwatch', { root });
    await invoke('fs:unwatch', { root });
  });

  it('reports a watch the host refused as an error, and forgets it', async () => {
    nextWatch.refuse = true;
    const sub = join(root, 'src');
    expect(await invoke('fs:watch', { root: sub })).toEqual({
      error: 'no such folder',
      code: 'ENOENT',
    });
    nextWatch.refuse = false;
    // Forgotten: the next ask arms a fresh watch.
    expect(await invoke('fs:watch', { root: sub })).toEqual({ ok: true, mode: 'poll' });
    await invoke('fs:unwatch', { root: sub });
  });

  it('passes a later switch to polling on to the window', async () => {
    event.sender.send.mockClear();
    await invoke('fs:watch', { root });
    nextWatch.emitter!.emit('mode', 'poll');
    expect(event.sender.send).toHaveBeenCalledWith('fs:changed', { root, paths: [], mode: 'poll' });
    await invoke('fs:unwatch', { root });
  });

  /**
   * A project restored before its host connected: the first arming finds no
   * connection. The remote runtime arms the watch on the next one - closed
   * here, nothing ever re-armed it and the explorer never live-refreshed.
   */
  it('keeps a watch whose host is away, so the next connection arms it', async () => {
    event.sender.send.mockClear();
    nextWatch.down = true;
    try {
      expect(await invoke('fs:watch', { root })).toEqual({ ok: true, pending: true });
    } finally {
      nextWatch.down = false;
    }
    const kept = nextWatch.emitter!;
    // Armed on the reconnect: its first change notice reaches the window.
    kept.emit('change', 'rename', '');
    await vi.waitFor(() =>
      expect(event.sender.send).toHaveBeenCalledWith(
        'fs:changed',
        expect.objectContaining({ root }),
      ),
    );
    // Still the same watch: a second caller joins it, and both refs release it.
    expect(await invoke('fs:watch', { root })).toMatchObject({ ok: true });
    expect(nextWatch.emitter).toBe(kept);
    await invoke('fs:unwatch', { root });
    await invoke('fs:unwatch', { root });
  });

  it('answers EHOSTDOWN for a host that is not connected - watch included', async () => {
    expect(await invoke('fs:readDir', { path: '/gone-host/acme' })).toMatchObject({
      code: 'EHOSTDOWN',
    });
    expect(await invoke('fs:watch', { root: '/gone-host/acme' })).toMatchObject({
      code: 'EHOSTDOWN',
    });
  });
});

describe('a Windows client on a remote host (host paths are POSIX)', () => {
  it('joins, splits and saves host paths with POSIX rules whatever this machine is', async () => {
    const restoreLocal = setLocalPathForTest(nodePath.win32);
    try {
      const listed = await invoke<{ entries: { path: string }[] }>('fs:readDir', {
        path: join(root, 'src').replace(/\\/g, '/'),
      });
      expect(listed.entries.map((e) => e.path)).toEqual([`${root}/src/a.ts`]);
      const target = `${root}/src/b.ts`;
      expect(await invoke('fs:writeFile', { path: target, content: 'saved' })).toMatchObject({
        ok: true,
      });
      expect(readFileSync(target, 'utf8')).toBe('saved');
      expect(await invoke('fs:createDir', { path: `${root}/made` })).toEqual({
        ok: true,
        path: `${root}/made`,
      });
    } finally {
      restoreLocal();
    }
  });
});

// A drop onto a host's folder writes through the host's runtime
// (here backed by scratch files) - never this machine's files at that path.
describe('a drop onto a remote folder', () => {
  it("uploads through the host's runtime, files in place, no temp left", async () => {
    const src = realpathSync(mkdtempSync(join(tmpdir(), 'd0-drop-src-')));
    try {
      writeFileSync(join(src, 'seed.sql'), 'select 1;');
      const res = await invoke('fs:upload', {
        uploadId: 'r1',
        paths: [join(src, 'seed.sql')],
        destDir: join(root, 'src'),
        onClash: 'ask',
      });
      expect(res).toEqual({ ok: true, copied: ['seed.sql'], skipped: [], errors: [] });
      expect(readFileSync(join(root, 'src', 'seed.sql'), 'utf8')).toBe('select 1;');
      expect(event.sender.send).toHaveBeenCalledWith(
        'fs:uploadProgress',
        expect.objectContaining({ uploadId: 'r1', done: 1, total: 1 }),
      );
    } finally {
      rmSync(src, { recursive: true, force: true });
    }
  });

  it('answers EHOSTDOWN for a host that is not connected, writing nothing', async () => {
    const src = realpathSync(mkdtempSync(join(tmpdir(), 'd0-drop-src-')));
    try {
      writeFileSync(join(src, 'a.txt'), 'x');
      expect(
        await invoke('fs:upload', {
          uploadId: 'r2',
          paths: [join(src, 'a.txt')],
          destDir: '/gone-host/acme',
          onClash: 'ask',
        }),
      ).toMatchObject({ code: 'EHOSTDOWN' });
    } finally {
      rmSync(src, { recursive: true, force: true });
    }
  });
});

describe('a file on a named host, outside every project root', () => {
  /**
   * A language server's jump into the host's `site-packages`: no project
   * root covers it, so by path alone it would be read on THIS machine - it
   * must come from the host named, whatever lies here under the same path.
   */
  it('reads through the named host, never a local file under the same path', async () => {
    const hostSide = realpathSync(mkdtempSync(join(tmpdir(), 'd0-site-')));
    const file = join(hostSide, 'requests', 'api.py');
    mkdirSync(join(hostSide, 'requests'));
    writeFileSync(file, 'def get(url): ...\n');
    const reads: string[] = [];
    const host: HostRuntime = {
      ...localRuntime,
      remote: { hostId: 'h1' },
      fs: {
        ...localRuntime.fs,
        readFile: (async (p: string) => {
          reads.push(p);
          return localRuntime.fs.readFile(p);
        }) as HostRuntime['fs']['readFile'],
      },
    };
    const off = setHostRuntimeLookup((id) =>
      id === 'h1' ? host : id === 'h2' ? unreachableRuntime('h2') : null,
    );
    try {
      const res = await invoke<{ content?: string; mtimeMs?: number }>('fs:readFileOnHost', {
        hostId: 'h1',
        path: file,
      });
      expect(res.content).toBe('def get(url): ...\n');
      expect(typeof res.mtimeMs).toBe('number');
      expect(reads).toEqual([file]);
      // A host that is away answers so - never this machine's copy.
      expect(await invoke('fs:readFileOnHost', { hostId: 'h2', path: file })).toMatchObject({
        code: 'EHOSTDOWN',
      });
      // A folder, a missing file.
      expect(await invoke('fs:readFileOnHost', { hostId: 'h1', path: hostSide })).toMatchObject({
        code: 'EISDIR',
      });
      expect(
        await invoke('fs:readFileOnHost', { hostId: 'h1', path: join(hostSide, 'nope.py') }),
      ).toMatchObject({ code: 'ENOENT' });
    } finally {
      off();
      rmSync(hostSide, { recursive: true, force: true });
    }
  });

  it('refuses an untrusted sender, a bad or option-shaped host, a relative or NUL path', async () => {
    const off = setHostRuntimeLookup(() => localRuntime);
    try {
      const foreign = { url: 'https://evil.example' };
      expect(
        await handlers.get('fs:readFileOnHost')!(
          { senderFrame: foreign, sender: { mainFrame: foreign, id: 9 } },
          { hostId: 'h1', path: '/etc/hosts' },
        ),
      ).toMatchObject({ error: expect.any(String) });
      expect(
        await invoke('fs:readFileOnHost', { hostId: '-oProxyCommand=x', path: '/a' }),
      ).toMatchObject({ code: 'EINVAL' });
      expect(await invoke('fs:readFileOnHost', { hostId: 7, path: '/a' })).toMatchObject({
        code: 'EINVAL',
      });
      expect(
        await invoke('fs:readFileOnHost', { hostId: 'h1', path: 'site-packages/a.py' }),
      ).toMatchObject({ code: 'EINVAL' });
      expect(await invoke('fs:readFileOnHost', { hostId: 'h1', path: '/a\0b' })).toMatchObject({
        code: 'EINVAL',
      });
    } finally {
      off();
    }
    // A host this machine does not know.
    const none = setHostRuntimeLookup(() => null);
    try {
      expect(await invoke('fs:readFileOnHost', { hostId: 'h9', path: '/a' })).toMatchObject({
        code: 'EINVAL',
      });
    } finally {
      none();
    }
  });
});
