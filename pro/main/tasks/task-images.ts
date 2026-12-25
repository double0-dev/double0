import { app } from 'electron';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Storage for images attached to task cards. Only the metadata lives in the DB
 * (`task_images`); the bytes sit here, one folder per task:
 *
 *   <userData>/task-images/<taskId>/<imageId>.<png|jpg>
 *
 * The folder removal runs from Pro's delete cascade (pro/main/db/cascade.ts);
 * the `taskImages:*` handlers that store, serve and copy the bytes are in
 * task-images-ipc.ts.
 *
 * Every path is BUILT from a uuid and a fixed extension, never taken from the
 * renderer as a string, so a bad id can't escape the store - the ids are
 * shape-checked and anything else is refused.
 */

/** Extensions we store, and the mime each maps to. */
export const TASK_IMAGE_EXTENSIONS = { png: 'image/png', jpg: 'image/jpeg' } as const;
export type TaskImageExt = keyof typeof TASK_IMAGE_EXTENSIONS;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);
export const isTaskImageExt = (v: unknown): v is TaskImageExt =>
  typeof v === 'string' && Object.prototype.hasOwnProperty.call(TASK_IMAGE_EXTENSIONS, v);

/** Folder holding every task's images. */
const storeRoot = (): string => join(app.getPath('userData'), 'task-images');
export const taskDir = (taskId: string): string => join(storeRoot(), taskId);
export const imagePath = (taskId: string, imageId: string, ext: TaskImageExt): string =>
  join(taskDir(taskId), `${imageId}.${ext}`);

/**
 * Delete the whole image folder for each task (called when tasks are deleted -
 * see pro/main/db/cascade.ts). Best-effort: a task with no images has no
 * folder, and a failure here must never break the delete itself.
 */
export async function removeTaskImageDirs(taskIds: readonly string[]): Promise<void> {
  await Promise.all(
    taskIds.filter(isUuid).map((id) => rm(taskDir(id), { recursive: true, force: true })),
  );
}
