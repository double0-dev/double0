import { useSyncExternalStore } from 'react';

/**
 * Settings › General › Workspace: whether double0's own browser tabs and
 * device tab are on. Off, a link opens in the system browser and the device
 * tab is gone. A store in the usual pattern (module state, `storage` fan-out,
 * the settings document, Reset all settings), mirrored into main
 * (pro/main/builtin-tools.ts) on boot and on every change - main refuses
 * `d0 browser` / `d0 device` and stops offering run rows on a device.
 *
 * A window reads the switches once, when it boots (`bootBuiltinTools`): the
 * renderer extension's slots are fixed for a window's life (their hooks run
 * on every render alike), so a change applies when the window reloads.
 */
export type BuiltinToolsSettings = {
  /** Browser tabs inside double0; off = links open in the system browser. */
  browser: boolean;
  /** The device tab (iOS simulators, Android devices). */
  devices: boolean;
  /**
   * Usage insights: the agents' logs indexed into costs (sidebar rows, the
   * status bar, the Overview's Insights, budgets). Off, main indexes and
   * records nothing and every surface is gone - live, no reload.
   */
  insights: boolean;
};

export const BUILTIN_TOOLS_KEY = 'double0-builtin-tools';

export const BUILTIN_TOOLS_DEFAULTS: BuiltinToolsSettings = {
  browser: true,
  devices: true,
  insights: true,
};

export function decodeBuiltinTools(raw: unknown): BuiltinToolsSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    browser: typeof r.browser === 'boolean' ? r.browser : BUILTIN_TOOLS_DEFAULTS.browser,
    devices: typeof r.devices === 'boolean' ? r.devices : BUILTIN_TOOLS_DEFAULTS.devices,
    insights: typeof r.insights === 'boolean' ? r.insights : BUILTIN_TOOLS_DEFAULTS.insights,
  };
}

function load(): BuiltinToolsSettings {
  if (typeof window === 'undefined') return BUILTIN_TOOLS_DEFAULTS;
  try {
    const raw = window.localStorage.getItem(BUILTIN_TOOLS_KEY);
    return decodeBuiltinTools(raw ? JSON.parse(raw) : null);
  } catch {
    return BUILTIN_TOOLS_DEFAULTS;
  }
}

let settings = load();
// What this window booted with - the slots it registered.
const atBoot = settings;
const listeners = new Set<(s: BuiltinToolsSettings) => void>();

function pushToMain(): void {
  void window.api?.builtinTools?.set?.({
    browser: settings.browser,
    devices: settings.devices,
    insights: settings.insights,
  });
}

function emit(): void {
  for (const listener of listeners) listener(settings);
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    // `null` = storage cleared (Reset all settings replays one per key).
    if (event.key !== BUILTIN_TOOLS_KEY && event.key !== null) return;
    settings = load();
    pushToMain();
    emit();
  });
  // Main starts from its persisted copy; tell it this window's truth.
  pushToMain();
}

/** The switches this window booted with: what its extension slots registered. */
export function bootBuiltinTools(): BuiltinToolsSettings {
  return atBoot;
}

export function getBuiltinTools(): BuiltinToolsSettings {
  return settings;
}

export function updateBuiltinTools(patch: Partial<BuiltinToolsSettings>): void {
  settings = decodeBuiltinTools({ ...settings, ...patch });
  try {
    window.localStorage.setItem(BUILTIN_TOOLS_KEY, JSON.stringify(settings));
  } catch {
    // Storage failure - the change still applies for this run and reaches main.
  }
  pushToMain();
  emit();
}

export function subscribeBuiltinTools(listener: (s: BuiltinToolsSettings) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useBuiltinTools(): BuiltinToolsSettings {
  return useSyncExternalStore(subscribeBuiltinTools, getBuiltinTools);
}

/** Whether usage insights are on now (they follow the switch live). */
export function useInsightsEnabled(): boolean {
  return useSyncExternalStore(subscribeBuiltinTools, () => settings.insights);
}

/** For tests: re-read storage as a fresh window would. */
export function reloadBuiltinToolsForTest(): void {
  settings = load();
}
