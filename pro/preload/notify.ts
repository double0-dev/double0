import { ipcRenderer, type IpcRendererEvent } from 'electron';

/**
 * OS notifications, shown from the main process (pro/main/notify/notify.ts) -
 * the renderer's own HTML5 Notification silently displays nothing on macOS for
 * unsigned dev builds. Clicking a notification focuses this window and fires
 * `onClicked` with the same `id` (empty ids are swallowed).
 */
export const notifyBridge = {
  show: (id: string, title: string, body: string): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('notify:show', { id, title, body }),
  /** Open the OS's notification settings (macOS/Windows only). */
  openSystemSettings: (): Promise<{ ok?: true; error?: string }> =>
    ipcRenderer.invoke('notify:openSystemSettings'),
  onClicked: (cb: (id: string) => void): (() => void) => {
    const handler = (_e: IpcRendererEvent, payload: { id: string }): void => cb(payload.id);
    ipcRenderer.on('notify:clicked', handler);
    return () => ipcRenderer.removeListener('notify:clicked', handler);
  },
};
