import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeatureRegistrar } from '@main/pro-ipc';
import { LogRing } from './device-logs';
import type { DeviceManager } from './device-manager';
import type { FanoutSubscriber } from './frame-fanout';

// Senders are trusted unless a test says otherwise.
const trust = vi.hoisted(() => ({ trusted: true }));
vi.mock('@main/ipc-util', () => ({ isTrustedSender: () => trust.trusted }));

/** A port of the fake channel: records posts, emits `message` / `close` by hand. */
class FakePort extends EventEmitter {
  posted: unknown[] = [];
  started = false;
  closed = false;
  postMessage(m: unknown): void {
    this.posted.push(m);
  }
  start(): void {
    this.started = true;
  }
  close(): void {
    this.closed = true;
  }
}
const channels = vi.hoisted(() => ({ made: [] as { port1: unknown; port2: unknown }[] }));
vi.mock('electron', () => ({
  MessageChannelMain: class {
    port1 = new FakePort();
    port2 = new FakePort();
    constructor() {
      channels.made.push(this);
    }
  },
}));

const { CHANNELS, registerDevicesIpc } = await import('./devices-ipc');
/** The fire-and-forget channels (`on`); every other one is an invoke. */
const SEND_CHANNELS: readonly string[] = ['devices:touch', 'devices:key', 'devices:pinch'];

const IOS = 'ios:5A3F1C2E-8B4D-4E6F-9A1B-2C3D4E5F6A7B';

type Handler = (e: unknown, ...args: unknown[]) => unknown;

function fakeRegistrar() {
  const handlers = new Map<string, Handler>();
  const listeners = new Map<string, Handler>();
  const ipc: FeatureRegistrar = {
    handle: (channel, f) => void handlers.set(channel, f as Handler),
    removeHandler: (channel) => void handlers.delete(channel),
    on: (channel, f) => {
      listeners.set(channel, f as Handler);
      return () => listeners.delete(channel);
    },
  };
  return { ipc, handlers, listeners };
}

class FakeWebContents extends EventEmitter {
  id = 7;
  destroyed = false;
  postMessage = vi.fn();
  send = vi.fn();
  isDestroyed(): boolean {
    return this.destroyed;
  }
}

function fakeBackend() {
  return {
    touch: vi.fn(async () => {}),
    key: vi.fn(async () => {}),
    text: vi.fn(async () => {}),
    button: vi.fn(async () => {}),
    swipe: vi.fn(async () => {}),
    setClipboard: vi.fn(async () => {}),
    getClipboard: vi.fn(async () => 'from the device'),
    screenshot: vi.fn(async () => Buffer.from('png')),
    install: vi.fn(async () => {}),
    apps: vi.fn(async () => [{ id: 'com.acme.notes', name: 'Acme Notes' }]),
    openUrl: vi.fn(async () => {}),
    addMedia: vi.fn(async () => {}),
  };
}

function fakeManager() {
  const backend = fakeBackend();
  const ring = new LogRing();
  const subscribers: FanoutSubscriber[] = [];
  const streamHandle = { ack: vi.fn(), remove: vi.fn() };
  const manager = {
    availability: vi.fn(async () => ({ ios: { ok: true }, android: { ok: false } })),
    list: vi.fn(async () => [{ id: IOS }]),
    boot: vi.fn(async () => {}),
    attach: vi.fn(async () => ({
      pixelWidth: 1206,
      pixelHeight: 2622,
      capabilities: { input: true },
    })),
    attachToSession: vi.fn(),
    releaseFromSession: vi.fn(),
    activate: vi.fn(),
    logApp: vi.fn(() => 'com.acme.notes'),
    subscribe: vi.fn(async (_id: string, s: FanoutSubscriber) => {
      subscribers.push(s);
      return streamHandle;
    }),
    backend: vi.fn(() => backend),
    launch: vi.fn(async () => {}),
    followApp: vi.fn(async () => {}),
    sessionDeviceIds: vi.fn((): string[] => []),
    ring: vi.fn(() => ring),
  };
  return {
    manager: manager as unknown as DeviceManager,
    m: manager,
    backend,
    ring,
    subscribers,
    streamHandle,
  };
}

