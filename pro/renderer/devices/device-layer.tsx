import { useEffect } from 'react';
import type { BrowserLayerProps } from '@renderer/lib/extension/types';
import { allTabs, paneOf } from '@renderer/lib/workspace/layout';
import { useWorkspaceLayout } from '@renderer/lib/workspace/layout-context';
import { useDeviceList } from './device-list';
import { useDeviceTabs } from './device-tabs';
import { DeviceView } from './device-view';
import { DEVICE_TAB_KIND } from './device-kind';

/**
 * The device tabs' layer:
 * every device tab over its pane's measured rect with `left` / `top` (never a
 * fractional transform), the editor and page layers' pattern, so a tab keeps
 * its stream across splits and moves. A hidden tab is `visibility: hidden` and
 * stops its stream (DeviceView gets `shown: false`).
 */
export function DeviceLayer({
  layout,
  rects,
  version,
  sessionId,
  cwd,
  isActiveSession,
  onActivatePane,
}: BrowserLayerProps) {
  void version;
  const { dispatch } = useWorkspaceLayout();
  const tabDevices = useDeviceTabs();
  const devices = useDeviceList();
  // A device tab is named after its device ("iPhone 17 Pro", "Small Phone"):
  // two tabs both called "Device" told the user nothing.
  useEffect(() => {
    for (const tab of allTabs(layout)) {
      if (tab.kind !== DEVICE_TAB_KIND) continue;
      const id = tabDevices[tab.id];
      const name = id ? devices.list.find((d) => d.id === id)?.name : 'Device';
      if (name && name !== tab.title) dispatch({ type: 'setTabTitle', tabId: tab.id, title: name });
    }
  }, [layout, tabDevices, devices.list, dispatch]);
  return (
    <div className="pointer-events-none absolute inset-0">
      {allTabs(layout)
        .filter((tab) => tab.kind === DEVICE_TAB_KIND)
        .map((tab) => {
          const paneId = paneOf(layout, tab.id);
          const pane = paneId ? layout.nodes[paneId] : undefined;
          const shown = !!pane && pane.type === 'pane' && pane.activeTabId === tab.id;
          const rect = paneId ? rects.get(paneId) : undefined;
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
            <div key={tab.id} className="absolute overflow-hidden bg-surface" style={style}>
              <DeviceView
                tabId={tab.id}
                sessionId={sessionId}
                cwd={cwd}
                shown={shown && isActiveSession}
                active={shown && isActiveSession && paneId === layout.activePaneId}
                onActivatePane={() => paneId && onActivatePane(paneId)}
              />
            </div>
          );
        })}
    </div>
  );
}
