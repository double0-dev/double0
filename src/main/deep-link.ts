/**
 * Links on the app's own scheme (`DESKTOP_PROTOCOL_SCHEME`, app-icon.ts),
 * kept pure so it's unit-testable without Electron: they bring the app to the
 * front.
 */

/** The first argv entry on the app's scheme - Windows / Linux deliver links as a launch argument. */
export function findAppLink(argv: readonly string[], scheme: string): string | null {
  for (const arg of argv) {
    if (typeof arg === 'string' && arg.startsWith(`${scheme}:`)) return arg;
  }
  return null;
}
