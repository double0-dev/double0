/**
 * Which Changes dock sections and LOCAL branch folders are collapsed, per
 * project (user request 2026-11-03: the state reset every time the tool or
 * the session view remounted). One machine-local localStorage map keyed by
 * project id - project ids are this machine's, like the TASKS view memory.
 * A project never touched here reads the design default (TAGS collapsed).
 */

import { useCallback } from 'react';
import { DEFAULT_SECTION_ORDER, type DockSectionId } from './dock-sections';
import { usePersistedState } from '@renderer/lib/use-persisted-state';

export const DOCK_COLLAPSE_KEY = 'double0-changes-collapsed';

export type DockCollapse = {
  sections: DockSectionId[];
  /** LOCAL folder paths (`feature`, `feature/ui`) the user closed. */
  folders: string[];
};

/** Sections the design collapses by default. */
export const DEFAULT_COLLAPSE: DockCollapse = { sections: ['tags'], folders: [] };

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string'))] : [];

function decodeEntry(v: unknown): DockCollapse | null {
  if (typeof v !== 'object' || v == null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  return {
    sections: strings(o.sections).filter((s): s is DockSectionId =>
      DEFAULT_SECTION_ORDER.includes(s as DockSectionId),
    ),
    folders: strings(o.folders),
  };
}

/** Parse the stored map; corrupt entries fall away (they reopen on defaults). */
export function decodeCollapseMap(raw: string | null): Record<string, DockCollapse> {
  try {
    const parsed: unknown = JSON.parse(raw ?? '');
    if (typeof parsed !== 'object' || parsed == null || Array.isArray(parsed)) return {};
    const out: Record<string, DockCollapse> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const entry = decodeEntry(v);
      if (entry) out[k] = entry;
    }
    return out;
  } catch {
    return {};
  }
}

const flip = <T>(list: readonly T[], item: T): T[] =>
  list.includes(item) ? list.filter((x) => x !== item) : [...list, item];

export function toggleSection(state: DockCollapse, id: DockSectionId): DockCollapse {
  return { ...state, sections: flip(state.sections, id) };
}

export function toggleFolder(state: DockCollapse, path: string): DockCollapse {
  return { ...state, folders: flip(state.folders, path) };
}

/**
 * The project's collapse state, live across every mounted dock (each session
 * view keeps its own). With no project the state still toggles - in memory
 * under an empty key, never written for a real project.
 */
export function useDockCollapse(
  projectId: string | null,
): [DockCollapse, (update: (prev: DockCollapse) => DockCollapse) => void] {
  const [map, setMap] = usePersistedState(DOCK_COLLAPSE_KEY, decodeCollapseMap, (v) =>
    JSON.stringify(v),
  );
  const key = projectId ?? '';
  const state = map[key] ?? DEFAULT_COLLAPSE;
  const update = useCallback(
    (fn: (prev: DockCollapse) => DockCollapse) =>
      setMap((prev) => ({ ...prev, [key]: fn(prev[key] ?? DEFAULT_COLLAPSE) })),
    [key, setMap],
  );
  return [state, update];
}
