import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';

/**
 * The features' own settings, carried by core's
 * settings document and cleared by its reset through the extension
 * (settingsDocSections, settingsStorageKeys).
 */

beforeEach(() => {
  window.localStorage.clear();
  stubApi();
});

async function fresh() {
  vi.resetModules();
  const { installRendererExtension } = await import('@renderer/lib/extension/registry');
  const doc = await import('./settings-doc');
  installRendererExtension({
    railTools: [],
    settingsDocSections: doc.proSettingsDocSections,
    settingsStorageKeys: doc.proSettingsStorageKeys,
  });
  return {
    transfer: await import('@renderer/lib/settings/settings-transfer'),
    reset: await import('@renderer/lib/settings/settings-reset'),
    updates: await import('./updates/settings'),
  };
}

describe('Pro settings in the settings document', () => {
  it('collects, validates and applies the update switch', async () => {
    const t = await fresh();
    const doc = t.transfer.collectAppSettings();
    expect(doc.updates).toEqual({ autoCheck: true });
    const checked = t.transfer.validateAppSettings({
      ...doc,
      updates: { autoCheck: false },
    });
    expect(checked.errors).toBeUndefined();
    t.transfer.applyAppSettings(checked.doc!);
    expect(t.updates.getUpdateSettings().autoCheck).toBe(false);
  });

  // Settings files exported before 0.9 carry a crash-report switch.
  it('imports an older file with a section that is gone', async () => {
    const t = await fresh();
    const { doc, errors } = t.transfer.validateAppSettings({
      ...t.transfer.collectAppSettings(),
      crashReports: { enabled: true },
      updates: { autoCheck: false },
    });
    expect(errors).toBeUndefined();
    t.transfer.applyAppSettings(doc!);
    expect(t.updates.getUpdateSettings().autoCheck).toBe(false);
  });

  it('names a broken switch by its section', async () => {
    const t = await fresh();
    const bad = t.transfer.validateAppSettings({
      ...t.transfer.collectAppSettings(),
      updates: { autoCheck: 'yes' },
    });
    expect(bad.errors?.some((e) => e.startsWith('updates.autoCheck'))).toBe(true);
  });

  // Reset clears every carried key - Pro's are declared beside its code.
  it('is cleared by Reset all settings', async () => {
    const t = await fresh();
    t.updates.updateUpdateSettings({ autoCheck: false });
    t.reset.resetAppSettings();
    expect(window.localStorage.getItem('double0-update-settings')).toBeNull();
    expect(t.updates.getUpdateSettings().autoCheck).toBe(true);
  });
});

describe('the Tasks, Changes and Commands dock sections', () => {
  // Without the key in the schema an import dropped it, and a machine set up
  // for a custom harness came back launching an empty custom command.
  it('round-trips the task card custom command and keeps it optional', async () => {
    const t = await fresh();
    const base = t.transfer.collectAppSettings();
    const withCustom = t.transfer.validateAppSettings({
      ...base,
      tasks: { defaultAgentId: 'custom', customCommand: 'my-agent {prompt}' },
    });
    expect(withCustom.errors).toBeUndefined();
    expect(withCustom.doc?.tasks).toEqual({
      defaultAgentId: 'custom',
      customCommand: 'my-agent {prompt}',
    });
    const older = t.transfer.validateAppSettings({ ...base, tasks: { defaultAgentId: 'codex' } });
    expect(older.errors).toBeUndefined();
    expect('customCommand' in (older.doc?.tasks as object)).toBe(false);
  });

  it('clamps a Commands dock size persisted out of range', async () => {
    window.localStorage.setItem('double0-commands-dock-height', '5000');
    window.localStorage.setItem('double0-commands-list-width', '5');
    const t = await fresh();
    expect(t.transfer.collectAppSettings().commandsDock).toEqual({ height: 720, listWidth: 200 });
  });

  it('reads back the diff style, dock size and Changes font it wrote', async () => {
    const t = await fresh();
    const { doc } = t.transfer.validateAppSettings({
      ...t.transfer.collectAppSettings(),
      changesView: { diffStyle: 'split' },
      commandsDock: { height: 400, listWidth: 420 },
      changes: { fontFamily: 'fira-code', fontSize: 10 },
    });
    t.transfer.applyAppSettings(doc!);
    const back = t.transfer.collectAppSettings();
    expect(back.changesView).toEqual({ diffStyle: 'split' });
    expect(back.commandsDock).toEqual({ height: 400, listWidth: 420 });
    expect(back.changes).toEqual({ fontFamily: 'fira-code', fontSize: 10 });
  });

  it('is cleared by Reset all settings', async () => {
    const t = await fresh();
    const { doc } = t.transfer.validateAppSettings({
      ...t.transfer.collectAppSettings(),
      changesView: { diffStyle: 'split' },
      commandsDock: { height: 400 },
    });
    t.transfer.applyAppSettings(doc!);
    t.reset.resetAppSettings();
    expect(window.localStorage.getItem('double0-changes-diff-style')).toBeNull();
    expect(window.localStorage.getItem('double0-commands-dock-height')).toBeNull();
  });
});

describe('the Notifications section', () => {
  // Same key and shape as before the split: a file exported by an older build
  // (notifications in core) must still bring the user's alert choices along.
  it('imports an older export and round-trips every switch', async () => {
    const t = await fresh();
    const notifications = await import('./notifications/settings');
    const { doc, errors } = t.transfer.validateAppSettings({
      ...t.transfer.collectAppSettings(),
      notifications: { enabled: false, soundEnabled: false, sound: 'ping' },
    });
    expect(errors).toBeUndefined();
    t.transfer.applyAppSettings(doc!);
    expect(notifications.getNotificationSettings()).toMatchObject({
      enabled: false,
      soundEnabled: false,
      sound: 'ping',
    });
    expect(t.transfer.collectAppSettings().notifications).toEqual(
      notifications.getNotificationSettings(),
    );
  });

  it('is cleared by Reset all settings', async () => {
    const t = await fresh();
    const notifications = await import('./notifications/settings');
    notifications.updateNotificationSettings({ enabled: false });
    t.reset.resetAppSettings();
    expect(window.localStorage.getItem('double0-notifications')).toBeNull();
    expect(notifications.getNotificationSettings().enabled).toBe(true);
  });
});

describe('machine-local Pro stores', () => {
  // An ssh alias is this laptop's: a settings file taken to another machine
  // must not carry it (remote sessions).
  it('never exports the hosts store', async () => {
    window.localStorage.setItem(
      'double0-hosts',
      JSON.stringify([{ id: 'h1', label: 'Build box', target: 'emmaw@build-box', port: null }]),
    );
    const t = await fresh();
    const exported = JSON.stringify(t.transfer.collectAppSettings());
    expect(exported).not.toContain('build-box');
    expect(exported).not.toContain('double0-hosts');
  });
});
