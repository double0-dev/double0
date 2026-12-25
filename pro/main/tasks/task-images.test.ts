import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The core half of the task image store: its layout and the folder removal a
 * task cascade runs (db/ipc.ts). The handlers that write the bytes are Pro's
 * (pro/main/tasks/task-images-ipc.ts), so the files are laid out by hand here.
 */

const { userData } = vi.hoisted(() => ({ userData: { dir: '' } }));
vi.mock('electron', () => ({ app: { getPath: () => userData.dir } }));

const { imagePath, isTaskImageExt, removeTaskImageDirs, taskDir } = await import('./task-images');

const TASK_A = '0b6c1f62-3c1e-4c6e-9d38-7f3b3e8a1c01';
const TASK_B = '1c7d2a73-4d2f-4d7f-8e49-8a4c4f9b2d02';
const IMG = '2d8e3b84-5e3a-4e8a-9f5a-9b5d5a0c3e03';

beforeEach(() => {
  userData.dir = mkdtempSync(join(tmpdir(), 'double0-task-store-'));
});
afterEach(() => rmSync(userData.dir, { recursive: true, force: true, maxRetries: 3 }));

const store = (taskId: string): string => {
  mkdirSync(taskDir(taskId), { recursive: true });
  const file = imagePath(taskId, IMG, 'png');
  writeFileSync(file, 'png');
  return file;
};

describe('the task image store', () => {
  it('lays a task image out under <userData>/task-images/<task>/<image>.<ext>', () => {
    expect(imagePath(TASK_A, IMG, 'jpg')).toBe(
      join(userData.dir, 'task-images', TASK_A, `${IMG}.jpg`),
    );
    expect(isTaskImageExt('png')).toBe(true);
    // Only the stored kinds - never a renderer-chosen suffix.
    expect(isTaskImageExt('svg')).toBe(false);
    expect(isTaskImageExt('toString')).toBe(false);
  });

  it("removes the deleted tasks' folders and leaves the others", async () => {
    const a = store(TASK_A);
    const b = store(TASK_B);
    await removeTaskImageDirs([TASK_A]);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(taskDir(TASK_A))).toBe(false);
    expect(existsSync(b)).toBe(true);
  });

  it('ignores an id that is no uuid, so a cascade can never reach outside the store', async () => {
    const b = store(TASK_B);
    await removeTaskImageDirs(['..', '../..', '', TASK_A]);
    expect(existsSync(b)).toBe(true);
    expect(existsSync(userData.dir)).toBe(true);
  });
});
