import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IpcRegistrar } from '@main/pro-ipc';
import { isTrustedSender } from '@main/ipc-util';

/**
 * Settings › General › Built-in tools: whether double0's own browser tabs and
 * device tab are on. Off, links open in the OS browser and the device tab is
 * gone (the renderer's slots, read when a window boots); here main refuses
 * `d0 browser` / `d0 device` and stops offering detected run rows on a device.
 * The renderer's store (`double0-builtin-tools`) mirrors the switches on boot
 * and on every change; they are persisted so a `d0` call made before any
 * window booted (a daemon terminal after a relaunch) reads the user's choice.
 */
export type BuiltinTools = { browser: boolean; devices: boolean; insights: boolean };

export const BUILTIN_TOOLS_DEFAULTS: BuiltinTools = {
  browser: true,
  devices: true,
  insights: true,
};

export const BUILTIN_TOOLS_FILE = 'builtin-tools.json';

const CHANNELS = ['builtinTools:set'] as const;

/** A stored or sent value → the switches; anything missing or malformed is on. */
export function decodeBuiltinTools(raw: unknown): BuiltinTools {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    browser: typeof r.browser === 'boolean' ? r.browser : BUILTIN_TOOLS_DEFAULTS.browser,
    devices: typeof r.devices === 'boolean' ? r.devices : BUILTIN_TOOLS_DEFAULTS.devices,
    insights: typeof r.insights === 'boolean' ? r.insights : BUILTIN_TOOLS_DEFAULTS.insights,
  };
}

/** Whether `raw` is a full, well-formed switches object (what the IPC accepts). */
function isBuiltinTools(raw: unknown): raw is BuiltinTools {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.browser === 'boolean' &&
    typeof r.devices === 'boolean' &&
    typeof r.insights === 'boolean' &&
    Object.keys(r).every((k) => k === 'browser' || k === 'devices' || k === 'insights')
  );
}

let state: BuiltinTools = BUILTIN_TOOLS_DEFAULTS;
let statePath: string | null = null;
const changeListeners = new Set<(next: BuiltinTools) => void>();

/** Every change of the switches main takes (usage insights start and stop on it). */
export function onBuiltinToolsChanged(listener: (next: BuiltinTools) => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

/** The switches in force. */
export function builtinTools(): BuiltinTools {
  return state;
}

/**
 * The `d0` refusal for a namespace whose built-in tool is off, else null
 * (exit 2, like a project switch's refusal).
 */
export function builtinToolRefusal(namespace: string): string | null {
  if (namespace === 'browser' && !state.browser)
    return 'the built-in browser is turned off (double0 Settings › General › Built-in browser) - links open in the system browser';
  if (namespace === 'device' && !state.devices)
    return 'the device tab is turned off (double0 Settings › General › Device tab)';
  return null;
}

function readState(path: string): BuiltinTools {
  try {
    return decodeBuiltinTools(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return BUILTIN_TOOLS_DEFAULTS;
  }
}

/** Load the persisted switches and register `builtinTools:set`. */
export function registerBuiltinToolsIpc(ipc: IpcRegistrar, userData: string): () => void {
  statePath = join(userData, BUILTIN_TOOLS_FILE);
  state = readState(statePath);
  ipc.handle('builtinTools:set', (event, value: unknown) => {
    if (!isTrustedSender(event)) return { error: 'Untrusted sender' };
    if (!isBuiltinTools(value))
      return { error: 'Expected { browser, devices, insights } booleans' };
    const before = state;
    state = { browser: value.browser, devices: value.devices, insights: value.insights };
    if (statePath) {
      try {
        writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });
      } catch (err) {
        console.error('[builtin-tools] could not save:', err);
      }
    }
    if (
      before.browser !== state.browser ||
      before.devices !== state.devices ||
      before.insights !== state.insights
    )
      for (const listener of changeListeners) listener(state);
    return { ok: true as const };
  });
  return () => {
    for (const channel of CHANNELS) ipc.removeHandler(channel);
  };
}

/** For tests: back to the defaults, nothing persisted. */
export function resetBuiltinToolsForTest(): void {
  state = BUILTIN_TOOLS_DEFAULTS;
  statePath = null;
  changeListeners.clear();
}
