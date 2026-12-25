import { useEffect, useRef } from 'react';
import { browserTab, tabOfGuest } from './tabs';
import { originOf } from '@renderer/lib/url';
import { browserTabKeyAction } from './tab-keys';
import { agentSessionsCollection } from '@renderer/lib/collections';
import { projectBrowserPolicy } from './project-browser';
import { DEVICE_PRESETS } from './devices';
import {
  agentNameFor,
  devicePresetFor,
  registerSessionBrowsers,
  sessionOfPty,
} from './agent-bridge';
import { openPreviewBeside, previewPlacement } from './open-preview';
import {
  allTabs,
  paneOf,
  type NodeId,
  type Tab,
  type WorkspaceLayout,
} from '@renderer/lib/workspace/layout';
import { useWorkspaceLayout } from '@renderer/lib/workspace/layout-context';
import type { PaneRect } from '@renderer/lib/workspace/use-pane-rects';
import { BrowserPage } from './browser-page';

/**
 * The browser layer: every browser tab's
 * page, absolutely positioned over its pane's measured rect - the editor
 * layer's pattern, so a page survives splits, moves and tab switches.
 *
 * A hidden tab is `visibility: hidden`, never `display: none`: a webview out
 * of layout stops painting and loses its size, and screenshots and device
 * emulation need both.
 */
/** A key a page handed back, replayed where the workspace listens. */
function replay(k: {
  code: string;
  key: string;
  meta: boolean;
  control: boolean;
  shift: boolean;
  alt: boolean;
}): void {
  window.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: k.key,
      code: k.code,
      metaKey: k.meta,
      ctrlKey: k.control,
      shiftKey: k.shift,
      altKey: k.alt,
      bubbles: true,
      cancelable: true,
    }),
  );
}

