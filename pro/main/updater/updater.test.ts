import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '@main/ipc-util';

/**
 * The updater IPC surface, driven through its real handlers with electron and
 * electron-updater stubbed: trust checks, payload validation, and the
 * check → available / up-to-date transitions as the renderer sees them
 * (one `updater:state` broadcast per transition, one notification per version),
 * then the in-place install path (`restart` mode) end to end.
 */

const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
const sent: Array<{ channel: string; payload: unknown }> = [];
const notifications: Array<{ title: string; body: string }> = [];
// webContents is an emitter: "Restart to update" watches `will-prevent-unload`.
const fakeWindow = {
  isDestroyed: () => false,
  webContents: Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
  }),
};

let appPath = '';
class FakeCancellationToken {
  cancelled = false;
  onCancel: (() => void) | null = null;
  cancel(): void {
    this.cancelled = true;
    this.onCancel?.();
  }
}
class FakeUpdater extends EventEmitter {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  disableDifferentialDownload = false;
  allowPrerelease = true;
  forceDevUpdateConfig = false;
  requestHeaders: Record<string, string> | null = null;
  logger: unknown = console;
  checkForUpdates = vi.fn(async () => null);
  downloadUpdate = vi.fn<(token: FakeCancellationToken) => Promise<string[]>>(async () => []);
  quitAndInstall = vi.fn();
  constructor() {
    super();
    // Like AppUpdater's own logger: not ours, so it must outlive dispose.
    this.on('error', () => undefined);
  }
}
const au = new FakeUpdater();
// Electron's own autoUpdater (Squirrel.Mac): `update-downloaded` once it has
// unpacked the zip and accepted its signature.
const nativeUpdater = new EventEmitter();

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  autoUpdater: nativeUpdater,
  app: {
    runningUnderARM64Translation: false,
    getVersion: () => '0.4.2',
    isPackaged: false,
    getAppPath: () => appPath,
    getPath: () => join(tmpdir(), 'double0-updater-downloads'),
  },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      handlers.set(channel, fn);
    },
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  net: {
    fetch: vi.fn(async () => ({
      ok: true,
      text: async () =>
        JSON.stringify({
          releases: [{ version: '0.5.0', date: '2026-08-21', notes: ['Update notifications'] }],
        }),
    })),
  },
  session: { defaultSession: { on: vi.fn(), removeListener: vi.fn(), downloadURL: vi.fn() } },
  shell: {
    openPath: vi.fn(async () => ''),
    showItemInFolder: vi.fn(),
    openExternal: vi.fn(async () => {}),
  },
  Notification: class {
    static isSupported = (): boolean => true;
    opts: { title: string; body: string };
    constructor(opts: { title: string; body: string }) {
      this.opts = opts;
    }
    on = vi.fn();
    show = (): void => {
      notifications.push(this.opts);
    };
  },
}));
// The shape Node's ESM loader really hands `import('electron-updater')`: the
// package is CommonJS with `autoUpdater` as a lazy getter on module.exports, so
// it sits on `default` and the namespace has NO named `autoUpdater`. A
// `{ autoUpdater: au }` mock here kept the suite green through four releases
// whose check hung on load (2026-09-16). `loadFailure` makes the load throw.
let loadFailure: Error | null = null;
vi.mock('electron-updater', () => ({
  default: {
    get autoUpdater() {
      if (loadFailure) throw loadFailure;
      return au;
    },
    CancellationToken: FakeCancellationToken,
  },
}));

const { autoUpdaterOf, cancellationTokenOf, installModeFor, registerUpdaterIpc } =
  await import('./updater');

const mainFrame = { url: `${APP_ORIGIN}/index.html` };
const trusted = { senderFrame: mainFrame, sender: { mainFrame, id: 1 } };
const untrusted = { senderFrame: { url: 'https://evil.example' }, sender: { mainFrame: {} } };

const invoke = async <T = Record<string, unknown>>(
  channel: string,
  payload?: unknown,
  event: unknown = trusted,
): Promise<T> => {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return (await handler(event, payload)) as T;
};

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

