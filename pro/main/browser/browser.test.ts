import { beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from '../../../src/main/ipc-util';
import { ipcMain as electronIpcMain } from 'electron';
import {
  CANCEL_PICK_SCRIPT,
  UNOPENED_HOSTS_SCRIPT,
  VIEWPORT_SCRIPT,
  pickerScript,
} from './picker-script';

/** The mocked `ipcMain`: a registrar's shape (pro-ipc.ts), ungated here. */
const testIpc = electronIpcMain;

/**
 * The browser tab's IPC, through its real handlers with Electron stubbed:
 * every call names a guest, and a window may only drive the pages of its own
 * tabs - the ownership check is what keeps one window (or a compromised
 * frame) away from another's pages.
 */

const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();

type FakeFrame = {
  url: string;
  parent: FakeFrame | null;
  framesInSubtree: FakeFrame[];
  executeJavaScript: (code: string, gesture?: boolean) => Promise<unknown>;
};
type FakeGuest = {
  id: number;
  /** The page's frame; its picker runs answer from `executeJavaScript`. */
  mainFrame: FakeFrame;
  /** Every other script a frame of this guest is asked to run. */
  frameScript: ReturnType<typeof vi.fn<(code: string, frame: FakeFrame) => Promise<unknown>>>;
  /** Listeners the handlers put on the guest, by event. */
  listeners: Map<string, Set<(...args: unknown[]) => void>>;
  on: (event: string, fn: (...args: unknown[]) => void) => void;
  removeListener: (event: string, fn: (...args: unknown[]) => void) => void;
  debugger: {
    on: () => void;
    removeListener: () => void;
    isAttached: () => boolean;
    attach: ReturnType<typeof vi.fn<() => void>>;
    detach: ReturnType<typeof vi.fn>;
    sendCommand: ReturnType<typeof vi.fn>;
  };
  type: string;
  hostWebContents: { id: number } | null;
  isDestroyed: () => boolean;
  getType: () => string;
  getURL: () => string;
  executeJavaScript: ReturnType<typeof vi.fn>;
  capturePage: ReturnType<typeof vi.fn>;
  enableDeviceEmulation: ReturnType<typeof vi.fn>;
  disableDeviceEmulation: ReturnType<typeof vi.fn>;
  setZoomFactor: ReturnType<typeof vi.fn>;
  isDevToolsOpened: () => boolean;
  openDevTools: ReturnType<typeof vi.fn>;
  closeDevTools: ReturnType<typeof vi.fn>;
  session: { fetch: ReturnType<typeof vi.fn> };
};
const guests = new Map<number, FakeGuest>();

const image = (empty = false) => ({
  isEmpty: () => empty,
  getSize: () => ({ width: 400, height: 80 }),
  resize: () => image(empty),
  toPNG: () => Buffer.from('png'),
});

const makeGuest = (id: number, hostId: number, type = 'webview'): FakeGuest => {
  let attached = false;
  const top: FakeFrame = {
    url: 'http://localhost:5173/checkout',
    parent: null,
    framesInSubtree: [],
    executeJavaScript: (code, gesture) =>
      code === pickerScript()
        ? (g.executeJavaScript as (c: string, u?: boolean) => Promise<unknown>)(code, gesture)
        : g.frameScript(code, top),
  };
  top.framesInSubtree = [top];
  const g: FakeGuest = {
    id,
    mainFrame: top,
    frameScript: vi.fn(async () => undefined),
    listeners: new Map(),
    on: (event, fn) => {
      if (!g.listeners.has(event)) g.listeners.set(event, new Set());
      g.listeners.get(event)!.add(fn);
    },
    removeListener: (event, fn) => g.listeners.get(event)?.delete(fn),
    debugger: {
      on: () => {},
      removeListener: () => {},
      isAttached: () => attached,
      attach: vi.fn(() => {
        attached = true;
      }),
      detach: vi.fn(() => {
        attached = false;
      }),
      sendCommand: vi.fn(async () => ({})),
    },
    type,
    hostWebContents: { id: hostId },
    isDestroyed: () => false,
    getType: () => type,
    getURL: () => 'http://localhost:5173/checkout',
    executeJavaScript: vi.fn(),
    capturePage: vi.fn(async () => image()),
    enableDeviceEmulation: vi.fn(),
    disableDeviceEmulation: vi.fn(),
    setZoomFactor: vi.fn(),
    isDevToolsOpened: () => false,
    openDevTools: vi.fn(),
    closeDevTools: vi.fn(),
    session: { fetch: vi.fn() },
  };
  guests.set(id, g);
  return g;
};

vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }));
vi.mock('electron', () => ({
  app: { on: vi.fn() },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, payload: unknown) => unknown) => {
      handlers.set(channel, fn);
    },
    removeHandler: (channel: string) => handlers.delete(channel),
  },
  net: { fetch: vi.fn() },
  session: {
    fromPartition: () => ({ clearStorageData: vi.fn(), clearCache: vi.fn() }),
  },
  webContents: { fromId: (id: number) => guests.get(id) ?? null },
  webFrameMain: { fromId: (pid: number, rid: number) => loadedFrames.get(`${pid}:${rid}`) ?? null },
}));

