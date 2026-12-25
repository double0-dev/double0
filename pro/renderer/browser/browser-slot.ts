import { Globe } from 'lucide-react';
import { useMemo } from 'react';
import type { BrowserSlot, ProSettingsSection } from '@renderer/lib/extension/types';
import { addressParts } from '@renderer/lib/url';
import { BrowserLayer } from './browser-layer';
import { BrowserSettingsSection } from './browser-settings-section';
import { DEVICE_PRESETS } from './devices';
import { openPreviewBeside } from './open-preview';
import {
  needsForward,
  resolveServerUrl,
  sessionServers,
  trackServers,
  useServers,
} from './servers';
import { browserTabTitle } from './tab-title';
import { browserTab, focusedBrowserTab } from './tabs';
import { TerminalServerChip } from './terminal-server-chip';

/** Every terminal's servers, one URL per origin - the palette's Open rows. */
function useServerUrls(): string[] {
  const serverMap = useServers();
  return useMemo(() => {
    const seen = new Map<string, string>();
    for (const urls of serverMap.values())
      for (const u of urls) {
        const { origin } = addressParts(u);
        if (!seen.has(origin)) seen.set(origin, u);
      }
    return [...seen.values()];
  }, [serverMap]);
}

function useSessionServers(ptyIds: readonly string[], sessionId: string) {
  const serverMap = useServers();
  return useMemo(
    () => sessionServers(serverMap, ptyIds, sessionId),
    [serverMap, ptyIds, sessionId],
  );
}

/**
 * Browser tabs: the tab
 * kind's layer, the page controls and the dev-server surfaces.
 */
export const browserSlot: BrowserSlot = {
  // Every saved layout's browser tab carries this kind - never rename it.
  tabKind: 'browser',
  Layer: BrowserLayer,
  forward: (url) => (url && needsForward(url) ? resolveServerUrl(url) : null),
  navigate(tabId, url) {
    const live = browserTab(tabId);
    if (!live) return false;
    live.navigate(url);
    return true;
  },
  tabTitle: browserTabTitle,
  focusedTab: focusedBrowserTab,
  togglePick: (tabId) => browserTab(tabId)?.togglePick(),
  setDevice: (tabId, deviceId) => browserTab(tabId)?.setDevice(deviceId),
  devices: DEVICE_PRESETS,
  useServerUrls,
  useSessionServers,
  trackServers,
  TerminalChip: TerminalServerChip,
  openPreviewBeside,
};

/** Settings › Browser: whether agents may drive a project's browser tabs. */
export const browserSettingsSection: ProSettingsSection = {
  id: 'browser',
  label: 'Browser',
  icon: Globe,
  description:
    'Whether agents may drive a project’s browser tabs with d0 browser, per project. Leaving localhost always asks.',
  Body: BrowserSettingsSection,
};
