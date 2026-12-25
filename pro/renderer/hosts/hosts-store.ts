import { useSyncExternalStore } from 'react';
import { SETTINGS_APPLIED_EVENT } from '@renderer/lib/settings/settings-events';
import { registerHostSource } from '@renderer/lib/hosts/host-directory';
import type { HostConfigPayload } from '../../../src/preload/index';

/**
 * The servers sessions may run on:
 * an ssh alias or `user@host[:port]` with a label and two switches.
 * MACHINE_LOCAL (`settings-transfer.test.ts`): an ssh alias is this laptop's,
 * so an exported settings file never carries hosts.
 *
 * The settings-store pattern (module state + localStorage + `storage` fan-out
 * + SETTINGS_APPLIED_EVENT re-decode), mirrored to main with `hosts:sync` on
 * load and on every change - main connects them and owns what it learns
 * (lib/hosts/host-status.ts).
 */
export type Host = HostConfigPayload;

/**
 * The ssh target guard, the one main applies again before any argv
 * (main/hosts/ssh-target.ts - import-free, so the renderer loads it): an
 * alias or `user@host`, never `-`-first.
 */
import { isValidPort, isValidTarget } from '../../main/hosts/ssh-target';
import { features } from './features';

export { isValidPort, isValidTarget };

export const HOSTS_KEY = 'double0-hosts';
export const HOST_LABEL_MAX = 64;

/** One stored host, or null when it does not hold up (dropped, never repaired). */
export function sanitizeHost(raw: unknown): Host | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== 'object') return null;
  if (typeof r.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(r.id)) return null;
  if (typeof r.label !== 'string' || !r.label.trim() || r.label.length > HOST_LABEL_MAX)
    return null;
  if (!isValidTarget(r.target)) return null;
  const port = r.port ?? null;
  if (port !== null && !isValidPort(port)) return null;
  return {
    id: r.id,
    label: r.label.trim(),
    target: r.target,
    port: port as number | null,
    forwardAgent: r.forwardAgent === true,
    useInstalledNode: r.useInstalledNode === true,
    addedAt: typeof r.addedAt === 'number' ? r.addedAt : 0,
  };
}

export function sanitizeHosts(raw: unknown): Host[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Host[] = [];
  for (const item of raw) {
    const host = sanitizeHost(item);
    if (!host || seen.has(host.id)) continue;
    seen.add(host.id);
    out.push(host);
  }
  return out;
}

export type HostDraft = { label: string; target: string; port: string };

/**
 * What the Add host form says about its fields: each problem by field, or
 * none. The target is the ssh guard main applies too - never option-shaped.
 * `user@host:port` is accepted and split.
 */
export function validateHostDraft(
  draft: HostDraft,
):
  | { ok: true; target: string; port: number | null }
  | { ok: false; errors: Partial<Record<keyof HostDraft, string>> } {
  const errors: Partial<Record<keyof HostDraft, string>> = {};
  if (!draft.label.trim()) errors.label = 'Give the server a name';
  else if (draft.label.trim().length > HOST_LABEL_MAX)
    errors.label = 'Keep the name under 64 characters';
  let target = draft.target.trim();
  let port: number | null = null;
  // `user@host:2222` - a trailing numeric port (an IPv6 literal has more colons).
  const m = /^([^:]+):(\d+)$/.exec(target);
  if (m) {
    target = m[1];
    port = Number.parseInt(m[2], 10);
  }
  if (!target) errors.target = 'Enter an ssh alias or user@host';
  else if (target.startsWith('-') || !isValidTarget(target)) {
    errors.target = 'Use an ssh alias or user@host (letters, digits, dots, dashes)';
  }
  const portText = draft.port.trim();
  if (portText) {
    const n = Number(portText);
    if (!/^\d+$/.test(portText) || !isValidPort(n)) errors.port = 'A port is 1 to 65535';
    else port = n;
  } else if (m && !isValidPort(port)) errors.port = 'A port is 1 to 65535';
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, target, port };
}

function load(): Host[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(HOSTS_KEY);
    return sanitizeHosts(raw ? JSON.parse(raw) : []);
  } catch {
    return [];
  }
}

let hosts: Host[] = load();
const listeners = new Set<() => void>();

function pushToMain(): void {
  // Flag off: main never hears of a host, so nothing connects.
  if (!features.remoteSessions) return;
  void window.api?.hosts?.sync?.(hosts);
}

function changed(): void {
  pushToMain();
  for (const l of listeners) l();
}

function persist(): void {
  try {
    window.localStorage.setItem(HOSTS_KEY, JSON.stringify(hosts));
  } catch {
    // Storage failure - the change still applies for this window and reaches main.
  }
}

if (typeof window !== 'undefined') {
  const reread = (): void => {
    hosts = load();
    changed();
  };
  window.addEventListener('storage', (event) => {
    if (event.key === HOSTS_KEY || event.key === null) reread();
  });
  window.addEventListener(SETTINGS_APPLIED_EVENT, reread);
  // Main keeps no copy across launches: tell it the list as soon as a window boots.
  pushToMain();
}

export function getHosts(): Host[] {
  return hosts;
}

export function getHost(id: string | null | undefined): Host | null {
  return id ? (hosts.find((h) => h.id === id) ?? null) : null;
}

export function addHost(input: Omit<Host, 'id' | 'addedAt'>): Host {
  const host = sanitizeHost({ ...input, id: crypto.randomUUID(), addedAt: Date.now() });
  if (!host) throw new Error('invalid host');
  hosts = [...hosts, host];
  persist();
  changed();
  return host;
}

export function updateHost(id: string, patch: Partial<Omit<Host, 'id' | 'addedAt'>>): void {
  hosts = hosts.map((h) => (h.id === id ? (sanitizeHost({ ...h, ...patch }) ?? h) : h));
  persist();
  changed();
}

export function removeHost(id: string): void {
  hosts = hosts.filter((h) => h.id !== id);
  persist();
  changed();
}

export function subscribeHosts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useHosts(): Host[] {
  return useSyncExternalStore(subscribeHosts, getHosts);
}

// Core reads hosts through the directory (lib/hosts/host-directory.ts): this
// store is its source wherever it is loaded.
registerHostSource({ list: getHosts, subscribe: subscribeHosts });
