/**
 * The updater's state machine, kept pure (no Electron) so every transition is
 * unit-testable. `updater.ts` feeds it events from electron-updater, the
 * download helper and the renderer's IPC calls, and broadcasts the resulting
 * state to every window; the Settings → General Updates row, the workspace
 * banner and the gear dot all render from this one object.
 *
 *   idle ──check──▶ checking ──none──▶ up-to-date
 *                      │
 *                      ├──found──▶ available ──download──▶ downloading ──downloaded──▶ ready
 *                      │                ▲                        │
 *                      │                └────────cancel──────────┘
 *                      └──error──▶ failed ◀──error── (downloading)
 *
 * Any state accepts `check` again - except `ready` in `restart` mode, where
 * Squirrel.Mac already holds the new build and a newer release is the
 * relaunched app's to find. `found` for the version already on disk is
 * reported as `up-to-date` so a user on the newest build never sees a prompt.
 *
 * `restart` mode adds two edges: Squirrel.Mac's `downloaded` (path null) is
 * taken from any phase with a release in hand - a stage that lands after the
 * watchdog failed the download still installs on the next quit - and `ready`
 * accepts `error`, for a restart Squirrel could not carry out.
 */

/**
 * How a downloaded update reaches the disk. `restart`: macOS, a packaged app in
 * a folder it can write to - electron-updater downloads the zip, Squirrel.Mac
 * stages it, and a restart (or any quit) swaps the bundle in place. `manual`:
 * everything else (Windows, Linux, `pnpm dev`, a copy run from the DMG or a
 * translocated / read-only folder) - the installer lands in ~/Downloads and
 * the user installs it by hand. Fixed for the life of the process.
 */
export type InstallMode = 'restart' | 'manual';

export type UpdaterPhase =
  'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'ready' | 'failed';

/** One downloadable artifact of a release (from the electron-builder feed). */
export type UpdateFile = {
  /** Absolute download URL. */
  url: string;
  /** File name on disk (the feed's artifact name). */
  name: string;
  /** Size in bytes, when the feed knows it. */
  size: number | null;
  /** Base64 sha512 as electron-builder writes it, when known. */
  sha512: string | null;
};

export type UpdateInfoLite = {
  version: string;
  /** ISO date of the release, when the feed carries one. */
  releaseDate: string | null;
  /** Release notes (one bullet per entry) - from releases.json, may be empty. */
  notes: string[];
  /** The installer for this machine's platform/arch, or null when the feed has none. */
  file: UpdateFile | null;
};

export type DownloadProgress = {
  received: number;
  total: number | null;
  /** 0–100 when `total` is known, else null. */
  percent: number | null;
};

export type UpdaterState = {
  phase: UpdaterPhase;
  /** Version of the running app (semver string). */
  current: string;
  info: UpdateInfoLite | null;
  /** Epoch ms of the last completed check (success or "up to date"). */
  checkedAt: number | null;
  progress: DownloadProgress | null;
  /** Where the installer landed once `ready` (`manual` mode; null in `restart` mode). */
  downloadedPath: string | null;
  error: string | null;
  /** Whether main runs the periodic checks (mirrors the renderer's setting). */
  autoCheck: boolean;
  installMode: InstallMode;
};

export type UpdaterEvent =
  | { type: 'check' }
  | { type: 'found'; info: UpdateInfoLite; at: number }
  | { type: 'none'; at: number }
  | { type: 'error'; message: string }
  | { type: 'download' }
  | { type: 'progress'; received: number; total: number | null }
  | { type: 'downloaded'; path: string | null }
  | { type: 'cancel' }
  | { type: 'set-auto-check'; value: boolean };

export function initialUpdaterState(
  current: string,
  autoCheck = true,
  installMode: InstallMode = 'manual',
): UpdaterState {
  return {
    phase: 'idle',
    current,
    info: null,
    checkedAt: null,
    progress: null,
    downloadedPath: null,
    error: null,
    autoCheck,
    installMode,
  };
}

