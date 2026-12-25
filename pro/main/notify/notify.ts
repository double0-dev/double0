import { BrowserWindow, Notification, nativeImage, shell } from 'electron';
import type { IpcRegistrar } from '@main/pro-ipc';
import { isTrustedSender } from '@main/ipc-util';
import { APP_ICON_PATH } from '@main/app-icon';

/**
 * OS notifications, shown from the main process. The renderer's HTML5
 * Notification is unreliable on macOS - an unsigned dev app never registers
 * with Notification Center, so `new Notification()` there displays nothing,
 * silently. Main-process notifications register the app (macOS asks the user
 * to allow them the first time) and present even while the app is frontmost.
 *
 * Clicking a notification focuses the window that requested it and echoes the
 * caller's `id` back on `notify:clicked`, so the renderer can jump to the
 * session it was about. An empty `id` (the Settings test) just focuses.
 *
 * Note what this layer can and cannot see: `show()` only hands the alert to the
 * OS. Whether a banner actually appears is the OS's call, and it reports
 * nothing back when it decides not to - macOS silently swallows every app's
 * banners during a Focus and while the screen is shared or mirrored (the alert
 * lands in Notification Center instead), Windows does the same under focus
 * assist. That's why "sent" is the strongest thing we report, and why
 * Settings → Notifications links out to the system settings.
 */

const CHANNELS = ['notify:show', 'notify:openSystemSettings'] as const;

const isStr = (v: unknown): v is string => typeof v === 'string';

// The app logo (the environment's icon, same as the dock - app-icon.ts). On Windows/Linux `icon` is the
// notification's leading icon; on macOS it would be a right-side content image
// - the leading icon there is always the app bundle's own, so it's omitted
// (scripts/dev-app-icon.sh puts the logo on the dev bundle; packaged builds
// get it from electron-builder).
const appIcon = process.platform === 'darwin' ? null : nativeImage.createFromPath(APP_ICON_PATH);

/**
 * Notifications still on screen, held so their click can reach us. Electron
 * doesn't pin the wrapper: once it is garbage-collected the banner stays
 * visible but its native delegate is gone, and a click on it then focuses
 * nothing and opens nothing. Released on click/close/failure; capped so a
 * platform that never reports 'close' can't grow it without bound (the
 * oldest, long-dismissed ones go first).
 */
const live = new Set<Notification>();
const LIVE_CAP = 64;

/** How many notifications are currently retained - a test seam for the
 * release wiring (the set itself stays private). */
export function liveNotificationCount(): number {
  return live.size;
}

export function registerNotifyIpc(ipc: IpcRegistrar): () => void {
  ipc.handle('notify:show', (e, payload: { id?: unknown; title?: unknown; body?: unknown }) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender' };
    if (!Notification.isSupported()) return { error: 'Notifications are not supported here' };
    if (!isStr(payload?.id) || !isStr(payload?.title) || !isStr(payload?.body)) {
      return { error: 'Invalid arguments' };
    }
    const { id, title, body } = payload;
    const sender = e.sender;
    // `silent` - the renderer plays its own chime, so the OS shouldn't double up.
    const notification = new Notification({
      title,
      body,
      silent: true,
      ...(appIcon && !appIcon.isEmpty() ? { icon: appIcon } : {}),
    });
    live.add(notification);
    if (live.size > LIVE_CAP) {
      const oldest = live.values().next().value;
      if (oldest) live.delete(oldest);
    }
    const release = (): void => {
      live.delete(notification);
    };
    notification.on('close', release);
    notification.on('failed', release);
    notification.on('click', () => {
      release();
      if (sender.isDestroyed()) return;
      const win = BrowserWindow.fromWebContents(sender);
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
      if (id) sender.send('notify:clicked', { id });
    });
    notification.show();
    return { ok: true };
  });

  // Settings → Notifications: jump to the OS's own notification settings, where
  // this app's alerts can be re-enabled and (macOS) banners un-suppressed for a
  // shared screen. Linux has no settings URL that holds across desktops - GNOME,
  // KDE and the rest each put it elsewhere - so there it degrades to a message.
  ipc.handle('notify:openSystemSettings', async (e) => {
    if (!isTrustedSender(e)) return { error: 'Untrusted sender' };
    const url =
      process.platform === 'darwin'
        ? 'x-apple.systempreferences:com.apple.Notifications-Settings.extension'
        : process.platform === 'win32'
          ? 'ms-settings:notifications'
          : null;
    if (!url) {
      return { error: "Open your desktop's own notification settings to check this app's alerts" };
    }
    try {
      await shell.openExternal(url);
      return { ok: true };
    } catch {
      return { error: 'Could not open the system notification settings' };
    }
  });

  return () => {
    for (const channel of CHANNELS) ipc.removeHandler(channel);
  };
}
