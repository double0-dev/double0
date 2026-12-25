import { beforeEach, describe, expect, it, vi } from 'vitest';

const { handlers, sends, trusted } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload?: unknown) => unknown>(),
  sends: [] as unknown[][],
  trusted: { value: true },
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload?: unknown) => unknown) => {
      handlers.set(channel, fn);
    },
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  BrowserWindow: {
    getAllWindows: () => [
      { isDestroyed: () => false, webContents: { send: (...a: unknown[]) => sends.push(a) } },
    ],
  },
  powerSaveBlocker: {},
}));
vi.mock('./ipc-util', () => ({ isTrustedSender: () => trusted.value }));

const { KeepAwake, registerKeepAwakeIpc } = await import('./keep-awake');

function fakeBlocker() {
  const live = new Set<number>();
  let next = 1;
  return {
    live,
    start: vi.fn(() => {
      const id = next++;
      live.add(id);
      return id;
    }),
    stop: vi.fn((id: number) => void live.delete(id)),
    isStarted: (id: number) => live.has(id),
  };
}

describe('KeepAwake', () => {
  it('starts one display-sleep blocker and stops it again', () => {
    const blocker = fakeBlocker();
    const keep = new KeepAwake(blocker);
    expect(keep.on).toBe(false);
    expect(keep.set(true)).toBe(true);
    expect(blocker.start).toHaveBeenCalledWith('prevent-display-sleep');
    // A second "on" (another window's click) must not stack a second blocker:
    // one "off" would then leave the screen held for good.
    keep.set(true);
    expect(blocker.start).toHaveBeenCalledTimes(1);
    expect(keep.set(false)).toBe(false);
    expect(blocker.live.size).toBe(0);
  });

  it('reads off when the blocker went away by itself', () => {
    const blocker = fakeBlocker();
    const keep = new KeepAwake(blocker);
    keep.set(true);
    blocker.live.clear();
    expect(keep.on).toBe(false);
    // Turning it on again starts a fresh one.
    expect(keep.set(true)).toBe(true);
    expect(blocker.start).toHaveBeenCalledTimes(2);
  });
});

describe('keepAwake IPC', () => {
  beforeEach(() => {
    handlers.clear();
    sends.length = 0;
    trusted.value = true;
  });

  it('toggles and tells every window', async () => {
    const blocker = fakeBlocker();
    const dispose = registerKeepAwakeIpc(blocker);
    expect(await handlers.get('keepAwake:get')!({})).toBe(false);
    expect(await handlers.get('keepAwake:set')!({}, true)).toBe(true);
    expect(sends).toEqual([['keepAwake:changed', true]]);
    // No change, no broadcast.
    await handlers.get('keepAwake:set')!({}, true);
    expect(sends).toHaveLength(1);
    dispose();
    expect(blocker.live.size).toBe(0);
    expect(handlers.size).toBe(0);
  });

  it('refuses an untrusted sender and a payload that is not a boolean', async () => {
    const blocker = fakeBlocker();
    registerKeepAwakeIpc(blocker);
    expect(await handlers.get('keepAwake:set')!({}, 'yes')).toBe(false);
    expect(await handlers.get('keepAwake:set')!({}, { on: true })).toBe(false);
    trusted.value = false;
    expect(await handlers.get('keepAwake:set')!({}, true)).toBe(false);
    expect(blocker.start).not.toHaveBeenCalled();
  });
});
