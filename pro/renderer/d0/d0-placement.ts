// Where `d0 open` and `d0 tab new` put what they open:
// beside the agent, never in
// front of it. The keyboard stays where it is - with the agent's terminal, or
// wherever the user typed last - so nothing opened lands in the active pane's
// front (an editor there takes the focus as it shows) and the active pane
// never moves. Pure: the actions are dispatched as one batch by d0-bridge.ts.

import {
  leafPanes,
  nextShellTitle,
  paneOf,
  type NodeId,
  type Tab,
  type WorkspaceLayout,
} from '@renderer/lib/workspace/layout';
import type { WorkspaceAction } from '@renderer/lib/workspace/reducer';

/** The pane that shows terminal `ptyId`, if it is one of the layout's tabs. */
export function paneOfTerminal(layout: WorkspaceLayout, ptyId: string): NodeId | null {
  const tab = Object.values(layout.tabs).find((t) => t.ptyId === ptyId);
  return tab ? paneOf(layout, tab.id) : null;
}

const fileName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/**
 * Put the active pane and its front tab back as they were after `actions`
 * (adding a tab, or splitting, brings the new one to the front of its pane and
 * makes that pane active).
 */
function keepFocus(layout: WorkspaceLayout, touched: NodeId): WorkspaceAction[] {
  const keep = layout.activePaneId;
  const out: WorkspaceAction[] = [];
  const pane = layout.nodes[touched];
  if (pane?.type === 'pane' && pane.activeTabId)
    out.push({ type: 'setActiveTab', paneId: touched, tabId: pane.activeTabId });
  out.push({ type: 'setActivePane', paneId: keep });
  return out;
}

/**
 * Open `filePath` in an editor tab: shown in a pane that is neither the
 * caller's nor the active one (a new split right of the caller's pane when
 * there is none), so it is in sight and takes no keys. A tab already open on
 * the file is shown where it is - or split out beside, when it sits behind
 * the caller's terminal or in the active pane.
 */
export function openFileActions(
  layout: WorkspaceLayout,
  filePath: string,
  callerPtyId: string,
  mint: () => string,
): WorkspaceAction[] {
  const callerPane = paneOfTerminal(layout, callerPtyId);
  const avoid = new Set([layout.activePaneId, ...(callerPane ? [callerPane] : [])]);
  const anchor = callerPane ?? layout.activePaneId;
  const existing = Object.values(layout.tabs).find(
    (t) => t.kind === 'editor' && t.filePath === filePath && !t.hostId,
  );
  if (existing) {
    const at = paneOf(layout, existing.id);
    if (!at) return [];
    if (!avoid.has(at)) return [{ type: 'showTab', tabId: existing.id }];
    const pane = layout.nodes[at];
    // Already in front where the user is (or alone in its pane): leave it.
    if (pane?.type !== 'pane' || pane.activeTabId === existing.id || pane.tabs.length < 2)
      return [];
    return [
      {
        type: 'split',
        targetPaneId: at,
        edge: 'right',
        tabId: existing.id,
        newPaneId: mint(),
        splitId: mint(),
      },
      ...keepFocus(layout, at),
    ];
  }
  const tab: Tab = { id: mint(), kind: 'editor', title: fileName(filePath), filePath };
  const other = leafPanes(layout).find((p) => !avoid.has(p.id));
  // Shown in front of that pane; only the active pane goes back.
  if (other)
    return [
      { type: 'addTab', paneId: other.id, tab },
      { type: 'setActivePane', paneId: layout.activePaneId },
    ];
  return [
    {
      type: 'splitNewTerminal',
      paneId: anchor,
      edge: 'right',
      tab,
      newPaneId: mint(),
      splitId: mint(),
    },
    ...keepFocus(layout, anchor),
  ];
}

/**
 * Open a terminal tab under `ptyId`: added behind the caller's terminal (in
 * its pane, else the active pane), not brought to the front - the user sees
 * it in the tab strip and opens it when they want to. Its shell starts all
 * the same.
 */
export function openTabActions(
  layout: WorkspaceLayout,
  tab: { ptyId: string; title: string },
  callerPtyId: string,
  mint: () => string,
): WorkspaceAction[] {
  const paneId = paneOfTerminal(layout, callerPtyId) ?? layout.activePaneId;
  const pane = layout.nodes[paneId];
  const at = pane?.type === 'pane' ? pane.tabs.length : undefined;
  const added: Tab = {
    id: mint(),
    kind: 'terminal',
    title: nextShellTitle(layout.tabs, tab.title || 'Terminal'),
    ptyId: tab.ptyId,
  };
  return [{ type: 'addTab', paneId, tab: added, index: at }, ...keepFocus(layout, paneId)];
}

/**
 * Open a tab that holds no shell (an extension tab kind, e.g. a device tab)
 * behind the caller's terminal - added to its pane, never brought to the
 * front, the active pane put back
 * (a verb never moves the keyboard).
 */
export function openKindTabActions(
  layout: WorkspaceLayout,
  tab: Tab,
  callerPtyId: string,
): WorkspaceAction[] {
  const paneId = paneOfTerminal(layout, callerPtyId) ?? layout.activePaneId;
  const pane = layout.nodes[paneId];
  const at = pane?.type === 'pane' ? pane.tabs.length : undefined;
  return [{ type: 'addTab', paneId, tab, index: at }, ...keepFocus(layout, paneId)];
}
