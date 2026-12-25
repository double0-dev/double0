import { ipcRenderer } from 'electron';

/** Extension a task image is stored under - the only two formats we accept. */
type TaskImageExt = 'png' | 'jpg';

/**
 * On-disk store for images attached to task cards (see pro/main/tasks/task-images-ipc.ts).
 * The DB only holds metadata; these move the bytes. `ext` is 'png' | 'jpg' and,
 * with the ids, is all main uses to build a path - nothing else crosses.
 * `copyToDir` drops a task's images into a session's working directory (under a
 * self-ignoring `.double0/`) and returns their paths relative to it, which is
 * what the launch prompt points the agent at.
 */
export const taskImagesBridge = {
  write: (p: {
    taskId: string;
    imageId: string;
    ext: TaskImageExt;
    bytes: Uint8Array;
  }): Promise<{ ok?: true; error?: string }> => ipcRenderer.invoke('taskImages:write', p),
  read: (p: {
    taskId: string;
    imageId: string;
    ext: TaskImageExt;
  }): Promise<{ bytes?: Uint8Array; mimeType?: string; error?: string }> =>
    ipcRenderer.invoke('taskImages:read', p),
  remove: (p: {
    taskId: string;
    imageId: string;
    ext: TaskImageExt;
  }): Promise<{ ok?: true; error?: string }> => ipcRenderer.invoke('taskImages:remove', p),
  copyToDir: (p: {
    taskId: string;
    destDir: string;
    files: { imageId: string; ext: TaskImageExt; fileName: string }[];
  }): Promise<{ paths?: string[]; error?: string }> =>
    ipcRenderer.invoke('taskImages:copyToDir', p),
};
