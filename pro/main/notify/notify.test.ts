import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcRegistrar } from '@main/pro-ipc';

/**
 * The notify:show handler, driven through its real registration with electron
 * stubbed. The load-bearing part is RETENTION: Electron does not pin the
 * Notification wrapper while the banner is on screen - once it is
 * garbage-collected the banner still shows but its native delegate is gone,
 * and a click reaches nothing (no focus, no navigation). So show() must hold a
 * reference until the notification clicks, closes or fails.
 */

const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
const sent: Array<{ channel: string; payload: unknown }> = [];
const shown: FakeNotification[] = [];

class FakeNotification extends EventEmitter {
  static supported = true;
  static isSupported(): boolean {
    return FakeNotification.supported;
  }
  constructor(public opts: unknown) {
    super();
  }
  show(): void {
    shown.push(this);
  }
}

const fakeWindow = {
  isMinimized: () => false,
  isDestroyed: () => false,
  restore: vi.fn(),
  show: vi.fn(),
  focus: vi.fn(),
};

vi.mock('electron', () => ({
  // app-icon.ts (the banner icon) reads `app.isPackaged` at load.
  app: { isPackaged: true },
  BrowserWindow: { fromWebContents: () => fakeWindow },
  Notification: FakeNotification,
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  shell: { openExternal: vi.fn() },
}));
vi.mock('@main/ipc-util', () => ({
  isTrustedSender: (e: { trusted?: boolean }) => e.trusted !== false,
}));

const sender = {
  isDestroyed: () => false,
  send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
};
const event = { trusted: true, sender };

// The registrar Pro hands it (ctx.ipcFor('notifications') - gated in main).
const ipc: IpcRegistrar = {
  handle: (channel, fn) => {
    handlers.set(channel, fn as (event: unknown, payload: unknown) => unknown);
  },
  removeHandler: (channel) => {
    handlers.delete(channel);
  },
};

let dispose: () => void = () => {};

async function load() {
  vi.resetModules(); // the module-level retention set
  handlers.clear();
  const m = await import('./notify');
  dispose = m.registerNotifyIpc(ipc);
  return m;
}

const show = (id: string) =>
  handlers.get('notify:show')!(event, { id, title: 'Fix flaky tests', body: 'Finished' });

beforeEach(() => {
  sent.length = 0;
  shown.length = 0;
  FakeNotification.supported = true;
});

describe('notify:show', () => {
  it('shows the notification and reports ok', async () => {
    await load();
    expect(show('s1')).toEqual({ ok: true });
    expect(shown).toHaveLength(1);
  });

  it('retains the notification until it is clicked - a GC victim loses its click', async () => {
    const m = await load();
    show('s1');
    expect(m.liveNotificationCount()).toBe(1);
    shown[0].emit('click');
    expect(m.liveNotificationCount()).toBe(0);
  });

  it('releases on close and on failure too', async () => {
    const m = await load();
    show('s1');
    show('s2');
    shown[0].emit('close');
    shown[1].emit('failed');
    expect(m.liveNotificationCount()).toBe(0);
  });

  it('caps retention, dropping the oldest first', async () => {
    // A platform that never reports 'close' must not grow the set forever;
    // the oldest banners are long dismissed and safe to let go.
    const m = await load();
    for (let i = 0; i < 70; i++) show(`s${i}`);
    expect(m.liveNotificationCount()).toBe(64);
  });

  it('focuses the requesting window and echoes the session id on click', async () => {
    await load();
    show('s1');
    shown[0].emit('click');
    expect(fakeWindow.focus).toHaveBeenCalled();
    expect(sent).toEqual([{ channel: 'notify:clicked', payload: { id: 's1' } }]);
  });

  it('focuses but echoes nothing for the Settings test (empty id)', async () => {
    await load();
    show('');
    shown[0].emit('click');
    expect(sent).toEqual([]);
  });

  it('rejects an untrusted sender', async () => {
    await load();
    const res = handlers.get('notify:show')!(
      { trusted: false, sender },
      { id: 's1', title: 't', body: 'b' },
    );
    expect(res).toEqual({ error: 'Untrusted sender' });
    expect(shown).toHaveLength(0);
  });

  it('rejects malformed arguments', async () => {
    await load();
    expect(handlers.get('notify:show')!(event, { id: 42, title: 't', body: 'b' })).toEqual({
      error: 'Invalid arguments',
    });
  });

  it('reports when notifications are unsupported', async () => {
    FakeNotification.supported = false;
    await load();
    expect(show('s1')).toEqual({ error: 'Notifications are not supported here' });
  });
});

describe('teardown', () => {
  it('removes every handler it registered', async () => {
    await load();
    expect([...handlers.keys()].sort()).toEqual(['notify:openSystemSettings', 'notify:show']);
    dispose();
    expect(handlers.size).toBe(0);
  });
});
