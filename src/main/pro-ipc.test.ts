import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { featureIpc, type IpcListener, type IpcSendListener } from './pro-ipc';

function fakeIpc() {
  const handlers = new Map<string, IpcListener>();
  const listeners = new Map<string, Set<IpcSendListener>>();
  return {
    handlers,
    listeners,
    handle: vi.fn((channel: string, listener: IpcListener) => void handlers.set(channel, listener)),
    removeHandler: vi.fn((channel: string) => void handlers.delete(channel)),
    on: vi.fn((channel: string, listener: IpcSendListener) => {
      listeners.set(channel, (listeners.get(channel) ?? new Set()).add(listener));
    }),
    removeListener: vi.fn((channel: string, listener: IpcSendListener) => {
      listeners.get(channel)?.delete(listener);
    }),
  };
}
const event = {} as IpcMainInvokeEvent;

describe('featureIpc', () => {
  it('runs the handler with its arguments', async () => {
    const ipc = fakeIpc();
    const listener = vi.fn((_e: IpcMainInvokeEvent, payload: { root: string }) => payload.root);
    featureIpc(ipc).handle('example:list', listener);
    expect(await ipc.handlers.get('example:list')!(event, { root: '/acme' })).toBe('/acme');
  });

  it('removes a handler from the underlying ipc', () => {
    const ipc = fakeIpc();
    const registrar = featureIpc(ipc);
    registrar.handle('example:list', () => null);
    registrar.removeHandler('example:list');
    expect(ipc.handlers.has('example:list')).toBe(false);
  });

  it('hands over a message without a reply, until unsubscribed', () => {
    const ipc = fakeIpc();
    const listener = vi.fn();
    const off = featureIpc(ipc).on('example:ping', listener);
    const send = (): void => {
      for (const l of ipc.listeners.get('example:ping') ?? []) l({} as IpcMainEvent, 'x');
    };
    send();
    expect(listener).toHaveBeenCalledWith(expect.anything(), 'x');
    off();
    expect(ipc.listeners.get('example:ping')?.size).toBe(0);
  });
});
