import { useSyncExternalStore } from 'react';

/**
 * Settings → General → "Check for updates automatically". A boolean store in
 * the same localStorage pattern as the other settings (module state, `storage`
 * listener for torn-off windows, settings-transfer export/import). The
 * updater is the app's:
 * Pro mirrors this into main - which owns the check timers - at
 * startup and on every change (pro/renderer/updates/auto-check-mirror.ts).
 * The store itself never talks to main: it loads before the extension is
 * installed, so a push from here at boot would go nowhere.
 */

export type UpdateSettings = {
  /** Check the release feed on launch and every few hours. */
  autoCheck: boolean;
};

export const UPDATE_SETTINGS_KEY = 'double0-update-settings';

const DEFAULTS: UpdateSettings = { autoCheck: true };

function sanitize(raw: unknown): UpdateSettings {
  const r = raw as Record<string, unknown> | null;
  return { autoCheck: typeof r?.autoCheck === 'boolean' ? r.autoCheck : DEFAULTS.autoCheck };
}

function load(): UpdateSettings {
  if (typeof window === 'undefined') return sanitize(null);
  try {
    const raw = window.localStorage.getItem(UPDATE_SETTINGS_KEY);
    return sanitize(raw ? JSON.parse(raw) : null);
  } catch {
    return sanitize(null);
  }
}

let settings = load();
const listeners = new Set<(s: UpdateSettings) => void>();

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== UPDATE_SETTINGS_KEY) return;
    settings = load();
    for (const listener of listeners) listener(settings);
  });
}

export function getUpdateSettings(): UpdateSettings {
  return settings;
}

export function updateUpdateSettings(patch: Partial<UpdateSettings>): void {
  settings = sanitize({ ...settings, ...patch });
  try {
    window.localStorage.setItem(UPDATE_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Storage failure - the change still applies for this session.
  }
  for (const listener of listeners) listener(settings);
}

export function subscribeUpdateSettings(listener: (s: UpdateSettings) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useUpdateSettings(): UpdateSettings {
  return useSyncExternalStore(subscribeUpdateSettings, getUpdateSettings);
}
