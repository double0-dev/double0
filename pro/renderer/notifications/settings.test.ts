import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NOTIFICATION_SETTINGS_KEY,
  NOTIFICATION_SOUNDS,
  type NotificationSettings,
} from './settings';

/**
 * The store reads localStorage once at import, so every test seeds storage and
 * then loads a fresh copy of the module.
 */
type Module = typeof import('./settings');

async function loadWith(stored: unknown): Promise<Module> {
  if (stored !== undefined) {
    window.localStorage.setItem(NOTIFICATION_SETTINGS_KEY, JSON.stringify(stored));
  }
  vi.resetModules();
  return import('./settings');
}

const DEFAULTS: NotificationSettings = {
  enabled: true,
  soundEnabled: true,
  sound: 'chime',
  finishedNotificationEnabled: true,
  finishedSoundEnabled: true,
  finishedSound: 'marimba',
};

beforeEach(() => {
  vi.resetModules();
});

describe('defaults', () => {
  it('alerts and sounds are on out of the box', async () => {
    const m = await loadWith(undefined);
    expect(m.getNotificationSettings()).toEqual(DEFAULTS);
  });

  it('every default sound id is a real sound', async () => {
    const m = await loadWith(undefined);
    const s = m.getNotificationSettings();
    const ids = NOTIFICATION_SOUNDS.map((x) => x.id);
    expect(ids).toContain(s.sound);
    expect(ids).toContain(s.finishedSound);
  });

  it('uses distinct sounds for needs-input and finished', async () => {
    const m = await loadWith(undefined);
    const s = m.getNotificationSettings();
    expect(s.sound).not.toBe(s.finishedSound);
  });
});

describe('reading stored settings', () => {
  it('restores a full stored blob', async () => {
    const stored: NotificationSettings = {
      enabled: false,
      soundEnabled: false,
      sound: 'ping',
      finishedNotificationEnabled: false,
      finishedSoundEnabled: false,
      finishedSound: 'pluck',
    };
    const m = await loadWith(stored);
    expect(m.getNotificationSettings()).toEqual(stored);
  });

  it('falls back per field, keeping the fields it can read', async () => {
    const m = await loadWith({ enabled: false, sound: 'not-a-sound' });
    expect(m.getNotificationSettings()).toMatchObject({
      enabled: false, // read
      sound: 'chime', // rejected → default
      soundEnabled: true, // absent → default
    });
  });

  it('survives corrupt JSON', async () => {
    window.localStorage.setItem(NOTIFICATION_SETTINGS_KEY, '{not json');
    vi.resetModules();
    const m = (await import('./settings')) as Module;
    expect(m.getNotificationSettings()).toEqual(DEFAULTS);
  });

  it('survives a non-object blob', async () => {
    const m = await loadWith('nope');
    expect(m.getNotificationSettings()).toEqual(DEFAULTS);
  });
});

describe('the finished-sound split migration', () => {
  it('inherits the old shared soundEnabled when it is off', async () => {
    // Settings written before finishedSoundEnabled existed carried one flag for
    // both alerts - muting must stay muted after the upgrade.
    const m = await loadWith({ enabled: true, soundEnabled: false, sound: 'ping' });
    expect(m.getNotificationSettings()).toMatchObject({
      soundEnabled: false,
      finishedSoundEnabled: false,
    });
  });

  it('inherits it when it is on', async () => {
    const m = await loadWith({ soundEnabled: true });
    expect(m.getNotificationSettings().finishedSoundEnabled).toBe(true);
  });

  it('prefers an explicit finishedSoundEnabled over the inherited value', async () => {
    const m = await loadWith({ soundEnabled: false, finishedSoundEnabled: true });
    expect(m.getNotificationSettings().finishedSoundEnabled).toBe(true);
  });
});

describe('the finished-notification addition', () => {
  it('defaults to on for settings written before it existed', async () => {
    // Unlike the sound split, there was no prior notification for finished
    // sessions to inherit from - the new alert simply arrives on, like the
    // needs-input one, regardless of the other toggles.
    const m = await loadWith({ enabled: false, finishedSoundEnabled: false });
    expect(m.getNotificationSettings().finishedNotificationEnabled).toBe(true);
  });

  it('keeps an explicit off', async () => {
    const m = await loadWith({ finishedNotificationEnabled: false });
    expect(m.getNotificationSettings().finishedNotificationEnabled).toBe(false);
  });
});

describe('updating', () => {
  it('applies a patch, persists it and notifies subscribers', async () => {
    const m = await loadWith(undefined);
    const seen: NotificationSettings[] = [];
    m.subscribeNotificationSettings((s) => seen.push(s));

    m.updateNotificationSettings({ sound: 'pluck' });

    expect(m.getNotificationSettings().sound).toBe('pluck');
    expect(seen).toHaveLength(1);
    expect(seen[0].sound).toBe('pluck');
    const raw = window.localStorage.getItem(NOTIFICATION_SETTINGS_KEY);
    expect(JSON.parse(raw!)).toMatchObject({ sound: 'pluck' });
  });

  it('leaves the other fields alone', async () => {
    const m = await loadWith(undefined);
    m.updateNotificationSettings({ enabled: false });
    expect(m.getNotificationSettings()).toEqual({ ...DEFAULTS, enabled: false });
  });

  it('sanitizes an invalid patch instead of storing it', async () => {
    const m = await loadWith(undefined);
    m.updateNotificationSettings({ sound: 'airhorn' as never });
    expect(m.getNotificationSettings().sound).toBe('chime');
  });

  it('stops notifying after unsubscribe', async () => {
    const m = await loadWith(undefined);
    const listener = vi.fn();
    const off = m.subscribeNotificationSettings(listener);
    off();
    m.updateNotificationSettings({ enabled: false });
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('cross-window sync', () => {
  it('re-reads and fans out when another window writes the key', async () => {
    const m = await loadWith(undefined);
    const listener = vi.fn();
    m.subscribeNotificationSettings(listener);

    // A `storage` event is what a torn-off window (or a settings import) causes.
    window.localStorage.setItem(
      NOTIFICATION_SETTINGS_KEY,
      JSON.stringify({ ...DEFAULTS, enabled: false }),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: NOTIFICATION_SETTINGS_KEY }));

    expect(m.getNotificationSettings().enabled).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('ignores writes to unrelated keys', async () => {
    const m = await loadWith(undefined);
    const listener = vi.fn();
    m.subscribeNotificationSettings(listener);

    window.dispatchEvent(new StorageEvent('storage', { key: 'double0-app-font' }));

    expect(listener).not.toHaveBeenCalled();
  });
});
