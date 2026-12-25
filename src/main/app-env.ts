/**
 * Which environment this instance belongs to - the one fact behind the red
 * launcher icon (app-icon.ts), the " - DEV" suffix on every window title
 * (index.ts, createWindow) and the DEV badge in the header, which is the
 * window's title bar (window-chrome.ts). The logo itself stays untouched.
 *
 * `production` means exactly one thing: a package built by the release path,
 * which bakes the official-build flag in (scripts/main-env.mjs). Everything
 * else is `local` - `pnpm dev`, a package someone built themselves, a fork's:
 * it gets its own data folder, looks different next to the installed app,
 * never updates itself and never reports a crash.
 *
 *
 * Pure (no Electron) so the rule is testable; app-icon.ts binds it.
 */
export type AppEnv = 'local' | 'production';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);

/**
 * True when `url` names the developer's own machine - or cannot name any host
 * at all.
 */
export function isLoopbackUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return (
      LOOPBACK_HOSTS.has(hostname) || hostname.startsWith('127.') || hostname.endsWith('.localhost')
    );
  } catch {
    return true;
  }
}

export function resolveAppEnv(input: {
  packaged: boolean;
  /** `process.env.VITE_OFFICIAL_BUILD` as baked into the main bundle: `1`, or unset. */
  officialBuild: string | undefined;
}): AppEnv {
  if (!input.packaged) return 'local';
  return input.officialBuild === '1' ? 'production' : 'local';
}

/**
 * The environment this instance SHOWS - the DEV badge, the " - DEV" title
 * suffix and the red icon - as opposed to the one it IS (`resolveAppEnv`),
 * which keeps deciding the data folder, the deep-link scheme and crash
 * reporting. `DOUBLE0_DEMO=1` makes an unpackaged (`pnpm dev`) instance look
 * like the release, for the seeded instance marketing films
 * (recorded demo footage): footage must not show the
 * dev tells. A packaged build ignores it - a local packaged build must never
 * pass for the release next to the installed app.
 */
export function resolveShownEnv(input: {
  env: AppEnv;
  packaged: boolean;
  /** `process.env.DOUBLE0_DEMO`. */
  demo: string | undefined;
}): AppEnv {
  return isDemoInstance(input) ? 'production' : input.env;
}

/**
 * A `DOUBLE0_DEMO=1` dev instance - the seeded one marketing films and
 * screenshots. Besides hiding the dev tells (`resolveShownEnv`) it hides the
 * macOS traffic lights and the room the header keeps for them: a screencast
 * or screenshot of the page never captures the native buttons, so the footage
 * would show an empty gap before the logo. A packaged build is never one.
 */
export function isDemoInstance(input: { packaged: boolean; demo: string | undefined }): boolean {
  return !input.packaged && input.demo === '1';
}

/** The release's deep-link scheme; a local instance registers `<this>-dev`. */
export const RELEASE_DESKTOP_PROTOCOL = 'com.double0.desktop';

/**
 * The URL scheme this instance registers with the OS. Both the installed app
 * and `pnpm dev` used to claim `com.double0.desktop`, and the OS hands a
 * scheme to whichever app claimed it last - so an "Open double0" link launched
 * the dev client. A local instance answers `com.double0.desktop-dev` instead.
 * A local package's installer declares only the release scheme: such a build
 * sets `VITE_DESKTOP_PROTOCOL` (index.ts warns). An explicit override wins.
 */
export function resolveDesktopProtocol(env: AppEnv, override: string | undefined): string {
  if (override) return override;
  return env === 'local' ? `${RELEASE_DESKTOP_PROTOCOL}-dev` : RELEASE_DESKTOP_PROTOCOL;
}

/** The app's id - the bundle id, and the Windows app user model id notifications and the taskbar group by. */
export const APP_ID = 'com.double0.desktop';

/**
 * The window title as the title bar and the app switcher show it: a local
 * instance reads "double0 - DEV" (a torn-off window "project › session - DEV")
 * next to the release's plain title. The renderer owns the title itself
 * (index.html's <title>, a detached window's document.title) and never knows
 * about environments; main decorates whatever it sets.
 */
export function decorateWindowTitle(title: string, env: AppEnv): string {
  return env === 'local' ? `${title} - DEV` : title;
}

/**
 * Where this instance keeps its data. A local instance gets its own folder,
 * `<appData>/<appName>-dev`, next to the release's `<appData>/<appName>`:
 * Electron's single-instance lock, the PGlite database and localStorage all
 * live under userData, so sharing the folder meant the
 * installed app quit silently whenever `pnpm dev` was running (and the other
 * way round), and a dev experiment could corrupt the release's database. An
 * explicit `--user-data-dir` (the isolated-instance recipe in CLAUDE.md) wins:
 * `null` means "leave Electron's path alone".
 */
export function resolveUserDataDir(input: {
  env: AppEnv;
  /** True when the command line carries `--user-data-dir`. */
  explicit: boolean;
  /** `app.getPath('appData')`. */
  appData: string;
  /** `app.getName()` - the package name, `double0-desktop`. */
  appName: string;
  join: (...parts: string[]) => string;
}): string | null {
  if (input.explicit) return null;
  return input.env === 'local' ? input.join(input.appData, `${input.appName}-dev`) : null;
}
