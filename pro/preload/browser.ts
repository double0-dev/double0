import { ipcRenderer } from 'electron';
import type { BrowserElement } from '../main/browser/element';

/**
 * The browser tabs' bridge - Pro since
 * Spread into core's
 * `window.api.browser`, which keeps `previewUrl` (the editor's file preview).
 */
export const browserTabsBridge = {
  devtools: (guestId: number): Promise<boolean> =>
    ipcRenderer.invoke('browser:devtools', { guestId }),
  /** Emulate a device screen (`zoom` fits it into the pane); null fills the pane again. */
  device: (
    guestId: number,
    device: {
      width: number;
      height: number;
      scale: number;
      mobile: boolean;
      zoom: number;
    } | null,
  ): Promise<boolean> => ipcRenderer.invoke('browser:device', { guestId, device }),
  /** Page zoom of the tab (0.25-3, 1 = 100%). */
  zoom: (guestId: number, factor: number): Promise<boolean> =>
    ipcRenderer.invoke('browser:zoom', { guestId, factor }),
  /** PNG (base64) of what the tab shows, or null. */
  capture: (guestId: number): Promise<string | null> =>
    ipcRenderer.invoke('browser:capture', { guestId }),
  clearData: (): Promise<boolean> => ipcRenderer.invoke('browser:clearData'),
  /** Pick an element on the page: resolves on click (null on Esc / cancel). */
  pick: (
    guestId: number,
  ): Promise<{ element: BrowserElement; image: string | null } | { error: string } | null> =>
    ipcRenderer.invoke('browser:pick', { guestId }),
  cancelPick: (guestId: number): Promise<boolean> =>
    ipcRenderer.invoke('browser:cancelPick', { guestId }),
  /** Numbered markers for the elements in the review; [] clears them. */
  markers: (
    guestId: number,
    markers: { n: number; selector: string; frame?: string }[],
  ): Promise<boolean> => ipcRenderer.invoke('browser:markers', { guestId, markers }),
  /** A page asked for a new window (target=_blank, window.open). */
  /** `d0 browser` asking about the session of a terminal (main/browser/agent-main.ts). */
  onAgentRequest: (
    cb: (req: {
      reqId: string;
      op: 'tabs' | 'open' | 'show' | 'focus' | 'confirm' | 'close' | 'device';
      ptyId: string;
      url?: string;
      newTab?: boolean;
      tabId?: string;
      mode?: 'save' | 'restore';
      host?: string;
      name?: string;
      kind?: 'origin' | 'host-port' | 'host-tab';
      hostLabel?: string;
    }) => void,
  ): (() => void) => {
    const listener = (
      _e: unknown,
      p: {
        reqId: string;
        op: 'tabs' | 'open' | 'show' | 'focus' | 'confirm' | 'close' | 'device';
        ptyId: string;
        url?: string;
        newTab?: boolean;
        tabId?: string;
        mode?: 'save' | 'restore';
        host?: string;
        name?: string;
        kind?: 'origin' | 'host-port' | 'host-tab';
        hostLabel?: string;
      },
    ): void => cb(p);
    ipcRenderer.on('browser:agentRequest', listener);
    return () => {
      ipcRenderer.removeListener('browser:agentRequest', listener);
    };
  },
  agentReply: (reqId: string, result: unknown): void =>
    ipcRenderer.send('browser:agentReply', { reqId, result }),
  /** What an agent just did in a tab (the driving strip). */
  onAgentActivity: (
    cb: (a: {
      ptyId: string;
      tabId: string;
      action: string;
      rect?: { x: number; y: number; width: number; height: number };
    }) => void,
  ): (() => void) => {
    const listener = (
      _e: unknown,
      a: {
        ptyId: string;
        tabId: string;
        action: string;
        rect?: { x: number; y: number; width: number; height: number };
      },
    ): void => cb(a);
    ipcRenderer.on('browser:agentActivity', listener);
    return () => {
      ipcRenderer.removeListener('browser:agentActivity', listener);
    };
  },
  /** Take a tab over from the agent (or hand it back). */
  agentTakeOver: (tabId: string, taken: boolean): void =>
    ipcRenderer.send('browser:agentTakeOver', { tabId, taken }),
  onOpenTab: (cb: (guestId: number, url: string) => void): (() => void) => {
    const listener = (_e: unknown, p: { guestId: number; url: string }): void =>
      cb(p.guestId, p.url);
    ipcRenderer.on('browser:openTab', listener);
    return () => {
      ipcRenderer.removeListener('browser:openTab', listener);
    };
  },
  /** An app shortcut pressed while a page had focus. */
  onKey: (
    cb: (k: {
      guestId: number;
      code: string;
      key: string;
      meta: boolean;
      control: boolean;
      shift: boolean;
      alt: boolean;
    }) => void,
  ): (() => void) => {
    const listener = (_e: unknown, p: Parameters<typeof cb>[0]): void => cb(p);
    ipcRenderer.on('browser:key', listener);
    return () => {
      ipcRenderer.removeListener('browser:key', listener);
    };
  },
};
