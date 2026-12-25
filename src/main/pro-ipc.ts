import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron';

/**
 * How a feature registers its IPC: through a registrar main hands it, so a
 * module's own test can pass a fake. `ipcMain` itself has this shape.
 */
// `any[]`, as Electron types `ipcMain.handle`'s listener - each handler
// validates its own payload (they arrive untyped over the wire anyway).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type IpcListener = (event: IpcMainInvokeEvent, ...args: any[]) => unknown;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type IpcSendListener = (event: IpcMainEvent, ...args: any[]) => void;

export type IpcRegistrar = {
  handle(channel: string, listener: IpcListener): void;
  removeHandler(channel: string): void;
};

/**
 * What `ctx.ipcFor(feature)` hands a feature: `IpcRegistrar` plus `on`, a
 * fire-and-forget channel (`ipcRenderer.send`, no reply), which returns the
 * unsubscribe.
 */
export type FeatureRegistrar = IpcRegistrar & {
  on(channel: string, listener: IpcSendListener): () => void;
};

/** What a registrar wraps: `ipcMain`'s shape. */
type IpcTarget = IpcRegistrar & {
  on?(channel: string, listener: IpcSendListener): unknown;
  removeListener?(channel: string, listener: IpcSendListener): unknown;
};

/** A registrar over `ipc`. */
export function featureIpc(ipc: IpcTarget): FeatureRegistrar {
  return {
    handle: (channel, listener) => ipc.handle(channel, listener),
    removeHandler: (channel) => ipc.removeHandler(channel),
    on(channel, listener) {
      ipc.on?.(channel, listener);
      return () => {
        ipc.removeListener?.(channel, listener);
      };
    },
  };
}
