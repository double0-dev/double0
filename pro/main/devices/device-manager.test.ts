import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceBackend, EncodedFrame, LogEntry } from './device-backend';
import { DeviceManager } from './device-manager';

const ID = 'android:avd:Medium_Phone_API_36';
const PHONE = 'android:R5CT1234ABC';

type Fake = DeviceBackend & {
  onFrame: ((f: EncodedFrame) => void) | null;
  streamStop: ReturnType<typeof vi.fn>;
  keyframe: ReturnType<typeof vi.fn>;
  onEntry: ((e: LogEntry) => void) | null;
  logStops: ReturnType<typeof vi.fn>[];
};

function fakeBackend(): Fake {
  const fake = {
    platform: 'android',
    onFrame: null,
    streamStop: vi.fn(),
    keyframe: vi.fn(),
    onEntry: null,
    logStops: [],
  } as unknown as Fake;
  Object.assign(fake, {
    available: vi.fn(async () => ({ ok: true })),
    list: vi.fn(async () => []),
    boot: vi.fn(async () => {}),
    attach: vi.fn(async () => ({
      pixelWidth: 1080,
      pixelHeight: 2400,
      capabilities: {
        input: true,
        tree: true,
        rotate: false,
        clipboard: true,
        buttons: [],
        logs: true,
      },
    })),
    detach: vi.fn(async () => {}),
    stream: vi.fn(async (_id: string, onFrame: (f: EncodedFrame) => void) => {
      fake.onFrame = onFrame;
      return { keyframe: fake.keyframe, stop: fake.streamStop };
    }),
    touch: vi.fn(async () => {}),
    swipe: vi.fn(async () => {}),
    key: vi.fn(async () => {}),
    text: vi.fn(async () => {}),
    button: vi.fn(async () => {}),
    setClipboard: vi.fn(async () => {}),
    getClipboard: vi.fn(async () => ''),
    tree: vi.fn(async () => ({ role: 'Screen' })),
    screenshot: vi.fn(async () => Buffer.alloc(0)),
    install: vi.fn(async () => {}),
    launch: vi.fn(async () => {}),
    openUrl: vi.fn(async () => {}),
    apps: vi.fn(async () => []),
    addMedia: vi.fn(async () => {}),
    logs: vi.fn(async (_id: string, _app: string, onEntry: (e: LogEntry) => void) => {
      fake.onEntry = onEntry;
      const stop = vi.fn();
      fake.logStops.push(stop);
      return { stop };
    }),
    dispose: vi.fn(async () => {}),
  });
  return fake;
}

const frame = (seq: number, key = false): EncodedFrame => ({
  seq,
  key,
  config: false,
  data: new Uint8Array([seq & 0xff]),
});

let backend: Fake;
let manager: DeviceManager;