/** Frames `webFrameMain.fromId` finds, by `processId:routingId`. */
const loadedFrames = new Map<string, unknown>();

const { registerBrowserIpc } = await import('./browser');
registerBrowserIpc(testIpc);

const event = (id: number) => {
  const mainFrame = { url: `${APP_ORIGIN}/index.html` };
  return { senderFrame: mainFrame, sender: { mainFrame, id } };
};
const invoke = async <T = unknown>(channel: string, payload: unknown, from = 1): Promise<T> =>
  (await handlers.get(channel)!(event(from), payload)) as T;

const pick = {
  url: 'http://localhost:5173/checkout?x=1',
  title: 'Checkout',
  viewport: { width: 800, height: 600, dpr: 2, scale: 1, offsetX: 0, offsetY: 0 },
  selector: 'button.pay',
  path: [],
  tag: 'BUTTON',
  attributes: {},
  rect: { x: 100, y: 200, width: 120, height: 40 },
  styles: {},
  components: ['Pay'],
};

beforeEach(() => guests.clear());

/** An iframe of `g`'s page; its picker answers `answer` (never, by default). */
const addFrame = (
  g: FakeGuest,
  url: string,
  answer: Promise<unknown> = new Promise(() => {}),
  parent: FakeFrame = g.mainFrame,
): FakeFrame => {
  const f: FakeFrame = {
    url,
    parent,
    framesInSubtree: [],
    executeJavaScript: (code) => (code === pickerScript() ? answer : g.frameScript(code, f)),
  };
  g.mainFrame.framesInSubtree.push(f);
  return f;
};
const STORY = 'http://localhost:6006/iframe.html?id=button--primary';

describe('ownership', () => {
  it("refuses another window's page, a non-webview and an untrusted frame", async () => {
    makeGuest(10, 2);
    makeGuest(11, 1, 'window');
    expect(await invoke('browser:devtools', { guestId: 10 })).toBe(false);
    expect(await invoke('browser:devtools', { guestId: 11 })).toBe(false);
    expect(await invoke('browser:devtools', { guestId: '10' })).toBe(false);
    const g = makeGuest(12, 1);
    const frame = { url: 'http://evil.test/' };
    const untrusted = { senderFrame: frame, sender: { mainFrame: frame, id: 1 } };
    expect(await handlers.get('browser:devtools')!(untrusted, { guestId: 12 })).toBe(false);
    expect(g.openDevTools).not.toHaveBeenCalled();
  });

  it("opens DevTools for the window's own page", async () => {
    const g = makeGuest(10, 1);
    expect(await invoke('browser:devtools', { guestId: 10 })).toBe(true);
    expect(g.openDevTools).toHaveBeenCalledWith({ mode: 'detach' });
  });
});

describe('browser:device', () => {
  it('emulates a valid device and turns it off with null', async () => {
    const g = makeGuest(10, 1);
    const device = { width: 393, height: 852, scale: 3, mobile: true, zoom: 0.72 };
    expect(await invoke('browser:device', { guestId: 10, device })).toBe(true);
    expect(g.enableDeviceEmulation).toHaveBeenCalledWith(
      expect.objectContaining({
        screenPosition: 'mobile',
        viewSize: { width: 393, height: 852 },
        scale: 0.72,
      }),
    );
    expect(await invoke('browser:device', { guestId: 10, device: null })).toBe(true);
    expect(g.disableDeviceEmulation).toHaveBeenCalled();
  });

  it('refuses nonsense sizes', async () => {
    const g = makeGuest(10, 1);
    for (const device of [{ width: 1e9, height: 1, scale: 1, mobile: false, zoom: 1 }, {}, 'x']) {
      expect(await invoke('browser:device', { guestId: 10, device })).toBe(false);
    }
    expect(g.enableDeviceEmulation).not.toHaveBeenCalled();
  });
});

