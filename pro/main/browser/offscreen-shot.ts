/**
 * `d0 browser screenshot --full / --width / --height / --scale`: the tab's
 * page rendered off screen at the size the agent asked for.
 *
 * A browser tab is a `<webview>` in a pane, and a webview's capture is never
 * larger than its box on screen: device emulation hands back the pane's
 * pixels, a debugger metrics override hands back the pane's pixels tiled
 * (probed on Electron 45, 2026-11-24). So a large or whole-page shot loads
 * the tab's URL again in a hidden offscreen window on the same partition -
 * the user's sign-ins, the `d0-preview:` files - and captures that. It is a
 * fresh load: what the tab shows that its URL does not say (a menu left
 * open, a field typed into, a scroll) is not in it.
 *
 * The window is sandboxed with no preload, never shown, opens no popups and
 * leaves no browsable scheme; the app's broadcasts to every window reach it
 * but nothing in the page can read them.
 */
import { BrowserWindow } from 'electron';
import { BROWSER_PARTITION, isBrowsableUrl } from '../../../src/main/browser/guard';
import { AgentError, pngSize, SHOT_MAX_PIXELS } from './agent-driver';

export type OffscreenShotRequest = {
  url: string;
  /** CSS px. */
  width: number;
  height: number;
  /** Device pixels per CSS px. */
  scale: number;
  /** The whole page, not only the first `height` px. */
  full: boolean;
};

export type OffscreenShot = { png: Buffer; width: number; height: number; cut: boolean };

/** What the shot needs of a window (a fake in the test). */
export type ShotWindow = {
  webContents: {
    loadURL(url: string): Promise<void>;
    executeJavaScript(code: string): Promise<unknown>;
    capturePage(): Promise<{ toPNG(): Buffer }>;
  };
  setContentSize(width: number, height: number): void;
  /** Close it and wait until it is gone. */
  dispose(): Promise<void>;
};

/** How long the page gets to load before the shot gives up. */
export const SHOT_LOAD_TIMEOUT_MS = 20_000;
/** After the load: web fonts, then this long for what the page draws next. */
export const SHOT_SETTLE_MS = 400;

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p.catch(() => fallback), delay(ms).then(() => fallback)]);
}

const NEXT_FRAMES =
  'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(0))))';
const PAGE_HEIGHT =
  'Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)';

export function makeShotWindow(width: number, height: number, scale: number): ShotWindow {
  const win = new BrowserWindow({
    show: false,
    width,
    height,
    useContentSize: true,
    webPreferences: {
      partition: BROWSER_PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false,
      offscreen: { deviceScaleFactor: scale },
    },
  });
  const wc = win.webContents;
  wc.setAudioMuted(true);
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  const block = (event: { preventDefault: () => void }, url: string): void => {
    if (!isBrowsableUrl(url)) event.preventDefault();
  };
  wc.on('will-navigate', block);
  wc.on('will-redirect', block);
  // A page's beforeunload never keeps the window: no one would see the ask.
  wc.on('will-prevent-unload', (event) => event.preventDefault());
  return {
    webContents: wc,
    setContentSize: (w, h) => win.setContentSize(w, h),
    // close(), never destroy(): destroying an offscreen window failed the
    // next one's load on the partition (ERR_FAILED) and then crashed the
    // process with SIGTRAP (Electron 45.3.1, probed 2026-11-24).
    dispose: () =>
      new Promise<void>((resolve) => {
        if (win.isDestroyed()) return resolve();
        const t = setTimeout(resolve, 5000);
        win.once('closed', () => {
          clearTimeout(t);
          resolve();
        });
        win.close();
      }),
  };
}

/** Render `req.url` off screen and capture it. */
export async function takeOffscreenShot(
  req: OffscreenShotRequest,
  make: (width: number, height: number, scale: number) => ShotWindow = makeShotWindow,
): Promise<OffscreenShot> {
  if (!isBrowsableUrl(req.url) || req.url === 'about:blank')
    throw new AgentError('the tab shows no page to take a screenshot of');
  const win = make(req.width, req.height, req.scale);
  try {
    const wc = win.webContents;
    let loadError: unknown = null;
    const loaded = await within(
      wc.loadURL(req.url).then(
        () => true,
        (err: unknown) => {
          // A redirect or a page that replaces itself aborts the first load
          // and still ends on a page.
          if (String((err as { code?: unknown })?.code) === 'ERR_ABORTED') return true;
          loadError = err;
          return false;
        },
      ),
      SHOT_LOAD_TIMEOUT_MS,
      false,
    );
    if (!loaded)
      throw new AgentError(
        loadError
          ? `the page did not load for the screenshot: ${(loadError as Error).message ?? loadError}`
          : `the page did not load for the screenshot within ${SHOT_LOAD_TIMEOUT_MS / 1000} s`,
      );
    await within(
      wc.executeJavaScript('document.fonts ? document.fonts.ready.then(() => 0) : 0'),
      3000,
      0,
    );
    await within(wc.executeJavaScript(NEXT_FRAMES), 1000, 0);
    await delay(SHOT_SETTLE_MS);

    let cut = false;
    if (req.full) {
      const raw = await within(wc.executeJavaScript(PAGE_HEIGHT), 2000, req.height);
      // The page answers this; it only ever sizes the window, within bounds.
      const tall = typeof raw === 'number' && Number.isFinite(raw) ? Math.ceil(raw) : req.height;
      const max = Math.floor(SHOT_MAX_PIXELS / req.scale);
      cut = tall > max;
      const height = Math.max(req.height, Math.min(tall, max));
      if (height !== req.height) {
        win.setContentSize(req.width, height);
        await within(wc.executeJavaScript(NEXT_FRAMES), 1000, 0);
        await delay(100);
      }
    }
    const png = (await wc.capturePage()).toPNG();
    const size = pngSize(png);
    if (!size) throw new AgentError('the page drew nothing to capture');
    return { png, ...size, cut };
  } finally {
    await win.dispose();
  }
}