let dispose: () => void;
beforeAll(() => {
  appPath = mkdtempSync(join(tmpdir(), 'double0-updater-'));
  writeFileSync(
    join(appPath, 'dev-app-update.yml'),
    'provider: github\nowner: acme\nrepo: production-pipeline\nupdaterCacheDirName: x\n',
  );
  // Real timers: registration arms a 30 s first-check timeout that dispose()
  // clears; faking timers would also freeze the `flush()` ticks below.
  dispose = registerUpdaterIpc({
    windows: () => [fakeWindow] as never,
    mainWindow: () => null,
    logPath: join(appPath, 'updater.log'),
  });
});
afterAll(() => {
  dispose();
  rmSync(appPath, { recursive: true, force: true });
});
beforeEach(() => {
  sent.length = 0;
  notifications.length = 0;
  au.checkForUpdates.mockClear();
});

describe('updater IPC', () => {
  it('registers every channel in CHANNELS and starts idle on the app version', async () => {
    for (const c of [
      'updater:getState',
      'updater:check',
      'updater:download',
      'updater:cancel',
      'updater:openInstaller',
      'updater:showInFinder',
      'updater:openWhatsNew',
      'updater:setAutoCheck',
      'updater:restart',
    ]) {
      expect(handlers.has(c), c).toBe(true);
    }
    expect(await invoke('updater:getState')).toMatchObject({
      phase: 'idle',
      current: '0.4.2',
      autoCheck: true,
      // `pnpm dev` (not packaged): never Squirrel.Mac over Electron.app.
      installMode: 'manual',
    });
  });

  it('refuses untrusted senders everywhere', async () => {
    expect(await invoke('updater:getState', undefined, untrusted)).toBeNull();
    for (const c of [
      'updater:check',
      'updater:download',
      'updater:cancel',
      'updater:openInstaller',
      'updater:showInFinder',
      'updater:openWhatsNew',
      'updater:restart',
    ]) {
      expect(await invoke(c, undefined, untrusted)).toMatchObject({ error: 'Untrusted sender' });
    }
    expect(await invoke('updater:setAutoCheck', true, untrusted)).toMatchObject({
      error: 'Untrusted sender',
    });
  });

  it('validates setAutoCheck and mirrors it into the state', async () => {
    expect(await invoke('updater:setAutoCheck', 'yes')).toMatchObject({
      error: 'Invalid arguments',
    });
    expect(await invoke('updater:setAutoCheck', false)).toEqual({ ok: true });
    expect(await invoke('updater:getState')).toMatchObject({ autoCheck: false });
    expect(sent.at(-1)).toMatchObject({ channel: 'updater:state', payload: { autoCheck: false } });
  });

  it('download / open / show refuse when there is nothing to act on', async () => {
    expect(await invoke('updater:download')).toMatchObject({ error: 'Nothing to download' });
    expect(await invoke('updater:openInstaller')).toMatchObject({ error: /download it again/ });
    expect(await invoke('updater:showInFinder')).toMatchObject({ error: /download it again/ });
  });

  it('check → update-available: picks this machine’s installer, names its file on the release, pulls notes, broadcasts, notifies once', async () => {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    // Like the real electron-updater: the outcome event fires DURING
    // checkForUpdates(), before its promise resolves.
    au.checkForUpdates.mockImplementationOnce(async () => {
      au.emit('update-available', {
        version: '0.5.0',
        releaseDate: '2026-08-21T10:00:00.000Z',
        files: [
          { url: `double0-0.5.0-${arch}-mac.zip`, sha512: 'zip', size: 1 },
          { url: `double0-0.5.0-${arch}.dmg`, sha512: 'dmg', size: 91234567 },
          { url: 'double0-0.5.0-setup.exe', sha512: 'exe', size: 2 },
          { url: 'double0-0.5.0.AppImage', sha512: 'app', size: 3 },
          // The real feed lists both Linux packages (scripts/release-feed.mjs).
          { url: 'double0-desktop_0.5.0_amd64.deb', sha512: 'deb', size: 4 },
        ],
      });
      return null;
    });
    await invoke('updater:check');
    await flush();
    // Manual mode: electron-updater only checks, dev config forced.
    expect(au.autoDownload).toBe(false);
    expect(au.autoInstallOnAppQuit).toBe(false);
    expect(au.disableDifferentialDownload).toBe(true);
    expect(au.forceDevUpdateConfig).toBe(true);
    expect(au.checkForUpdates).toHaveBeenCalledTimes(1);
    // Public releases: nothing identifies the user.
    expect(au.requestHeaders).toBeNull();
    const { net } = await import('electron');
    expect(net.fetch).toHaveBeenLastCalledWith(
      'https://github.com/acme/production-pipeline/releases/download/v0.5.0/releases.json',
      { cache: 'no-store' },
    );
    const state = await invoke<{
      phase: string;
      info: {
        version: string;
        notes: string[];
        file: { url: string; name: string; sha512: string };
      };
    }>('updater:getState');
    expect(state.phase).toBe('available');
    expect(state.info.version).toBe('0.5.0');
    expect(state.info.notes).toEqual(['Update notifications']);
    const expectedName =
      process.platform === 'darwin'
        ? `double0-0.5.0-${arch}.dmg`
        : process.platform === 'win32'
          ? 'double0-0.5.0-setup.exe'
          : // Not run as an AppImage: a .deb install updates from the .deb.
            process.env.APPIMAGE
            ? 'double0-0.5.0.AppImage'
            : 'double0-desktop_0.5.0_amd64.deb';
    expect(state.info.file.name).toBe(expectedName);
    expect(state.info.file.url).toBe(
      `https://github.com/acme/production-pipeline/releases/download/v0.5.0/${expectedName}`,
    );
    expect(
      sent
        .filter((s) => s.channel === 'updater:state')
        .map((s) => (s.payload as { phase: string }).phase),
    ).toEqual(['checking', 'available']);
    expect(notifications).toHaveLength(1);
    expect(notifications[0].body).toMatch(/double0 v0\.5\.0 is ready to download/);

    // A second check for the same version re-broadcasts but does not re-notify.
    au.checkForUpdates.mockImplementationOnce(async () => {
      au.emit('update-available', { version: '0.5.0', files: [] });
      return null;
    });
    await invoke('updater:check');
    await flush();
    expect(notifications).toHaveLength(1);
  });

  it('check → update-not-available lands on up-to-date with a checkedAt', async () => {
    au.checkForUpdates.mockImplementationOnce(async () => {
      au.emit('update-not-available', { version: '0.4.2' });
      return null;
    });
    await invoke('updater:check');
    const state = await invoke<{ phase: string; checkedAt: number | null }>('updater:getState');
    expect(state.phase).toBe('up-to-date');
    expect(state.checkedAt).not.toBeNull();
  });

  it('a check that ends without any event is closed as up-to-date, and a thrown check is failed with a readable message', async () => {
    await invoke('updater:check');
    await flush();
    expect(await invoke('updater:getState')).toMatchObject({ phase: 'up-to-date' });
    au.checkForUpdates.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND releases.example'));
    await invoke('updater:check');
    await flush();
    expect(await invoke('updater:getState')).toMatchObject({
      phase: 'failed',
      error: "Couldn't reach the update server - check your connection",
    });
  });

  it('leaves a field-debuggable trail in the updater log and routes electron-updater’s own logger into it', async () => {
    const { readFileSync } = await import('node:fs');
    const text = readFileSync(join(appPath, 'updater.log'), 'utf8');
    expect(text).toContain('updater.registered');
    expect(text).toContain('check.started {"trigger":"manual"');
    expect(text).toContain('check.found {"version":"0.5.0"');
    expect(text).toMatch(/state\.found \{"from":"checking","to":"available","version":"0\.5\.0"\}/);
    expect(text).toContain('notify.shown {"version":"0.5.0"}');
    expect(text).toContain('error check.failed');
    expect(text).toContain('"message":"getaddrinfo ENOTFOUND releases.example"');
    // electron-updater's internal logger is the same file.
    expect(au.logger).toBeTruthy();
    (au.logger as { warn: (m: string) => void }).warn('Checking for update');
    expect(readFileSync(join(appPath, 'updater.log'), 'utf8')).toContain(
      'warn  electron-updater {"message":"Checking for update"}',
    );
  });

  it('a release without this platform’s files yet, or no release at all, reads up to date', async () => {
    // Windows and Linux may land in a release after the mac files.
    for (const code of [
      'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
      'ERR_UPDATER_NO_PUBLISHED_VERSIONS',
    ]) {
      sent.length = 0;
      const err = Object.assign(new Error('Cannot find latest.yml'), { code });
      // Like electron-updater: the `error` event first, then the rejection.
      au.checkForUpdates.mockImplementationOnce(async () => {
        au.emit('error', err);
        throw err;
      });
      await invoke('updater:check');
      await flush();
      expect(
        sent
          .filter((s) => s.channel === 'updater:state')
          .map((s) => (s.payload as { phase: string }).phase),
        code,
      ).toEqual(['checking', 'up-to-date']);
    }
  });

  it('being offline is a failed check, never "up to date"', async () => {
    // electron-updater wraps ANY failed request for the newest release in this
    // code, with the real reason in the text.
    const err = Object.assign(
      new Error(
        'Unable to find latest version on GitHub, please ensure a production release exists: Error: net::ERR_INTERNET_DISCONNECTED',
      ),
      { code: 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' },
    );
    au.checkForUpdates.mockImplementationOnce(async () => {
      au.emit('error', err);
      throw err;
    });
    await invoke('updater:check');
    await flush();
    expect(await invoke('updater:getState')).toMatchObject({
      phase: 'failed',
      error: "Couldn't reach the update server - check your connection",
    });
  });

  it('a refused request is one plain sentence, not the raw response', async () => {
    // The error electron-updater passes on: its message starts with the status
    // line and goes on about authentication tokens.
    au.checkForUpdates.mockRejectedValueOnce(
      Object.assign(
        new Error(
          '503 Service Unavailable\n"method: GET url: https://github.com/acme/production-pipeline/releases.atom\n\nPlease double check that your authentication token is correct."',
        ),
        { statusCode: 503, code: 'HTTP_ERROR_503' },
      ),
    );
    await invoke('updater:check');
    await flush();
    expect(await invoke('updater:getState')).toMatchObject({
      phase: 'failed',
      error: 'GitHub did not answer the update check - try again later',
    });
  });

  it('download: hands Chromium the release’s own file', async () => {
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    au.checkForUpdates.mockImplementationOnce(async () => {
      au.emit('update-available', {
        version: '0.5.0',
        files: [
          { url: `double0-0.5.0-${arch}.dmg`, sha512: 'dmg', size: 1 },
          { url: 'double0-0.5.0-setup.exe', sha512: 'exe', size: 2 },
          { url: 'double0-0.5.0.AppImage', sha512: 'app', size: 3 },
          // The real feed lists both Linux packages (scripts/release-feed.mjs).
          { url: 'double0-desktop_0.5.0_amd64.deb', sha512: 'deb', size: 4 },
        ],
      });
      return null;
    });
    await invoke('updater:check');
    await flush();
    const { info } = await invoke<{ info: { file: { url: string } } }>('updater:getState');
    expect(
      info.file.url.startsWith(
        'https://github.com/acme/production-pipeline/releases/download/v0.5.0/',
      ),
    ).toBe(true);

    expect(await invoke('updater:download')).toEqual({ ok: true });
    await flush();
    const { session } = await import('electron');
    expect(session.defaultSession.downloadURL).toHaveBeenCalledWith(info.file.url);
    expect(await invoke('updater:getState')).toMatchObject({ phase: 'downloading' });
  });

  it('What’s new opens the found release’s page', async () => {
    const { shell } = await import('electron');
    expect(await invoke('updater:openWhatsNew')).toEqual({ ok: true });
    expect(shell.openExternal).toHaveBeenCalledWith(
      'https://github.com/acme/production-pipeline/releases/tag/v0.5.0',
    );
  });
});

describe('loading electron-updater', () => {
  it('autoUpdaterOf takes the named export or the CommonJS default, and refuses an empty module', () => {
    expect(autoUpdaterOf({ autoUpdater: au })).toBe(au);
    expect(autoUpdaterOf({ default: { autoUpdater: au } })).toBe(au);
    expect(() => autoUpdaterOf({ default: {} })).toThrow('exports no autoUpdater');
    expect(() => autoUpdaterOf(undefined)).toThrow('exports no autoUpdater');
  });

  it('cancellationTokenOf reads the same two shapes', () => {
    expect(cancellationTokenOf({ CancellationToken: FakeCancellationToken })).toBe(
      FakeCancellationToken,
    );
    expect(cancellationTokenOf({ default: { CancellationToken: FakeCancellationToken } })).toBe(
      FakeCancellationToken,
    );
    expect(() => cancellationTokenOf({ default: {} })).toThrow('exports no CancellationToken');
  });

  it('a load that throws fails the check with the reason and the next check loads again', async () => {
    // A fresh registration: the shared one already holds a loaded updater.
    dispose();
    dispose = registerUpdaterIpc({
      windows: () => [fakeWindow] as never,
      mainWindow: () => null,
      logPath: join(appPath, 'updater.log'),
    });
    loadFailure = new TypeError("Cannot set properties of undefined (setting 'autoDownload')");
    // The handler resolves - a rejected invoke was how the click vanished.
    expect(await invoke('updater:check')).toEqual({ ok: true });
    await flush();
    expect(await invoke('updater:getState')).toMatchObject({
      phase: 'failed',
      error:
        "The updater failed to load - Cannot set properties of undefined (setting 'autoDownload')",
    });
    expect(au.checkForUpdates).not.toHaveBeenCalled();
    // Every window heard the check end: the spinner cannot stick.
    expect(
      sent
        .filter((m) => m.channel === 'updater:state')
        .map((m) => (m.payload as { phase: string }).phase),
    ).toEqual(['checking', 'failed']);
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(join(appPath, 'updater.log'), 'utf8')).toContain('check.load-failed');

    loadFailure = null;
    au.checkForUpdates.mockImplementationOnce(async () => {
      au.emit('update-not-available');
      return null;
    });
    await invoke('updater:check');
    await flush();
    expect(await invoke('updater:getState')).toMatchObject({ phase: 'up-to-date' });
    expect(au.checkForUpdates).toHaveBeenCalledTimes(1);
  });
});

