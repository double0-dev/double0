import { UPDATES_ARG } from '../../src/main/window-chrome';
import { ipcRenderer, type IpcRendererEvent } from 'electron';
import type { UpdaterState } from '../main/updater/updater-state';

/**
 * App updates (pro/main/updater/updater.ts): main checks the release feed, owns
 * the download - staged for an in-place install on macOS (`installMode:
 * 'restart'`), the installer into ~/Downloads everywhere else - and pushes
 * one `UpdaterState` to every window on each transition. Every call resolves
 * to a result object - branch on `error`.
 */
export const updaterBridge = {
  /** Whether this build updates itself; without it main answers no updater call. */
  enabled: (): boolean => process.argv.includes(UPDATES_ARG),
  getState: (): Promise<UpdaterState | null> => ipcRenderer.invoke('updater:getState'),
  check: (): Promise<{ ok?: true; error?: string }> => ipcRenderer.invoke('updater:check'),
  download: (): Promise<{ ok?: true; error?: string }> => ipcRenderer.invoke('updater:download'),
  cancel: (): Promise<{ ok?: true; error?: string }> => ipcRenderer.invoke('updater:cancel'),
  /** Open the downloaded installer (mounts the DMG / runs the .exe / opens the AppImage). */
  openInstaller: (): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('updater:openInstaller'),
  showInFinder: (): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('updater:showInFinder'),
  /** Quit, install the staged update in place and relaunch (`installMode: 'restart'`, phase `ready`). */
  /** `cancelled`: the user called it off at the quit confirm (busy sessions, Keep-running off). */
  restart: (): Promise<{ ok?: true; error?: string; cancelled?: true }> =>
    ipcRenderer.invoke('updater:restart'),
  /** Open the release's page (its notes) in the browser. */
  openWhatsNew: (): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('updater:openWhatsNew'),
  /** Mirror Settings → General → "Check for updates automatically" into main (its timers). */
  setAutoCheck: (value: boolean): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('updater:setAutoCheck', value),
  onState: (cb: (state: UpdaterState) => void): (() => void) => {
    const handler = (_e: IpcRendererEvent, state: UpdaterState): void => cb(state);
    ipcRenderer.on('updater:state', handler);
    return () => ipcRenderer.removeListener('updater:state', handler);
  },
  /** Main asks the renderer to open Settings → General (a clicked update notification). */
  onOpenSettings: (cb: () => void): (() => void) => {
    const handler = (): void => cb();
    ipcRenderer.on('updater:openSettings', handler);
    return () => ipcRenderer.removeListener('updater:openSettings', handler);
  },
};
