import { useRef } from 'react';
import './chat.css';
import { allTabs, paneOf, type NodeId, type WorkspaceLayout } from '@renderer/lib/workspace/layout';
import type { PaneRect } from '@renderer/lib/workspace/use-pane-rects';
import { cliViewKey } from './chat-store';
import { ChatView } from './chat-view';

/**
 * The chat layer: a chat session's `chat` tab,
 * and every shell tab shown as the chat view over its own `claude`
 * (`view: 'chat'` - the terminal keeps running underneath, covered),
 * absolutely positioned over its pane's measured rect - the same pattern as
 * the terminal and editor layers, so the view (scroll position, composer
 * draft) survives splits, moves and tab switches without remounting.
 *
 * A shell tab's chat view stays mounted (hidden) once shown, even after it is
 * flipped back to its terminal: remounting it meant reloading and re-rendering
 * the whole transcript on every chat ↔ terminal flip.
 */
export function ChatLayer({
  sessionId,
  hostId = null,
  layout,
  rects,
  version,
  isActiveSession,
  onActivatePane,
  onShowTerminal,
}: {
  sessionId: string | undefined;
  /** The session's host (its chat agent runs there), null = this machine. */
  hostId?: string | null;
  layout: WorkspaceLayout;
  rects: Map<NodeId, PaneRect>;
  /** Changes whenever rects change; presence in props re-renders this layer. */
  version: number;
  isActiveSession: boolean;
  onActivatePane: (paneId: NodeId) => void;
  /** Flip a shell tab shown as chat back to its terminal. */
  onShowTerminal: (tabId: string) => void;
}) {
  void version;
  const { activePaneId } = layout;
  // Shell tabs whose chat view has been shown: kept mounted while they show
  // their terminal. Closed tabs drop out below.
  const shownAsChat = useRef(new Set<string>());
  const tabs = allTabs(layout);
  const live = new Set<string>();
  for (const tab of tabs) {
    live.add(tab.id);
    if (tab.view === 'chat' && tab.ptyId) shownAsChat.current.add(tab.id);
  }
  for (const id of shownAsChat.current) if (!live.has(id)) shownAsChat.current.delete(id);
  return (
    <div className="pointer-events-none absolute inset-0">
      {tabs
        .filter(
          (tab) =>
            (tab.kind === 'chat' && !!sessionId) ||
            (!!tab.ptyId && shownAsChat.current.has(tab.id)),
        )
        .map((tab) => {
          const cli = tab.kind !== 'chat';
          // A shell tab showing its terminal: the chat stays mounted underneath, hidden.
          const shown = !cli || tab.view === 'chat';
          const paneId = paneOf(layout, tab.id);
          const pane = paneId ? layout.nodes[paneId] : undefined;
          const isActiveInPane = !!pane && pane.type === 'pane' && pane.activeTabId === tab.id;
          const visible = isActiveInPane && shown;
          const rect = paneId ? rects.get(paneId) : undefined;
          const style: React.CSSProperties = rect
            ? {
                left: rect.x,
                top: rect.y,
                width: rect.width,
                height: rect.height,
                display: visible ? 'block' : 'none',
                zIndex: visible ? 1 : 0,
              }
            : { display: 'none' };
          return (
            <div
              key={tab.id}
              className="pointer-events-auto absolute overflow-hidden bg-background"
              style={style}
              onPointerDown={() => paneId && onActivatePane(paneId)}
            >
              <ChatView
                sessionId={cli ? cliViewKey(tab.ptyId!) : sessionId!}
                hostId={cli ? null : hostId}
                tabId={tab.id}
                active={isActiveSession && visible && paneId === activePaneId}
                hidden={!shown}
                onShowTerminal={cli ? () => onShowTerminal(tab.id) : undefined}
              />
            </div>
          );
        })}
    </div>
  );
}
