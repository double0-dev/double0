import { useSyncExternalStore } from 'react';
import type { UpdaterState } from '../../main/updater/updater-state';

/**
 * Renderer mirror of main's updater state (see src/main/updater.ts): one
 * snapshot per window, pulled once on first use and then pushed on every
 * transition. Settings → General's Updates row, the workspace banner and the
 * gear dot all read it through `useUpdaterState()`.
 *
 * Also owns the per-version banner dismissal - UI memory, kept in this window's
 * localStorage (machine-local, deliberately not part of settings export).
 */

export type { UpdaterState } from '../../main/updater/updater-state';

export const UPDATE_DISMISSED_KEY = 'double0-update-dismissed-version';

const EMPTY: UpdaterState = {
  phase: 'idle',
  current: '',
  info: null,
  checkedAt: null,
  progress: null,
  downloadedPath: null,
  error: null,
  autoCheck: true,
  installMode: 'manual',
};

let state: UpdaterState = EMPTY;
let primed = false;
const listeners = new Set<() => void>();

/**
 * An updater state from main, or nothing: a store that keeps whatever came
 * back hands its readers an object of the wrong shape - the usage store did,
 * and the window went down (2026-11-18).
 */
function isUpdaterState(value: unknown): value is UpdaterState {
  if (!value || typeof value !== 'object') return false;
  const v = value as Partial<Record<keyof UpdaterState, unknown>>;
  return typeof v.phase === 'string' && typeof v.current === 'string' && 'info' in v;
}

function emit(): void {
  for (const l of listeners) l();
}

/** Connect to the bridge on the first subscriber (no-op without window.api). */
function prime(): void {
  if (primed) return;
  primed = true;
  const bridge = window.api?.updater;
  if (!bridge) return;
  // Subscribe first, then ask for the snapshot: a transition pushed while the
  // snapshot is in flight is newer than the answer, so the late answer must
  // not overwrite it (it would regress the banner/row for a moment).
  let pushed = false;
  // Lives as long as the window - the store is module state, not a component.
  bridge.onState((s) => {
    if (!isUpdaterState(s)) return;
    pushed = true;
    state = s;
    emit();
  });
  void bridge.getState().then((s) => {
    if (isUpdaterState(s) && !pushed) {
      state = s;
      emit();
    }
  });
}

function subscribe(listener: () => void): () => void {
  prime();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getUpdaterState(): UpdaterState {
  prime();
  return state;
}

export function useUpdaterState(): UpdaterState {
  return useSyncExternalStore(subscribe, getUpdaterState, () => EMPTY);
}

// --- dismissal ---------------------------------------------------------------

let dismissedVersion: string | null = readDismissed();
const dismissListeners = new Set<() => void>();

function readDismissed(): string | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage.getItem(UPDATE_DISMISSED_KEY);
  } catch {
    return null;
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== UPDATE_DISMISSED_KEY) return;
    dismissedVersion = readDismissed();
    for (const l of dismissListeners) l();
  });
}

/** Hide the banner for `version` (it returns for the next release). */
export function dismissUpdateBanner(version: string): void {
  dismissedVersion = version;
  try {
    window.localStorage.setItem(UPDATE_DISMISSED_KEY, version);
  } catch {
    // Storage failure - still hidden for this session.
  }
  for (const l of dismissListeners) l();
}

export function useDismissedUpdateVersion(): string | null {
  return useSyncExternalStore(
    (l) => {
      dismissListeners.add(l);
      return () => dismissListeners.delete(l);
    },
    () => dismissedVersion,
    () => null,
  );
}

/** Phases that mean "there is a newer build" - what the banner and gear dot key on. */
export function hasPendingUpdate(s: UpdaterState): boolean {
  return s.phase === 'available' || s.phase === 'downloading' || s.phase === 'ready';
}

/**
 * `restart` mode, downloaded and handed over: the new build is being unpacked
 * and verified - too late to cancel, not yet ready to restart into.
 */
export function isPreparingInstall(s: UpdaterState): boolean {
  return s.installMode === 'restart' && s.phase === 'downloading' && s.progress?.percent === 100;
}

/** Banner visibility: a pending update the user hasn't dismissed for that version. */
export function isUpdateBannerVisible(s: UpdaterState, dismissed: string | null): boolean {
  return hasPendingUpdate(s) && s.info != null && s.info.version !== dismissed;
}

// --- formatting shared by the row and the banner ------------------------------

export function formatBytes(bytes: number | null | undefined): string | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  return mb < 100 ? `${mb.toFixed(mb < 10 ? 1 : 0)} MB` : `${Math.round(mb)} MB`;
}

/** "checked just now" / "checked 2 minutes ago" / "checked 3 hours ago". */
export function formatCheckedAgo(
  checkedAt: number | null,
  now: number = Date.now(),
): string | null {
  if (checkedAt == null) return null;
  const s = Math.max(0, Math.floor((now - checkedAt) / 1000));
  if (s < 45) return 'checked just now';
  const m = Math.round(s / 60);
  if (m < 60) return `checked ${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `checked ${h} hour${h === 1 ? '' : 's'} ago`;
  const d = Math.round(h / 24);
  return `checked ${d} day${d === 1 ? '' : 's'} ago`;
}

/** "released Aug 21, 2026" from the feed's ISO date, or null. */
export function formatReleased(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `released ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;
}

/** Remaining-time hint for the progress line, or null when unknowable. */
export function formatTimeLeft(
  received: number,
  total: number | null,
  startedAt: number,
  now: number = Date.now(),
): string | null {
  if (!total || received <= 0) return null;
  const elapsed = (now - startedAt) / 1000;
  if (elapsed < 2) return null;
  const rate = received / elapsed;
  const left = (total - received) / rate;
  if (!Number.isFinite(left)) return null;
  if (left < 60) return 'less than a minute left';
  const m = Math.round(left / 60);
  return m === 1 ? 'about a minute left' : `about ${m} minutes left`;
}