/** Pure transition function - returns the same object when an event is ignored. */
export function reduceUpdater(state: UpdaterState, event: UpdaterEvent): UpdaterState {
  switch (event.type) {
    case 'check':
      // A check is allowed from every phase except mid-download (the file is
      // already on its way; a new check would only race it).
      if (state.phase === 'downloading' || state.phase === 'checking') return state;
      // Squirrel.Mac has staged this build; the restart is all that is left.
      if (state.phase === 'ready' && state.installMode === 'restart') return state;
      return { ...state, phase: 'checking', error: null };
    case 'found':
      if (state.phase !== 'checking') return state;
      // The feed can only ever answer "found" for a newer version, but guard the
      // obvious: the version on disk is never an update.
      if (compareVersions(event.info.version, state.current) <= 0) {
        return { ...state, phase: 'up-to-date', info: null, checkedAt: event.at };
      }
      // A build the user already downloaded stays `ready` - don't make them fetch
      // it again because a timer re-checked.
      if (state.downloadedPath && state.info?.version === event.info.version) {
        return { ...state, phase: 'ready', info: event.info, checkedAt: event.at };
      }
      return {
        ...state,
        phase: 'available',
        info: event.info,
        checkedAt: event.at,
        progress: null,
        downloadedPath: null,
      };
    case 'none':
      if (state.phase !== 'checking') return state;
      return { ...state, phase: 'up-to-date', info: null, checkedAt: event.at, progress: null };
    case 'error':
      if (
        state.phase !== 'checking' &&
        state.phase !== 'downloading' &&
        !(state.phase === 'ready' && state.installMode === 'restart')
      ) {
        return state;
      }
      return { ...state, phase: 'failed', error: event.message, progress: null };
    case 'download':
      if (state.phase !== 'available' || !state.info?.file) return state;
      return {
        ...state,
        phase: 'downloading',
        progress: { received: 0, total: state.info.file.size, percent: 0 },
        error: null,
      };
    case 'progress': {
      if (state.phase !== 'downloading') return state;
      const total = event.total ?? state.info?.file?.size ?? null;
      const percent =
        total && total > 0
          ? Math.max(0, Math.min(100, Math.round((event.received / total) * 100)))
          : null;
      return { ...state, progress: { received: event.received, total, percent } };
    }
    case 'downloaded': {
      const lateStage =
        state.installMode === 'restart' &&
        event.path === null &&
        state.info != null &&
        state.phase !== 'ready';
      if (state.phase !== 'downloading' && !lateStage) return state;
      return { ...state, phase: 'ready', downloadedPath: event.path, progress: null, error: null };
    }
    case 'cancel':
      if (state.phase !== 'downloading') return state;
      return { ...state, phase: 'available', progress: null };
    case 'set-auto-check':
      if (state.autoCheck === event.value) return state;
      return { ...state, autoCheck: event.value };
    default:
      return state;
  }
}

/**
 * Semver-ish compare on the numeric triple (pre-release tags sort before their
 * release: `0.5.0-beta.1 < 0.5.0`). Returns <0, 0, >0. Anything unparsable is
 * treated as 0.0.0 so a broken feed can never look like an upgrade.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
  }
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  return pa.pre < pb.pre ? -1 : 1;
}

function parseVersion(v: string): { nums: number[]; pre: string | null } {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(v.trim());
  if (!m) return { nums: [0, 0, 0], pre: null };
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null };
}

export type Platform = 'darwin' | 'win32' | 'linux';
export type Arch = 'arm64' | 'x64' | string;

/** A feed file entry as electron-updater / releases.json describe it. */
export type FeedFile = { url: string; size?: number | null; sha512?: string | null };

/** How a Linux build was installed: an AppImage runs with `APPIMAGE` set to its own path. */
export type LinuxPackage = 'appimage' | 'deb';

export function linuxPackageOf(env: Record<string, string | undefined>): LinuxPackage {
  return env.APPIMAGE ? 'appimage' : 'deb';
}

/**
 * Pick the file this machine updates from out of a release's file list: the
 * user-facing installer - `.dmg` on macOS, `.exe` on Windows, on Linux the
 * same kind of package the app runs from (`.AppImage` or `.deb`; a `.deb`
 * install was offered an AppImage and never updated, 2026-10-29) - or, in
 * `restart` mode on macOS, the `.zip` Squirrel.Mac installs from. Prefers the
 * entry whose name carries this arch (`-arm64`, `-x64`), then an arch-neutral
 * name, never the other arch. Returns null when the feed has nothing
 * installable.
 */
export function pickInstaller(
  files: FeedFile[],
  platform: Platform,
  arch: Arch,
  mode: InstallMode = 'manual',
  linuxPackage: LinuxPackage = 'appimage',
): FeedFile | null {
  const ext =
    platform === 'darwin'
      ? mode === 'restart'
        ? '.zip'
        : '.dmg'
      : platform === 'win32'
        ? '.exe'
        : linuxPackage === 'deb'
          ? '.deb'
          : '.appimage';
  const candidates = files.filter((f) => fileName(f.url).toLowerCase().endsWith(ext));
  if (candidates.length === 0) return null;
  const hasArch = (f: FeedFile, a: string): boolean =>
    new RegExp(`[-_.]${a}(?=[-_.]|$)`, 'i').test(fileName(f.url));
  const other = arch === 'arm64' ? 'x64' : 'arm64';
  return (
    candidates.find((f) => hasArch(f, arch)) ??
    candidates.find((f) => !hasArch(f, other) && !hasArch(f, 'universal')) ??
    candidates.find((f) => hasArch(f, 'universal')) ??
    null
  );
}

/** Last path segment of a URL or bare file name, without a query string. */
export function fileName(urlOrName: string): string {
  const noQuery = urlOrName.split('?')[0];
  const seg = noQuery.split('/').pop() ?? noQuery;
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/** Interval helpers: first check shortly after launch, then every few hours. */
export const FIRST_CHECK_DELAY_MS = 30_000;
export const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
