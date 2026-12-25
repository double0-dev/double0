import { useSyncExternalStore } from 'react';

/**
 * Which device each device tab shows:
 * device ids differ between computers, so the layout's tab holds
 * none - this machine remembers it by tab id. MACHINE_LOCAL
 * (pro/renderer/settings-keys.json), never exported.
 */

export const DEVICE_TABS_KEY = 'double0-device-tabs';
/** Remembered entries past this are dropped oldest first (closed tabs leave theirs behind). */
const CAP = 200;

type Store = Record<string, string>;

function read(): Store {
  try {
    const raw = window.localStorage.getItem(DEVICE_TABS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Store = {};
    for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') out[k] = v;
    return out;
  } catch {
    return {};
  }
}

let cache: Store | null = null;
const listeners = new Set<() => void>();

function current(): Store {
  cache ??= read();
  return cache;
}

function write(next: Store): void {
  const keys = Object.keys(next);
  if (keys.length > CAP) for (const k of keys.slice(0, keys.length - CAP)) delete next[k];
  cache = next;
  try {
    window.localStorage.setItem(DEVICE_TABS_KEY, JSON.stringify(next));
  } catch {
    // storage full or blocked: the tab shows its picker next time
  }
  for (const l of listeners) l();
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== DEVICE_TABS_KEY) return;
    cache = null;
    for (const l of listeners) l();
  });
}

export function deviceOfTab(tabId: string): string | null {
  return current()[tabId] ?? null;
}

export function setDeviceOfTab(tabId: string, deviceId: string | null): void {
  const next = { ...current() };
  delete next[tabId];
  if (deviceId) next[tabId] = deviceId;
  write(next);
}

export function useDeviceOfTab(tabId: string): string | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => deviceOfTab(tabId),
  );
}

/** Every remembered tab -> device, re-rendering on a change (the layer names its tabs from it). */
export function useDeviceTabs(): Readonly<Record<string, string>> {
  return useSyncExternalStore((l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  }, current);
}
