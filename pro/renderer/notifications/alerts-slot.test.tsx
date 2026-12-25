import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { stubApi } from '@renderer/test-support';
import {
  installRendererExtension,
  resetRendererExtensionForTest,
} from '@renderer/lib/extension/registry';
import { signalStatusChange } from '@renderer/lib/session/status-alerts';
import { SettingsDialog } from '@renderer/routes/_app/-components/settings/settings-dialog';
import { alertsSlot, notificationsSettingsSection } from './alerts-slot';

/**
 * Session alerts are Pro's (2026-11-08): core hands each status change to the
 * `alerts` slot and lists no Notifications section. These pin the official
 * build's half - the section still shows in Settings, and a status change
 * through core's seam still reaches the OS notification and its click.
 */

let clicked: ((id: string) => void) | null = null;
const show = vi.fn(async () => ({ ok: true as const }));

beforeEach(() => {
  window.localStorage.clear();
  clicked = null;
  show.mockClear();
  stubApi({
    notify: {
      show,
      openSystemSettings: vi.fn(async () => ({ ok: true as const })),
      onClicked: (cb: (id: string) => void) => {
        clicked = cb;
        return () => {};
      },
    },
  });
  installRendererExtension({
    railTools: [],
    alerts: alertsSlot,
    settingsSections: [notificationsSettingsSection],
  });
});

afterEach(() => resetRendererExtensionForTest());

describe('Settings › Notifications in the app', () => {
  it('is listed in the nav and shows the alert switches', () => {
    render(<SettingsDialog open onOpenChange={() => {}} initialSection="notifications" />);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getAllByText('Notifications').length).toBeGreaterThan(0);
    expect(within(dialog).getByText('WHEN A SESSION NEEDS INPUT')).toBeTruthy();
    expect(within(dialog).getByText('WHEN A SESSION FINISHES')).toBeTruthy();
    expect(within(dialog).getAllByText('Desktop notification')).toHaveLength(2);
  });
});

describe('the alerts slot', () => {
  it("turns core's status change into an OS notification whose click opens the session", () => {
    const activate = vi.fn();
    const detach = alertsSlot.attach(activate);
    signalStatusChange('s-waiting', 'active', 'needs-input');
    expect(show).toHaveBeenCalledWith('s-waiting', 'Session', 'Waiting for your input');
    clicked?.('s-waiting');
    expect(activate).toHaveBeenCalledWith('s-waiting');
    // Once the workspace goes, a late click opens nothing.
    detach();
    activate.mockClear();
    clicked?.('s-waiting');
    expect(activate).not.toHaveBeenCalled();
  });
});
