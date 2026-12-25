import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRequest } from '../../browser/agent-request';
import type { D0Caller } from '../d0-caller';
import type { AttachInfo, DeviceInfo, UiNode } from '../../devices/device-backend';
import { LogRing } from '../../devices/device-logs';
import { handleDevice, matchDevice, type DeviceAnswer, type DeviceTools } from './device';

// `d0 device` through its handler, with a fake device manager and the real
// log ring: what an agent may do without asking, what asks once per session,
// what asks every time, and what is refused before anyone is asked.

type W = { id: number };

const IPHONE: DeviceInfo = {
  id: 'ios:5A3F1C2E-8B4D-4E6F-9A1B-2C3D4E5F6A7B',
  platform: 'ios',
  name: 'iPhone 17',
  state: 'booted',
  physical: false,
  os: 'iOS 26.3',
};
const IPAD: DeviceInfo = {
  id: 'ios:0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0',
  platform: 'ios',
  name: 'iPad Air',
  state: 'shutdown',
  physical: false,
  os: 'iOS 26.3',
};
const PIXEL: DeviceInfo = {
  id: 'android:emulator-5554',
  platform: 'android',
  name: 'Pixel 9',
  state: 'booted',
  physical: false,
  os: 'Android 16',
};

const ATTACH: AttachInfo = {
  pixelWidth: 1206,
  pixelHeight: 2622,
  capabilities: {
    input: true,
    tree: true,
    rotate: false,
    clipboard: true,
    buttons: ['home', 'lock'],
    logs: true,
  },
};

const TREE: UiNode = {
  role: 'Application',
  label: 'Acme',
  children: [
    {
      role: 'Button',
      label: 'Sign in',
      id: 'login.submit',
      frame: { x: 0.3, y: 0.5, width: 0.4, height: 0.05 },
      point: { x: 0.5, y: 0.525 },
    },
  ],
};

let clock: number;
let attached: string[];
let answers: (DeviceAnswer | null)[];
let asked: { action: string; detail?: string; everyTime: boolean }[];
let ring: LogRing;
let backend: ReturnType<typeof fakeBackend>;
let manager: ReturnType<typeof fakeManager>;
let tools: DeviceTools<W>;
let scratch: string;

function fakeBackend() {
  return {
    tree: vi.fn(async () => TREE),
    touch: vi.fn(async () => {}),
    text: vi.fn(async () => {}),
    button: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    openUrl: vi.fn(async () => {}),
    screenshot: vi.fn(async () => Buffer.from('png')),
    swipe: vi.fn(async () => {}),
  };
}

function fakeManager() {
  return {
    list: vi.fn(async () => [IPHONE, IPAD, PIXEL]),
    boot: vi.fn(async () => {}),
    attach: vi.fn(async () => ATTACH),
    backend: vi.fn(() => backend),
    settle: vi.fn(async () => true),
    // The acting verbs watch the screen from before the action; `done`
    // answers whatever `settle` is set to answer in a test.
    watchScreen: vi.fn(async () => ({ done: () => manager.settle() })),
    screenUnchangedSince: vi.fn(() => false),
    ring: vi.fn(() => ring),
    launch: vi.fn(async () => {}),
    followApp: vi.fn(async () => {}),
    logApp: vi.fn((): string | null => 'com.acme.notes'),
    sessionDeviceIds: vi.fn(() => attached),
    attachToSession: vi.fn((_sid: string, id: string) => void attached.push(id)),
  };
}

const caller = (over: Partial<D0Caller<W>> = {}): D0Caller<W> => ({
  ptyId: 'conversation:s1',
  sessionId: 's1',
  projectId: 'p1',
  hostId: null,
  cwd: scratch,
  windows: [{ id: 1 }],
  ...over,
});

const req = (
  cmd: string,
  args: string[] = [],
  flags: AgentRequest['flags'] = {},
): AgentRequest => ({
  ns: 'device',
  cmd,
  args,
  flags,
});

const ctx = { expired: () => false };
const run = (r: AgentRequest, c: D0Caller<W> = caller()) => handleDevice(c, r, tools, ctx);

beforeEach(() => {
  clock = 1_000_000;
  attached = [IPHONE.id];
  answers = [];
  asked = [];
  ring = new LogRing();
  backend = fakeBackend();
  manager = fakeManager();
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'double0-d0-device-')));
  tools = {
    manager: manager as unknown as DeviceTools<W>['manager'],
    confirm: vi.fn(async (_c, q) => {
      asked.push({ action: q.action, detail: q.detail, everyTime: q.everyTime });
      return answers.length ? (answers.shift() as DeviceAnswer | null) : 'once';
    }),
    showTab: vi.fn(async () => {}),
    allowed: new Map(),
    refused: new Map(),
    snapshots: new Map(),
    screenshotDir: () => scratch,
    writeFile: vi.fn(async () => {}),
    log: vi.fn(),
    now: () => clock,
  };
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
});