let reg: ReturnType<typeof fakeRegistrar>;
let fm: ReturnType<typeof fakeManager>;
let wc: FakeWebContents;
let dispose: () => void;
const event = () => ({ sender: wc });
const invoke = (channel: string, ...args: unknown[]) => {
  const h = reg.handlers.get(channel);
  if (!h) throw new Error(`no handler for ${channel}`);
  return h(event(), ...args);
};
const send = (channel: string, payload: unknown) => {
  const l = reg.listeners.get(channel);
  if (!l) throw new Error(`no listener for ${channel}`);
  l(event(), payload);
};

beforeEach(() => {
  trust.trusted = true;
  channels.made.length = 0;
  reg = fakeRegistrar();
  fm = fakeManager();
  wc = new FakeWebContents();
  dispose = registerDevicesIpc(reg.ipc, { manager: fm.manager });
});
afterEach(() => {
  dispose();
  vi.useRealTimers();
});

const BAD = { error: 'Invalid arguments', code: 'EINVAL' };

describe('registerDevicesIpc', () => {
  it('registers every listed channel and nothing else', () => {
    expect([...reg.handlers.keys()].sort()).toEqual(
      CHANNELS.filter((c) => !SEND_CHANNELS.includes(c)).sort(),
    );
    expect([...reg.listeners.keys()].sort()).toEqual([...SEND_CHANNELS].sort());
  });

  it('removes every channel on dispose', () => {
    dispose();
    expect(reg.handlers.size).toBe(0);
    expect(reg.listeners.size).toBe(0);
    dispose = () => {};
  });

  it('refuses every handler to an untrusted sender, before touching the manager', async () => {
    trust.trusted = false;
    for (const channel of CHANNELS.filter((c) => !SEND_CHANNELS.includes(c))) {
      expect(await invoke(channel, 'session-1', IOS)).toEqual({
        error: 'Untrusted sender',
        code: 'EUNTRUSTED',
      });
    }
    for (const f of Object.values(fm.m)) expect(f).not.toHaveBeenCalled();
  });

  it('drops input from an untrusted sender', () => {
    trust.trusted = false;
    send('devices:touch', { id: IOS, phase: 'down', x: 0.5, y: 0.5 });
    send('devices:key', { id: IOS, usage: 4 });
    expect(fm.backend.touch).not.toHaveBeenCalled();
    expect(fm.backend.key).not.toHaveBeenCalled();
  });

  it('refuses ids without a platform prefix and values that are not strings', async () => {
    // An id is routed by its prefix; anything else would reach no backend.
    for (const id of ['5A3F1C2E', 'tvos:x', '', 42, null, { id: IOS }, `ios:${'x'.repeat(200)}`]) {
      expect(await invoke('devices:boot', id)).toEqual(BAD);
      expect(await invoke('devices:copy', id)).toEqual(BAD);
      expect(await invoke('devices:subscribe', id)).toEqual(BAD);
    }
    expect(fm.m.boot).not.toHaveBeenCalled();
    expect(fm.m.subscribe).not.toHaveBeenCalled();
  });

  it('refuses a session id that is empty or not a string', async () => {
    expect(await invoke('devices:attach', '', IOS)).toEqual(BAD);
    expect(await invoke('devices:attach', { sessionId: 's' }, IOS)).toEqual(BAD);
    expect(await invoke('devices:release', 7, IOS)).toEqual(BAD);
    expect(await invoke('devices:activate', 's', 'nope')).toEqual(BAD);
    expect(fm.m.attach).not.toHaveBeenCalled();
  });

  it('refuses wrong-typed and option-shaped arguments', async () => {
    expect(await invoke('devices:text', IOS, { text: 'hi' })).toEqual(BAD);
    expect(await invoke('devices:text', IOS, 'x'.repeat(10_001))).toEqual(BAD);
    expect(await invoke('devices:button', IOS, 3)).toEqual(BAD);
    expect(await invoke('devices:button', IOS, 'b'.repeat(41))).toEqual(BAD);
    expect(await invoke('devices:paste', IOS, ['a'])).toEqual(BAD);
    expect(await invoke('devices:launch', IOS, { appId: 'x' })).toEqual(BAD);
    expect(await invoke('devices:swipe', IOS, null, { x: 0, y: 0 })).toEqual(BAD);
    expect(await invoke('devices:addMedia', IOS, '/tmp/a.png')).toEqual(BAD);
    expect(await invoke('devices:addMedia', IOS, [])).toEqual(BAD);
    expect(await invoke('devices:addMedia', IOS, ['/tmp/a.png', 'b.png'])).toEqual(BAD);
    expect(await invoke('devices:logs', IOS, { level: 'loud' })).toEqual(BAD);
    expect(fm.backend.text).not.toHaveBeenCalled();
    expect(fm.backend.addMedia).not.toHaveBeenCalled();
    expect(fm.m.launch).not.toHaveBeenCalled();
  });

  it('refuses to open a URL without a scheme', async () => {
    // A bare word or a path is never a URL the device should open.
    for (const url of ['example.com/page', '/etc/passwd', '-a', '', 'x'.repeat(4_001)])
      expect(await invoke('devices:openUrl', IOS, url)).toEqual(BAD);
    expect(fm.backend.openUrl).not.toHaveBeenCalled();
    expect(await invoke('devices:openUrl', IOS, 'acme://orders/42')).toEqual({ ok: true });
    expect(fm.backend.openUrl).toHaveBeenCalledWith(IOS, 'acme://orders/42');
  });

  it('refuses to install from a relative path', async () => {
    for (const path of ['App.app', './App.app', '-r', 7])
      expect(await invoke('devices:install', IOS, path)).toEqual(BAD);
    expect(fm.backend.install).not.toHaveBeenCalled();
    expect(await invoke('devices:install', IOS, '/tmp/acme/App.app')).toEqual({ ok: true });
    expect(fm.backend.install).toHaveBeenCalledWith(IOS, '/tmp/acme/App.app');
  });

  it('refuses a swipe given in pixels, before the backend', async () => {
    expect(await invoke('devices:swipe', IOS, { x: 100, y: 400 }, { x: 100, y: 100 })).toEqual({
      error: 'Coordinates are 0..1 from the top-left, not pixels',
      code: 'EINVAL',
    });
    expect(fm.backend.swipe).not.toHaveBeenCalled();
  });

  it('clamps a swipe duration and defaults a missing one', async () => {
    await invoke('devices:swipe', IOS, { x: 0.5, y: 0.8 }, { x: 0.5, y: 0.2 }, 10);
    await invoke('devices:swipe', IOS, { x: 0.5, y: 0.8 }, { x: 0.5, y: 0.2 }, 60_000);
    await invoke('devices:swipe', IOS, { x: 0.5, y: 0.8 }, { x: 0.5, y: 0.2 }, '300');
    expect(fm.backend.swipe.mock.calls.map((c) => (c as unknown[])[3])).toEqual([50, 3_000, 250]);
  });

  it('pinches with two fingers on a backend that has them, and drops pixels', () => {
    // A pinch is two points; either one in pixels would land on the edge.
    const backend = fm.m.backend() as { pinch?: (...a: unknown[]) => Promise<void> };
    backend.pinch = vi.fn(async () => {});
    fm.m.backend.mockClear();
    send('devices:pinch', { id: IOS, phase: 'down', a: { x: 200, y: 0.5 }, b: { x: 0.5, y: 0.5 } });
    send('devices:pinch', {
      id: IOS,
      phase: 'twist',
      a: { x: 0.2, y: 0.5 },
      b: { x: 0.8, y: 0.5 },
    });
    expect(backend.pinch).not.toHaveBeenCalled();
    send('devices:pinch', { id: IOS, phase: 'move', a: { x: 0.2, y: 0.5 }, b: { x: 0.8, y: 0.5 } });
    expect(backend.pinch).toHaveBeenCalledWith(IOS, 'move', { x: 0.2, y: 0.5 }, { x: 0.8, y: 0.5 });
  });

  it('drops a touch in pixels and never calls the backend', () => {
    // Clamped, a pixel tap would land on the screen's edge.
    send('devices:touch', { id: IOS, phase: 'down', x: 220, y: 480 });
    send('devices:touch', { id: IOS, phase: 'down', x: NaN, y: 0.5 });
    send('devices:touch', { id: IOS, phase: 'press', x: 0.5, y: 0.5 });
    send('devices:touch', { id: 'nope', phase: 'down', x: 0.5, y: 0.5 });
    send('devices:touch', null);
    send('devices:touch', 'down');
    expect(fm.m.backend).not.toHaveBeenCalled();
    send('devices:touch', { id: IOS, phase: 'move', x: 0.25, y: 0.75 });
    expect(fm.backend.touch).toHaveBeenCalledWith(IOS, 'move', 0.25, 0.75);
  });

  it('sends a key only for an integer HID usage in range', () => {
    send('devices:key', { id: IOS, usage: 4.5 });
    send('devices:key', { id: IOS, usage: -1 });
    send('devices:key', { id: IOS, usage: 0x10000 });
    send('devices:key', { id: IOS, usage: '4' });
    expect(fm.backend.key).not.toHaveBeenCalled();
    send('devices:key', { id: IOS, usage: 4, down: true });
    send('devices:key', { id: IOS, usage: 5, down: 'yes' });
    expect(fm.backend.key.mock.calls).toEqual([
      [IOS, 4, true],
      [IOS, 5, undefined],
    ]);
  });

  it('logs a backend failure of fire-and-forget input instead of throwing', async () => {
    const log = vi.fn();
    dispose();
    reg = fakeRegistrar();
    dispose = registerDevicesIpc(reg.ipc, { manager: fm.manager, log });
    fm.backend.touch.mockRejectedValueOnce(new Error('helper gone'));
    send('devices:touch', { id: IOS, phase: 'up', x: 0.1, y: 0.1 });
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringMatching(/helper gone/)));
  });

  it('answers a manager error with its message and code', async () => {
    const { DeviceError } = await import('./device-backend');
    fm.m.boot.mockRejectedValueOnce(new DeviceError('No such device', 'ENODEVICE'));
    expect(await invoke('devices:boot', IOS)).toEqual({
      error: 'No such device',
      code: 'ENODEVICE',
    });
    fm.m.boot.mockRejectedValueOnce(new Error('plain'));
    expect(await invoke('devices:boot', IOS)).toEqual({ error: 'plain' });
  });

  it('runs the happy paths through the manager', async () => {
    expect(await invoke('devices:list')).toEqual({ devices: [{ id: IOS }] });
    expect(await invoke('devices:boot', IOS)).toEqual({ ok: true });
    expect(await invoke('devices:attach', 'session-1', IOS)).toMatchObject({
      ok: true,
      pixelWidth: 1206,
      logApp: 'com.acme.notes',
    });
    expect(fm.m.attachToSession).toHaveBeenCalledWith('session-1', IOS);
    expect(await invoke('devices:release', 'session-1', IOS)).toEqual({ ok: true });
    expect(fm.m.releaseFromSession).toHaveBeenCalledWith('session-1', IOS);
    expect(await invoke('devices:activate', 'session-1', IOS)).toEqual({ ok: true });
    expect(await invoke('devices:text', IOS, 'Emma Wilson')).toEqual({ ok: true });
    expect(fm.backend.text).toHaveBeenCalledWith(IOS, 'Emma Wilson');
    expect(await invoke('devices:paste', IOS, 'emmaw@example.com')).toEqual({ ok: true });
    expect(fm.backend.setClipboard).toHaveBeenCalledWith(IOS, 'emmaw@example.com', true);
    expect(await invoke('devices:copy', IOS)).toEqual({ text: 'from the device' });
    expect(await invoke('devices:screenshot', IOS)).toEqual({
      png: Buffer.from('png').toString('base64'),
    });
    expect(await invoke('devices:launch', IOS, 'com.acme.notes')).toEqual({ ok: true });
    expect(fm.m.launch).toHaveBeenCalledWith(IOS, 'com.acme.notes');
    expect(await invoke('devices:apps', IOS)).toEqual({
      apps: [{ id: 'com.acme.notes', name: 'Acme Notes' }],
      following: 'com.acme.notes',
    });
    expect(await invoke('devices:addMedia', IOS, ['/tmp/a.png'])).toEqual({ ok: true });
    expect(await invoke('devices:button', IOS, 'home')).toEqual({ ok: true });
  });

  it('follows the app a run row launches, and only a plain bundle id', async () => {
    // The id reaches the log predicate and the logcat filter: nothing but a
    // dotted name passes.
    for (const appId of ['notes', 'com.acme notes', "com.acme';x", '-com.acme', { id: 'x' }, ''])
      expect(await invoke('devices:followApp', IOS, appId)).toEqual(BAD);
    expect(await invoke('devices:followApp', 'nope', 'com.acme.notes')).toEqual(BAD);
    expect(fm.m.followApp).not.toHaveBeenCalled();
    expect(await invoke('devices:followApp', IOS, 'com.acme.notes')).toEqual({ ok: true });
    expect(fm.m.followApp).toHaveBeenCalledWith(IOS, 'com.acme.notes');
  });

  it("picks a run row's device: the session's own, a running one, then an iPhone that can boot", async () => {
    const PHONE = 'android:emulator-5554';
    const BOOTED = 'ios:11111111-2222-3333-4444-555555555555';
    const IPHONE = 'ios:99999999-8888-7777-6666-555555555555';
    expect(await invoke('devices:runTarget', 'session-1', 'tvos')).toEqual(BAD);
    expect(await invoke('devices:runTarget', '', 'ios')).toEqual(BAD);
    expect(await invoke('devices:runTarget', { s: 1 }, 'ios')).toEqual(BAD);

    fm.m.sessionDeviceIds.mockReturnValue([PHONE, IOS]);
    expect(await invoke('devices:runTarget', 'session-1', 'ios')).toEqual({
      device: { id: IOS, nativeId: IOS.slice(4) },
    });
    expect(fm.m.sessionDeviceIds).toHaveBeenCalledWith('session-1');
    expect(fm.m.list).not.toHaveBeenCalled();

    fm.m.sessionDeviceIds.mockReturnValue([]);
    fm.m.list.mockResolvedValue([
      { id: 'ios:AAAA', platform: 'ios', name: 'iPad Air', state: 'shutdown' },
      { id: IPHONE, platform: 'ios', name: 'iPhone 17', state: 'shutdown' },
      { id: BOOTED, platform: 'ios', name: 'iPhone 16', state: 'booted' },
      { id: 'android:avd:Pixel', platform: 'android', name: 'Pixel', state: 'shutdown' },
    ] as never);
    expect(await invoke('devices:runTarget', 'session-1', 'ios')).toMatchObject({
      device: { id: BOOTED },
    });
    fm.m.list.mockResolvedValue([
      { id: 'ios:AAAA', platform: 'ios', name: 'iPad Air', state: 'shutdown' },
      { id: IPHONE, platform: 'ios', name: 'iPhone 17', state: 'shutdown' },
    ] as never);
    expect(await invoke('devices:runTarget', 'session-1', 'ios')).toMatchObject({
      device: { id: IPHONE },
    });
    // An Android device that is not running has no serial to run on yet.
    fm.m.list.mockResolvedValue([
      { id: 'android:avd:Pixel', platform: 'android', name: 'Pixel', state: 'shutdown' },
    ] as never);
    expect(await invoke('devices:runTarget', 'session-1', 'android')).toEqual({ device: null });
  });

  it('shuts a device down through the manager, and refuses a bad id', async () => {
    (fm.m as unknown as { shutdown: ReturnType<typeof vi.fn> }).shutdown = vi.fn(async () => {});
    expect(await invoke('devices:shutdown', 'nope')).toEqual(BAD);
    expect(await invoke('devices:shutdown', IOS)).toEqual({ ok: true });
    expect(
      (fm.m as unknown as { shutdown: ReturnType<typeof vi.fn> }).shutdown,
    ).toHaveBeenCalledWith(IOS);
  });

  it("reads the screen's tree for picking, and refuses a bad id", async () => {
    (fm.backend as unknown as { tree: ReturnType<typeof vi.fn> }).tree = vi.fn(async () => ({
      role: 'Window',
    }));
    expect(await invoke('devices:tree', 'nope')).toEqual(BAD);
    expect(await invoke('devices:tree', IOS)).toEqual({ tree: { role: 'Window' } });
  });

  it('applies a checked setting, and refuses an unknown one before the backend', async () => {
    const backend = fm.m.backend() as { configure?: (...a: unknown[]) => Promise<void> };
    backend.configure = vi.fn(async () => {});
    expect(await invoke('devices:configure', IOS, 'appearance', 'dim')).toEqual({
      error: 'appearance is light or dark',
      code: 'EINVAL',
    });
    expect(backend.configure).not.toHaveBeenCalled();
    expect(await invoke('devices:configure', 'nope', 'appearance', 'dark')).toEqual(BAD);
    expect(await invoke('devices:configure', IOS, 'appearance', 'dark')).toEqual({ ok: true });
    expect(backend.configure).toHaveBeenCalledWith(IOS, { kind: 'appearance', value: 'dark' });
  });

  it("runs on a running emulator's serial, never its AVD id", async () => {
    // An emulator's id names its AVD (stable across boots); a command line
    // needs `adb -s <serial>` - `avd:Pixel` there would reach no device.
    const backend = fm.m.backend() as { runTarget?: (id: string) => Promise<string> };
    backend.runTarget = vi.fn(async () => 'emulator-5554');
    fm.m.sessionDeviceIds.mockReturnValue(['android:avd:Pixel']);
    expect(await invoke('devices:runTarget', 'session-1', 'android')).toEqual({
      device: { id: 'android:avd:Pixel', nativeId: 'emulator-5554' },
    });
    // It stopped meanwhile: nothing to run on rather than a wrong name.
    backend.runTarget = vi.fn(async () => {
      throw new Error('not running');
    });
    expect(await invoke('devices:runTarget', 'session-1', 'android')).toEqual({ device: null });
  });

  it('reads logs by level, follows an app first and caps the limit', async () => {
    fm.ring.push({ ts: 1, level: 'info', source: 'system', text: 'quiet' });
    fm.ring.push({ ts: 2, level: 'error', source: 'system', text: 'loud' });
    const r = (await invoke('devices:logs', IOS, {
      level: 'warning',
      follow: 'com.acme.notes',
      limit: 1e9,
    })) as { entries: { text: string }[]; lastSeq: number };
    expect(fm.m.followApp).toHaveBeenCalledWith(IOS, 'com.acme.notes');
    expect(r.entries.map((e) => e.text)).toEqual(['loud']);
    expect(r.lastSeq).toBe(2);
    // No options at all reads everything.
    const all = (await invoke('devices:logs', IOS)) as { entries: unknown[] };
    expect(all.entries).toHaveLength(2);
  });

  it('batches watched log entries to the window and stops on unwatch', async () => {
    vi.useFakeTimers();
    expect(await invoke('devices:watchLogs', IOS)).toEqual({ ok: true });
    fm.ring.push({ ts: 1, level: 'info', source: 'system', text: 'a' });
    fm.ring.push({ ts: 2, level: 'info', source: 'system', text: 'b' });
    expect(wc.send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(wc.send).toHaveBeenCalledTimes(1);
    expect(wc.send.mock.calls[0][0]).toBe('devices:log');
    expect(
      (wc.send.mock.calls[0][1] as { entries: { text: string }[] }).entries.map((e) => e.text),
    ).toEqual(['a', 'b']);
    expect(await invoke('devices:unwatchLogs', IOS)).toEqual({ ok: true });
    fm.ring.push({ ts: 3, level: 'info', source: 'system', text: 'c' });
    vi.advanceTimersByTime(500);
    expect(wc.send).toHaveBeenCalledTimes(1);
  });

  it('hands the window a port, posts frames on it and passes acks back', async () => {
    expect(await invoke('devices:subscribe', IOS)).toEqual({ ok: true });
    const { port1, port2 } = channels.made[0] as { port1: FakePort; port2: FakePort };
    expect(port1.started).toBe(true);
    expect(wc.postMessage).toHaveBeenCalledWith(
      'devices:port',
      { deviceId: IOS, width: 1206, height: 2622 },
      [port2],
    );
    fm.subscribers[0].post({ seq: 3, key: true, data: new Uint8Array([1]), codec: 'avc1.640028' });
    expect(port1.posted).toEqual([
      { seq: 3, key: true, codec: 'avc1.640028', data: new Uint8Array([1]) },
    ]);
    port1.emit('message', { data: { ack: 3 } });
    port1.emit('message', { data: { ack: 'x' } });
    port1.emit('message', { data: null });
    expect(fm.streamHandle.ack.mock.calls).toEqual([[3]]);
  });

  it('closes the stream on unsubscribe, and again stops posting', async () => {
    await invoke('devices:subscribe', IOS);
    const { port1 } = channels.made[0] as { port1: FakePort };
    expect(await invoke('devices:unsubscribe', IOS)).toEqual({ ok: true });
    expect(fm.streamHandle.remove).toHaveBeenCalled();
    expect(port1.closed).toBe(true);
    fm.subscribers[0].post({ seq: 4, key: false, data: new Uint8Array(), codec: null });
    expect(port1.posted).toEqual([]);
  });

  it('replaces an earlier subscription of the same window and device', async () => {
    await invoke('devices:subscribe', IOS);
    await invoke('devices:subscribe', IOS);
    const first = channels.made[0].port1 as FakePort;
    expect(first.closed).toBe(true);
    expect(fm.streamHandle.remove).toHaveBeenCalledTimes(1);
  });

  it('closes a subscription the window let go of while it was still starting', async () => {
    // A tab's stream that stops and starts again at once unsubscribes before
    // the first subscribe has answered: that one must end, never stay beside
    // the new one (its window had already dropped the port).
    let release!: () => void;
    fm.m.subscribe.mockImplementationOnce(async (_id: string, s: FanoutSubscriber) => {
      fm.subscribers.push(s);
      await new Promise<void>((r) => (release = r));
      return fm.streamHandle;
    });
    const first = invoke('devices:subscribe', IOS);
    await Promise.resolve();
    expect(await invoke('devices:unsubscribe', IOS)).toEqual({ ok: true });
    expect((channels.made[0].port1 as FakePort).closed).toBe(true);
    release();
    expect(await first).toEqual({ ok: true });
    expect(fm.streamHandle.remove).toHaveBeenCalledTimes(1);
    // No port for it reaches the window.
    expect(wc.postMessage).not.toHaveBeenCalled();
  });

  it("ends a window's streams and log watches when it is destroyed", async () => {
    vi.useFakeTimers();
    await invoke('devices:subscribe', IOS);
    await invoke('devices:watchLogs', IOS);
    wc.destroyed = true;
    wc.emit('destroyed');
    expect((channels.made[0].port1 as FakePort).closed).toBe(true);
    fm.ring.push({ ts: 1, level: 'info', source: 'system', text: 'after' });
    vi.advanceTimersByTime(200);
    expect(wc.send).not.toHaveBeenCalled();
  });
});
