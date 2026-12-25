import { ipcMain } from 'electron';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { IpcRegistrar } from '@main/pro-ipc';
import { isTrustedSender } from '@main/ipc-util';
import { pathFor, runtimeFor, runtimeReady } from '@main/host-runtime';
import { TASK_IMAGE_EXTENSIONS, imagePath, isTaskImageExt, isUuid, taskDir } from './task-images';

/**
 * The Tasks board's image handlers:
 * store, serve, remove and copy the bytes behind `task_images` rows. The store
 * layout and the cascade's folder removal stay core (`@main/task-images`).
 * The renderer has already validated and shrunk the image (PNG/JPG, ≤1 MB - see
 * lib/image-compress.ts), so this module only stores, serves and copies bytes.
 */

const UNTRUSTED = { error: 'Untrusted sender' } as const;
const INVALID = { error: 'Invalid image reference' } as const;

/**
 * A hard ceiling on what we'll accept over IPC (4 MB). The renderer's own budget
 * is 1 MB; this is only a backstop against a runaway payload, not the product
 * rule (that one lives in lib/image-compress.ts so the UI can explain it).
 */
const MAX_BYTES = 4 * 1024 * 1024;

/**
 * Subfolder the images are copied into inside a session's working directory.
 * `.double0/.gitignore` holds a single `*`, so the folder ignores itself and its
 * whole content - the agent can read the files but `git status` stays clean and
 * nothing is written to the repo's tracked .gitignore.
 */
const WORKTREE_SUBDIR = '.double0/task-images';

/** Strip a user-supplied filename down to something safe to write. */
function safeFileName(name: unknown, fallback: string): string {
  const base = typeof name === 'string' ? name : '';
  const cleaned = base
    .replace(/[/\\]/g, '-')
    .replace(/[^\w.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+/, '')
    .slice(0, 80);
  return cleaned || fallback;
}

export function registerTaskImagesIpc(ipc: IpcRegistrar = ipcMain): () => void {
  // Store one already-compressed image and return nothing but success - the
  // renderer inserts the matching `task_images` row itself.
  ipc.handle(
    'taskImages:write',
    async (e, p: { taskId?: unknown; imageId?: unknown; ext?: unknown; bytes?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isUuid(p?.taskId) || !isUuid(p?.imageId) || !isTaskImageExt(p?.ext)) return INVALID;
      const bytes = p.bytes;
      if (!(bytes instanceof Uint8Array) && !(bytes instanceof ArrayBuffer)) {
        return { error: 'Image data must be binary' };
      }
      const buf = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
      if (buf.byteLength === 0) return { error: 'Image is empty' };
      if (buf.byteLength > MAX_BYTES) return { error: 'Image is too large to store' };
      try {
        await mkdir(taskDir(p.taskId), { recursive: true });
        await writeFile(imagePath(p.taskId, p.imageId, p.ext), buf);
        return { ok: true as const };
      } catch (err) {
        return { error: err instanceof Error ? err.message : 'Could not store the image' };
      }
    },
  );

  // Read one image back for a thumbnail / full-size preview. The renderer wraps
  // the bytes in a Blob URL (same pattern as the workspace image viewer).
  ipc.handle(
    'taskImages:read',
    async (e, p: { taskId?: unknown; imageId?: unknown; ext?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isUuid(p?.taskId) || !isUuid(p?.imageId) || !isTaskImageExt(p?.ext)) return INVALID;
      try {
        const buf = await readFile(imagePath(p.taskId, p.imageId, p.ext));
        return { bytes: buf, mimeType: TASK_IMAGE_EXTENSIONS[p.ext] };
      } catch (err) {
        return { error: err instanceof Error ? err.message : 'Could not read the image' };
      }
    },
  );

  // Remove a single image (the × on a thumbnail). Missing file = already gone.
  ipc.handle(
    'taskImages:remove',
    async (e, p: { taskId?: unknown; imageId?: unknown; ext?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isUuid(p?.taskId) || !isUuid(p?.imageId) || !isTaskImageExt(p?.ext)) return INVALID;
      try {
        await rm(imagePath(p.taskId, p.imageId, p.ext), { force: true });
        return { ok: true as const };
      } catch (err) {
        return { error: err instanceof Error ? err.message : 'Could not remove the image' };
      }
    },
  );

  // Copy a task's images into a session's working directory so the agent can
  // read them by relative path. Returns the paths it actually wrote, relative to
  // `destDir`, in the order given - the caller builds the prompt from these.
  // The destination is written on the machine it lives on: a
  // remote worktree's through its host's files - never with this machine's
  // fs at the host's path. The images themselves are read from this store.
  ipc.handle(
    'taskImages:copyToDir',
    async (e, p: { taskId?: unknown; destDir?: unknown; files?: unknown }) => {
      if (!isTrustedSender(e)) return UNTRUSTED;
      if (!isUuid(p?.taskId)) return INVALID;
      if (typeof p.destDir !== 'string' || !p.destDir || p.destDir.includes('\0')) {
        return { error: 'Invalid destination' };
      }
      if (!Array.isArray(p.files) || p.files.length === 0) return { paths: [] as string[] };
      await runtimeReady();
      const destDir = p.destDir;
      const path = pathFor(destDir);
      if (!path.isAbsolute(destDir)) return { error: 'Invalid destination' };
      const fs = runtimeFor(destDir).fs;
      const dir = path.join(destDir, WORKTREE_SUBDIR);
      try {
        await fs.mkdir(dir, { recursive: true });
        // Self-ignoring folder: `*` covers the .gitignore itself, so git sees
        // nothing here at all and the repo's own ignore rules stay untouched.
        await fs.writeFile(path.join(destDir, '.double0', '.gitignore'), '*\n');
        const paths: string[] = [];
        for (const [i, f] of (p.files as Record<string, unknown>[]).entries()) {
          if (!isUuid(f?.imageId) || !isTaskImageExt(f?.ext)) continue;
          // Numbered so the agent sees them in board order, and so two files
          // that share a name can't overwrite each other.
          const name = `${String(i + 1).padStart(2, '0')}-${safeFileName(f.fileName, `image.${f.ext}`)}`;
          let bytes: Buffer;
          try {
            bytes = await readFile(imagePath(p.taskId, f.imageId, f.ext));
          } catch {
            // A missing source file shouldn't sink the whole session launch -
            // the prompt simply won't mention that one.
            continue;
          }
          try {
            await fs.writeFile(path.join(dir, name), bytes);
          } catch (err) {
            // As before for one file that would not copy; a host that went
            // away ends the copy (below).
            if ((err as NodeJS.ErrnoException | null)?.code === 'EHOSTDOWN') throw err;
            continue;
          }
          paths.push(`${WORKTREE_SUBDIR}/${name}`);
        }
        return { paths };
      } catch (err) {
        // A host gone mid-copy: the prompt names no images (the launch goes on).
        if ((err as NodeJS.ErrnoException | null)?.code === 'EHOSTDOWN') {
          return { error: 'Host is unreachable' };
        }
        return { error: err instanceof Error ? err.message : 'Could not copy the images' };
      }
    },
  );

  return () => {
    for (const channel of [
      'taskImages:write',
      'taskImages:read',
      'taskImages:remove',
      'taskImages:copyToDir',
    ]) {
      ipc.removeHandler(channel);
    }
  };
}
