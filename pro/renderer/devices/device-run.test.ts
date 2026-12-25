import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getPane,
  initialLayout,
  paneOf,
  type WorkspaceLayout,
} from '@renderer/lib/workspace/layout';
import { workspaceReducer } from '@renderer/lib/workspace/reducer';
import { stubApi } from '@renderer/test-support';
import { deviceRunLine, deviceRunTarget, showDeviceTabActions } from './device-run';

const S = '11111111-1111-4111-8111-111111111111';
const IOS = 'ios:5A3F1C2E-8B4D-4E6F-9A1B-2C3D4E5F6A7B';
const apply = (layout: WorkspaceLayout, actions: ReturnType<typeof showDeviceTabActions>) =>
  actions.actions.reduce(workspaceReducer, layout);

afterEach(() => vi.restoreAllMocks());

describe('deviceRunLine', () => {
  it('sets the device for this run in front of the line', () => {
    expect(deviceRunLine('./gradlew :app:installDebug', 'emulator-5554')).toBe(
      'DOUBLE0_DEVICE=emulator-5554; ./gradlew :app:installDebug',
    );
    expect(deviceRunLine('x', '192.168.1.20:5555')).toBe('DOUBLE0_DEVICE=192.168.1.20:5555; x');
  });

  /**
   * The dock's shell outlives a run: a run with no device must clear the
   * last one, or the line would run on a device the session let go.
   */
  it('clears the device when there is none, and never splices a word a shell would read', () => {
    expect(deviceRunLine('x', null)).toBe('DOUBLE0_DEVICE=; x');
    for (const bad of ['a b', 'a;rm -rf ~', '$(id)', '`id`', "a'b", 'x'.repeat(121), ''])
      expect(deviceRunLine('x', bad)).toBe('DOUBLE0_DEVICE=; x');
  });
});

describe('deviceRunTarget', () => {
  it("asks main for the session's device of the row's platform", async () => {
    const runTarget = vi.fn(async () => ({ device: { id: IOS, nativeId: IOS.slice(4) } }));
    stubApi({ devices: { runTarget } });
    expect(await deviceRunTarget(S, { platform: 'ios', appId: 'com.acme.notes' })).toEqual({
      deviceId: IOS,
      nativeId: IOS.slice(4),
    });
    expect(runTarget).toHaveBeenCalledWith(S, 'ios');
  });

  it('answers no device when main refuses, fails or has none', async () => {
    for (const reply of [{ error: 'Untrusted sender' }, { device: null }, { device: { id: 7 } }]) {
      stubApi({ devices: { runTarget: vi.fn(async () => reply) } });
      expect(await deviceRunTarget(S, { platform: 'android' })).toEqual({
        deviceId: null,
        nativeId: null,
      });
    }
    stubApi({ devices: { runTarget: vi.fn(async () => Promise.reject(new Error('gone'))) } });
    expect((await deviceRunTarget(S, { platform: 'ios' })).deviceId).toBeNull();
  });
});

describe('showDeviceTabActions', () => {
  it('opens a device tab right of the front tab of the active pane', () => {
    const before = initialLayout(S, 'Claude Code', 'claude');
    const r = showDeviceTabActions(before, IOS, () => null, 'device-1');
    expect(r.added).toBe(true);
    const after = apply(before, r);
    expect(after.tabs['device-1']).toMatchObject({ kind: 'device', title: 'Device' });
    expect(paneOf(after, 'device-1')).toBe(before.activePaneId);
    const pane = getPane(after, before.activePaneId)!;
    expect(pane.tabs.indexOf('device-1')).toBe(pane.tabs.indexOf('conversation') + 1);
  });

  it('brings the tab already showing the device to the front instead of a second one', () => {
    const base = initialLayout(S, 'Claude Code', 'claude');
    const opened = apply(
      base,
      showDeviceTabActions(base, IOS, () => null, 'device-1'),
    );
    const back = workspaceReducer(opened, {
      type: 'setActiveTab',
      paneId: opened.activePaneId,
      tabId: 'conversation',
    });
    const deviceOf = (tabId: string): string | null => (tabId === 'device-1' ? IOS : null);
    const r = showDeviceTabActions(back, IOS, deviceOf, 'device-2');
    expect(r).toEqual({ actions: [{ type: 'showTab', tabId: 'device-1' }], added: false });
    expect(getPane(apply(back, r), back.activePaneId)?.activeTabId).toBe('device-1');
    // Another device gets a tab of its own.
    expect(showDeviceTabActions(back, 'ios:OTHER', deviceOf, 'device-2').added).toBe(true);
  });
});
