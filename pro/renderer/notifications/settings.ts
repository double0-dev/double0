import { useSyncExternalStore } from 'react';

/**
 * Notification settings (Settings → Notifications): desktop alerts + sounds fired
 * when a session needs your input or finishes (see notifications.ts).
 *
 * A tiny localStorage-backed store following the same pattern as the font stores
 * (module-level state, `storage` listener fanning changes to other windows). Read
 * with `useNotificationSettings()` in React or `getNotificationSettings()` outside
 * it; write with `updateNotificationSettings(patch)`.
 */

export type NotificationSoundId = 'chime' | 'ping' | 'pluck' | 'marimba';

/** Selectable alert sounds (synthesized in notifications.ts, no assets). */
export const NOTIFICATION_SOUNDS: { id: NotificationSoundId; label: string }[] = [
  { id: 'chime', label: 'Chime' },
  { id: 'ping', label: 'Ping' },
  { id: 'pluck', label: 'Pluck' },
  { id: 'marimba', label: 'Marimba' },
];

export type NotificationSettings = {
  /** Show an OS notification when a session needs input. */
  enabled: boolean;
  /** Play a sound when a session needs input. */
  soundEnabled: boolean;
  /** Which sound the needs-input alert plays. */
  sound: NotificationSoundId;
  /** Show an OS notification when a session finishes and is waiting for your reply. */
  finishedNotificationEnabled: boolean;
  /** Play a sound when a session finishes and is waiting for your reply. */
  finishedSoundEnabled: boolean;
  /** Which sound the finished alert plays (distinct from `sound` by default). */
  finishedSound: NotificationSoundId;
};

export const NOTIFICATION_SETTINGS_KEY = 'double0-notifications';

const DEFAULTS: NotificationSettings = {
  enabled: true,
  soundEnabled: true,
  sound: 'chime',
  finishedNotificationEnabled: true,
  finishedSoundEnabled: true,
  finishedSound: 'marimba',
};

function toSoundId(raw: unknown, fallback: NotificationSoundId): NotificationSoundId {
  return NOTIFICATION_SOUNDS.some((s) => s.id === raw) ? (raw as NotificationSoundId) : fallback;
}

function sanitize(raw: unknown): NotificationSettings {
  const r = raw as Record<string, unknown> | null;
  const soundEnabled =
    typeof r?.soundEnabled === 'boolean' ? r.soundEnabled : DEFAULTS.soundEnabled;
  return {
    enabled: typeof r?.enabled === 'boolean' ? r.enabled : DEFAULTS.enabled,
    soundEnabled,
    sound: toSoundId(r?.sound, DEFAULTS.sound),
    finishedNotificationEnabled:
      typeof r?.finishedNotificationEnabled === 'boolean'
        ? r.finishedNotificationEnabled
        : DEFAULTS.finishedNotificationEnabled,
    // Split out from the old shared `soundEnabled` - settings written before this
    // existed inherit their prior sound preference so behavior doesn't change.
    finishedSoundEnabled:
      typeof r?.finishedSoundEnabled === 'boolean' ? r.finishedSoundEnabled : soundEnabled,
    finishedSound: toSoundId(r?.finishedSound, DEFAULTS.finishedSound),
  };
}

function load(): NotificationSettings {
  if (typeof window === 'undefined') return sanitize(null);
  try {
    const raw = window.localStorage.getItem(NOTIFICATION_SETTINGS_KEY);
    return sanitize(raw ? JSON.parse(raw) : null);
  } catch {
    return sanitize(null);
  }
}

let settings = load();
const listeners = new Set<(s: NotificationSettings) => void>();

if (typeof window !== 'undefined') {
  // Settings edited in one window must reach the others (torn-off sessions); a
  // settings-transfer import also writes this key and dispatches `storage`.
  window.addEventListener('storage', (event) => {
    if (event.key !== NOTIFICATION_SETTINGS_KEY) return;
    settings = load();
    for (const listener of listeners) listener(settings);
  });
}

export function getNotificationSettings(): NotificationSettings {
  return settings;
}

export function updateNotificationSettings(patch: Partial<NotificationSettings>): void {
  settings = sanitize({ ...settings, ...patch });
  try {
    window.localStorage.setItem(NOTIFICATION_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Storage failure - the change still applies for this session.
  }
  for (const listener of listeners) listener(settings);
}

export function subscribeNotificationSettings(
  listener: (s: NotificationSettings) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useNotificationSettings(): NotificationSettings {
  return useSyncExternalStore(subscribeNotificationSettings, getNotificationSettings);
}
