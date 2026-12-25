import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '@main/ipc-util';
import type { HostFs, HostRuntime } from '@main/host-runtime';

/**
 * The task image store through the real ipcMain handlers (the git.test.ts
 * pattern) against a throwaway userData folder - and `taskImages:copyToDir`
 * into a remote worktree, which must go through the host's
 * files, never this machine's fs at the host's path.
 */

const { handlers, userData } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => unknown>(),
  userData: { dir: '' },
}));

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  app: { getPath: () => userData.dir },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      handlers.set(channel, fn);
    },
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

const { registerTaskImagesIpc } = await import('./task-images-ipc');
const { localRuntime, setRuntimeResolver } = await import('@main/host-runtime');

const mainFrame = { url: `${APP_ORIGIN}/index.html` };
const trusted = { senderFrame: mainFrame, sender: { mainFrame } };
const untrusted = { senderFrame: { url: 'https://evil.example' }, sender: { mainFrame: {} } };

const invoke = async <T>(channel: string, payload: unknown, event: unknown = trusted): Promise<T> =>
  (await handlers.get(channel)!(event, payload)) as T;

const TASK = '0b6c1f62-3c1e-4c6e-9d38-7f3b3e8a1c01';
const IMG_A = '1c7d2a73-4d2f-4d7f-8e49-8a4c4f9b2d02';
const IMG_B = '2d8e3b84-5e3a-4e8a-9f5a-9b5d5a0c3e03';
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const JPG = Uint8Array.from([0xff, 0xd8, 0xff, 4, 5, 6]);

let dispose: () => void;
let worktree: string;

beforeEach(async () => {
  userData.dir = mkdtempSync(join(tmpdir(), 'double0-task-images-'));
  worktree = mkdtempSync(join(tmpdir(), 'double0-task-wt-'));
  dispose = registerTaskImagesIpc();
  await invoke('taskImages:write', { taskId: TASK, imageId: IMG_A, ext: 'png', bytes: PNG });
  await invoke('taskImages:write', { taskId: TASK, imageId: IMG_B, ext: 'jpg', bytes: JPG });
});

afterEach(() => {
  dispose();
  rmSync(userData.dir, { recursive: true, force: true, maxRetries: 3 });
  rmSync(worktree, { recursive: true, force: true, maxRetries: 3 });
});

const files = [
  { imageId: IMG_A, ext: 'png', fileName: 'Login screen.png' },
  { imageId: IMG_B, ext: 'jpg', fileName: '../escape.jpg' },
];

describe('taskImages:copyToDir', () => {
  it('copies into .double0/task-images, numbered in board order, and ignores the folder', async () => {
    const res = await invoke<{ paths: string[] }>('taskImages:copyToDir', {
      taskId: TASK,
      destDir: worktree,
      files,
    });
    expect(res.paths).toEqual([
      '.double0/task-images/01-Login-screen.png',
      '.double0/task-images/02-escape.jpg',
    ]);
    expect(readFileSync(join(worktree, res.paths[0]))).toEqual(Buffer.from(PNG));
    expect(readFileSync(join(worktree, res.paths[1]))).toEqual(Buffer.from(JPG));
    expect(readFileSync(join(worktree, '.double0', '.gitignore'), 'utf8')).toBe('*\n');
  });

  it('skips an image whose stored file is gone - the launch goes on', async () => {
    await invoke('taskImages:remove', { taskId: TASK, imageId: IMG_A, ext: 'png' });
    const res = await invoke<{ paths: string[] }>('taskImages:copyToDir', {
      taskId: TASK,
      destDir: worktree,
      files,
    });
    expect(res.paths).toEqual(['.double0/task-images/02-escape.jpg']);
  });

  it('refuses an untrusted sender, a bad task id and a destination that is no absolute path', async () => {
    expect(
      await invoke('taskImages:copyToDir', { taskId: TASK, destDir: worktree, files }, untrusted),
    ).toEqual({ error: 'Untrusted sender' });
    expect(
      await invoke('taskImages:copyToDir', { taskId: '../x', destDir: worktree, files }),
    ).toEqual({ error: 'Invalid image reference' });
    for (const destDir of ['', 'relative/wt', '-rf', `${worktree}\0/x`, 42]) {
      expect(
        await invoke('taskImages:copyToDir', { taskId: TASK, destDir, files }),
        JSON.stringify(destDir),
      ).toEqual({ error: 'Invalid destination' });
    }
  });
});

describe('taskImages:copyToDir into a remote worktree', () => {
  /** An in-memory host: what main asked its files to do, by path. */
  function fakeHost(opts: { down?: boolean } = {}) {
    const written = new Map<string, Buffer>();
    const dirs: string[] = [];
    const fail = (): never => {
      throw Object.assign(new Error('Host is unreachable'), { code: 'EHOSTDOWN' });
    };
    const fs = {
      mkdir: (async (path: string) => {
        if (opts.down) fail();
        dirs.push(path);
        return undefined;
      }) as unknown as HostFs['mkdir'],
      writeFile: (async (path: string, data: string | Uint8Array) => {
        if (opts.down) fail();
        written.set(path, Buffer.from(data));
      }) as unknown as HostFs['writeFile'],
    } as Partial<HostFs> as HostFs;
    const runtime: HostRuntime = {
      ...localRuntime,
      fs,
      remote: { hostId: 'build-box', label: () => 'build-box' },
    };
    return { runtime, written, dirs };
  }

  const HOST_WT = '/home/emmaw/src/acme/.worktree/fix-login';

  it('writes through the host files with POSIX paths, never on this machine', async () => {
    const host = fakeHost();
    const restore = setRuntimeResolver((path) =>
      path?.startsWith('/home/emmaw/') ? host.runtime : localRuntime,
    );
    try {
      const res = await invoke<{ paths: string[] }>('taskImages:copyToDir', {
        taskId: TASK,
        destDir: HOST_WT,
        files,
      });
      expect(res.paths).toEqual([
        '.double0/task-images/01-Login-screen.png',
        '.double0/task-images/02-escape.jpg',
      ]);
      expect(host.dirs).toEqual([`${HOST_WT}/.double0/task-images`]);
      expect([...host.written.keys()]).toEqual([
        `${HOST_WT}/.double0/.gitignore`,
        `${HOST_WT}/.double0/task-images/01-Login-screen.png`,
        `${HOST_WT}/.double0/task-images/02-escape.jpg`,
      ]);
      // The bytes are the stored images, read from this machine's store.
      expect(host.written.get(`${HOST_WT}/.double0/task-images/01-Login-screen.png`)).toEqual(
        Buffer.from(PNG),
      );
    } finally {
      restore();
    }
    expect(existsSync('/home/emmaw/src/acme')).toBe(false);
  });

  it('says the host is unreachable (the prompt then names no images)', async () => {
    const host = fakeHost({ down: true });
    const restore = setRuntimeResolver((path) =>
      path?.startsWith('/home/emmaw/') ? host.runtime : localRuntime,
    );
    try {
      expect(
        await invoke('taskImages:copyToDir', { taskId: TASK, destDir: HOST_WT, files }),
      ).toEqual({ error: 'Host is unreachable' });
    } finally {
      restore();
    }
  });
});
