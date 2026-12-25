import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { UpdatesRow } from './updates-row';
import { formatReleased, type UpdaterState } from './update-store';
import { SHOW_IN_FILE_MANAGER_LABEL } from '@renderer/lib/platform-copy';

/**
 * Settings → General → Updates row: one look per updater phase (design
 * `Label/Settings · Update states`) and the right bridge intent per button.
 */

const base: UpdaterState = {
  phase: 'idle',
  current: '0.4.2',
  info: null,
  checkedAt: null,
  progress: null,
  downloadedPath: null,
  error: null,
  autoCheck: true,
  installMode: 'manual',
};
const info = {
  version: '0.5.0',
  releaseDate: '2026-08-21T10:00:00.000Z',
  notes: ['x'],
  file: {
    url: 'https://r/double0-0.5.0-arm64.dmg',
    name: 'double0-0.5.0-arm64.dmg',
    size: 88_080_384,
    sha512: 'abc',
  },
};

type Result = { ok?: true; error?: string };
const okFn = (): ReturnType<typeof vi.fn<() => Promise<Result>>> =>
  vi.fn<() => Promise<Result>>(async () => ({ ok: true }));

function bridge() {
  const updater = {
    check: okFn(),
    download: okFn(),
    cancel: okFn(),
    openInstaller: okFn(),
    showInFinder: okFn(),
    openWhatsNew: okFn(),
    restart: okFn(),
  };
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { updater } });
  return updater;
}

describe('UpdatesRow', () => {
  it('idle / up-to-date: Check for updates → updater.check', async () => {
    const api = bridge();
    const { rerender } = render(<UpdatesRow state={base} />);
    await userEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(api.check).toHaveBeenCalledTimes(1);
    rerender(
      <UpdatesRow state={{ ...base, phase: 'up-to-date', checkedAt: Date.now() - 120_000 }} />,
    );
    expect(screen.getByText(/latest version · checked 2 minutes ago/)).toBeInTheDocument();
  });

  it('checking: disabled spinner button', () => {
    bridge();
    render(<UpdatesRow state={{ ...base, phase: 'checking' }} />);
    expect(screen.getByRole('button', { name: /Checking…/ })).toBeDisabled();
  });

  it('available: badge, size/date/current line, What’s new + Download', async () => {
    const api = bridge();
    render(<UpdatesRow state={{ ...base, phase: 'available', info, checkedAt: 1 }} />);
    expect(screen.getByText('v0.5.0 available')).toBeInTheDocument();
    // The date is in the OS locale; its format is formatReleased's own test.
    expect(
      screen.getByText(`84 MB · ${formatReleased(info.releaseDate)} · you're on v0.4.2`),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: "What's new" }));
    expect(api.openWhatsNew).toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Download' }));
    expect(api.download).toHaveBeenCalled();
  });

  it('available without an installer for this machine disables Download', () => {
    bridge();
    render(<UpdatesRow state={{ ...base, phase: 'available', info: { ...info, file: null } }} />);
    expect(screen.getByRole('button', { name: 'Download' })).toBeDisabled();
  });

  it('downloading: progress bar + Cancel', async () => {
    const api = bridge();
    render(
      <UpdatesRow
        state={{
          ...base,
          phase: 'downloading',
          info,
          progress: { received: 30_408_704, total: 88_080_384, percent: 35 },
        }}
      />,
    );
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '35');
    expect(screen.getByText(/Downloading v0\.5\.0 · 29 of 84 MB/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.cancel).toHaveBeenCalled();
  });

  it('ready: names the file, Show in <file manager> + Open installer', async () => {
    const api = bridge();
    render(
      <UpdatesRow
        state={{ ...base, phase: 'ready', info, downloadedPath: '/dl/double0-0.5.0-arm64.dmg' }}
      />,
    );
    expect(screen.getByText('v0.5.0 ready')).toBeInTheDocument();
    expect(screen.getByText(/double0-0\.5\.0-arm64\.dmg is in your Downloads/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: SHOW_IN_FILE_MANAGER_LABEL }));
    expect(api.showInFinder).toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Open installer' }));
    expect(api.openInstaller).toHaveBeenCalled();
  });

  it('restart mode, downloading: Cancel until the download is handed over, then Preparing', () => {
    bridge();
    const { rerender } = render(
      <UpdatesRow
        state={{
          ...base,
          installMode: 'restart',
          phase: 'downloading',
          info,
          progress: { received: 44_040_192, total: 88_080_384, percent: 50 },
        }}
      />,
    );
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    rerender(
      <UpdatesRow
        state={{
          ...base,
          installMode: 'restart',
          phase: 'downloading',
          info,
          progress: { received: 88_080_384, total: 88_080_384, percent: 100 },
        }}
      />,
    );
    // Nothing left to cancel once the new build is being unpacked and verified.
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preparing…' })).toBeDisabled();
    expect(screen.getByText('Preparing v0.5.0 to install…')).toBeInTheDocument();
  });

  it('restart mode, ready: Restart to update → updater.restart, no installer to open', async () => {
    const api = bridge();
    render(<UpdatesRow state={{ ...base, installMode: 'restart', phase: 'ready', info }} />);
    expect(screen.getByText('v0.5.0 ready')).toBeInTheDocument();
    expect(screen.getByText(/Restart double0 to finish updating/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open installer' })).not.toBeInTheDocument();
    expect(screen.queryByText(/in your Downloads/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Restart to update' }));
    expect(api.restart).toHaveBeenCalledTimes(1);
  });

  it('failed: the error line, Failed badge, Try again → check', async () => {
    const api = bridge();
    render(
      <UpdatesRow
        state={{ ...base, phase: 'failed', error: "Couldn't reach the update server" }}
      />,
    );
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText(/Couldn't reach the update server/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(api.check).toHaveBeenCalled();
  });

  it('surfaces a bridge error under the row', async () => {
    const api = bridge();
    api.openInstaller.mockResolvedValueOnce({
      error: 'The downloaded file is gone - download it again',
    });
    render(<UpdatesRow state={{ ...base, phase: 'ready', info, downloadedPath: '/dl/x.dmg' }} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open installer' }));
    expect(await screen.findByText(/downloaded file is gone/)).toBeInTheDocument();
  });

  it('a bridge call that rejects shows its message instead of vanishing', async () => {
    const api = bridge();
    api.check.mockRejectedValueOnce(
      new Error("Error invoking remote method 'updater:check': TypeError: boom"),
    );
    render(<UpdatesRow state={base} />);
    await userEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(await screen.findByText(/TypeError: boom/)).toBeInTheDocument();
  });
});
