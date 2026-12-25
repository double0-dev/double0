import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

/**
 * The renderer's mirror of main's updater state: hydrated from the bridge on
 * first subscription, pushed on every transition; plus the per-version banner
 * dismissal and the formatting the row and banner share.
 */

type Listener = (s: unknown) => void;

function installBridge(initial: unknown) {
  const listeners = new Set<Listener>();
  const updater = {
    getState: vi.fn(async () => initial),
    onState: vi.fn((cb: Listener) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }),
    check: vi.fn(async () => ({ ok: true })),
    download: vi.fn(async () => ({ ok: true })),
    cancel: vi.fn(async () => ({ ok: true })),
    openInstaller: vi.fn(async () => ({ ok: true })),
    showInFinder: vi.fn(async () => ({ ok: true })),
    openWhatsNew: vi.fn(async () => ({ ok: true })),
    setAutoCheck: vi.fn(async () => ({ ok: true })),
    onOpenSettings: vi.fn(() => () => {}),
  };
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { updater } });
  return { updater, push: (s: unknown) => listeners.forEach((l) => l(s)) };
}

const AVAILABLE = {
  phase: 'available',
  current: '0.4.2',
  info: {
    version: '0.5.0',
    releaseDate: '2026-08-21',
    notes: [],
    file: { url: 'u', name: 'n', size: 88_080_384, sha512: null },
  },
  checkedAt: 1,
  progress: null,
  downloadedPath: null,
  error: null,
  autoCheck: true,
  installMode: 'manual',
};

describe('useUpdaterState', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('keeps the empty state when main answers something that is no updater state', async () => {
    // Kept as the state, every reader of `phase` / `info` reads garbage - the
    // usage store's twin of this took the window down (2026-11-18).
    const { push } = installBridge({ error: 'Untrusted sender' });
    const mod = await import('./update-store');
    const { result } = renderHook(() => mod.useUpdaterState());
    await act(async () => {});
    expect(result.current.phase).toBe('idle');
    act(() => push({ error: 'nope' }));
    expect(result.current.phase).toBe('idle');
    // A real state still lands after it.
    act(() => push(AVAILABLE));
    expect(result.current.phase).toBe('available');
  });

  it('hydrates from getState and follows pushed transitions', async () => {
    const { push } = installBridge(AVAILABLE);
    const mod = await import('./update-store');
    const { result } = renderHook(() => mod.useUpdaterState());
    // Synchronous first render is the empty snapshot; the bridge answer lands next.
    await act(async () => {});
    expect(result.current.phase).toBe('available');
    act(() =>
      push({
        ...AVAILABLE,
        phase: 'downloading',
        progress: { received: 1, total: 2, percent: 50 },
      }),
    );
    expect(result.current.phase).toBe('downloading');
    expect(result.current.progress?.percent).toBe(50);
  });

  it('stays on the empty snapshot without a bridge (plain browser)', async () => {
    Object.defineProperty(window, 'api', { configurable: true, writable: true, value: undefined });
    const mod = await import('./update-store');
    const { result } = renderHook(() => mod.useUpdaterState());
    await act(async () => {});
    expect(result.current.phase).toBe('idle');
  });

  it('a transition pushed while the snapshot is in flight wins over the late snapshot', async () => {
    let resolveSnapshot: (s: unknown) => void = () => {};
    const listeners = new Set<(s: unknown) => void>();
    const updater = {
      getState: vi.fn(() => new Promise((r) => (resolveSnapshot = r))),
      onState: vi.fn((cb: (s: unknown) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      }),
    };
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { updater },
    });
    const mod = await import('./update-store');
    const { result } = renderHook(() => mod.useUpdaterState());
    // Main pushes "available" before the getState() answer (an older "idle") lands.
    act(() => listeners.forEach((l) => l(AVAILABLE)));
    expect(result.current.phase).toBe('available');
    await act(async () => {
      resolveSnapshot({ ...AVAILABLE, phase: 'idle', info: null });
    });
    expect(result.current.phase).toBe('available');
  });
});

