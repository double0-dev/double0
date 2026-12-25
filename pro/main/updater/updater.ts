import { accessSync, constants as fsConstants, existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import {
  app,
  autoUpdater as nativeUpdater,
  ipcMain,
  net,
  session,
  shell,
  Notification,
} from 'electron';
import type { BrowserWindow, WebContents } from 'electron';
import type { ProgressInfo, UpdateInfo } from 'electron-updater';
import { isTrustedSender } from '@main/ipc-util';
import type { IpcRegistrar } from '@main/pro-ipc';
import {
  CHECK_INTERVAL_MS,
  FIRST_CHECK_DELAY_MS,
  fileName,
  initialUpdaterState,
  linuxPackageOf,
  pickInstaller,
  reduceUpdater,
  type InstallMode,
  type UpdateInfoLite,
  type UpdaterEvent,
  type UpdaterState,
} from './updater-state';
import {
  findRelease,
  parseReleasesFeed,
  readReleaseRepo,
  releaseDownloadBase,
  releasePage,
} from './releases-feed';
import {
  DownloadCancelledError,
  markInstallerExecutable,
  startDownload,
  type DownloadHandle,
} from './update-download';
import { createUpdaterLog } from './updater-log';

/**
 * Update checks, the in-app download and the in-place install on macOS.
 *
 *
 * electron-updater does the *check* against the public GitHub releases
 * electron-builder baked into the app (`resources/app-update.yml`; `dev-app-update.yml` in
 * development) - it compares the newest release's `latest-*.yml` with the running version
 * and hands back the release's files + sha512. What happens after the user
 * clicks Download depends on the `InstallMode` (see updater-state.ts), fixed
 * at launch by `installModeFor`:
 *
 * - `restart` (a packaged macOS app in a folder it can write to - the builds
 *   are Developer ID signed and notarized since v0.2.5): electron-updater
 *   downloads the release's `.zip` and verifies its sha512, Squirrel.Mac
 *   unpacks it and checks its code signature against this app's, and the
 *   phase turns `ready` only on Squirrel's own `update-downloaded`. "Restart
 *   to update" is `quitAndInstall()`; any other quit installs it too
 *   (`autoInstallOnAppQuit`). Differential (blockmap) downloads stay off.
 * - `manual` (Windows, Linux, `pnpm dev`, a copy run from the DMG or a
 *   read-only folder): the installer (.dmg / .exe / .AppImage) is fetched into
 *   ~/Downloads by `update-download.ts` and the user installs it by hand.
 *
 * Only published, non-prerelease releases are seen. A release may go live
 * before one platform's files are in it: that platform reads "up to date"
 * until they are (`isNothingYet`), never an error.
 *
 * One `UpdaterState` (see updater-state.ts) is the truth for every window: the
 * Settings → General Updates row, the workspace banner and the gear dot render
 * it; main broadcasts `updater:state` on every transition. Main also owns the
 * timers (first check shortly after launch, then every few hours while the
 * renderer's "check automatically" setting is on) and the once-per-version OS
 * notification, so a torn-off session window can't duplicate either.
 */

const CHANNELS = [
  'updater:getState',
  'updater:check',
  'updater:download',
  'updater:cancel',
  'updater:openInstaller',
  'updater:showInFinder',
  'updater:openWhatsNew',
  'updater:setAutoCheck',
  'updater:restart',
] as const;

/**
 * How long Squirrel.Mac gets from the moment the downloaded zip is offered to
 * it until it has fetched, unpacked and verified it, before the download is
 * failed instead of sitting on "Preparing" forever.
 */
const STAGE_TIMEOUT_MS = 3 * 60_000;

type ElectronUpdaterModule = typeof import('electron-updater');
type AppUpdater = ElectronUpdaterModule['autoUpdater'];
type CancellationTokenClass = ElectronUpdaterModule['CancellationToken'];

/**
 * `autoUpdater` out of whatever `import('electron-updater')` hands back. Main
 * is bundled as ESM and electron-updater is CommonJS whose `autoUpdater` is a
 * lazy getter on `module.exports`, so Node's interop puts it on `default` and
 * the namespace has NO named `autoUpdater` (verified with the packaged app's
 * own Electron in run-as-node mode, 2026-09-16). A bundler, a CJS require or
 * a test mock exposes it as a named export instead - take either, and refuse
 * loudly when neither is there so the check can fail instead of hanging.
 */
export function autoUpdaterOf(mod: unknown): AppUpdater {
  // Probe with `in` before reading: a test's mock namespace throws on a read
  // of an export the mock never defined, where Node's just answers undefined.
  const ns = mod && typeof mod === 'object' ? (mod as Record<string, unknown>) : {};
  const named = 'autoUpdater' in ns ? (ns.autoUpdater as AppUpdater | undefined) : undefined;
  const dflt =
    'default' in ns ? (ns.default as { autoUpdater?: AppUpdater } | undefined) : undefined;
  const au = named ?? dflt?.autoUpdater;
  if (!au) throw new Error('electron-updater exports no autoUpdater');
  return au;
}

/** `CancellationToken` out of `import('electron-updater')`, read the same two ways as `autoUpdaterOf`. */
export function cancellationTokenOf(mod: unknown): CancellationTokenClass {
  const ns = mod && typeof mod === 'object' ? (mod as Record<string, unknown>) : {};
  const named =
    'CancellationToken' in ns ? (ns.CancellationToken as CancellationTokenClass) : undefined;
  const dflt =
    'default' in ns
      ? (ns.default as { CancellationToken?: CancellationTokenClass } | undefined)
      : undefined;
  const Token = named ?? dflt?.CancellationToken;
  if (!Token) throw new Error('electron-updater exports no CancellationToken');
  return Token;
}

/**
 * `restart` when Squirrel.Mac can swap this copy in place: macOS, packaged,
 * and both the `.app` and the folder holding it writable by this user.
 * Everything else is `manual` - including a copy run straight from the
 * mounted DMG or from App Translocation's read-only mount (an app opened from
 * ~/Downloads without being moved), and /Applications for a user who can't
 * write there, all of which Squirrel refuses.
 */
export function installModeFor(opts: {
  platform: NodeJS.Platform;
  packaged: boolean;
  /** `app.getPath('exe')`: …/double0.app/Contents/MacOS/double0 */
  exePath: string;
  writable: (path: string) => boolean;
}): InstallMode {
  if (opts.platform !== 'darwin' || !opts.packaged) return 'manual';
  // A macOS path: posix rules whatever the host (the test runs on Windows too).
  const bundle = posix.resolve(opts.exePath, '..', '..', '..');
  if (!bundle.endsWith('.app')) return 'manual';
  return opts.writable(bundle) && opts.writable(posix.dirname(bundle)) ? 'restart' : 'manual';
}

function isWritable(path: string): boolean {
  try {
    accessSync(path, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export type UpdaterHost = {
  /** Every live renderer window (state broadcast). */
  windows: () => Iterable<BrowserWindow>;
  /** The main app window, for "click the notification → open Settings". */
  mainWindow: () => BrowserWindow | null;
  /** Override the log file (tests); default `<logs>/updater.log`. */
  logPath?: string;
  /** Override the launch-time `installModeFor` answer (tests). */
  installMode?: InstallMode;
  /** Override STAGE_TIMEOUT_MS (tests). */
  stageTimeoutMs?: number;
  /**
   * "Restart to update" closes every window before Electron emits
   * `before-quit`, so the app hears of the restart here: `start` right before
   * the windows close, `aborted` when a window refused to close (unsaved
   * edits - the app keeps running, the update waits for the next quit),
   * `failed` when Squirrel.Mac errored after the windows were gone.
   */
  onRestart?: (phase: 'start' | 'aborted' | 'failed') => void;
  /**
   * Asked before anything closes: a restart is a quit, and a quit that would
   * end busy sessions confirms first.
   * It has to happen here - every window is closed before `before-quit`, and
   * a closing window kills the shells it owns when sessions are set to stop,
   * so a confirm in `before-quit` would come too late. False calls the
   * restart off; the update stays staged for the next quit or click. Default:
   * go ahead.
   */
  confirmRestart?: () => Promise<boolean>;
  /**
   * Where the `updater:*` channels register: Pro's registrar for the
   * `updates` feature. Default
   * `ipcMain` - what the module's own tests use.
   */
  ipc?: IpcRegistrar;
};

/** Where electron-builder bakes the provider config in a packaged app. */
export function updaterConfigPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'app-update.yml')
    : join(app.getAppPath(), 'dev-app-update.yml');
}

export function registerUpdaterIpc(host: UpdaterHost): () => void {
  const ipc: IpcRegistrar = host.ipc ?? ipcMain;
  const installMode =
    host.installMode ??
    installModeFor({
      platform: process.platform,
      packaged: app.isPackaged,
      exePath: app.getPath('exe'),
      writable: isWritable,
    });
  let state: UpdaterState = initialUpdaterState(app.getVersion(), true, installMode);
  let updater: AppUpdater | null = null;
  let CancellationToken: CancellationTokenClass | null = null;
  let updaterLoad: Promise<AppUpdater | null> | null = null;
  let firstTimer: ReturnType<typeof setTimeout> | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let download: DownloadHandle | null = null;
  // `restart` mode: the running electron-updater download, and the wait for
  // Squirrel.Mac to finish staging what it downloaded.
  let inPlaceDownload: InstanceType<CancellationTokenClass> | null = null;
  let stageTimer: ReturnType<typeof setTimeout> | null = null;
  const stageTimeoutMs = host.stageTimeoutMs ?? STAGE_TIMEOUT_MS;
  // A "Restart to update" in flight, and the windows watched for refusing it.
  let restarting = false;
  let unloadWatch: Array<{ contents: WebContents; fn: () => void }> = [];
  // Only our listeners come off on dispose: AppUpdater keeps its own `error`
  // logger, and Squirrel.Mac can still report after the quit that disposed us
  // (a staged update installs then) - an `error` emit with no listener throws.
  const ownListeners: Array<[event: string, fn: (...args: unknown[]) => void]> = [];
  let notifiedVersion: string | null = null;
  // Per-check bookkeeping: did electron-updater emit any outcome event, and the
  // still-running "describe the found release" work (see `check`).
  let sawCheckEvent = false;
  let pendingFound: Promise<void> | null = null;
  const repo = readReleaseRepo(updaterConfigPath());
  // Field-debuggable trail of every check/transition/download (see updater-log.ts).
  const log = createUpdaterLog(host.logPath ?? join(app.getPath('logs'), 'updater.log'));
  let lastProgressBucket = -1;
  log.info('updater.registered', {
    version: state.current,
    packaged: app.isPackaged,
    installMode,
    config: updaterConfigPath(),
    repo: repo ? `${repo.owner}/${repo.repo}` : null,
  });

  const phaseNow = (): UpdaterState['phase'] => state.phase;

  const broadcast = (): void => {
    for (const w of host.windows()) {
      if (!w.isDestroyed()) w.webContents.send('updater:state', state);
    }
  };

  const dispatch = (event: UpdaterEvent): void => {
    const prev = state;
    const next = reduceUpdater(state, event);
    if (next === state) return;
    state = next;
    if (event.type === 'progress') {
      // Once per 10 % step, not once per chunk.
      const pct = next.progress?.percent;
      const bucket = pct == null ? -1 : Math.floor(pct / 10);
      if (bucket !== lastProgressBucket) {
        lastProgressBucket = bucket;
        log.info('download.progress', {
          percent: bucket < 0 ? null : bucket * 10,
          received: next.progress?.received,
          total: next.progress?.total,
        });
      }
    } else {
      lastProgressBucket = -1;
      log.info(`state.${event.type}`, {
        from: prev.phase,
        to: next.phase,
        ...(next.info ? { version: next.info.version } : {}),
        ...(event.type === 'error' ? { message: event.message } : {}),
        ...(event.type === 'downloaded' ? { path: event.path } : {}),
        ...(event.type === 'set-auto-check' ? { autoCheck: event.value } : {}),
      });
    }
    broadcast();
    if (event.type === 'found' && state.phase === 'available') notifyOnce(state.info!);
  };

  // --- electron-updater (lazy: it touches the filesystem on import) ----------

  const loadUpdater = (): Promise<AppUpdater | null> => {
    if (updaterLoad) return updaterLoad;
    updaterLoad = (async () => {
      // Without a provider config the check can't run: a dev checkout with no
      // dev-app-update.yml, or a packaged build made without `publish`.
      if (!existsSync(updaterConfigPath())) return null;
      const mod = await import('electron-updater');
      const au = autoUpdaterOf(mod);
      if (installMode === 'restart') CancellationToken = cancellationTokenOf(mod);
      // Downloads start on the user's click, never on a check.
      au.autoDownload = false;
      // In place, Squirrel.Mac takes the zip as soon as it is downloaded and
      // installs it on any quit; without this it would only be handed over by
      // quitAndInstall(), turning the Restart click into a wait.
      au.autoInstallOnAppQuit = installMode === 'restart';
      au.disableDifferentialDownload = true;
      au.allowPrerelease = false;
      // electron-updater's own lines (feed resolution, yml parsing, the zip's
      // sha512 and Squirrel.Mac's hand-off) go to the updater log, not the
      // console.
      au.logger = log.electronUpdaterLogger;
      if (!app.isPackaged) au.forceDevUpdateConfig = true;
      log.info('updater.loaded', { forceDevUpdateConfig: au.forceDevUpdateConfig });
      const listen = <A extends unknown[]>(event: string, fn: (...args: A) => void): void => {
        const handler = fn as unknown as (...args: unknown[]) => void;
        (au as unknown as NodeJS.EventEmitter).on(event, handler);
        ownListeners.push([event, handler]);
      };
      listen('update-available', (info: UpdateInfo) => {
        sawCheckEvent = true;
        log.info('check.found', { version: info.version, files: info.files?.length ?? 0 });
        // Describing the release fetches notes - it finishes AFTER
        // checkForUpdates() resolves, so `check` awaits this before deciding
        // the check ended with nothing.
        pendingFound = describeRelease(info).then((lite) =>
          dispatch({ type: 'found', info: lite, at: Date.now() }),
        );
      });
      listen('update-not-available', () => {
        sawCheckEvent = true;
        dispatch({ type: 'none', at: Date.now() });
      });
      listen('error', (err: Error) => {
        sawCheckEvent = true;
        // Also a failed in-place download (electron-updater's own, or
        // Squirrel.Mac's: a zip whose signature doesn't match this app) and a
        // restart Squirrel.Mac could not carry out.
        const phase = phaseNow();
        const during =
          phase === 'downloading' ? 'download' : phase === 'ready' ? 'install' : 'check';
        if (during === 'check' && isNothingYet(err)) {
          log.info('check.nothing-yet', { code: codeOf(err) });
          dispatch({ type: 'none', at: Date.now() });
          return;
        }
        log.error(`${during}.error`, err);
        clearStageTimer();
        dispatch({
          type: 'error',
          message: humanizeError(err),
        });
        if (restarting) endRestart('failed');
      });
      if (installMode === 'restart') {
        listen('download-progress', (p: ProgressInfo) =>
          dispatch({ type: 'progress', received: p.transferred, total: p.total || null }),
        );
        listen('update-downloaded', onHandedOver);
        nativeUpdater.on('update-downloaded', onStaged);
      }
      updater = au;
      return au;
    })();
    return updaterLoad;
  };

  /** electron-updater's UpdateInfo → our lite shape (+ notes from releases.json). */
  const describeRelease = async (info: {
    version: string;
    releaseDate?: string;
    files?: Array<{ url: string; sha512?: string; size?: number }>;
  }): Promise<UpdateInfoLite> => {
    const files = (info.files ?? []).map((f) => ({
      url: f.url,
      size: f.size ?? null,
      sha512: f.sha512 ?? null,
    }));
    // Under Rosetta, electron-updater installs the arm64 build (it prefers the
    // native one), so the zip named and sized here must be that one too.
    const arch =
      installMode === 'restart' && app.runningUnderARM64Translation ? 'arm64' : process.arch;
    const picked = pickInstaller(
      files,
      process.platform as 'darwin' | 'win32' | 'linux',
      arch,
      installMode,
      linuxPackageOf(process.env),
    );
    const notes = await fetchNotes(info.version);
    return {
      version: info.version,
      releaseDate: info.releaseDate ?? null,
      notes,
      file: picked
        ? {
            url: repo
              ? `${releaseDownloadBase(repo, info.version)}/${encodeURIComponent(fileName(picked.url))}`
              : picked.url,
            name: fileName(picked.url),
            size: picked.size ?? null,
            sha512: picked.sha512 ?? null,
          }
        : null,
    };
  };

  const fetchNotes = async (version: string): Promise<string[]> => {
    if (!repo) return [];
    try {
      const res = await net.fetch(`${releaseDownloadBase(repo, version)}/releases.json`, {
        cache: 'no-store',
      });
      if (!res.ok) return [];
      const feed = parseReleasesFeed(await res.text());
      return findRelease(feed, version)?.notes ?? [];
    } catch {
      // Notes are a nicety; the yml already told us the version and file.
      return [];
    }
  };

  const check = async (trigger: 'startup' | 'interval' | 'manual'): Promise<void> => {
    if (
      state.phase === 'checking' ||
      state.phase === 'downloading' ||
      // Staged by Squirrel.Mac: nothing left but the restart.
      (state.phase === 'ready' && state.installMode === 'restart')
    ) {
      log.info('check.skipped', { trigger, phase: state.phase });
      return;
    }
    log.info('check.started', { trigger, current: state.current });
    dispatch({ type: 'check' });
    let au: AppUpdater | null;
    try {
      au = await loadUpdater();
    } catch (err) {
      // v0.2.1: the load threw (no `autoUpdater` on the ESM namespace) OUTSIDE
      // this try, the rejection escaped the IPC handler, the state stayed
      // `checking` forever and the log never said why. Fail the check with the
      // reason and forget the rejected promise so the next check loads again.
      updaterLoad = null;
      log.error('check.load-failed', err, { trigger });
      const msg = err instanceof Error ? err.message : String(err);
      dispatch({ type: 'error', message: `The updater failed to load - ${msg}` });
      return;
    }
    if (!au) {
      log.error('check.no-config', new Error('no updater config'), { config: updaterConfigPath() });
      dispatch({
        type: 'error',
        message: app.isPackaged
          ? 'This build has no update feed configured'
          : 'Update checks need dev-app-update.yml in development',
      });
      return;
    }
    sawCheckEvent = false;
    pendingFound = null;
    try {
      await au.checkForUpdates();
      // `update-available` fires before the promise resolves, but describing
      // the release (notes fetch) finishes later - wait for it so the "found"
      // transition can't be pre-empted by the no-event fallback below.
      if (pendingFound) await pendingFound;
      // No outcome event at all (the updater decided not to run, e.g. dev
      // without a forced config): close the check as up to date. Read the
      // phase through a call - `state` is reassigned by dispatch, which TS's
      // narrowing of the `let` across the await can't see.
      if (!sawCheckEvent && phaseNow() === 'checking') dispatch({ type: 'none', at: Date.now() });
    } catch (err) {
      // Said by the `error` event already, which closed the check.
      if (isNothingYet(err)) {
        if (phaseNow() === 'checking') dispatch({ type: 'none', at: Date.now() });
        return;
      }
      log.error('check.failed', err, { trigger });
      dispatch({ type: 'error', message: humanizeError(err) });
    }
  };

  // --- in-place download (`restart` mode) ------------------------------------

  /**
   * electron-updater's `update-downloaded`: the zip is on disk, sha512-checked,
   * and offered to Squirrel.Mac - which has yet to fetch, unpack and verify it.
   * The watchdog starts here; `downloadUpdate()` itself only settles once
   * Squirrel has fetched the file, which it may never do.
   */
  const onHandedOver = (): void => {
    log.info('download.handed-over', { version: state.info?.version });
    if (phaseNow() !== 'downloading') return;
    const total = state.progress?.total ?? state.info?.file?.size ?? null;
    if (total) dispatch({ type: 'progress', received: total, total });
    clearStageTimer();
    stageTimer = setTimeout(() => {
      stageTimer = null;
      log.error('download.stage-timeout', new Error('no update-downloaded from Squirrel.Mac'));
      dispatch({ type: 'error', message: "The update couldn't be prepared" });
    }, stageTimeoutMs);
  };

  /**
   * Squirrel.Mac unpacked the zip and accepted its signature: restart installs
   * it. Also after the watchdog gave up - the next quit installs it anyway, so
   * the row must offer the restart (the reducer takes it from `failed` too).
   */
  const onStaged = (): void => {
    clearStageTimer();
    log.info('download.staged', { version: state.info?.version, phase: state.phase });
    dispatch({ type: 'downloaded', path: null });
  };
  const clearStageTimer = (): void => {
    if (stageTimer) clearTimeout(stageTimer);
    stageTimer = null;
  };

  const downloadInPlace = (): { ok: true } | { error: string } => {
    const au = updater;
    // The check that found this release loaded both.
    if (!au || !CancellationToken) return { error: 'Check for updates again first' };
    const token = new CancellationToken();
    inPlaceDownload = token;
    // Progress, the hand-over and Squirrel's answer arrive as events
    // (`onHandedOver`, `onStaged`, `error`); the promise only matters when it
    // fails without one.
    au.downloadUpdate(token)
      .catch((err: unknown) => {
        if (token.cancelled) {
          log.info('download.cancelled');
          dispatch({ type: 'cancel' });
        } else if (phaseNow() === 'downloading') {
          // electron-updater reports its failures through `error` first; this
          // is for one that didn't.
          log.error('download.failed', err);
          dispatch({ type: 'error', message: humanizeError(err) });
        }
      })
      .finally(() => {
        if (inPlaceDownload === token) inPlaceDownload = null;
      });
    return { ok: true };
  };

  // --- restart to update ----------------------------------------------------

  const endRestart = (outcome: 'aborted' | 'failed'): void => {
    if (!restarting) return;
    restarting = false;
    for (const { contents, fn } of unloadWatch) {
      if (!contents.isDestroyed()) contents.removeListener('will-prevent-unload', fn);
    }
    unloadWatch = [];
    log.info('install.restart-ended', { outcome });
    host.onRestart?.(outcome);
  };

  // --- periodic checks -------------------------------------------------------

  const schedule = (): void => {
    clearTimers();
    if (!state.autoCheck) return;
    firstTimer = setTimeout(() => void check('startup'), FIRST_CHECK_DELAY_MS);
    intervalTimer = setInterval(() => void check('interval'), CHECK_INTERVAL_MS);
  };
  const clearTimers = (): void => {
    if (firstTimer) clearTimeout(firstTimer);
    if (intervalTimer) clearInterval(intervalTimer);
    firstTimer = null;
    intervalTimer = null;
  };

  // --- OS notification, once per version -------------------------------------

  const notifyOnce = (info: UpdateInfoLite): void => {
    if (notifiedVersion === info.version || !Notification.isSupported()) return;
    notifiedVersion = info.version;
    log.info('notify.shown', { version: info.version });
    const size = info.file?.size ? ` (${formatSize(info.file.size)})` : '';
    const n = new Notification({
      title: 'Update available',
      body: `double0 v${info.version} is ready to download${size}. Click to open Settings.`,
      silent: true,
    });
    n.on('click', () => {
      const win = host.mainWindow();
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.send('updater:openSettings');
    });
    n.show();
  };

  // --- IPC -------------------------------------------------------------------

  ipc.handle('updater:getState', (e) => (isTrustedSender(e) ? state : null));

  ipc.handle('updater:check', async (e) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender' };
    await check('manual');
    return { ok: true };
  });

  ipc.handle('updater:download', async (e) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender' };
    if (state.phase !== 'available' || !state.info?.file) return { error: 'Nothing to download' };
    const file = state.info.file;
    log.info('download.started', {
      version: state.info.version,
      url: file.url,
      size: file.size,
      verified: file.sha512 != null,
      installMode,
    });
    dispatch({ type: 'download' });
    if (installMode === 'restart') return downloadInPlace();
    download = startDownload({
      session: session.defaultSession,
      url: file.url,
      name: file.name,
      dir: app.getPath('downloads'),
      sha512: file.sha512,
      onProgress: (received, total) => dispatch({ type: 'progress', received, total }),
    });
    download.done
      .then(async (path) => {
        await markInstallerExecutable(path).catch((err) => log.error('download.chmod-failed', err));
        dispatch({ type: 'downloaded', path });
      })
      .catch((err) => {
        if (err instanceof DownloadCancelledError) {
          log.info('download.cancelled');
          dispatch({ type: 'cancel' });
        } else {
          log.error('download.failed', err);
          dispatch({ type: 'error', message: humanizeError(err) });
        }
      })
      .finally(() => {
        download = null;
      });
    return { ok: true };
  });

  ipc.handle('updater:cancel', (e) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender' };
    download?.cancel();
    // Only while electron-updater still downloads; once Squirrel.Mac has the
    // zip there is nothing to cancel (the row hides the button by then).
    inPlaceDownload?.cancel();
    return { ok: true };
  });

  ipc.handle('updater:restart', async (e) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender' };
    if (state.phase !== 'ready' || state.installMode !== 'restart' || !updater) {
      return { error: 'No update is ready to install' };
    }
    // A second click while the confirm is up, or while the windows close.
    if (restarting) return { ok: true };
    if (host.confirmRestart && !(await host.confirmRestart())) {
      log.info('install.restart-cancelled', { version: state.info?.version });
      return { ok: true, cancelled: true };
    }
    // The confirm may have taken a while: the staged update must still be there.
    if (state.phase !== 'ready' || !updater) return { error: 'No update is ready to install' };
    log.info('install.restart', { version: state.info?.version });
    restarting = true;
    // Closes every window first - one guarding unsaved edits can still say no
    // (its `beforeunload` cancels: observed, never overridden), and the update
    // then waits for the next quit - then Squirrel.Mac quits the app, swaps
    // the bundle and relaunches it.
    for (const w of host.windows()) {
      if (w.isDestroyed()) continue;
      const fn = (): void => endRestart('aborted');
      w.webContents.once('will-prevent-unload', fn);
      unloadWatch.push({ contents: w.webContents, fn });
    }
    host.onRestart?.('start');
    updater.quitAndInstall();
    return { ok: true };
  });

  ipc.handle('updater:openInstaller', async (e) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender' };
    const p = state.downloadedPath;
    if (!p || !existsSync(p)) return { error: 'The downloaded file is gone - download it again' };
    const err = await shell.openPath(p);
    if (err) log.error('install.open-failed', new Error(err), { path: p });
    else log.info('install.opened', { path: p });
    return err ? { error: err } : { ok: true };
  });

  ipc.handle('updater:showInFinder', (e) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender' };
    const p = state.downloadedPath;
    if (!p || !existsSync(p)) return { error: 'The downloaded file is gone - download it again' };
    shell.showItemInFolder(p);
    return { ok: true };
  });

  ipc.handle('updater:openWhatsNew', async (e) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender' };
    if (!repo) return { error: 'This build has no update feed configured' };
    await shell.openExternal(releasePage(repo, state.info?.version));
    return { ok: true };
  });

  ipc.handle('updater:setAutoCheck', (e, value: unknown) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender' };
    if (typeof value !== 'boolean') return { error: 'Invalid arguments' };
    const was = state.autoCheck;
    dispatch({ type: 'set-auto-check', value });
    if (was !== value) schedule();
    return { ok: true };
  });

  schedule();

  return () => {
    clearTimers();
    clearStageTimer();
    download?.cancel();
    inPlaceDownload?.cancel();
    const au = updater as unknown as NodeJS.EventEmitter | null;
    for (const [event, fn] of ownListeners) au?.removeListener(event, fn);
    ownListeners.length = 0;
    if (installMode === 'restart') nativeUpdater.removeListener('update-downloaded', onStaged);
    for (const { contents, fn } of unloadWatch) {
      if (!contents.isDestroyed()) contents.removeListener('will-prevent-unload', fn);
    }
    for (const c of CHANNELS) ipc.removeHandler(c);
  };
}

