import { describe, expect, it } from 'vitest';
import {
  compareVersions,
  fileName,
  initialUpdaterState,
  linuxPackageOf,
  pickInstaller,
  reduceUpdater,
  type UpdateInfoLite,
  type UpdaterState,
} from './updater-state';

const FILE = {
  url: 'https://r.example/double0-0.5.0-arm64.dmg',
  name: 'double0-0.5.0-arm64.dmg',
  size: 1000,
  sha512: 'abc',
};
const INFO: UpdateInfoLite = {
  version: '0.5.0',
  releaseDate: '2026-08-21',
  notes: ['a'],
  file: FILE,
};

function run(events: Parameters<typeof reduceUpdater>[1][], from?: UpdaterState): UpdaterState {
  return events.reduce(reduceUpdater, from ?? initialUpdaterState('0.4.2'));
}

describe('reduceUpdater', () => {
  it('walks check → found → download → progress → downloaded', () => {
    let s = run([{ type: 'check' }]);
    expect(s.phase).toBe('checking');
    s = reduceUpdater(s, { type: 'found', info: INFO, at: 10 });
    expect(s.phase).toBe('available');
    expect(s.checkedAt).toBe(10);
    s = reduceUpdater(s, { type: 'download' });
    expect(s.phase).toBe('downloading');
    expect(s.progress).toEqual({ received: 0, total: 1000, percent: 0 });
    s = reduceUpdater(s, { type: 'progress', received: 250, total: 1000 });
    expect(s.progress?.percent).toBe(25);
    s = reduceUpdater(s, { type: 'downloaded', path: '/tmp/x.dmg' });
    expect(s.phase).toBe('ready');
    expect(s.downloadedPath).toBe('/tmp/x.dmg');
    expect(s.progress).toBeNull();
  });

  it('reports up-to-date when nothing newer exists', () => {
    const s = run([{ type: 'check' }, { type: 'none', at: 5 }]);
    expect(s.phase).toBe('up-to-date');
    expect(s.info).toBeNull();
    expect(s.checkedAt).toBe(5);
  });

  it('never presents the running version (or older) as an update', () => {
    const same = run([
      { type: 'check' },
      { type: 'found', info: { ...INFO, version: '0.4.2' }, at: 1 },
    ]);
    expect(same.phase).toBe('up-to-date');
    const older = run([
      { type: 'check' },
      { type: 'found', info: { ...INFO, version: '0.3.9' }, at: 1 },
    ]);
    expect(older.phase).toBe('up-to-date');
  });

  it('goes to failed on a check or download error, and a re-check recovers', () => {
    let s = run([{ type: 'check' }, { type: 'error', message: 'offline' }]);
    expect(s.phase).toBe('failed');
    expect(s.error).toBe('offline');
    s = reduceUpdater(s, { type: 'check' });
    expect(s.phase).toBe('checking');
    expect(s.error).toBeNull();
    const mid = run([
      { type: 'check' },
      { type: 'found', info: INFO, at: 1 },
      { type: 'download' },
      { type: 'error', message: 'sha512 mismatch' },
    ]);
    expect(mid.phase).toBe('failed');
    expect(mid.progress).toBeNull();
  });

  it('cancel returns to available and keeps the release info', () => {
    const s = run([
      { type: 'check' },
      { type: 'found', info: INFO, at: 1 },
      { type: 'download' },
      { type: 'progress', received: 10, total: 1000 },
      { type: 'cancel' },
    ]);
    expect(s.phase).toBe('available');
    expect(s.info?.version).toBe('0.5.0');
    expect(s.progress).toBeNull();
  });

  it('ignores events that make no sense for the phase', () => {
    const idle = initialUpdaterState('0.4.2');
    expect(reduceUpdater(idle, { type: 'download' })).toBe(idle);
    expect(reduceUpdater(idle, { type: 'progress', received: 1, total: 2 })).toBe(idle);
    expect(reduceUpdater(idle, { type: 'none', at: 1 })).toBe(idle);
    expect(reduceUpdater(idle, { type: 'cancel' })).toBe(idle);
    const dl = run([{ type: 'check' }, { type: 'found', info: INFO, at: 1 }, { type: 'download' }]);
    // No re-check while a download is in flight.
    expect(reduceUpdater(dl, { type: 'check' })).toBe(dl);
  });

  it('cannot download when the feed has no installer for this machine', () => {
    const s = run([{ type: 'check' }, { type: 'found', info: { ...INFO, file: null }, at: 1 }]);
    expect(reduceUpdater(s, { type: 'download' })).toBe(s);
  });

  it('a re-check after the file is on disk stays ready for that same version', () => {
    const ready = run([
      { type: 'check' },
      { type: 'found', info: INFO, at: 1 },
      { type: 'download' },
      { type: 'downloaded', path: '/dl/a.dmg' },
    ]);
    const again = run([{ type: 'check' }, { type: 'found', info: INFO, at: 2 }], ready);
    expect(again.phase).toBe('ready');
    expect(again.downloadedPath).toBe('/dl/a.dmg');
    // …but a newer version than the downloaded one starts over.
    const newer = run(
      [{ type: 'check' }, { type: 'found', info: { ...INFO, version: '0.6.0' }, at: 3 }],
      ready,
    );
    expect(newer.phase).toBe('available');
    expect(newer.downloadedPath).toBeNull();
  });

  it('progress without a known total reports no percent', () => {
    const s = run([
      { type: 'check' },
      { type: 'found', info: { ...INFO, file: { ...FILE, size: null } }, at: 1 },
      { type: 'download' },
      { type: 'progress', received: 5, total: null },
    ]);
    expect(s.progress).toEqual({ received: 5, total: null, percent: null });
  });

  it('set-auto-check flips the flag and is a no-op when unchanged', () => {
    const s = initialUpdaterState('1.0.0');
    expect(reduceUpdater(s, { type: 'set-auto-check', value: true })).toBe(s);
    expect(reduceUpdater(s, { type: 'set-auto-check', value: false }).autoCheck).toBe(false);
  });

  it('starts in manual install mode unless told otherwise, and carries the mode through', () => {
    expect(initialUpdaterState('1.0.0').installMode).toBe('manual');
    const s = run(
      [{ type: 'check' }, { type: 'found', info: INFO, at: 1 }, { type: 'download' }],
      initialUpdaterState('0.4.2', true, 'restart'),
    );
    expect(s.installMode).toBe('restart');
  });

  it('restart mode: staged with no file on disk, and no check can pull it back out of ready', () => {
    const staged = run(
      [
        { type: 'check' },
        { type: 'found', info: INFO, at: 1 },
        { type: 'download' },
        { type: 'downloaded', path: null },
      ],
      initialUpdaterState('0.4.2', true, 'restart'),
    );
    expect(staged.phase).toBe('ready');
    expect(staged.downloadedPath).toBeNull();
    // Squirrel.Mac holds the build now: a timer's re-check would otherwise
    // drop the "Restart to update" button (nothing on disk to stay ready on).
    expect(reduceUpdater(staged, { type: 'check' })).toBe(staged);
    // The manual mode still re-checks from ready.
    const manualReady = run([
      { type: 'check' },
      { type: 'found', info: INFO, at: 1 },
      { type: 'download' },
      { type: 'downloaded', path: '/dl/a.dmg' },
    ]);
    expect(reduceUpdater(manualReady, { type: 'check' }).phase).toBe('checking');
  });

  it('restart mode: a stage that lands after the watchdog failed the download still ends ready', () => {
    const timedOut = run(
      [
        { type: 'check' },
        { type: 'found', info: INFO, at: 1 },
        { type: 'download' },
        { type: 'error', message: "The update couldn't be prepared" },
      ],
      initialUpdaterState('0.4.2', true, 'restart'),
    );
    expect(timedOut.phase).toBe('failed');
    const late = reduceUpdater(timedOut, { type: 'downloaded', path: null });
    expect(late).toMatchObject({ phase: 'ready', error: null, info: { version: '0.5.0' } });
    // Only Squirrel.Mac's stage (no path) in restart mode: a manual download
    // that finished after a failure is not one.
    const manualFailed = run([
      { type: 'check' },
      { type: 'found', info: INFO, at: 1 },
      { type: 'download' },
      { type: 'error', message: 'x' },
    ]);
    expect(reduceUpdater(manualFailed, { type: 'downloaded', path: '/dl/a.dmg' })).toBe(
      manualFailed,
    );
    // Nothing to be ready for without a release in hand.
    const fresh = initialUpdaterState('0.4.2', true, 'restart');
    expect(reduceUpdater(fresh, { type: 'downloaded', path: null })).toBe(fresh);
  });

  it('restart mode: an error while ready (a restart Squirrel.Mac refused) fails it; manual ready ignores errors', () => {
    const staged = run(
      [
        { type: 'check' },
        { type: 'found', info: INFO, at: 1 },
        { type: 'download' },
        { type: 'downloaded', path: null },
      ],
      initialUpdaterState('0.4.2', true, 'restart'),
    );
    expect(reduceUpdater(staged, { type: 'error', message: 'no update' })).toMatchObject({
      phase: 'failed',
      error: 'no update',
    });
    const manualReady = run([
      { type: 'check' },
      { type: 'found', info: INFO, at: 1 },
      { type: 'download' },
      { type: 'downloaded', path: '/dl/a.dmg' },
    ]);
    expect(reduceUpdater(manualReady, { type: 'error', message: 'x' })).toBe(manualReady);
  });
});