describe('banner visibility + dismissal', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('shows for available/downloading/ready and hides once dismissed for that version', async () => {
    installBridge(AVAILABLE);
    const mod = await import('./update-store');
    const s = AVAILABLE as unknown as import('./update-store').UpdaterState;
    expect(mod.isUpdateBannerVisible(s, null)).toBe(true);
    expect(mod.isUpdateBannerVisible({ ...s, phase: 'ready' }, null)).toBe(true);
    expect(mod.isUpdateBannerVisible({ ...s, phase: 'up-to-date', info: null }, null)).toBe(false);
    expect(mod.isUpdateBannerVisible(s, '0.5.0')).toBe(false);
    // A newer release than the dismissed one shows again.
    expect(
      mod.isUpdateBannerVisible({ ...s, info: { ...s.info!, version: '0.6.0' } }, '0.5.0'),
    ).toBe(true);
  });

  it('isPreparingInstall: only a restart-mode download at 100 % - the hand-over to the installer', async () => {
    installBridge(AVAILABLE);
    const mod = await import('./update-store');
    const s = AVAILABLE as unknown as import('./update-store').UpdaterState;
    const done = { received: 10, total: 10, percent: 100 };
    const half = { received: 5, total: 10, percent: 50 };
    const restart = { ...s, installMode: 'restart' as const, phase: 'downloading' as const };
    expect(mod.isPreparingInstall({ ...restart, progress: done })).toBe(true);
    expect(mod.isPreparingInstall({ ...restart, progress: half })).toBe(false);
    // A manual download at 100 % is verifying its checksum, not preparing an install.
    expect(mod.isPreparingInstall({ ...restart, installMode: 'manual', progress: done })).toBe(
      false,
    );
    expect(mod.isPreparingInstall({ ...restart, phase: 'ready', progress: done })).toBe(false);
  });

  it('persists the dismissal in localStorage and notifies the hook', async () => {
    installBridge(AVAILABLE);
    const mod = await import('./update-store');
    const { result } = renderHook(() => mod.useDismissedUpdateVersion());
    expect(result.current).toBeNull();
    act(() => mod.dismissUpdateBanner('0.5.0'));
    expect(result.current).toBe('0.5.0');
    expect(window.localStorage.getItem(mod.UPDATE_DISMISSED_KEY)).toBe('0.5.0');
  });
});

describe('formatting', () => {
  it('formatBytes', async () => {
    const { formatBytes } = await import('./update-store');
    expect(formatBytes(null)).toBeNull();
    expect(formatBytes(0)).toBeNull();
    expect(formatBytes(512 * 1024)).toBe('512 KB');
    expect(formatBytes(88_080_384)).toBe('84 MB');
    expect(formatBytes(5.5 * 1024 * 1024)).toBe('5.5 MB');
    expect(formatBytes(250 * 1024 * 1024)).toBe('250 MB');
  });
  it('formatCheckedAgo', async () => {
    const { formatCheckedAgo } = await import('./update-store');
    const now = 1_000_000_000;
    expect(formatCheckedAgo(null, now)).toBeNull();
    expect(formatCheckedAgo(now - 10_000, now)).toBe('checked just now');
    expect(formatCheckedAgo(now - 2 * 60_000, now)).toBe('checked 2 minutes ago');
    expect(formatCheckedAgo(now - 60_000, now)).toBe('checked 1 minute ago');
    expect(formatCheckedAgo(now - 3 * 3_600_000, now)).toBe('checked 3 hours ago');
    expect(formatCheckedAgo(now - 2 * 86_400_000, now)).toBe('checked 2 days ago');
  });
  it('formatTimeLeft needs a total and a couple of seconds of data', async () => {
    const { formatTimeLeft } = await import('./update-store');
    expect(formatTimeLeft(10, null, 0, 5_000)).toBeNull();
    expect(formatTimeLeft(10, 100, 0, 1_000)).toBeNull();
    // 10 bytes in 10s → 90 left at 1 B/s = 90s
    expect(formatTimeLeft(10, 100, 0, 10_000)).toBe('about 2 minutes left');
    expect(formatTimeLeft(50, 100, 0, 10_000)).toBe('less than a minute left');
    expect(formatTimeLeft(10, 70, 0, 10_000)).toBe('about a minute left');
  });
  it('formatReleased', async () => {
    const { formatReleased } = await import('./update-store');
    expect(formatReleased(null)).toBeNull();
    expect(formatReleased('garbage')).toBeNull();
    // The OS locale picks the format ("Aug 21, 2026", "21. kol 2026."), so the
    // expectation is built the same way; day and year are in it either way.
    const iso = '2026-08-21T10:00:00.000Z';
    const date = new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(new Date(iso));
    expect(formatReleased(iso)).toBe(`released ${date}`);
    expect(formatReleased(iso)).toMatch(/^released .*21.*2026|^released .*2026.*21/);
  });
});
