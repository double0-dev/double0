import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The once-per-version workspace banner: shows for a pending update, Download
 * opens Settings → General and starts the download, × hides it for that version
 * (and that version only).
 */

type Listener = (s: unknown) => void;
const AVAILABLE = {
  phase: 'available',
  current: '0.4.2',
  info: {
    version: '0.5.0',
    releaseDate: null,
    notes: [],
    file: { url: 'u', name: 'double0-0.5.0-arm64.dmg', size: 88_080_384, sha512: null },
  },
  checkedAt: 1,
  progress: null,
  downloadedPath: null,
  error: null,
  autoCheck: true,
  installMode: 'manual',
};

function installBridge(initial: unknown) {
  const listeners = new Set<Listener>();
  const updater = {
    getState: vi.fn(async () => initial),
    onState: vi.fn((cb: Listener) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }),
    download: vi.fn(async () => ({ ok: true })),
    openInstaller: vi.fn(async () => ({ ok: true })),
    openWhatsNew: vi.fn(async () => ({ ok: true })),
    restart: vi.fn(async () => ({ ok: true })),
  };
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { updater } });
  return { updater, push: (s: unknown) => listeners.forEach((l) => l(s)) };
}

describe('UpdateBanner', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('renders nothing until an update is pending, then shows version + size', async () => {
    const { push } = installBridge({ ...AVAILABLE, phase: 'up-to-date', info: null });
    const { UpdateBanner } = await import('./update-banner');
    render(<UpdateBanner />);
    await act(async () => {});
    expect(screen.queryByTestId('update-banner')).not.toBeInTheDocument();
    act(() => push(AVAILABLE));
    expect(screen.getByTestId('update-banner')).toHaveTextContent('double0 v0.5.0 is available');
    expect(screen.getByTestId('update-banner')).toHaveTextContent('84 MB');
  });

  it('Download opens Settings → General and starts the download; What’s new opens the release page', async () => {
    const { updater } = installBridge(AVAILABLE);
    const openSettings = await import('@renderer/lib/settings/open-settings');
    const opener = vi.fn();
    openSettings.registerSettingsOpener(opener);
    const { UpdateBanner } = await import('./update-banner');
    render(<UpdateBanner />);
    await act(async () => {});
    await userEvent.click(screen.getByRole('button', { name: /Download/ }));
    expect(opener).toHaveBeenCalledWith('general');
    expect(updater.download).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: "What's new" }));
    expect(updater.openWhatsNew).toHaveBeenCalledTimes(1);
  });

  it('ready: the action opens the installer', async () => {
    const { updater } = installBridge({
      ...AVAILABLE,
      phase: 'ready',
      downloadedPath: '/dl/x.dmg',
    });
    const { UpdateBanner } = await import('./update-banner');
    render(<UpdateBanner />);
    await act(async () => {});
    await userEvent.click(screen.getByRole('button', { name: /Open installer/ }));
    expect(updater.openInstaller).toHaveBeenCalledTimes(1);
  });

  it('ready in restart mode: says so, and the action restarts without a detour through Settings', async () => {
    const { updater } = installBridge({ ...AVAILABLE, phase: 'ready', installMode: 'restart' });
    const openSettings = await import('@renderer/lib/settings/open-settings');
    const opener = vi.fn();
    openSettings.registerSettingsOpener(opener);
    const { UpdateBanner } = await import('./update-banner');
    render(<UpdateBanner />);
    await act(async () => {});
    expect(screen.getByTestId('update-banner')).toHaveTextContent(
      'double0 v0.5.0 is ready to install',
    );
    await userEvent.click(screen.getByRole('button', { name: /Restart to update/ }));
    expect(updater.restart).toHaveBeenCalledTimes(1);
    expect(updater.openInstaller).not.toHaveBeenCalled();
    expect(opener).not.toHaveBeenCalled();
  });

  it('reads Preparing… while a restart-mode download is being unpacked and verified', async () => {
    installBridge({
      ...AVAILABLE,
      installMode: 'restart',
      phase: 'downloading',
      progress: { received: 88_080_384, total: 88_080_384, percent: 100 },
    });
    const { UpdateBanner } = await import('./update-banner');
    render(<UpdateBanner />);
    await act(async () => {});
    expect(screen.getByRole('button', { name: /Preparing…/ })).toBeInTheDocument();
  });

  it('a refused restart sends the user to Settings, where the row explains it', async () => {
    const { updater } = installBridge({ ...AVAILABLE, phase: 'ready', installMode: 'restart' });
    updater.restart.mockResolvedValueOnce({ error: 'No update is ready to install' } as never);
    const openSettings = await import('@renderer/lib/settings/open-settings');
    const opener = vi.fn();
    openSettings.registerSettingsOpener(opener);
    const { UpdateBanner } = await import('./update-banner');
    render(<UpdateBanner />);
    await act(async () => {});
    await userEvent.click(screen.getByRole('button', { name: /Restart to update/ }));
    expect(updater.restart).toHaveBeenCalledTimes(1);
    expect(opener).toHaveBeenCalledWith('general');
  });

  it('× dismisses this version only - a newer one shows again', async () => {
    const { push } = installBridge(AVAILABLE);
    const { UpdateBanner } = await import('./update-banner');
    render(<UpdateBanner />);
    await act(async () => {});
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss update banner' }));
    expect(screen.queryByTestId('update-banner')).not.toBeInTheDocument();
    expect(window.localStorage.getItem('double0-update-dismissed-version')).toBe('0.5.0');
    act(() => push({ ...AVAILABLE, info: { ...AVAILABLE.info, version: '0.6.0' } }));
    expect(screen.getByTestId('update-banner')).toHaveTextContent('v0.6.0');
  });
});
