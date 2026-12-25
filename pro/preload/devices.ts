import { ipcRenderer, type IpcRendererEvent } from 'electron';

/**
 * The device tab's bridge.
 * Every invoke answers `{ …; error?, code? }`: while the plan is not
 * in force main's locked reply passes on and the tab shows it.
 *
 * Frames never cross this bridge: main hands each subscribing window a
 * message port, and the listener below re-posts it to the page with
 * `window.postMessage` (same window, the page's own origin) - the context
 * bridge would copy every frame a second time.
 */

type Err = { error: string; code?: string };
type Ok<T = object> = ({ ok: true } & T) | Err;

export type DeviceInfoWire = {
  id: string;
  platform: 'ios' | 'android';
  name: string;
  state: 'shutdown' | 'booting' | 'booted' | 'unauthorized' | 'offline';
  physical: boolean;
  os?: string;
};

export type DeviceAttachWire = {
  pixelWidth: number;
  pixelHeight: number;
  capabilities: {
    input: boolean;
    tree: boolean;
    rotate: boolean;
    clipboard: boolean;
    buttons: string[];
    logs: boolean;
    pinch?: boolean;
  };
  inputNote?: string;
  logApp: string | null;
};

export type DeviceLogEntryWire = {
  seq: number;
  ts: number;
  level: 'debug' | 'info' | 'warn' | 'error' | 'fault';
  source: 'app-output' | 'system' | 'crash';
  tag?: string;
  text: string;
};

export type DeviceUiNodeWire = {
  role: string;
  label?: string;
  value?: string;
  id?: string;
  frame?: { x: number; y: number; width: number; height: number };
  point?: { x: number; y: number };
  enabled?: boolean;
  focused?: boolean;
  selected?: boolean;
  children?: DeviceUiNodeWire[];
};

/** The message tag the page listens for (never a `double0-…` literal: settings-transfer reads those as keys). */
export const DEVICE_PORT_MESSAGE = 'd0-device-port';

ipcRenderer.on('devices:port', (e: IpcRendererEvent, info: unknown) => {
  const port = e.ports[0];
  if (!port) return;
  window.postMessage({ type: DEVICE_PORT_MESSAGE, info }, window.location.origin, [port]);
});