function codeOf(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
}

/**
 * No release to offer yet, as opposed to a check that failed: the repository
 * has no published release (or only prereleases), or the newest one does not
 * hold this platform's files so far. Read off the code alone:
 * `ERR_UPDATER_LATEST_VERSION_NOT_FOUND` is NOT one of them - electron-updater
 * (6.8.11, GitHubProvider.js) throws it for any failed request, being offline
 * included, and "up to date" would then be a lie.
 */
function isNothingYet(err: unknown): boolean {
  const code = codeOf(err);
  return (
    code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' || code === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS'
  );
}

function humanizeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|net::ERR|fetch failed|getaddrinfo/i.test(msg)) {
    return "Couldn't reach the update server - check your connection";
  }
  // builder-util-runtime's HttpError: the status is a field, its message the raw
  // response with advice about tokens nobody here has.
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  if (typeof status === 'number' || /HttpError: \d/.test(msg))
    return 'GitHub did not answer the update check - try again later';
  // Squirrel.Mac refusing the unpacked app.
  if (/code signature|designated requirement|did not pass validation/i.test(msg))
    return "The update's signature doesn't match this app";
  if (/read-only/i.test(msg)) return "double0 can't update itself in this folder";
  return msg.length > 160 ? `${msg.slice(0, 157)}…` : msg;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  return mb < 100 ? `${mb.toFixed(mb < 10 ? 1 : 0)} MB` : `${Math.round(mb)} MB`;
}