describe('compareVersions', () => {
  it('orders numerically, not lexically', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('v1.2.3', '1.2.4')).toBeLessThan(0);
  });
  it('sorts a pre-release before its release and treats garbage as 0.0.0', () => {
    expect(compareVersions('0.5.0-beta.1', '0.5.0')).toBeLessThan(0);
    expect(compareVersions('0.5.0', '0.5.0-rc.1')).toBeGreaterThan(0);
    expect(compareVersions('nonsense', '0.0.1')).toBeLessThan(0);
  });
});

describe('pickInstaller', () => {
  const files = [
    { url: 'double0-0.5.0-arm64.dmg', size: 1 },
    { url: 'double0-0.5.0-arm64-mac.zip', size: 2 },
    { url: 'double0-0.5.0-x64.dmg', size: 3 },
    { url: 'double0-0.5.0-x64-mac.zip', size: 4 },
    { url: 'double0-0.5.0-setup.exe', size: 5 },
    { url: 'double0-0.5.0.AppImage', size: 6 },
    { url: 'double0-0.5.0.deb', size: 7 },
  ];
  it('picks the dmg for this arch on macOS, never the zip', () => {
    expect(pickInstaller(files, 'darwin', 'arm64')?.url).toBe('double0-0.5.0-arm64.dmg');
    expect(pickInstaller(files, 'darwin', 'x64')?.url).toBe('double0-0.5.0-x64.dmg');
  });
  it('falls back to an arch-neutral dmg but never to the other arch', () => {
    expect(pickInstaller([{ url: 'double0-0.5.0.dmg' }], 'darwin', 'arm64')?.url).toBe(
      'double0-0.5.0.dmg',
    );
    expect(pickInstaller([{ url: 'double0-0.5.0-x64.dmg' }], 'darwin', 'arm64')).toBeNull();
    expect(pickInstaller([{ url: 'double0-0.5.0-universal.dmg' }], 'darwin', 'arm64')?.url).toBe(
      'double0-0.5.0-universal.dmg',
    );
  });
  it('picks the exe on Windows and the AppImage on Linux', () => {
    expect(pickInstaller(files, 'win32', 'x64')?.url).toBe('double0-0.5.0-setup.exe');
    expect(pickInstaller(files, 'linux', 'x64')?.url).toBe('double0-0.5.0.AppImage');
  });
  it('returns null when nothing installable is listed', () => {
    expect(pickInstaller([{ url: 'double0-0.5.0-mac.zip' }], 'darwin', 'arm64')).toBeNull();
  });
  it('updates a .deb install from the .deb, never the AppImage', () => {
    // A .deb install was offered the AppImage: saved without the exec bit, it
    // could not run, and the installed package never moved (2026-10-29).
    expect(pickInstaller(files, 'linux', 'x64', 'manual', 'deb')?.url).toBe('double0-0.5.0.deb');
    // electron-builder names debs by Debian arch: amd64 is this machine's, an
    // arm64 package never is.
    const debs = [
      { url: 'double0-desktop_0.5.0_arm64.deb' },
      { url: 'double0-desktop_0.5.0_amd64.deb' },
    ];
    expect(pickInstaller(debs, 'linux', 'x64', 'manual', 'deb')?.url).toBe(
      'double0-desktop_0.5.0_amd64.deb',
    );
    expect(pickInstaller(debs, 'linux', 'arm64', 'manual', 'deb')?.url).toBe(
      'double0-desktop_0.5.0_arm64.deb',
    );
  });
  it('picks this arch’s zip on macOS in restart mode - what Squirrel.Mac installs from', () => {
    expect(pickInstaller(files, 'darwin', 'arm64', 'restart')?.url).toBe(
      'double0-0.5.0-arm64-mac.zip',
    );
    expect(pickInstaller(files, 'darwin', 'x64', 'restart')?.url).toBe('double0-0.5.0-x64-mac.zip');
    expect(pickInstaller([{ url: 'double0-0.5.0-arm64.dmg' }], 'darwin', 'arm64', 'restart')).toBe(
      null,
    );
    // Other platforms have no in-place mode; the flag changes nothing there.
    expect(pickInstaller(files, 'win32', 'x64', 'restart')?.url).toBe('double0-0.5.0-setup.exe');
  });
});

describe('url helpers', () => {
  it('fileName strips paths, queries and decodes', () => {
    expect(fileName('https://x/y/double0%200.5.0.dmg?sig=1')).toBe('double0 0.5.0.dmg');
    expect(fileName('double0-0.5.0.dmg')).toBe('double0-0.5.0.dmg');
  });
});

describe('linuxPackageOf', () => {
  it('reads an AppImage from the path the runtime exports, else a .deb', () => {
    expect(linuxPackageOf({ APPIMAGE: '/home/emmaw/Apps/double0.AppImage' })).toBe('appimage');
    expect(linuxPackageOf({})).toBe('deb');
    expect(linuxPackageOf({ APPIMAGE: '' })).toBe('deb');
  });
});
