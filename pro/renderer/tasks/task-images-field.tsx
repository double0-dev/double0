import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ImagePlus, ImageOff, X } from 'lucide-react';
import { Label } from '@renderer/components/ui/label';
import type { TaskImage } from '../db/collections';
import { IMAGE_ACCEPT, formatBytes, MAX_IMAGE_BYTES } from '@renderer/lib/image-compress';
import { loadTaskImageUrl, type PendingImage } from './images';
import { cn } from '@renderer/lib/utils';

/**
 * The task-details "Images" strip:
 * thumbnails in board order,
 * then an add tile. Hovering a thumbnail dims it and reveals a × ; clicking one
 * opens it full size.
 *
 * Presentational - the dialog owns the add/remove state, because images commit
 * on Save along with the rest of the form.
 */

/** A thumbnail is either already stored (bytes on disk) or freshly added (in memory). */
export type StripItem =
  | { kind: 'stored'; id: string; image: TaskImage }
  | { kind: 'pending'; id: string; image: PendingImage };

export function TaskImagesField({
  items,
  dropActive,
  busy,
  error,
  onPick,
  onRemove,
}: {
  items: StripItem[];
  /** True while a file is being dragged over the dialog. */
  dropActive: boolean;
  /** True while a picked file is being shrunk. */
  busy: boolean;
  error: string | null;
  onPick: (files: FileList | null) => void;
  onRemove: (item: StripItem) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(null);

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <Label htmlFor="task-images-add">Images</Label>
        <span className="flex-1" />
        <span className="font-mono text-[length:calc(10.5px*var(--ui-font-scale,1))] text-foreground-subtle">
          {busy
            ? 'optimizing…'
            : `paste, drop or click · PNG/JPG · max ${formatBytes(MAX_IMAGE_BYTES)}`}
        </span>
      </div>

      <div
        className={cn(
          'flex flex-wrap items-center gap-2 rounded-md transition-colors',
          // While a drag is over the dialog the whole strip becomes the target,
          // so the drop doesn't have to be aimed at the small add tile.
          dropActive && 'bg-primary/10 outline-1 outline-primary',
        )}
      >
        {items.map((item) => (
          <Thumb
            key={item.id}
            item={item}
            onRemove={() => onRemove(item)}
            onOpen={(url, name) => setPreview({ url, name })}
          />
        ))}

        <input
          ref={inputRef}
          id="task-images-add"
          type="file"
          accept={IMAGE_ACCEPT}
          multiple
          className="hidden"
          onChange={(e) => {
            onPick(e.target.files);
            // Reset so picking the SAME file again still fires a change event.
            e.target.value = '';
          }}
        />
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          aria-label="Add images"
          className="flex size-14 shrink-0 flex-col items-center justify-center gap-1 rounded-md border border-border text-foreground-subtle transition-colors hover:border-border-strong hover:text-foreground"
        >
          <ImagePlus className="size-[15px]" />
          <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))]">add</span>
        </button>
      </div>

      {error && (
        <span className="font-mono text-[length:calc(10.5px*var(--ui-font-scale,1))] text-destructive">
          {error}
        </span>
      )}

      {preview && <ImageLightbox {...preview} onClose={() => setPreview(null)} />}
    </div>
  );
}

function Thumb({
  item,
  onRemove,
  onOpen,
}: {
  item: StripItem;
  onRemove: () => void;
  onOpen: (url: string, name: string) => void;
}) {
  const stored = item.kind === 'stored' ? item.image : null;
  // A pending image already has its object URL; a stored one is read from disk.
  const [url, setUrl] = useState<string | null>(
    item.kind === 'pending' ? item.image.previewUrl : null,
  );
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    if (!stored) return;
    let revoke: string | null = null;
    let cancelled = false;
    void loadTaskImageUrl(stored).then((next) => {
      if (cancelled) {
        if (next) URL.revokeObjectURL(next);
        return;
      }
      if (next) {
        revoke = next;
        setUrl(next);
      } else {
        setMissing(true);
      }
    });
    return () => {
      cancelled = true;
      if (revoke) URL.revokeObjectURL(revoke);
    };
  }, [stored]);

  const name = item.image.fileName;
  const size = item.kind === 'stored' ? item.image.byteSize : item.image.bytes.byteLength;

  return (
    <div className="group relative size-14 shrink-0">
      <button
        type="button"
        disabled={!url}
        onClick={() => url && onOpen(url, name)}
        title={`${name} · ${formatBytes(size)}`}
        className="size-full overflow-hidden rounded-md border border-border bg-surface"
      >
        {url ? (
          <img
            src={url}
            alt={name}
            className="size-full object-cover transition-opacity group-hover:opacity-55"
          />
        ) : (
          <span className="flex size-full items-center justify-center text-foreground-subtle">
            {missing && <ImageOff className="size-3.5" />}
          </span>
        )}
      </button>
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove ${name}`}
        className="absolute right-1 top-1 hidden size-4 items-center justify-center rounded-full border border-border-strong bg-black/70 text-white group-hover:flex"
      >
        <X className="size-[9px]" />
      </button>
    </div>
  );
}

/**
 * Full-size view of one thumbnail. A plain portal rather than a nested Radix
 * dialog - stacking a second dismissable layer inside the details dialog is the
 * exact shape that has frozen pointer events here before.
 */
function ImageLightbox({ url, name, onClose }: { url: string; name: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      // Swallow it, or the details dialog behind this closes at the same time.
      e.stopPropagation();
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return createPortal(
    <div
      role="presentation"
      onClick={onClose}
      className="fixed inset-0 z-[60] flex flex-col items-center justify-center gap-3 bg-black/80 p-10"
    >
      <img src={url} alt={name} className="max-h-full max-w-full rounded-md object-contain" />
      <span className="font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-white/70">
        {name}
      </span>
    </div>,
    document.body,
  );
}
