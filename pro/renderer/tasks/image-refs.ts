/**
 * Task image vocabulary of the Tasks board and its export / import
 * (pro/renderer/db/transfer.ts): a stored row's extension, the reference a
 * session launch copies, and the bridge to the image store.
 */
import type { TaskImage } from '../db/collections';

/** Storage extension for a stored row - mirrors the compressor's `ext`. */
export const extOf = (image: Pick<TaskImage, 'mimeType'>): 'png' | 'jpg' =>
  image.mimeType === 'image/png' ? 'png' : 'jpg';

/**
 * The minimum needed to locate a stored image on disk. Passed to a session
 * launch explicitly rather than re-read from the collection: the launch happens
 * in the same tick as the Save that inserted the rows, so a live query hasn't
 * caught up yet and would hand back a stale list.
 */
export type TaskImageRef = { imageId: string; ext: 'png' | 'jpg'; fileName: string };

type ImageAddress = { taskId: string; imageId: string; ext: 'png' | 'jpg' };

/** What the export / import reads off the image store (Settings › General). */
export type TaskImageStore = {
  read(p: ImageAddress): Promise<{ bytes?: Uint8Array; mimeType?: string; error?: string }>;
  write(p: ImageAddress & { bytes: Uint8Array }): Promise<{ ok?: true; error?: string }>;
};

/** The image store's bridge (Pro's preload). */
export const taskImageStore = (): TaskImageStore | undefined =>
  (window.api as unknown as { taskImages?: TaskImageStore } | undefined)?.taskImages;
