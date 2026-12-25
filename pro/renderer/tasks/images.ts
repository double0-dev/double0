import { taskImagesCollection, type TaskImage } from '../db/collections';
import { compressImage, type CompressedImage } from '@renderer/lib/image-compress';
import { LOCAL_OWNER } from '@renderer/lib/local-user';
import { appendOrder } from './order';
import { extOf, type TaskImageRef } from './image-refs';

/**
 * Renderer side of task image attachments: turns a picked/pasted/dropped file
 * into stored bytes plus a `task_images` row, and reads stored images back as
 * blob URLs for the thumbnails.
 *
 * The details dialog only COMMITS on Save, like every other field it holds, so
 * an added image lives as a {@link PendingImage} (compressed, previewable, not
 * yet on disk) until then - and a removal is just an id in a list until then
 * too. {@link commitTaskImages} applies both.
 */

export const refOfStored = (image: TaskImage): TaskImageRef => ({
  imageId: image.id,
  ext: extOf(image),
  fileName: image.fileName,
});

export const refOfPending = (image: PendingImage): TaskImageRef => ({
  imageId: image.id,
  ext: image.ext,
  fileName: image.fileName,
});

/** An image added in the dialog but not yet written to disk. */
export type PendingImage = CompressedImage & {
  /** The id it will be stored under, minted up front so previews are keyable. */
  id: string;
  /** Object URL for the thumbnail; revoked by {@link revokePending}. */
  previewUrl: string;
};

/**
 * Validate + shrink one file and hold it in memory for preview. Throws
 * `ImageRejected` (message safe to show) when the file isn't usable.
 */
export async function prepareImage(blob: Blob, name: string): Promise<PendingImage> {
  const compressed = await compressImage(blob, name);
  // The preview comes from the COMPRESSED bytes, so what the user sees in the
  // strip is exactly what gets stored and handed to the agent.
  const previewUrl = URL.createObjectURL(
    new Blob([compressed.bytes], { type: compressed.mimeType }),
  );
  return { ...compressed, id: crypto.randomUUID(), previewUrl };
}

/** Release preview URLs for images that were never committed (Cancel, or removal). */
export function revokePending(images: readonly PendingImage[]): void {
  for (const image of images) URL.revokeObjectURL(image.previewUrl);
}

/**
 * Apply a dialog's image edits to a task: write + insert the added ones, delete
 * the removed ones (row and file). Returns the number of adds that failed, so
 * the caller can surface a partial failure rather than silently dropping them.
 *
 * `existing` is the task's already-stored images - used only to continue their
 * sort order, so new thumbnails land at the end of the strip.
 */
export async function commitTaskImages(
  taskId: string,
  {
    added,
    removed,
    existing,
  }: {
    added: readonly PendingImage[];
    removed: readonly TaskImage[];
    existing: readonly TaskImage[];
  },
): Promise<{ failed: number }> {
  let failed = 0;

  const kept = existing.filter((image) => !removed.some((r) => r.id === image.id));
  let order = appendOrder(kept);
  for (const image of added) {
    const res = await window.api?.taskImages?.write({
      taskId,
      imageId: image.id,
      ext: image.ext,
      bytes: image.bytes,
    });
    // No row without a file: a failed write leaves nothing behind to point at.
    if (!res || res.error) {
      failed += 1;
      continue;
    }
    const now = new Date();
    taskImagesCollection.insert({
      id: image.id,
      taskId,
      fileName: image.fileName,
      mimeType: image.mimeType,
      byteSize: image.bytes.byteLength,
      width: image.width,
      height: image.height,
      sortOrder: order,
      ownerId: LOCAL_OWNER,
      createdAt: now,
      updatedAt: now,
    });
    order += 1;
  }

  for (const image of removed) {
    taskImagesCollection.delete(image.id);
    // Best-effort: a file that's already gone still leaves the row deleted.
    void window.api?.taskImages?.remove({
      taskId,
      imageId: image.id,
      ext: extOf(image),
    });
  }

  revokePending(added);
  return { failed };
}

/**
 * Read a stored image back as an object URL. Returns null when the file is gone
 * (an interrupted write, a hand-cleaned userData dir) so the caller can show a
 * placeholder instead of a broken image. The caller owns the URL and must
 * revoke it.
 */
export async function loadTaskImageUrl(image: TaskImage): Promise<string | null> {
  const res = await window.api?.taskImages?.read({
    taskId: image.taskId,
    imageId: image.id,
    ext: extOf(image),
  });
  if (!res?.bytes) return null;
  return URL.createObjectURL(new Blob([new Uint8Array(res.bytes)], { type: image.mimeType }));
}
