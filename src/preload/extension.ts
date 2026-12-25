/**
 * The preload's Pro slot.
 * `preload/index.ts` is the only core file that imports
 * `@pro/preload`; the bridges are spread into `window.api`, so
 * `DesktopApi = typeof api` carries Pro's channels in the app and
 * none in an app without extensions.
 */
export type PreloadExtension<
  B extends object = object,
  G extends object = object,
  T extends object = object,
  S extends object = object,
> = {
  bridges: B;
  /** The git client's methods, spread into core's `git` bridge. */
  gitClient: G;
  /** The browser tabs' methods, spread into core's `browser` bridge. */
  browserTabs: T;
  /** The dev servers' methods, spread into core's `terminal` bridge. */
  terminalServers: S;
};