describe('browser:zoom', () => {
  it('zooms the page of its own guest', async () => {
    const g = makeGuest(10, 1);
    expect(await invoke('browser:zoom', { guestId: 10, factor: 1.25 })).toBe(true);
    expect(g.setZoomFactor).toHaveBeenCalledWith(1.25);
    // Back to 100% forgets it (the guest's later crops are at 1x again).
    expect(await invoke('browser:zoom', { guestId: 10, factor: 1 })).toBe(true);
    expect(g.setZoomFactor).toHaveBeenLastCalledWith(1);
  });

  it("refuses another window's guest and factors off the ladder's bounds", async () => {
    const g = makeGuest(10, 1);
    const other = makeGuest(11, 2);
    expect(await invoke('browser:zoom', { guestId: 11, factor: 1.5 })).toBe(false);
    for (const factor of [0, 0.1, 10, Number.NaN, '2', null]) {
      expect(await invoke('browser:zoom', { guestId: 10, factor })).toBe(false);
    }
    expect(g.setZoomFactor).not.toHaveBeenCalled();
    expect(other.setZoomFactor).not.toHaveBeenCalled();
  });

  it("crops a pick's screenshot at the zoomed size", async () => {
    // The rect is page CSS px; at 200% the element covers twice the pixels,
    // and a crop at 1x showed only its top-left quarter. (A guest of its
    // own: guest 10 keeps the device emulation a later test records.)
    const g = makeGuest(13, 1);
    await invoke('browser:zoom', { guestId: 13, factor: 2 });
    g.executeJavaScript.mockResolvedValue(pick);
    await invoke('browser:pick', { guestId: 13 });
    expect(g.capturePage).toHaveBeenCalledWith({ x: 168, y: 368, width: 304, height: 144 });
  });
});