describe('installModeFor', () => {
  const EXE = '/Applications/double0.app/Contents/MacOS/double0';
  const all = (): boolean => true;

  it('installs in place only from a packaged macOS app whose bundle and folder are writable', () => {
    expect(
      installModeFor({ platform: 'darwin', packaged: true, exePath: EXE, writable: all }),
    ).toBe('restart');
    expect(
      installModeFor({ platform: 'darwin', packaged: false, exePath: EXE, writable: all }),
    ).toBe('manual');
    for (const platform of ['win32', 'linux'] as const) {
      expect(installModeFor({ platform, packaged: true, exePath: EXE, writable: all })).toBe(
        'manual',
      );
    }
  });

  it('falls back to the manual installer wherever Squirrel.Mac could not swap the bundle', () => {
    // Opened from the mounted DMG or translocated out of ~/Downloads: a read-only mount.
    const translocated =
      '/private/var/folders/x/AppTranslocation/ABC/d/double0.app/Contents/MacOS/double0';
    expect(
      installModeFor({
        platform: 'darwin',
        packaged: true,
        exePath: translocated,
        writable: () => false,
      }),
    ).toBe('manual');
    // A standard user: the app is theirs to run but /Applications is not theirs to write.
    expect(
      installModeFor({
        platform: 'darwin',
        packaged: true,
        exePath: EXE,
        writable: (p) => p !== '/Applications',
      }),
    ).toBe('manual');
    // An executable that is not inside an .app bundle at all.
    expect(
      installModeFor({
        platform: 'darwin',
        packaged: true,
        exePath: '/opt/double0/bin/x',
        writable: all,
      }),
    ).toBe('manual');
  });
});

