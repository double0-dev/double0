import { useCallback, useEffect, useState } from 'react';
import { ArrowUp, Folder, GitBranch, Loader2 } from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import { cn } from '@renderer/lib/utils';

type Listing = { path: string; entries: { name: string; isDir: boolean; isRepo?: boolean }[] };

/**
 * A folder on a remote host, for
 * Add project's "Run on: build-box": the host's daemon lists it
 * (`hosts.readDir`, folders only, checkouts marked) starting at its home. The
 * chosen path is the realpath the host answered - what a remote project
 * stores, so path → host resolution is exact.
 */
export function RemoteFolderPicker({
  hostId,
  onPick,
  onCancel,
}: {
  hostId: string;
  onPick: (path: string) => void;
  onCancel: () => void;
}) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const open = useCallback(
    async (path: string) => {
      setLoading(true);
      const res = await window.api?.hosts?.readDir(hostId, path);
      setLoading(false);
      if (!res || 'error' in res) {
        setError(res?.error ?? 'Could not list that folder');
        return;
      }
      setError(null);
      setListing(res);
    },
    [hostId],
  );

  useEffect(() => {
    void open('~');
  }, [open]);

  const parent =
    listing && listing.path !== '/' ? listing.path.replace(/\/[^/]+\/?$/, '') || '/' : null;

  return (
    <div
      data-testid="remote-folder-picker"
      className="flex flex-col gap-2 rounded-md border border-border bg-input p-2"
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-label="Up one folder"
          disabled={!parent || loading}
          onClick={() => parent && void open(parent)}
          className="flex size-6 items-center justify-center rounded text-foreground-muted hover:bg-muted disabled:opacity-40"
        >
          <ArrowUp className="size-3.5" />
        </button>
        <span className="min-w-0 flex-1 truncate font-mono text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground">
          {listing?.path ?? '~'}
        </span>
        {loading && <Loader2 className="size-3.5 animate-spin text-foreground-muted" />}
      </div>
      <div className="max-h-48 overflow-y-auto">
        {error && (
          <p className="px-1 py-2 text-[length:calc(11px*var(--ui-font-scale,1))] text-destructive">
            {error}
          </p>
        )}
        {listing?.entries
          .filter((e) => e.isDir)
          .map((e) => (
            <button
              key={e.name}
              type="button"
              onClick={() => void open(`${listing.path === '/' ? '' : listing.path}/${e.name}`)}
              className={cn(
                'flex w-full items-center gap-2 rounded px-1.5 py-1 text-left font-mono text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground hover:bg-muted',
              )}
            >
              <Folder className="size-3.5 shrink-0 text-primary" />
              <span className="min-w-0 flex-1 truncate">{e.name}</span>
              {e.isRepo && (
                <GitBranch
                  className="size-3 shrink-0 text-foreground-muted"
                  aria-label="git checkout"
                />
              )}
            </button>
          ))}
        {listing && listing.entries.every((e) => !e.isDir) && (
          <p className="px-1 py-2 text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
            No folders here
          </p>
        )}
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!listing}
          onClick={() => listing && onPick(listing.path)}
        >
          Use this folder
        </Button>
      </div>
    </div>
  );
}
