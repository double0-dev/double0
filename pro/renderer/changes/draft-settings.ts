import { useSyncExternalStore } from 'react';

/**
 * Settings › Changes › DRAFTS: which
 * Claude model writes commit message drafts. Empty = the small default. The
 * same localStorage pattern as the other settings (module state, `storage`
 * fan-out to other windows, the settings document, Reset all settings).
 * Main validates the name again before it becomes an argument.
 */

export type DraftSettings = {
  /** A Claude model name or alias (`haiku`, `sonnet`); '' = the default. */
  model: string;
  /** Write a description under the summary (on by default). */
  description: boolean;
};

export const DRAFT_SETTINGS_KEY = 'double0-ship-drafts';

/** What main accepts as one argv element (draft-cli.ts › MODEL_RE). */
export const DRAFT_MODEL_RE = /^[\w.:/][\w.:/-]{0,63}$/;

const DEFAULTS: DraftSettings = { model: '', description: true };

function sanitize(raw: unknown): DraftSettings {
  const r = raw as Record<string, unknown> | null;
  const model = typeof r?.model === 'string' ? r.model.trim() : '';
  return {
    model: model === '' || DRAFT_MODEL_RE.test(model) ? model : DEFAULTS.model,
    description: typeof r?.description === 'boolean' ? r.description : DEFAULTS.description,
  };
}

function load(): DraftSettings {
  if (typeof window === 'undefined') return sanitize(null);
  try {
    const raw = window.localStorage.getItem(DRAFT_SETTINGS_KEY);
    return sanitize(raw ? JSON.parse(raw) : null);
  } catch {
    return sanitize(null);
  }
}

let settings = load();
const listeners = new Set<() => void>();

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== null && event.key !== DRAFT_SETTINGS_KEY) return;
    settings = load();
    for (const l of listeners) l();
  });
}

export function getDraftSettings(): DraftSettings {
  return settings;
}

export function updateDraftSettings(patch: Partial<DraftSettings>): void {
  settings = sanitize({ ...settings, ...patch });
  try {
    window.localStorage.setItem(DRAFT_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Unwritable storage - the change still applies in this window.
  }
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useDraftSettings(): DraftSettings {
  return useSyncExternalStore(subscribe, getDraftSettings);
}
