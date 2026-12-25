import { ipcRenderer } from 'electron';
import type { ForwardedServer } from '../../src/main/server-urls';

/**
 * The dev servers' bridge - Pro since
 * Spread into core's
 * `window.api.terminal`.
 */
export const terminalServersBridge = {
  /** The dev-server URLs these terminals announced and still run (only the
   * ones this window can drive) - asked once; changes arrive via `onServers`. */
  serverList: (
    ids: string[],
  ): Promise<{ id: string; urls: string[]; forwarded?: ForwardedServer[] }[]> =>
    ipcRenderer.invoke('terminal:serverList', { ids }),
  /** Fires when a terminal this window owns announces a dev server or its
   * program ends (`urls` is then the remaining list, usually empty). A
   * terminal on a remote host announces its servers' FORWARDS: each URL is
   * the local `127.0.0.1:<port>` one, `forwarded` says what it maps to. */
  onServers: (
    cb: (id: string, urls: string[], forwarded?: ForwardedServer[]) => void,
  ): (() => void) => {
    const listener = (
      _e: unknown,
      payload: { id: string; urls: string[]; forwarded?: ForwardedServer[] },
    ): void => cb(payload.id, payload.urls, payload.forwarded);
    ipcRenderer.on('terminal:servers', listener);
    return () => {
      ipcRenderer.removeListener('terminal:servers', listener);
    };
  },
};