beforeEach(() => {
  vi.useFakeTimers();
  backend = fakeBackend();
  manager = new DeviceManager({ android: backend });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('watchScreen', () => {
  it('subscribes quietly before the action: no keyframe asked, frames counted from then', async () => {
    // A window already shows the device: the stream runs, so a keyframe ask
    // would reach the backend.
    await manager.subscribe(ID, { post: () => {} });
    backend.keyframe.mockClear();
    const watch = await manager.watchScreen(ID, { firstFrameMs: 50, quietMs: 50 });
    expect(backend.stream).toHaveBeenCalledTimes(1);
    // A keyframe asked for would read as a change the action never made.
    await vi.advanceTimersByTimeAsync(0);
    expect(backend.keyframe).not.toHaveBeenCalled();
    // The action's redraw lands before done() is even called, as a delta.
    backend.onFrame?.(frame(1));
    const changed = watch.done();
    await vi.advanceTimersByTimeAsync(300);
    expect(await changed).toBe(true);
  });

  it('answers false when no frame comes within firstFrameMs', async () => {
    const watch = await manager.watchScreen(ID, { firstFrameMs: 50, quietMs: 50, maxMs: 5_000 });
    const changed = watch.done();
    await vi.advanceTimersByTimeAsync(200);
    expect(await changed).toBe(false);
  });

  it('waits while frames keep coming, until the quiet spell or maxMs', async () => {
    const watch = await manager.watchScreen(ID, { firstFrameMs: 50, quietMs: 300, maxMs: 1_000 });
    let settled = false;
    const changed = watch.done().then((v) => {
      settled = true;
      return v;
    });
    // An animation: a frame every 100 ms keeps the screen "changing".
    for (let i = 1; i <= 5; i++) {
      backend.onFrame?.(frame(i));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(settled).toBe(true);
    expect(await changed).toBe(true);
  });

  it('keeps the stream 30 s after the watch, then lets it go', async () => {
    // An agent's next command comes seconds later: with the stream still up
    // it can tell the screen did not change and reuse its tree (a dump costs
    // ~2 s on Android). Past that it is let go - nobody watches.
    const watch = await manager.watchScreen(ID, { firstFrameMs: 50 });
    const changed = watch.done();
    await vi.advanceTimersByTimeAsync(200);
    await changed;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(backend.streamStop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(backend.streamStop).toHaveBeenCalledTimes(1);
  });

  it('knows the screen unchanged only while a stream ran and drew nothing since', async () => {
    const t = Date.now();
    expect(manager.screenUnchangedSince(ID, t)).toBe(false); // no stream: unknown
    await manager.subscribe(ID, { post: () => {} });
    await vi.advanceTimersByTimeAsync(10);
    const since = Date.now();
    await vi.advanceTimersByTimeAsync(10);
    expect(manager.screenUnchangedSince(ID, since)).toBe(true);
    backend.onFrame?.(frame(1));
    expect(manager.screenUnchangedSince(ID, since)).toBe(false);
  });
});

describe('subscribe', () => {
  const sub = () => ({ post: vi.fn() });

  it('starts one stream on the first subscriber and stops it after the grace once the last leaves', async () => {
    const a = await manager.subscribe(ID, sub());
    const b = await manager.subscribe(ID, sub());
    expect(backend.attach).toHaveBeenCalledTimes(1);
    expect(backend.stream).toHaveBeenCalledTimes(1);
    a.remove();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(backend.streamStop).not.toHaveBeenCalled();
    b.remove();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(backend.streamStop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(backend.streamStop).toHaveBeenCalledTimes(1);
  });

  it('keeps the stream when a subscriber comes back within the grace', async () => {
    // A tab switched away and back must not restart the device's encoder.
    const a = await manager.subscribe(ID, sub());
    a.remove();
    await vi.advanceTimersByTimeAsync(1_000);
    await manager.subscribe(ID, sub());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(backend.streamStop).not.toHaveBeenCalled();
    expect(backend.stream).toHaveBeenCalledTimes(1);
  });

  it('starts a fresh stream for a subscriber after the old one stopped', async () => {
    const a = await manager.subscribe(ID, sub());
    a.remove();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(backend.streamStop).toHaveBeenCalledTimes(1);
    await manager.subscribe(ID, sub());
    expect(backend.stream).toHaveBeenCalledTimes(2);
  });

  it('delivers frames to a window subscriber from the next keyframe', async () => {
    const s = sub();
    await manager.subscribe(ID, s);
    backend.onFrame?.(frame(1));
    backend.onFrame?.(frame(2, true));
    expect(s.post.mock.calls.map(([f]) => f.seq)).toEqual([2]);
  });
});

describe('sessions', () => {
  it('keeps the active device first through attach, activate and release', () => {
    manager.attachToSession('s1', ID);
    manager.attachToSession('s1', PHONE);
    expect(manager.sessionDeviceIds('s1')).toEqual([PHONE, ID]);
    manager.activate('s1', ID);
    expect(manager.sessionDeviceIds('s1')).toEqual([ID, PHONE]);
    // Attaching again moves it to the front without listing it twice.
    manager.attachToSession('s1', PHONE);
    expect(manager.sessionDeviceIds('s1')).toEqual([PHONE, ID]);
    manager.releaseFromSession('s1', PHONE);
    expect(manager.sessionDeviceIds('s1')).toEqual([ID]);
    manager.releaseFromSession('s1', ID);
    expect(manager.sessionDeviceIds('s1')).toEqual([]);
    expect(manager.isAttachedTo('s1', ID)).toBe(false);
  });

  it('does not activate a device the session never attached', () => {
    // Activation would otherwise attach a device behind the user's back.
    manager.attachToSession('s1', ID);
    manager.activate('s1', PHONE);
    manager.activate('s2', PHONE);
    expect(manager.sessionDeviceIds('s1')).toEqual([ID]);
    expect(manager.sessionDeviceIds('s2')).toEqual([]);
  });

  it('drops a detached device from every session', async () => {
    await manager.attach(ID);
    manager.attachToSession('s1', ID);
    manager.attachToSession('s1', PHONE);
    manager.attachToSession('s2', ID);
    await manager.detach(ID);
    expect(backend.detach).toHaveBeenCalledWith(ID);
    expect(manager.sessionDeviceIds('s1')).toEqual([PHONE]);
    expect(manager.sessionDeviceIds('s2')).toEqual([]);
    expect(manager.isAttachedTo('s2', ID)).toBe(false);
  });
});

describe('followApp', () => {
  const entry = (text: string): LogEntry => ({ ts: 1, level: 'info', source: 'system', text });

  it('replaces the followed app and clears the ring', async () => {
    await manager.followApp(ID, 'com.acme.app');
    backend.onEntry?.(entry('from the first app'));
    expect(manager.ring(ID).read()).toHaveLength(1);
    expect(manager.logApp(ID)).toBe('com.acme.app');

    await manager.followApp(ID, 'com.acme.pipeline');
    // The old follower stops, and its lines would be read as the new app's.
    expect(backend.logStops[0]).toHaveBeenCalledTimes(1);
    expect(manager.ring(ID).read()).toEqual([]);
    expect(manager.logApp(ID)).toBe('com.acme.pipeline');
    expect(backend.logs).toHaveBeenLastCalledWith(ID, 'com.acme.pipeline', expect.any(Function));
  });

  it('does not restart following the app it already follows', async () => {
    await manager.followApp(ID, 'com.acme.app');
    backend.onEntry?.(entry('kept'));
    await manager.followApp(ID, 'com.acme.app');
    expect(backend.logs).toHaveBeenCalledTimes(1);
    expect(
      manager
        .ring(ID)
        .read()
        .map((e) => e.text),
    ).toEqual(['kept']);
  });

  it('follows before launching, so the first lines are caught', async () => {
    await manager.launch(ID, 'com.acme.app');
    const followed = vi.mocked(backend.logs).mock.invocationCallOrder[0];
    const launched = vi.mocked(backend.launch).mock.invocationCallOrder[0];
    expect(followed).toBeLessThan(launched);
  });
});

describe('shutdown', () => {
  it('lets the device go everywhere before it powers off, then says the list changed', async () => {
    // A stream or helper left on a powered-off device would read a dead socket.
    const changed = vi.fn();
    const shutdown = vi.fn(async () => {});
    const m = new DeviceManager({ android: { ...backend, shutdown } }, { changed });
    await m.attach(ID);
    m.attachToSession('session-1', ID);
    await m.shutdown(ID);
    expect(backend.detach).toHaveBeenCalledWith(ID);
    expect(shutdown).toHaveBeenCalledWith(ID);
    expect(m.sessionDeviceIds('session-1')).toEqual([]);
    expect(changed).toHaveBeenCalled();
  });

  it('refuses a backend that cannot power a device off', async () => {
    await expect(manager.shutdown(ID)).rejects.toThrow(/cannot be shut down/);
  });
});
