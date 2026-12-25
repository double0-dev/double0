import {
  terminalDragKind,
  terminalDropPaths,
  type TerminalDragKind,
} from '@renderer/lib/terminal/file-drop';

/**
 * Files dropped on a device tab's screen,
 * pure: an app build installs (an iOS simulator takes a built `.app`
 * folder, Android an `.apk`), photos and videos go to the device's library,
 * anything else is refused by name. The paths come from the explorer's drag
 * or the preload's `files.pathOf`, like a terminal's drop - the renderer
 * reads no bytes; main installs or copies from the path.
 */

export type DropPlatform = 'ios' | 'android';

export type DropPlan = {
  /** App builds to install, one at a time. */
  install: string[];
  /** Photos and videos, added together. */
  media: string[];
  /** Files this device takes no way. */
  refused: string[];
};

const IMAGE = /\.(png|jpe?g|gif|heic|heif|webp|tiff?|bmp)$/i;
const VIDEO = /\.(mp4|mov|m4v|3gp|webm|mkv)$/i;
const BUILD: Record<DropPlatform, RegExp> = { ios: /\.app$/i, android: /\.apk$/i };

/** Whether the screen takes a drag before its payload can be read (dragover). */
export function acceptsDeviceDrag(
  types: readonly string[] | DOMStringList | null | undefined,
): boolean {
  const kind: TerminalDragKind = terminalDragKind(types);
  return kind === 'explorer' || kind === 'os';
}

/**
 * The dropped paths on this computer, or null: an explorer drag of a host's
 * files names paths that are not here (the devices are this computer's).
 */
export function deviceDropPaths(drop: {
  explorer: string;
  osPaths: readonly string[];
}): string[] | null {
  return terminalDropPaths(drop, null);
}

/** Sort dropped paths into what the device installs, adds to its library or refuses. */
export function planDeviceDrop(paths: readonly string[], platform: DropPlatform): DropPlan {
  const plan: DropPlan = { install: [], media: [], refused: [] };
  for (const raw of paths) {
    // A folder dragged from a file manager may carry a trailing separator.
    const path = raw.replace(/[\\/]+$/, '');
    if (!path) continue;
    if (BUILD[platform].test(path)) plan.install.push(path);
    else if (IMAGE.test(path) || VIDEO.test(path)) plan.media.push(path);
    else plan.refused.push(path);
  }
  return plan;
}

/** What a device takes, for a drop it refused whole. */
export function deviceTakesText(platform: DropPlatform): string {
  return platform === 'ios'
    ? 'Drop a built .app, photos or videos on a simulator'
    : 'Drop an .apk, photos or videos on an Android device';
}

const fileName = (path: string): string => path.split(/[\\/]/).pop() ?? path;
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The note shown once a drop is done. */
export function dropDoneText(plan: DropPlan): string {
  const parts: string[] = [];
  if (plan.install.length === 1) parts.push(`Installed ${fileName(plan.install[0])}`);
  else if (plan.install.length > 1)
    parts.push(`Installed ${plural(plan.install.length, 'app', 'apps')}`);
  if (plan.media.length > 0)
    parts.push(
      `${parts.length ? 'added' : 'Added'} ${plural(plan.media.length, 'photo or video', 'photos and videos')}`,
    );
  const done = parts.join(', ');
  if (plan.refused.length === 0) return done;
  return `${done} - skipped ${plural(plan.refused.length, 'file', 'files')} the device does not take`;
}
