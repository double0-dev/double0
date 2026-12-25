import { useContext, useEffect, useState, type ComponentPropsWithoutRef } from 'react';
import { ImageOff } from 'lucide-react';
import { imageMime } from '@renderer/lib/image-files';
import { WorkspaceLayoutContext } from '@renderer/lib/workspace/layout-context';
import { localImagePath } from './chat-markdown';

type ImgProps = ComponentPropsWithoutRef<'img'>;

/**
 * The `img` of a chat reply's Markdown (`chatMarkdownComponents`): a web or
 * inline image loads as is; a file the agent points at (a screenshot it took)
 * is read over the fs bridge - host-aware by path, like the image viewer - and
 * shown from a blob URL. A click opens it in an image tab. A file that cannot
 * be read shows its alt text and path, never Chromium's broken-image icon.
 */
export function ChatImage({ cwd, src, alt, title }: ImgProps & { cwd: string | null }) {
  const path = localImagePath(typeof src === 'string' ? src : undefined, cwd);
  if (!path) {
    return src ? (
      <img src={src} alt={alt} title={title} className="chat-image" />
    ) : (
      <Unavailable alt={alt} path={null} />
    );
  }
  return <LocalImage path={path} alt={alt} title={title} />;
}

function LocalImage({ path, alt, title }: { path: string; alt?: string; title?: string }) {
  const layout = useContext(WorkspaceLayoutContext);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const read = window.api?.fs?.readFileBinary;
    if (!read) {
      setFailed(true);
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    setFailed(false);
    setUrl(null);
    read(path).then(
      (res) => {
        if (cancelled) return;
        if (!res?.bytes) {
          setFailed(true);
          return;
        }
        objectUrl = URL.createObjectURL(
          new Blob([new Uint8Array(res.bytes)], { type: imageMime(path) }),
        );
        setUrl(objectUrl);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path]);

  if (failed) return <Unavailable alt={alt} path={path} />;
  // Hold the row's height steady-ish while the bytes come: no icon flash.
  if (!url) return <span className="chat-image-pending" aria-label={alt} />;
  const img = <img src={url} alt={alt} title={title ?? path} className="chat-image" />;
  if (!layout) return img;
  return (
    <button
      type="button"
      className="chat-image-open"
      title={title ?? path}
      onClick={() => layout.openFile(path)}
    >
      {img}
    </button>
  );
}

function Unavailable({ alt, path }: { alt?: string; path: string | null }) {
  return (
    <span
      className="inline-flex max-w-full items-center gap-1.5 rounded border border-border bg-surface px-2 py-0.5 align-middle text-foreground-muted"
      title={path ? `Could not read ${path}` : undefined}
    >
      <ImageOff className="size-3.5 shrink-0" />
      <span className="truncate">{alt || path || 'Image'}</span>
    </span>
  );
}
