// "Open source" for a picked element: where
// its file is and where the editor tab goes. Pure.

import {
  leafPanes,
  paneInDirection,
  paneOf,
  type Edge,
  type NodeId,
  type WorkspaceLayout,
} from '@renderer/lib/workspace/layout';

/**
 * The file a pick's source names, as an absolute path inside the session's
 * folder - or null: no folder, a path outside it, or one climbing out
 * (`..`). A relative path is the dev server's, taken from the folder.
 */
export function sourceFilePath(file: string, folder: string | null): string | null {
  if (!folder || !file) return null;
  const base = folder.replace(/[\\/]+$/, '');
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
  const absolute = /^([\\/]|[A-Za-z]:[\\/])/.test(file);
  const rel = absolute
    ? file.startsWith(`${base}/`) || file.startsWith(`${base}\\`)
      ? file.slice(base.length + 1)
      : null
    : file.replace(/^\.[\\/]/, '');
  if (!rel || rel.split(/[\\/]/).some((seg) => seg === '..' || seg === '')) return null;
  return `${base}${sep}${rel.split(/[\\/]/).join(sep)}`;
}

/** `checkout-button.tsx:42` - what the link reads. */
export function sourceLabel(file: string, line: number): string {
  return `${file.split(/[\\/]/).pop() || file}:${line}`;
}

/**
 * Where a source opened from a browser tab goes: beside the page, never over
 * it - the pane to its left (else any other pane), or a new split on its left.
 */
export function sourcePlacement(
  layout: WorkspaceLayout,
  browserTabId: string,
): { paneId: NodeId; split?: Edge } | null {
  const pane = paneOf(layout, browserTabId);
  if (!pane) return null;
  const beside =
    paneInDirection(layout, pane, 'left') ?? leafPanes(layout).find((p) => p.id !== pane)?.id;
  return beside ? { paneId: beside } : { paneId: pane, split: 'left' };
}