describe('browser:pick', () => {
  it('sanitises the pick and crops a screenshot around it', async () => {
    const g = makeGuest(10, 1);
    g.executeJavaScript.mockResolvedValue({
      ...pick,
      attributes: { value: 'secret', class: 'pay' },
    });
    const res = await invoke<{ element: Record<string, unknown>; image: string }>('browser:pick', {
      guestId: 10,
    });
    expect(res.element.url).toBe('http://localhost:5173/checkout');
    expect(res.element.attributes).toEqual({ class: 'pay' });
    expect(res.image).toBe(Buffer.from('png').toString('base64'));
    expect(g.capturePage).toHaveBeenCalledWith({ x: 84, y: 184, width: 152, height: 72 });
  });

  it('scales the crop to an emulated device', async () => {
    const g = makeGuest(10, 1);
    await invoke('browser:device', {
      guestId: 10,
      device: { width: 393, height: 852, scale: 3, mobile: true, zoom: 0.5 },
    });
    g.executeJavaScript.mockResolvedValue(pick);
    await invoke('browser:pick', { guestId: 10 });
    expect(g.capturePage).toHaveBeenCalledWith({ x: 42, y: 92, width: 76, height: 36 });
  });

  it('crops a zoomed-out mobile page where it shows, not where it lays out', async () => {
    // A page without a viewport tag lays out at 980px and shows at 0.4:
    // the element at page x 100 is at view x 40. (A guest of its own: the
    // emulation zoom of the test above is still recorded for guest 10.)
    const g = makeGuest(12, 1);
    g.executeJavaScript.mockResolvedValue({
      ...pick,
      viewport: { width: 980, height: 2130, dpr: 3, scale: 0.4, offsetX: 0, offsetY: 50 },
    });
    await invoke('browser:pick', { guestId: 12 });
    expect(g.capturePage).toHaveBeenCalledWith({ x: 24, y: 44, width: 80, height: 48 });
  });

  it('returns null when the user pressed Esc', async () => {
    const g = makeGuest(10, 1);
    g.executeJavaScript.mockResolvedValue(null);
    expect(await invoke('browser:pick', { guestId: 10 })).toBeNull();
  });

  it('maps a React 19 stack frame through an inline source map', async () => {
    const g = makeGuest(10, 1);
    const map = { version: 3, sources: ['checkout-button.tsx'], mappings: 'AAAA;AAEA,IAAI' };
    const code = `x\ny\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`;
    g.session.fetch.mockResolvedValue({ ok: true, headers: new Headers(), text: async () => code });
    g.executeJavaScript.mockResolvedValue({
      ...pick,
      stack: 'Error\n    at Pay (http://localhost:5173/src/checkout-button.tsx?t=1:2:9)',
    });
    const res = await invoke<{ element: Record<string, unknown> }>('browser:pick', { guestId: 10 });
    expect(res.element.source).toEqual({ file: 'src/checkout-button.tsx', line: 3, column: 5 });
    expect(res.element.frame).toBeUndefined();
  });

  it('never fetches a frame from another origin', async () => {
    const g = makeGuest(10, 1);
    g.executeJavaScript.mockResolvedValue({
      ...pick,
      stack: 'Error\n    at A (http://evil.test/a.js:1:1)',
    });
    const res = await invoke<{ element: Record<string, unknown> }>('browser:pick', { guestId: 10 });
    expect(g.session.fetch).not.toHaveBeenCalled();
    expect(res.element.source).toBeUndefined();
  });

  it("takes the page's origin from the guest, not from what the page returns", async () => {
    // A page claiming to be file:/// must not get main to read local files.
    const g = makeGuest(10, 1);
    g.executeJavaScript.mockResolvedValue({
      ...pick,
      url: 'file:///etc/',
      stack: 'Error\n    at A (file:///etc/passwd:1:1)',
    });
    await invoke('browser:pick', { guestId: 10 });
    expect(g.session.fetch).not.toHaveBeenCalled();
  });

  it('picks inside an iframe and places the element on the page', async () => {
    const g = makeGuest(20, 1);
    g.executeJavaScript.mockReturnValue(new Promise(() => {}));
    addFrame(
      g,
      STORY,
      Promise.resolve({
        ...pick,
        url: STORY,
        viewport: { width: 300, height: 200, dpr: 2, scale: 1, offsetX: 0, offsetY: 0 },
        stack: 'Error\n    at Button (http://localhost:6006/src/button.jsx:4:2)',
      }),
    );
    g.frameScript.mockImplementation(async (code: string) => {
      // The page's answer to "where is the frame that posted this?"
      if (code.includes('__d0FrameProbes || {}')) return { x: 30, y: 50 };
      if (code === VIEWPORT_SCRIPT)
        return { width: 1200, height: 800, dpr: 2, scale: 1, offsetX: 0, offsetY: 0 };
      return undefined;
    });
    g.session.fetch.mockResolvedValue({
      ok: true,
      headers: new Headers(),
      text: async () => 'plain',
    });
    const res = await invoke<{ element: Record<string, unknown>; image: string | null }>(
      'browser:pick',
      { guestId: 20 },
    );
    expect(res.element.url).toBe('http://localhost:5173/checkout');
    expect(res.element.frameUrl).toBe('http://localhost:6006/iframe.html');
    expect(res.element.rect).toEqual({ x: 130, y: 250, width: 120, height: 40 });
    expect(res.element.viewport).toMatchObject({ width: 1200, height: 800 });
    expect(g.capturePage).toHaveBeenCalledWith({ x: 114, y: 234, width: 152, height: 72 });
    // The page's own picker is called off.
    expect(g.frameScript).toHaveBeenCalledWith(CANCEL_PICK_SCRIPT, g.mainFrame);
    // Source files come from the frame's origin, not the page's.
    expect(g.session.fetch).toHaveBeenCalledWith(
      'http://localhost:6006/src/button.jsx',
      expect.anything(),
    );
    expect(res.element.source).toMatchObject({ line: 4 });
  });

  it('sends no screenshot for an iframe pick it cannot place', async () => {
    const g = makeGuest(21, 1);
    g.executeJavaScript.mockReturnValue(new Promise(() => {}));
    addFrame(g, STORY, Promise.resolve({ ...pick, url: STORY }));
    g.frameScript.mockResolvedValue(null);
    const res = await invoke<{ image: string | null }>('browser:pick', { guestId: 21 });
    expect(res.image).toBeNull();
    expect(g.capturePage).not.toHaveBeenCalled();
  });

  it('runs the picker in a frame that loads during the pick, and takes its answer', async () => {
    const g = makeGuest(26, 1);
    g.executeJavaScript.mockReturnValue(new Promise(() => {}));
    g.frameScript.mockImplementation(async (code: string) =>
      code.includes('__d0FrameProbes || {}') ? { x: 0, y: 0 } : undefined,
    );
    const pending = invoke<{ element: Record<string, unknown> }>('browser:pick', { guestId: 26 });
    await Promise.resolve();
    const late: FakeFrame = {
      url: STORY,
      parent: g.mainFrame,
      framesInSubtree: [],
      executeJavaScript: (code) =>
        code === pickerScript()
          ? Promise.resolve({ ...pick, url: STORY })
          : g.frameScript(code, late),
    };
    loadedFrames.set('7:3', late);
    // The page's own reload is not a frame joining (its picker would answer first).
    const reloaded: FakeFrame = {
      url: 'http://localhost:5173/checkout',
      parent: null,
      framesInSubtree: [],
      executeJavaScript: () => Promise.resolve(pick),
    };
    loadedFrames.set('7:1', reloaded);
    for (const fn of g.listeners.get('did-frame-finish-load') ?? []) fn({}, true, 7, 1);
    expect(g.listeners.get('did-frame-finish-load')?.size).toBe(1);
    for (const fn of g.listeners.get('did-frame-finish-load') ?? []) fn({}, false, 7, 3);
    const res = await pending;
    expect(res.element.frameUrl).toBe('http://localhost:6006/iframe.html');
    // The listener goes with the pick.
    expect(g.listeners.get('did-frame-finish-load')?.size).toBe(0);
  });

  it('returns null for an Esc in any frame and calls the others off', async () => {
    const g = makeGuest(22, 1);
    g.executeJavaScript.mockReturnValue(new Promise(() => {}));
    addFrame(g, STORY, Promise.resolve(null));
    expect(await invoke('browser:pick', { guestId: 22 })).toBeNull();
    expect(g.frameScript).toHaveBeenCalledWith(CANCEL_PICK_SCRIPT, g.mainFrame);
  });

  it('hands closed shadow roots to the picker through its own debugger session', async () => {
    const g = makeGuest(23, 1);
    g.executeJavaScript.mockResolvedValue(pick);
    g.frameScript.mockImplementation(async (code: string) => code === UNOPENED_HOSTS_SCRIPT);
    g.debugger.sendCommand.mockImplementation(async (method: string) => {
      if (method === 'DOM.getDocument')
        return {
          root: { children: [{ shadowRoots: [{ shadowRootType: 'closed', backendNodeId: 7 }] }] },
        };
      if (method === 'DOM.resolveNode') return { object: { objectId: 'root-7' } };
      return {};
    });
    await invoke('browser:pick', { guestId: 23 });
    await vi.waitFor(() => expect(g.debugger.detach).toHaveBeenCalled());
    expect(g.debugger.sendCommand).toHaveBeenCalledWith(
      'Runtime.callFunctionOn',
      expect.objectContaining({ objectId: 'root-7' }),
    );
  });

  it('never attaches the debugger to a page without hidden roots, nor detaches one it found', async () => {
    const plain = makeGuest(24, 1);
    plain.executeJavaScript.mockResolvedValue(pick);
    await invoke('browser:pick', { guestId: 24 });
    await new Promise((r) => setTimeout(r, 10));
    expect(plain.debugger.attach).not.toHaveBeenCalled();

    // `d0 browser`'s driver holds the session: it stays attached.
    const driven = makeGuest(25, 1);
    driven.debugger.attach();
    driven.debugger.attach.mockClear();
    driven.executeJavaScript.mockResolvedValue(pick);
    driven.frameScript.mockImplementation(async (code: string) => code === UNOPENED_HOSTS_SCRIPT);
    await invoke('browser:pick', { guestId: 25 });
    await vi.waitFor(() =>
      expect(driven.debugger.sendCommand).toHaveBeenCalledWith(
        'DOM.getDocument',
        expect.anything(),
      ),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(driven.debugger.attach).not.toHaveBeenCalled();
    expect(driven.debugger.detach).not.toHaveBeenCalled();
  });

  it('reports a page that refuses scripts', async () => {
    const g = makeGuest(10, 1);
    g.executeJavaScript.mockRejectedValue(new Error('blocked'));
    expect(await invoke('browser:pick', { guestId: 10 })).toEqual({
      error: 'This page does not allow selecting elements.',
    });
  });
});

describe('browser:markers', () => {
  it("draws each element's marker in the frame it was picked in", async () => {
    const g = makeGuest(30, 1);
    const story = addFrame(g, STORY);
    await invoke('browser:markers', {
      guestId: 30,
      markers: [
        { n: 1, selector: 'button.pay' },
        { n: 2, selector: 'button.story', frame: 'http://localhost:6006/iframe.html' },
      ],
    });
    const drawn = (frame: FakeFrame): string =>
      g.frameScript.mock.calls.find(([, f]) => f === frame)?.[0] as string;
    expect(drawn(g.mainFrame)).toContain('button.pay');
    expect(drawn(g.mainFrame)).not.toContain('button.story');
    expect(drawn(story)).toContain('button.story');
    expect(drawn(story)).not.toContain('button.pay');
  });
});
