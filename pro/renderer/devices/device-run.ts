import { leafPanes, paneOf, type WorkspaceLayout } from '@renderer/lib/workspace/layout';
import type { WorkspaceAction } from '@renderer/lib/workspace/reducer';
import type { DetectedCommand } from '../../main/commands/command-detect';
import { DEVICE_TAB_KIND } from './device-kind';

/**
 * A detected run row on a device:
 * the Commands dock asks main which device the session runs on
 * (`devices:runTarget` - its active device of that platform, else a running
 * one), hands the line its native id in the shell variable `DOUBLE0_DEVICE`,
 * shows the device's tab and has its logs follow the app the row launches.
 *
 * The id rides as a shell variable set in front of the line, not in the
 * terminal's environment: the dock's shell outlives a run, and the session's
 * device may change between two runs - every run sets it again, empty when
 * there is none (the line then finds a device itself).
 */

export type RunDevice = NonNullable<DetectedCommand['device']>;

/** A UDID or an adb serial (`emulator-5554`, `192.168.1.20:5555`): nothing a shell reads. */
const NATIVE_ID = /^[A-Za-z0-9._:-]{1,120}$/;

/** The line the dock types: the device's native id first, then the row's command. */
export function deviceRunLine(command: string, nativeId: string | null): string {
  const id = nativeId && NATIVE_ID.test(nativeId) ? nativeId : '';
  return `DOUBLE0_DEVICE=${id}; ${command}`;
}

/** The device the session runs `device`'s row on, or nulls (no device tab, locked, none found). */
export async function deviceRunTarget(
  sessionId: string,
  device: RunDevice,
): Promise<{ deviceId: string | null; nativeId: string | null }> {
  const none = { deviceId: null, nativeId: null };
  const api = window.api?.devices;
  if (!api?.runTarget) return none;
  const r = await api.runTarget(sessionId, device.platform).catch(() => null);
  const d = r && 'device' in r ? r.device : null;
  if (!d || typeof d.id !== 'string' || typeof d.nativeId !== 'string') return none;
  return { deviceId: d.id, nativeId: d.nativeId };
}

/**
 * Show `deviceId` in the workspace, as a dev server's preview tab opens: the
 * tab already showing it comes to the front of its pane, else a new device
 * tab opens right of the active pane's front tab. `newTabId` names the tab
 * when one is added - the caller maps it to the device (device-tabs.ts)
 * before dispatching.
 */
export function showDeviceTabActions(
  layout: WorkspaceLayout,
  deviceId: string,
  deviceOf: (tabId: string) => string | null,
  newTabId: string,
): { actions: WorkspaceAction[]; added: boolean } {
  const existing = Object.values(layout.tabs).find(
    (t) => t.kind === DEVICE_TAB_KIND && paneOf(layout, t.id) && deviceOf(t.id) === deviceId,
  );
  if (existing) return { actions: [{ type: 'showTab', tabId: existing.id }], added: false };
  const active = layout.nodes[layout.activePaneId];
  const paneId = active?.type === 'pane' ? layout.activePaneId : leafPanes(layout)[0]?.id;
  if (!paneId) return { actions: [], added: false };
  const pane = layout.nodes[paneId];
  const at = pane?.type === 'pane' ? pane.tabs.indexOf(pane.activeTabId) : -1;
  return {
    actions: [
      {
        type: 'addTab',
        paneId,
        tab: { id: newTabId, kind: DEVICE_TAB_KIND, title: 'Device' },
        index: at >= 0 ? at + 1 : undefined,
      },
    ],
    added: true,
  };
}