describe('handleDevice', () => {
  it('refuses a request relayed from a remote host', async () => {
    // Devices are this computer's; a host's agent must not drive them.
    const r = await run(req('list'), caller({ relay: { hostId: 'h1', hostLabel: 'acme-build' } }));
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/remote host/);
    expect(manager.list).not.toHaveBeenCalled();
  });

  it('lists devices with the active one starred, and as JSON', async () => {
    attached = [IPHONE.id, PIXEL.id];
    const text = await run(req('list'));
    expect(text.code).toBe(0);
    const lines = text.out!.split('\n');
    expect(lines[0]).toBe(`* iPhone 17  ios iOS 26.3  running  ${IPHONE.id}`);
    expect(lines[1]).toBe(`  iPad Air  ios iOS 26.3  shutdown  ${IPAD.id}`);
    expect(lines[2]).toBe(`+ Pixel 9  android Android 16  running  ${PIXEL.id}`);
    const json = JSON.parse((await run(req('list', [], { json: true }))).out!);
    expect(json.attached).toEqual([IPHONE.id, PIXEL.id]);
    expect(json.devices).toHaveLength(3);
  });

  it('says how to attach when acting with no device attached', async () => {
    attached = [];
    const r = await run(req('tap', ['e1']));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/no device is attached to this session.*d0 device attach/);
    expect(tools.confirm).not.toHaveBeenCalled();
  });

  it('attaches after the user allows it, boots a stopped device and shows its tab', async () => {
    attached = [];
    const r = await run(req('attach', ['iPad Air']));
    expect(r.code).toBe(0);
    expect(asked).toEqual([{ action: 'use', detail: undefined, everyTime: false }]);
    expect(manager.boot).toHaveBeenCalledWith(IPAD.id);
    expect(manager.attachToSession).toHaveBeenCalledWith('s1', IPAD.id);
    expect(tools.showTab).toHaveBeenCalledWith(expect.anything(), IPAD.id);
  });

  it('lists the devices a vague name matches instead of picking one', async () => {
    const r = await run(req('attach', ['ios']));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/matches 2 devices/);
    expect(tools.confirm).not.toHaveBeenCalled();
  });

  it('refuses on a no and asks nothing more for 60 s', async () => {
    answers = ['no'];
    const first = await run(req('attach', ['iPhone 17']));
    expect(first).toEqual({
      code: 2,
      err: 'the user did not allow it (use on iPhone 17)',
    });
    expect(manager.attach).not.toHaveBeenCalled();
    // Within the hold: refused without a new question.
    clock += 59_000;
    const second = await run(req('button', ['home']));
    expect(second.code).toBe(2);
    expect(second.err).toMatch(/said no a moment ago/);
    expect(asked).toHaveLength(1);
    // After it: the user is asked again.
    clock += 2_000;
    await run(req('button', ['home']));
    expect(asked).toHaveLength(2);
  });

  it("remembers 'session' for that device, and asks again after 'once'", async () => {
    answers = ['session'];
    expect((await run(req('button', ['home']))).code).toBe(0);
    expect((await run(req('button', ['lock']))).code).toBe(0);
    expect(asked).toHaveLength(1);

    tools.allowed.clear();
    answers = ['once', 'once'];
    await run(req('button', ['home']));
    await run(req('button', ['home']));
    expect(asked).toHaveLength(3);
  });

  it('answers code 3 when no window can ask the user', async () => {
    answers = [null];
    const r = await run(req('button', ['home']));
    expect(r.code).toBe(3);
    expect(r.err).toMatch(/no double0 window shows this session/);
    expect(backend.button).not.toHaveBeenCalled();
  });

  it('asks before every open-url, even after the session was allowed', async () => {
    // A link can do anything the app's deep links do; each one is the user's call.
    answers = ['session'];
    await run(req('button', ['home']));
    answers = ['session', 'session'];
    expect((await run(req('open-url', ['acme://orders/42']))).code).toBe(0);
    expect((await run(req('open-url', ['acme://orders/43']))).code).toBe(0);
    expect(asked.slice(1)).toEqual([
      { action: 'open a link', detail: 'acme://orders/42', everyTime: true },
      { action: 'open a link', detail: 'acme://orders/43', everyTime: true },
    ]);
    expect(backend.openUrl).toHaveBeenCalledTimes(2);
  });

  it('refuses a URL with a hidden character or no scheme before asking', async () => {
    const hidden = await run(req('open-url', ['https://example.com/​pay']));
    expect(hidden.err).toMatch(/invisible or control character/);
    const bare = await run(req('open-url', ['example.com/pay']));
    expect(bare.err).toMatch(/name a URL/);
    expect(tools.confirm).not.toHaveBeenCalled();
    expect(backend.openUrl).not.toHaveBeenCalled();
  });

  it('refuses a ref when there is no snapshot to read it from', async () => {
    const r = await run(req('tap', ['e3']));
    expect(r.err).toBe('e3 is from an older screen - run `d0 device snapshot` again');
    expect(backend.touch).not.toHaveBeenCalled();
  });

  it('taps a label on a fresh tree and answers the new screen and new errors', async () => {
    ring.push({ ts: clock, level: 'error', source: 'system', text: 'old error' });
    backend.touch.mockImplementation(async (...args: unknown[]) => {
      if (args[1] === 'up')
        ring.push({ ts: clock, level: 'error', source: 'app-output', text: 'login failed' });
    });
    const r = await run(req('tap', [], { label: 'Sign in' }));
    expect(r.code).toBe(0);
    expect(backend.tree).toHaveBeenCalled();
    expect(backend.touch.mock.calls).toEqual([
      [IPHONE.id, 'down', 0.5, 0.525],
      [IPHONE.id, 'up', 0.5, 0.525],
    ]);
    expect(r.out).toContain('tapped "Sign in" - the screen changed');
    expect(r.out).toContain('[e2] Button "Sign in" id=login.submit');
    expect(r.out).toContain('new errors since this action:');
    expect(r.out).toContain('login failed');
    // Only the errors the action caused, not the history.
    expect(r.out).not.toContain('old error');
  });

  it('reuses the tree its last action read for the next tap, and looks again when the label is gone', async () => {
    // A dump costs ~2 s on Android: the tree read after a tap is the screen
    // the agent just saw, so the next tap by label starts from it.
    await run(req('tap', [], { label: 'Sign in' }));
    const reads = backend.tree.mock.calls.length;
    clock += 3_000;
    await run(req('tap', [], { label: 'Sign in' }));
    // Only the read after the second tap: none before it.
    expect(backend.tree.mock.calls.length).toBe(reads + 1);
    // Too old: read before the tap again.
    clock += 20_000;
    await run(req('tap', [], { label: 'Sign in' }));
    expect(backend.tree.mock.calls.length).toBe(reads + 3);
    // Not in the reused tree: looked for in a fresh one before refusing.
    clock += 1_000;
    const before = backend.tree.mock.calls.length;
    const r = await run(req('tap', [], { label: 'Nowhere' }));
    expect(r.code).toBe(1);
    expect(backend.tree.mock.calls.length).toBe(before + 1);
  });

  it('says there were no new errors and no change when there were none', async () => {
    manager.settle.mockResolvedValueOnce(false);
    const r = await run(req('tap', [], { label: 'Sign in' }));
    expect(r.out).toContain('the screen did not change');
    expect(r.out).toContain("no new errors in the app's log");
  });

  it('refuses --at given in pixels or out of range', async () => {
    const r = await run(req('tap', [], { at: '2,3' }));
    expect(r.err).toMatch(/--at takes x,y from 0 to 1/);
    expect(backend.touch).not.toHaveBeenCalled();
  });

  it('refuses typing more than 2000 characters at a time', async () => {
    expect((await run(req('type', ['x'.repeat(2_001)]))).err).toMatch(/at most 2 000/);
    expect((await run(req('type', ['emmaw@example.com']))).code).toBe(0);
    expect(backend.text).toHaveBeenCalledTimes(1);
  });

  it('configures only a known setting, and asks only once it is valid', async () => {
    // A setting goes on a simctl / adb line: an unknown one never reaches the user or the device.
    (backend as unknown as { configure: ReturnType<typeof vi.fn> }).configure = vi.fn(
      async () => {},
    );
    const bad = await run(req('configure', ['appearance', 'dim']));
    expect(bad.err).toBe('appearance is light or dark');
    expect(asked).toEqual([]);
    const r = await run(req('configure', ['appearance', 'dark']));
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^set appearance dark/);
    expect(asked).toHaveLength(1);
    expect(
      (backend as unknown as { configure: ReturnType<typeof vi.fn> }).configure,
    ).toHaveBeenCalledWith(expect.any(String), { kind: 'appearance', value: 'dark' });
  });

  it('refuses a button the device does not have, listing the ones it has', async () => {
    const r = await run(req('button', ['power']));
    expect(r.err).toBe('no "power" button on iOS - home, lock');
    expect(backend.button).not.toHaveBeenCalled();
  });

  it('installs only from the session folder, and only the right kind of app', async () => {
    const app = join(scratch, 'build', 'Acme.app');
    mkdirSync(app, { recursive: true });
    mkdirSync(join(scratch, 'build', 'Acme.zip'));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'double0-d0-outside-')));
    try {
      mkdirSync(join(outside, 'Other.app'));
      const away = await run(req('install', [join(outside, 'Other.app')]));
      expect(away.code).toBe(2);
      expect(away.err).toMatch(/only an app inside the session's folder/);
      // A path that walks out of the folder resolves outside too.
      const walked = await run(
        req('install', [join(scratch, '..', outside.split('/').pop()!, 'Other.app')]),
      );
      expect(walked.code).toBe(2);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    expect((await run(req('install', [join(scratch, 'build', 'Acme.zip')]))).err).toBe(
      'a simulator installs a .app folder',
    );
    expect((await run(req('install', [join(scratch, 'missing.app')]))).err).toMatch(/no file/);
    expect(backend.install).not.toHaveBeenCalled();
    expect((await run(req('install', [app]))).code).toBe(0);
    expect(backend.install).toHaveBeenCalledWith(IPHONE.id, app);
  });

  it("reads a relative path from the agent's folder, not the app's", async () => {
    const app = join(scratch, 'build', 'Acme.app');
    mkdirSync(app, { recursive: true });
    expect((await run(req('install', ['build/Acme.app']))).code).toBe(0);
    expect(backend.install).toHaveBeenCalledWith(IPHONE.id, realpathSync(app));
  });

  it('refuses to launch by anything but a bundle id', async () => {
    for (const bad of ['-terminate', 'com.acme app', ''])
      expect((await run(req('launch', bad ? [bad] : []))).err).toMatch(/bundle id/);
    expect(manager.launch).not.toHaveBeenCalled();
    expect((await run(req('launch', ['com.acme.notes']))).code).toBe(0);
    expect(manager.launch).toHaveBeenCalledWith(IPHONE.id, 'com.acme.notes');
  });

  describe('logs', () => {
    beforeEach(() => {
      ring.push({ ts: clock - 10 * 60_000, level: 'error', source: 'app-output', text: 'old' });
      ring.push({ ts: clock - 60_000, level: 'info', source: 'app-output', text: 'recent' });
      ring.push({ ts: clock - 30_000, level: 'fault', source: 'crash', text: 'crashed' });
    });

    it('refuses an unknown level', async () => {
      expect((await run(req('logs', [], { level: 'bogus' }))).err).toMatch(/--level is/);
    });

    it('reads only what came within --since', async () => {
      const r = await run(req('logs', [], { since: '5m' }));
      expect(r.out).toContain('recent');
      expect(r.out).toContain('crashed');
      expect(r.out).not.toContain('old');
      expect((await run(req('logs', [], { since: 'yesterday' }))).err).toMatch(/--since takes/);
    });

    it('reads crashes alone with --crashes', async () => {
      const r = await run(req('logs', [], { crashes: true }));
      expect(r.out?.split('\n')[0]).toBe('logs of com.acme.notes on iPhone 17:');
      expect(r.out).toContain('crashed');
      expect(r.out).not.toContain('recent');
    });

    it('never asks the user: reading is allowed once a device is attached', async () => {
      await run(req('logs'));
      expect(tools.confirm).not.toHaveBeenCalled();
    });
  });

  it('refuses --device for a device not attached to the session', async () => {
    const r = await run(req('snapshot', [], { device: 'android' }));
    expect(r.err).toBe(
      '"android" is not attached to this session - `d0 device attach android` first',
    );
  });
});

describe('matchDevice', () => {
  const list = [IPHONE, IPAD, PIXEL];
  it('matches a platform, an id, a bare native id or a name', () => {
    expect(matchDevice(list, 'android')).toEqual([PIXEL]);
    expect(matchDevice(list, IPAD.id)).toEqual([IPAD]);
    expect(matchDevice(list, 'emulator-5554')).toEqual([PIXEL]);
    expect(matchDevice(list, 'ipad air')).toEqual([IPAD]);
    expect(matchDevice(list, 'Galaxy')).toEqual([]);
  });
});