export function BrowserLayer({
  layout,
  rects,
  version,
  sessionId,
  cwd,
  isActiveSession,
  onActivatePane,
}: {
  layout: WorkspaceLayout;
  rects: Map<NodeId, PaneRect>;
  version: number;
  sessionId: string | null;
  cwd: string | null;
  isActiveSession: boolean;
  onActivatePane: (paneId: NodeId) => void;
}) {
  void version;
  const { openBrowser, dispatch, closeTab } = useWorkspaceLayout();
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const activeRef = useRef(isActiveSession);
  activeRef.current = isActiveSession;

  // `d0 browser` from one of this session's terminals: its tabs, or a new
  // one beside the terminal.
  useEffect(() => {
    if (!sessionId) return;
    const browserTabs = (): Tab[] => allTabs(layoutRef.current).filter((t) => t.kind === 'browser');
    return registerSessionBrowsers({
      sessionId,
      ownsPty: (ptyId) =>
        sessionOfPty(ptyId) === sessionId ||
        Object.values(layoutRef.current.tabs).some((t) => t.ptyId === ptyId),
      tabs: () =>
        browserTabs().map((t) => {
          const paneId = paneOf(layoutRef.current, t.id);
          const pane = paneId ? layoutRef.current.nodes[paneId] : undefined;
          return {
            tabId: t.id,
            guestId: browserTab(t.id)?.guestId() ?? null,
            url: t.url ?? '',
            title: t.title,
            shown: pane?.type === 'pane' && pane.activeTabId === t.id,
          };
        }),
      open: async (ptyId, url, newTab) => {
        const before = new Set(browserTabs().map((t) => t.id));
        if (!openBrowser) return { error: 'This window opens no browser tabs' };
        if (newTab) {
          // A placement for a page no tab shows yet: beside the terminal.
          const place = previewPlacement(layoutRef.current, ptyId, 'about:blank');
          openBrowser(url, { ...place, newTab: true });
        } else openPreviewBeside(openBrowser, layoutRef.current, ptyId, url);
        const origin = originOf(url);
        for (let i = 0; i < 100; i++) {
          await new Promise((r) => setTimeout(r, 100));
          const tabs = browserTabs();
          const tab =
            tabs.find((t) => !before.has(t.id)) ??
            (newTab ? undefined : tabs.find((t) => t.url && originOf(t.url) === origin));
          const guestId = tab ? browserTab(tab.id)?.guestId() : null;
          if (tab && guestId != null) return { tabId: tab.id, guestId };
        }
        return { error: 'the browser tab did not open' };
      },
      show: (tabId) => dispatch({ type: 'showTab', tabId }),
      close: (tabId) => closeTab(tabId),
      policy: () => projectBrowserPolicy(agentSessionsCollection.get(sessionId)?.projectId),
      device: (tabId, name) => {
        const preset = devicePresetFor(name);
        if (!preset)
          return {
            error: `no device "${name}" - ${DEVICE_PRESETS.map((d) => d.label).join(', ')} or off`,
          };
        const live = browserTab(tabId);
        if (!live) return { error: 'that tab is not loaded' };
        live.setDevice(preset.id);
        return { label: preset.label };
      },
      agentName: (ptyId) => agentNameFor(layoutRef.current.tabs, ptyId),
      ptyIds: () =>
        Object.values(layoutRef.current.tabs).flatMap((t) => (t.ptyId ? [t.ptyId] : [])),
    });
  }, [sessionId, openBrowser, dispatch, closeTab]);

  // Main routes a page's popups and the app shortcuts pressed inside it by
  // guest; the layer that owns that guest's tab answers.
  useEffect(() => {
    const offOpen = window.api?.browser?.onOpenTab?.((guestId, url) => {
      const tabId = tabOfGuest(guestId);
      if (!tabId || !layoutRef.current.tabs[tabId]) return;
      openBrowser?.(url, { paneId: paneOf(layoutRef.current, tabId) ?? undefined, newTab: true });
    });
    const offKey = window.api?.browser?.onKey?.((k) => {
      const tabId = tabOfGuest(k.guestId);
      // A page that is no browser tab (a file preview): the shortcut is still
      // the app's - replayed once, by the session on screen (review, 2026-10-06).
      if (!tabId) {
        if (activeRef.current) replay(k);
        return;
      }
      if (!layoutRef.current.tabs[tabId]) return;
      const action = browserTabKeyAction(k, navigator.platform.startsWith('Mac'));
      if (action === 'reload') {
        browserTab(tabId)?.reload();
        return;
      }
      if (action === 'address') {
        browserTab(tabId)?.focusAddress();
        return;
      }
      if (action === 'devtools') {
        const guest = browserTab(tabId)?.guestId();
        if (guest != null) void window.api?.browser?.devtools(guest);
        return;
      }
      // Everything else is the app's: replay it where the workspace listens.
      replay(k);
    });
    return () => {
      offOpen?.();
      offKey?.();
    };
  }, [openBrowser]);

  return (
    <div className="pointer-events-none absolute inset-0">
      {allTabs(layout)
        .filter((tab) => tab.kind === 'browser')
        .map((tab) => {
          const paneId = paneOf(layout, tab.id);
          const pane = paneId ? layout.nodes[paneId] : undefined;
          const shown = !!pane && pane.type === 'pane' && pane.activeTabId === tab.id;
          const rect = paneId ? rects.get(paneId) : undefined;
          // left/top, never a transform (see terminal-layer).
          const style: React.CSSProperties = rect
            ? {
                left: rect.x,
                top: rect.y,
                width: rect.width,
                height: rect.height,
                visibility: shown ? 'visible' : 'hidden',
                pointerEvents: shown ? 'auto' : 'none',
                zIndex: shown ? 1 : 0,
              }
            : { left: 0, top: 0, width: 1, height: 1, visibility: 'hidden', pointerEvents: 'none' };
          return (
            <div key={tab.id} className="absolute overflow-hidden" style={style}>
              <BrowserPage
                tab={tab}
                active={shown && isActiveSession && paneId === layout.activePaneId}
                sessionId={sessionId}
                cwd={cwd}
                onActivatePane={() => paneId && onActivatePane(paneId)}
              />
            </div>
          );
        })}
    </div>
  );
}