describe('in-place install (restart mode)', () => {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const ZIP = `double0-0.5.0-${arch}.zip`;
  const FILES = [
    { url: ZIP, sha512: 'zip', size: 1000 },
    { url: `double0-0.5.0-${arch}.dmg`, sha512: 'dmg', size: 2000 },
  ];
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const onRestart = vi.fn<(phase: 'start' | 'aborted' | 'failed') => void>();
  const confirmRestart = vi.fn(async () => true);
  const phases = (): string[] =>
    sent
      .filter((m) => m.channel === 'updater:state')
      .map((m) => (m.payload as { phase: string }).phase);
  const readLog = async (): Promise<string> =>
    (await import('node:fs')).readFileSync(join(appPath, 'updater.log'), 'utf8');
  const findRelease = async (files: typeof FILES = FILES): Promise<void> => {
    au.checkForUpdates.mockImplementationOnce(async () => {
      au.emit('update-available', { version: '0.5.0', files });
      return null;
    });
    await invoke('updater:check');
    await flush();
  };
  /** A `downloadUpdate` the test finishes (or cancels) by hand. */
  const pendingDownload = (): { finish: () => void } => {
    let finish = (): void => undefined;
    au.downloadUpdate.mockImplementationOnce(
      (token) =>
        new Promise<string[]>((resolve, reject) => {
          finish = () => resolve([]);
          token.onCancel = () => reject(new Error('cancelled'));
        }),
    );
    return { finish: () => finish() };
  };
  const register = (): void => {
    dispose = registerUpdaterIpc({
      windows: () => [fakeWindow] as never,
      mainWindow: () => null,
      logPath: join(appPath, 'updater.log'),
      installMode: 'restart',
      stageTimeoutMs: 20,
      onRestart,
      confirmRestart,
    });
  };
  beforeAll(() => {
    // The file pick follows the running platform; the in-place mode exists on macOS only.
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    dispose();
    register();
  });
  afterAll(() => {
    Object.defineProperty(process, 'platform', realPlatform);
  });
  beforeEach(() => {
    au.downloadUpdate.mockClear();
    au.quitAndInstall.mockClear();
    onRestart.mockClear();
    confirmRestart.mockClear();
  });

  it('restart is refused while nothing is staged', async () => {
    expect(await invoke('updater:getState')).toMatchObject({ installMode: 'restart' });
    expect(await invoke('updater:restart')).toEqual({ error: 'No update is ready to install' });
    expect(au.quitAndInstall).not.toHaveBeenCalled();
    expect(onRestart).not.toHaveBeenCalled();
  });

  it('a check offers the update zip, and electron-updater is set to hand it to Squirrel.Mac', async () => {
    await findRelease();
    const state = await invoke<{ phase: string; info: { file: { name: string; size: number } } }>(
      'updater:getState',
    );
    expect(state.phase).toBe('available');
    // The zip, not the DMG: the size the banner shows is what gets downloaded.
    expect(state.info.file).toMatchObject({ name: ZIP, size: 1000 });
    expect(au.autoDownload).toBe(false);
    expect(au.autoInstallOnAppQuit).toBe(true);
    expect(au.disableDifferentialDownload).toBe(true);
  });

  it('under Rosetta it offers the arm64 zip - the one electron-updater installs', async () => {
    const realArch = Object.getOwnPropertyDescriptor(process, 'arch')!;
    const { app } = await import('electron');
    Object.defineProperty(process, 'arch', { value: 'x64' });
    (app as { runningUnderARM64Translation: boolean }).runningUnderARM64Translation = true;
    try {
      await findRelease([
        { url: 'double0-0.5.0-x64.zip', sha512: 'x', size: 1000 },
        { url: 'double0-0.5.0-arm64.zip', sha512: 'a', size: 900 },
      ]);
      expect(await invoke('updater:getState')).toMatchObject({
        info: { file: { name: 'double0-0.5.0-arm64.zip', size: 900 } },
      });
    } finally {
      Object.defineProperty(process, 'arch', realArch);
      (app as { runningUnderARM64Translation: boolean }).runningUnderARM64Translation = false;
    }
  });

  it('cancel while electron-updater downloads returns to available', async () => {
    await findRelease();
    pendingDownload();
    expect(await invoke('updater:download')).toEqual({ ok: true });
    expect(await invoke('updater:getState')).toMatchObject({ phase: 'downloading' });
    expect(await invoke('updater:cancel')).toEqual({ ok: true });
    await flush();
    expect(await invoke('updater:getState')).toMatchObject({ phase: 'available' });
  });

  it('a failed download is logged once, not once per report', async () => {
    // electron-updater emits `error` AND rejects the promise for one failure.
    au.downloadUpdate.mockImplementationOnce(async () => {
      au.emit('error', new Error('zip-fetch-failed-once'));
      throw new Error('zip-fetch-failed-once');
    });
    await invoke('updater:download');
    await flush();
    expect(await invoke('updater:getState')).toMatchObject({
      phase: 'failed',
      error: 'zip-fetch-failed-once',
    });
    const lines = (await readLog()).split('\n').filter((l) => l.includes('zip-fetch-failed-once'));
    expect(lines.filter((l) => l.includes('download.error'))).toHaveLength(1);
    expect(lines.filter((l) => l.includes('download.failed'))).toHaveLength(0);
  });

  it('a zip Squirrel.Mac refuses fails the download with a readable reason', async () => {
    await findRelease();
    pendingDownload();
    await invoke('updater:download');
    au.emit('update-downloaded', {});
    // MacUpdater re-emits Squirrel.Mac's own error as electron-updater's.
    au.emit(
      'error',
      new Error(
        'Code signature at URL file:///x/double0.app/ did not pass validation: code failed to satisfy specified code requirement(s)',
      ),
    );
    expect(await invoke('updater:getState')).toMatchObject({
      phase: 'failed',
      error: "The update's signature doesn't match this app",
    });
    expect(await readLog()).toContain('error download.error');
  });

  it('the watchdog starts at the hand-over, not when downloadUpdate() settles - and a late stage still ends ready', async () => {
    await findRelease();
    // Squirrel.Mac never fetches the zip, so this promise never settles.
    pendingDownload();
    await invoke('updater:download');
    au.emit('update-downloaded', {});
    expect(await invoke('updater:getState')).toMatchObject({
      phase: 'downloading',
      progress: { percent: 100 },
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(await invoke('updater:getState')).toMatchObject({
      phase: 'failed',
      error: "The update couldn't be prepared",
    });
    expect(await readLog()).toContain('download.stage-timeout');
    // Squirrel.Mac answers after all: the next quit would install it, so the
    // row has to say so instead of "failed".
    nativeUpdater.emit('update-downloaded');
    expect(await invoke('updater:getState')).toMatchObject({ phase: 'ready', error: null });
  });

  it('a window that refuses to close (unsaved edits) calls the restart off', async () => {
    expect(await invoke('updater:restart')).toEqual({ ok: true });
    expect(onRestart.mock.calls).toEqual([['start']]);
    expect(au.quitAndInstall).toHaveBeenCalledTimes(1);
    fakeWindow.webContents.emit('will-prevent-unload', {});
    expect(onRestart.mock.calls).toEqual([['start'], ['aborted']]);
    // The update stays staged: it installs on the next quit, or a second click.
    expect(await invoke('updater:getState')).toMatchObject({ phase: 'ready' });
    // The watch is gone with the attempt: a later refusal is none of ours.
    fakeWindow.webContents.emit('will-prevent-unload', {});
    expect(onRestart).toHaveBeenCalledTimes(2);
  });

  it('a restart the user calls off at the quit confirm leaves the update staged', async () => {
    // The confirm (busy sessions, Keep-running off) must come BEFORE the
    // windows are asked to close - a closing window kills the shells it owns.
    confirmRestart.mockImplementationOnce(async () => {
      expect(onRestart).not.toHaveBeenCalled();
      expect(au.quitAndInstall).not.toHaveBeenCalled();
      return false;
    });
    expect(await invoke('updater:restart')).toEqual({ ok: true, cancelled: true });
    expect(confirmRestart).toHaveBeenCalledTimes(1);
    expect(au.quitAndInstall).not.toHaveBeenCalled();
    expect(onRestart).not.toHaveBeenCalled();
    expect(await invoke('updater:getState')).toMatchObject({ phase: 'ready' });
    expect(await readLog()).toContain('install.restart-cancelled {"version":"0.5.0"}');

    // Answered yes: the restart goes ahead as before.
    expect(await invoke('updater:restart')).toEqual({ ok: true });
    expect(confirmRestart).toHaveBeenCalledTimes(2);
    expect(au.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(onRestart.mock.calls).toEqual([['start']]);
    // A second click while the windows close asks nothing and restarts nothing twice.
    expect(await invoke('updater:restart')).toEqual({ ok: true });
    expect(confirmRestart).toHaveBeenCalledTimes(2);
    expect(au.quitAndInstall).toHaveBeenCalledTimes(1);
    // Called off by a window, so the next test starts from a staged update.
    fakeWindow.webContents.emit('will-prevent-unload', {});
    expect(onRestart.mock.calls).toEqual([['start'], ['aborted']]);
  });

  it('a restart Squirrel.Mac cannot carry out fails visibly and hands the app back', async () => {
    expect(await invoke('updater:restart')).toEqual({ ok: true });
    au.emit('error', new Error("No update available, can't quit and install"));
    expect(onRestart.mock.calls).toEqual([['start'], ['failed']]);
    expect(await invoke('updater:getState')).toMatchObject({
      phase: 'failed',
      error: "No update available, can't quit and install",
    });
    expect(await readLog()).toContain('error install.error');
  });

  it('download → progress → preparing → staged → Restart to update', async () => {
    await findRelease();
    sent.length = 0;
    const { session } = await import('electron');
    vi.mocked(session.defaultSession.downloadURL).mockClear();
    const dl = pendingDownload();

    expect(await invoke('updater:download')).toEqual({ ok: true });
    // electron-updater downloads; nothing goes through Chromium's download manager into ~/Downloads.
    expect(au.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(au.downloadUpdate.mock.calls[0][0]).toBeInstanceOf(FakeCancellationToken);
    expect(session.defaultSession.downloadURL).not.toHaveBeenCalled();

    au.emit('download-progress', { transferred: 250, total: 1000, percent: 25 });
    expect(await invoke('updater:getState')).toMatchObject({
      phase: 'downloading',
      progress: { received: 250, total: 1000, percent: 25 },
    });

    // Offered to Squirrel.Mac: still downloading until it has unpacked and
    // verified the app - the row reads "Preparing" at 100 %.
    au.emit('update-downloaded', {});
    dl.finish();
    await flush();
    expect(await invoke('updater:getState')).toMatchObject({
      phase: 'downloading',
      progress: { percent: 100 },
    });
    expect(await invoke('updater:restart')).toEqual({ error: 'No update is ready to install' });

    nativeUpdater.emit('update-downloaded');
    expect(await invoke('updater:getState')).toMatchObject({
      phase: 'ready',
      downloadedPath: null,
    });
    expect(phases().at(-1)).toBe('ready');
    // Staged in time: the watchdog must not fail it afterwards.
    await new Promise((r) => setTimeout(r, 40));
    expect(await invoke('updater:getState')).toMatchObject({ phase: 'ready' });

    // Staged: a timer's check leaves it alone instead of hiding the restart.
    au.checkForUpdates.mockClear();
    await invoke('updater:check');
    expect(au.checkForUpdates).not.toHaveBeenCalled();
    expect(await invoke('updater:getState')).toMatchObject({ phase: 'ready' });
    // There is no installer to open by hand.
    expect(await invoke('updater:openInstaller')).toMatchObject({ error: /download it again/ });

    expect(await invoke('updater:restart')).toEqual({ ok: true });
    expect(au.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(onRestart.mock.calls).toEqual([['start']]);
    const log = await readLog();
    expect(log).toContain('download.handed-over {"version":"0.5.0"}');
    expect(log).toContain('download.staged {"version":"0.5.0"');
    expect(log).toContain('install.restart {"version":"0.5.0"}');
  });

  it('dispose takes only our listeners: a late Squirrel.Mac error during quit cannot throw', () => {
    dispose();
    // AppUpdater's own logger stays; ours are gone.
    expect(au.listenerCount('error')).toBe(1);
    expect(au.listenerCount('update-available')).toBe(0);
    expect(au.listenerCount('update-downloaded')).toBe(0);
    expect(nativeUpdater.listenerCount('update-downloaded')).toBe(0);
    expect(fakeWindow.webContents.listenerCount('will-prevent-unload')).toBe(0);
    expect(() => au.emit('error', new Error('ShipIt failed after quit'))).not.toThrow();
    register();
  });
});