export const devicesBridge = {
  availability: (): Promise<Record<'ios' | 'android', { ok: boolean; reason?: string }> | Err> =>
    ipcRenderer.invoke('devices:availability'),
  list: (): Promise<{ devices: DeviceInfoWire[] } | Err> => ipcRenderer.invoke('devices:list'),
  boot: (id: string): Promise<Ok> => ipcRenderer.invoke('devices:boot', id),
  /** Power a simulator or emulator off. */
  shutdown: (id: string): Promise<Ok> => ipcRenderer.invoke('devices:shutdown', id),
  attach: (sessionId: string, id: string): Promise<Ok<DeviceAttachWire>> =>
    ipcRenderer.invoke('devices:attach', sessionId, id),
  release: (sessionId: string, id: string): Promise<Ok> =>
    ipcRenderer.invoke('devices:release', sessionId, id),
  activate: (sessionId: string, id: string): Promise<Ok> =>
    ipcRenderer.invoke('devices:activate', sessionId, id),
  /** Start frames to this window: a port arrives through `window` (DEVICE_PORT_MESSAGE). */
  subscribe: (id: string): Promise<Ok> => ipcRenderer.invoke('devices:subscribe', id),
  unsubscribe: (id: string): Promise<Ok> => ipcRenderer.invoke('devices:unsubscribe', id),
  touch: (id: string, phase: 'down' | 'move' | 'up', x: number, y: number): void =>
    ipcRenderer.send('devices:touch', { id, phase, x, y }),
  /** Two fingers (a pinch), 0..1 each - only where `capabilities.pinch`. */
  pinch: (
    id: string,
    phase: 'down' | 'move' | 'up',
    a: { x: number; y: number },
    b: { x: number; y: number },
  ): void => ipcRenderer.send('devices:pinch', { id, phase, a, b }),
  /** A USB HID usage; `down` omitted = press and release. */
  key: (id: string, usage: number, down?: boolean): void =>
    ipcRenderer.send('devices:key', { id, usage, down }),
  text: (id: string, text: string): Promise<Ok> => ipcRenderer.invoke('devices:text', id, text),
  button: (id: string, name: string): Promise<Ok> => ipcRenderer.invoke('devices:button', id, name),
  swipe: (
    id: string,
    from: { x: number; y: number },
    to: { x: number; y: number },
    durationMs?: number,
  ): Promise<Ok> => ipcRenderer.invoke('devices:swipe', id, from, to, durationMs),
  paste: (id: string, text: string): Promise<Ok> => ipcRenderer.invoke('devices:paste', id, text),
  copy: (id: string): Promise<{ text: string } | Err> => ipcRenderer.invoke('devices:copy', id),
  screenshot: (id: string): Promise<{ png: string } | Err> =>
    ipcRenderer.invoke('devices:screenshot', id),
  install: (id: string, path: string): Promise<Ok> =>
    ipcRenderer.invoke('devices:install', id, path),
  launch: (id: string, appId: string): Promise<Ok> =>
    ipcRenderer.invoke('devices:launch', id, appId),
  /** Follow an app's logs on the device (a detected run row launches it itself). */
  followApp: (id: string, appId: string): Promise<Ok> =>
    ipcRenderer.invoke('devices:followApp', id, appId),
  /**
   * The device a detected run row targets for this session: its active device
   * of that platform, else a running one (null: the run line finds its own).
   */
  runTarget: (
    sessionId: string,
    platform: 'ios' | 'android',
  ): Promise<{ device: { id: string; nativeId: string } | null } | Err> =>
    ipcRenderer.invoke('devices:runTarget', sessionId, platform),
  apps: (
    id: string,
  ): Promise<
    { apps: { id: string; name: string; system?: boolean }[]; following: string | null } | Err
  > => ipcRenderer.invoke('devices:apps', id),
  /** appearance light|dark, text-size small..largest, location lat,lon, status-bar clean|reset. */
  configure: (id: string, kind: string, value: string): Promise<Ok> =>
    ipcRenderer.invoke('devices:configure', id, kind, value),
  /** The screen's accessibility tree (frames 0..1), for picking an element. */
  tree: (id: string): Promise<{ tree: DeviceUiNodeWire } | Err> =>
    ipcRenderer.invoke('devices:tree', id),
  openUrl: (id: string, url: string): Promise<Ok> => ipcRenderer.invoke('devices:openUrl', id, url),
  addMedia: (id: string, paths: string[]): Promise<Ok> =>
    ipcRenderer.invoke('devices:addMedia', id, paths),
  logs: (
    id: string,
    opts?: { sinceSeq?: number; level?: string; limit?: number; follow?: string },
  ): Promise<{ entries: DeviceLogEntryWire[]; app: string | null; lastSeq: number } | Err> =>
    ipcRenderer.invoke('devices:logs', id, opts ?? {}),
  watchLogs: (id: string): Promise<Ok> => ipcRenderer.invoke('devices:watchLogs', id),
  unwatchLogs: (id: string): Promise<Ok> => ipcRenderer.invoke('devices:unwatchLogs', id),
  onLog: (cb: (deviceId: string, entries: DeviceLogEntryWire[]) => void): (() => void) => {
    const h = (
      _e: IpcRendererEvent,
      p: { deviceId: string; entries: DeviceLogEntryWire[] },
    ): void => cb(p.deviceId, p.entries);
    ipcRenderer.on('devices:log', h);
    return () => ipcRenderer.removeListener('devices:log', h);
  },
  onChanged: (cb: () => void): (() => void) => {
    const h = (): void => cb();
    ipcRenderer.on('devices:changed', h);
    return () => ipcRenderer.removeListener('devices:changed', h);
  },
  onPreparing: (cb: (platform: string, line: string | null) => void): (() => void) => {
    const h = (_e: IpcRendererEvent, p: { platform: string; line: string | null }): void =>
      cb(p.platform, p.line);
    ipcRenderer.on('devices:preparing', h);
    return () => ipcRenderer.removeListener('devices:preparing', h);
  },
};
