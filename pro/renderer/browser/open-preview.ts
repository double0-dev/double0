// Where a preview opened from a terminal lands:
// next to the terminal, never on top of it. Pure.

import { originOf } from '@renderer/lib/url';
import {
  CONVERSATION_TAB_ID,
  leafPanes,
  paneOf,
  type Edge,
  type NodeId,
  type WorkspaceLayout,
} from '@renderer/lib/workspace/layout';

export type PreviewPlacement = { paneId?: NodeId; split?: Edge };

/**
 * - a tab already on that server: `{}` (openBrowser reuses it);
 * - another pane next to the terminal's: a tab there;
 * - the terminal alone: a new split to its right.
 */
export function previewPlacement(
  layout: WorkspaceLayout,
  ptyId: string,
  url: string,
): PreviewPlacement {
  const origin = originOf(url);
  if (
    Object.values(layout.tabs).some(
      (t) => t.kind === 'browser' && t.url && originOf(t.url) === origin,
    )
  ) {
    return {};
  }
  // A chat agent (`chat:<session>`) has no terminal: beside its chat tab.
  const termTab =
    Object.values(layout.tabs).find((t) => t.ptyId === ptyId) ??
    (ptyId.startsWith('chat:') ? layout.tabs[CONVERSATION_TAB_ID] : undefined);
  const termPane = termTab ? paneOf(layout, termTab.id) : null;
  if (!termPane) return {};
  const other = leafPanes(layout).find((p) => p.id !== termPane);
  if (other) return { paneId: other.id };
  return { paneId: termPane, split: 'right' };
}

type OpenBrowser = (
  url?: string,
  opts?: { paneId?: NodeId; split?: Edge; newTab?: boolean },
) => void;

/** Open `url` beside the terminal `ptyId` shows in. */
export function openPreviewBeside(
  openBrowser: OpenBrowser,
  layout: WorkspaceLayout | undefined,
  ptyId: string,
  url: string,
): void {
  openBrowser(url, layout ? previewPlacement(layout, ptyId, url) : {});
}
