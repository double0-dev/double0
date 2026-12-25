import { useEffect, useState } from 'react';
import { FileWarning, ImageOff, Loader2 } from 'lucide-react';
import { useGit } from './git-context';
import { imageMime } from '@renderer/lib/image-files';
import { cn, joinPath } from '@renderer/lib/utils';
import type { ImageDiffSpec, ImageSide } from './changes-diff';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

type PaneStatus = 'loading' | 'ready' | 'error';

/**
 * One side of the comparison: reads the image bytes (a working-tree file over
 * the fs bridge, or a git blob via `git show`) and shows them through a blob URL
 * - the renderer can't load `file://`. Mirrors the editor's ImageViewer; the
 * only difference is where the bytes come from.
 */
function ImagePane({
  source,
  label,
  tone,
  mime,
}: {
  source: ImageSide;
  label: string;
  tone: 'del' | 'add';
  mime: string | undefined;
}) {
  const git = useGit();
  const cwd = git.cwd;
  const [url, setUrl] = useState<string | null>(null);
  const [byteSize, setByteSize] = useState(0);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [status, setStatus] = useState<PaneStatus>('loading');
  const [errorMsg, setErrorMsg] = useState('');
  // Bumped by the file-watch subscription to re-read a working-tree image after
  // an on-disk edit (git blobs are immutable, so their panes never re-read).
  const [reloadTick, setReloadTick] = useState(0);

  // A stable key so the loader effect re-runs only when the actual source moves,
  // not on every render (the source object identity changes each render).
  const sourceKey = source.kind === 'git' ? `git:${source.spec}` : `wt:${source.path}`;

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setStatus('loading');
    const fs = window.api?.fs;
    const load: Promise<{ bytes?: Uint8Array; error?: string; code?: string }> =
      source.kind === 'worktree'
        ? cwd && fs?.readFileBinary
          ? fs.readFileBinary(joinPath(cwd, source.path))
          : Promise.resolve({ error: 'Image preview runs in the double0 desktop app.' })
        : git.loadBlobBytes(source.spec);
    void load.then((res) => {
      if (cancelled) return;
      if (res.error || !res.bytes) {
        setErrorMsg(res.error ?? 'This image could not be loaded.');
        setStatus('error');
        return;
      }
      // Re-wrap: the IPC-delivered Uint8Array types as ArrayBufferLike-backed,
      // which BlobPart rejects.
      objectUrl = URL.createObjectURL(new Blob([new Uint8Array(res.bytes)], { type: mime }));
      setByteSize(res.bytes.byteLength);
      setDims(null);
      setUrl(objectUrl);
      setStatus('ready');
    });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
    // git.loadBlobBytes is stable per repo; sourceKey captures the source.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey, reloadTick, cwd, mime]);

  // Live-reload a working-tree image edited on disk (same watch feed the editor
  // and the diff use); git blobs don't change under an open view.
  useEffect(() => {
    if (source.kind !== 'worktree' || !cwd) return;
    const fs = window.api?.fs;
    if (!fs?.onChanged) return;
    const abs = joinPath(cwd, source.path);
    return fs.onChanged((_root, paths) => {
      if (paths.includes(abs)) setReloadTick((t) => t + 1);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey, cwd]);

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border px-3">
        <span
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            tone === 'del' ? 'bg-destructive' : 'bg-success',
          )}
        />
        <span className="font-sans text-[length:calc(11px*var(--ui-font-scale,1))] font-medium text-foreground-muted">
          {label}
        </span>
        <div className="min-w-0 flex-1" />
        {status === 'ready' && (
          <span className="shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
            {dims && `${dims.w}×${dims.h} · `}
            {formatBytes(byteSize)}
          </span>
        )}
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
        {status === 'loading' ? (
          <Loader2 className="size-3.5 animate-spin text-foreground-muted" />
        ) : status === 'error' ? (
          <div className="flex flex-col items-center gap-2 px-4 text-center">
            <FileWarning className="size-5 text-foreground-subtle" />
            <p className="max-w-xs text-xs text-foreground-muted">{errorMsg}</p>
          </div>
        ) : (
          <img
            src={url ?? undefined}
            alt={label}
            onLoad={(e) =>
              setDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })
            }
            className="max-h-full max-w-full object-contain"
          />
        )}
      </div>
    </div>
  );
}

/**
 * The Changes view's picture preview: shown instead of a text diff when the
 * selected file is an image. A modified image shows before → after side by
 * side; an add or delete shows the single version that exists.
 */
export function ChangesImageDiff({ image, path }: { image: ImageDiffSpec; path: string }) {
  const mime = imageMime(path);
  const both = image.before != null && image.after != null;

  if (!image.before && !image.after) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-center">
        <ImageOff className="size-5 text-foreground-subtle" />
        <p className="text-xs text-foreground-muted">No image version to preview.</p>
      </div>
    );
  }

  return (
    <div className="flex h-full w-full min-h-0">
      {image.before && (
        <ImagePane
          source={image.before}
          label={both ? 'Before' : 'Removed'}
          tone="del"
          mime={mime}
        />
      )}
      {both && <div className="w-px shrink-0 self-stretch bg-border" />}
      {image.after && (
        <ImagePane source={image.after} label={both ? 'After' : 'Added'} tone="add" mime={mime} />
      )}
    </div>
  );
}
