import {
  session,
  webContents,
  webFrameMain,
  type IpcMainInvokeEvent,
  type Session,
  type WebContents,
} from 'electron';
import { isTrustedSender } from '../../../src/main/ipc-util';
import {
  LIMITS,
  sanitizePick,
  sanitizeViewport,
  screenRect,
  stripUrl,
  type BrowserElement,
  type ElementRect,
  type GeneratedFrame,
} from './element';
import {
  BROWSER_PARTITION,
  POPUP_LIMIT,
  POPUP_WINDOW_MS,
  isAppShortcut,
  isBrowsableUrl,
  rateLimit,
} from '../../../src/main/browser/guard';
import {
  CANCEL_PICK_SCRIPT,
  UNOPENED_HOSTS_SCRIPT,
  VIEWPORT_SCRIPT,
  markersScript,
  pickerScript,
  type MarkerSpec,
} from './picker-script';
import {
  FramePick,
  adoptClosedRootsEverywhere,
  framePlacement,
  placeRect,
  type CdpConnection,
  type PickFrame,
} from './pick-frames';
import { onGuestAttached } from '../../../src/main/browser/webview-host';
import type { AgentConsoleLine } from './agent-server';
import {
  cleanSourcePath,
  decodeDataUrlMap,
  originalPosition,
  sourceMappingUrl,
} from './source-map';
import type { IpcRegistrar } from '../../../src/main/pro-ipc';

/**
 * Main's half of the browser tabs: the
 * IPC a browser tab uses for what only main can do - DevTools, device
 * emulation, page zoom, screenshots, the element picker - and each tab's page
 * state. The `<webview>` guards, the partition and the `d0-preview` file
 * protocol are core's (webview-host.ts: the editor's preview is a webview too).
 *
 * Every handler takes the guest's webContents id and checks that guest is a
 * webview attached to the CALLING window - a renderer can only drive its own
 * tabs' pages.
 */

/** Device emulation per guest: re-applied after navigations, and its scale
 * is what screenshots of a pick are taken at. */
const emulated = new Map<number, Parameters<WebContents['enableDeviceEmulation']>[0]>();

/** Console lines per guest (`d0 browser console`), newest last. */
const consoleLogs = new Map<number, AgentConsoleLine[]>();
let consoleSeq = 0;
const MAX_CONSOLE_LINES = 500;

export function guestConsole(guestId: number): AgentConsoleLine[] {
  return consoleLogs.get(guestId) ?? [];
}

/** The page zoom each guest's tab asked for (the toolbar's - / +), absent at 100%. */
const pageZooms = new Map<number, number>();

/** Page zoom the toolbar accepts - the same bounds as its ladder (lib/browser/zoom.ts). */
const MIN_PAGE_ZOOM = 0.25;
const MAX_PAGE_ZOOM = 3;

/**
 * How far a guest's page is scaled on screen: device emulation's scale times
 * the page zoom (1 when neither applies). Element rects are page CSS px;
 * times this they are the capture's pixels.
 */
export function guestZoom(guestId: number): number {
  return (emulated.get(guestId)?.scale ?? 1) * (pageZooms.get(guestId) ?? 1);
}

/** Guest `guestId` if it is a webview attached to `host`. */
export function guestOfHost(host: WebContents, guestId: number): WebContents | null {
  const guest = webContents.fromId(guestId);
  if (!guest || guest.isDestroyed() || guest.getType() !== 'webview') return null;
  return guest.hostWebContents?.id === host.id ? guest : null;
}

/** A guest the calling window owns, or null. */
function ownGuest(event: IpcMainInvokeEvent, guestId: unknown): WebContents | null {
  if (!isTrustedSender(event)) return null;
  if (typeof guestId !== 'number' || !Number.isInteger(guestId)) return null;
  const guest = webContents.fromId(guestId);
  if (!guest || guest.isDestroyed() || guest.getType() !== 'webview') return null;
  return guest.hostWebContents?.id === event.sender.id ? guest : null;
}

/**
 * A tab's page state, from the moment its guest attaches (webview-host.ts ›
 * onGuestAttached): a popup opens a new tab beside it, the app's shortcuts
 * are handed back to its window, emulation and zoom are re-applied after
 * navigations, and the console is kept for `d0 browser console`.
 */
function followGuest(guest: WebContents, host: WebContents): void {
  const popups = rateLimit(POPUP_LIMIT, POPUP_WINDOW_MS);
  guest.setWindowOpenHandler(({ url }) => {
    // A popup / target=_blank becomes a new browser tab next to this one.
    if (isBrowsableUrl(url) && !host.isDestroyed() && popups.allow()) {
      host.send('browser:openTab', { guestId: guest.id, url });
    }
    return { action: 'deny' };
  });
  // The app's shortcuts keep working while a page has focus (⌘W, ⌘T, ⌘⇧B,
  // ⌘⇧C ...); text editing keys stay with the page.
  guest.on('before-input-event', (event, input) => {
    const key = {
      type: input.type,
      code: input.code,
      key: input.key,
      meta: input.meta,
      control: input.control,
      shift: input.shift,
      alt: input.alt,
    };
    if (!isAppShortcut(key, process.platform === 'darwin')) return;
    event.preventDefault();
    if (!host.isDestroyed()) host.send('browser:key', { guestId: guest.id, ...key });
  });
  // A cross-site navigation can swap the page's renderer, which drops the
  // emulation the tab asked for (review, 2026-10-06).
  // Page zoom too: Chromium keeps zoom per origin, so a navigation to
  // another site would come back at that site's level, not the tab's.
  guest.on('did-navigate', () => {
    const params = emulated.get(guest.id);
    if (params) guest.enableDeviceEmulation(params);
    const zoom = pageZooms.get(guest.id);
    if (zoom !== undefined) guest.setZoomFactor(zoom);
  });
  // What the page printed, kept from the start for `d0 browser console`.
  const lines: AgentConsoleLine[] = [];
  consoleLogs.set(guest.id, lines);
  guest.on('console-message', (e) => {
    const { level, message, sourceId, lineNumber } = e;
    // Electron's own notices (its dev-mode security warning) are not the page's.
    if (sourceId.startsWith('node:electron')) return;
    lines.push({
      seq: ++consoleSeq,
      level,
      message: message.slice(0, 2000),
      source: sourceId ? `${stripUrl(sourceId) || sourceId}:${lineNumber}` : '',
    });
    if (lines.length > MAX_CONSOLE_LINES) lines.splice(0, lines.length - MAX_CONSOLE_LINES);
  });
  guest.on('destroyed', () => {
    emulated.delete(guest.id);
    pageZooms.delete(guest.id);
    consoleLogs.delete(guest.id);
  });
}

/** Device emulation a tab asks for; null turns it off. */
type DeviceRequest = {
  width: number;
  height: number;
  /** Device pixel ratio. */
  scale: number;
  mobile: boolean;
  /** How far the emulated screen is scaled down to fit the pane (0-1]. */
  zoom: number;
};

function isDeviceRequest(v: unknown): v is DeviceRequest {
  const d = v as Partial<DeviceRequest> | null;
  const n = (x: unknown, lo: number, hi: number): boolean =>
    typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi;
  return (
    !!d &&
    n(d.width, 100, 8000) &&
    n(d.height, 100, 8000) &&
    n(d.scale, 0.5, 5) &&
    n(d.zoom, 0.05, 1) &&
    typeof d.mobile === 'boolean'
  );
}

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;

/** Fetch a text file the page itself could load (same origin, through its session). */
async function fetchText(ses: Session, url: string): Promise<string | null> {
  try {
    const res = await ses.fetch(url, { bypassCustomProtocolHandlers: true });
    if (!res.ok) return null;
    const len = Number(res.headers.get('content-length') ?? '0');
    if (len > MAX_SOURCE_BYTES) return null;
    const text = await res.text();
    return text.length > MAX_SOURCE_BYTES ? null : text;
  } catch {
    return null;
  }
}

/**
 * Map React 19's generated frame back to the original file and line through
 * the dev server's source map. Only files on the page's own origin are
 * fetched. Best effort: null when no map leads anywhere.
 */
async function resolveFrame(
  ses: Session,
  frame: GeneratedFrame,
  pageUrl: string,
): Promise<BrowserElement['source'] | null> {
  let origin: string;
  let fileUrl: URL;
  try {
    origin = new URL(pageUrl).origin;
    fileUrl = new URL(frame.url);
  } catch {
    return null;
  }
  // http(s) only, and never an opaque origin ("null" === "null").
  if (!/^https?:$/.test(fileUrl.protocol) || origin === 'null' || fileUrl.origin !== origin)
    return null;
  const code = await fetchText(ses, fileUrl.toString());
  if (code === null) return null;
  const mapRef = sourceMappingUrl(code.slice(-200_000));
  let map: unknown = null;
  if (mapRef?.startsWith('data:')) map = decodeDataUrlMap(mapRef);
  else if (mapRef) {
    const mapUrl = new URL(mapRef, fileUrl);
    if (mapUrl.origin === origin) {
      const text = await fetchText(ses, mapUrl.toString());
      try {
        map = text ? JSON.parse(text) : null;
      } catch {
        map = null;
      }
    }
  }
  if (!map) {
    // No map: the served file is the source (a plain .js module).
    return { file: cleanSourcePath(fileUrl.toString()), line: frame.line, column: frame.column };
  }
  const pos = originalPosition(map, frame.line, frame.column);
  if (!pos) return null;
  // A relative `sources` entry is relative to the generated file's URL.
  const source =
    /^[a-z]+:/i.test(pos.source) || pos.source.startsWith('/')
      ? pos.source
      : new URL(pos.source, fileUrl).toString();
  return { file: cleanSourcePath(source), line: pos.line, column: pos.column };
}

/** Every frame of the guest's page, the page itself first. */
function guestFrames(guest: WebContents): PickFrame[] {
  const top = guest.mainFrame;
  try {
    const all = top.framesInSubtree;
    return all.length ? all : [top];
  } catch {
    return [top];
  }
}

/**
 * Run `fn` over the guest's debugger: an attach of this call's own is
 * dropped after, one already there (`d0 browser`'s driver) is left alone.
 * Null when the debugger cannot attach.
 */
async function withDebugger<T>(
  guest: WebContents,
  fn: (cdp: CdpConnection) => Promise<T>,
): Promise<T | null> {
  const d = guest.debugger;
  let own = false;
  try {
    if (!d.isAttached()) {
      d.attach('1.3');
      own = true;
    }
  } catch {
    return null;
  }
  const cdp: CdpConnection = {
    command: (method, params, sessionId) =>
      sessionId === undefined
        ? d.sendCommand(method, params)
        : d.sendCommand(method, params, sessionId),
    onEvent: (fn) => {
      const on = (_e: Electron.Event, method: string, params: unknown, sessionId: string) =>
        fn(method, params, sessionId || undefined);
      d.on('message', on);
      return () => d.removeListener('message', on);
    },
  };
  try {
    return await fn(cdp);
  } catch {
    return null;
  } finally {
    if (own && d.isAttached()) d.detach();
  }
}

/**
 * Hand the page's closed shadow roots to the picker / markers running in it -
 * only when a frame holds a custom element whose root the page cannot see.
 */
async function adoptClosedRootsOf(guest: WebContents, frames: PickFrame[]): Promise<void> {
  const may = await Promise.all(
    frames.map((f) => f.executeJavaScript(UNOPENED_HOSTS_SCRIPT).catch(() => false)),
  );
  if (!may.some((v) => v === true)) return;
  await withDebugger(guest, adoptClosedRootsEverywhere);
}

/** Viewport rect (CSS px) → capture rect (DIP), with breathing room, clamped. */
function cropRect(rect: ElementRect, zoom: number, pad = 16): Electron.Rectangle {
  const x = Math.max(0, Math.floor((rect.x - pad) * zoom));
  const y = Math.max(0, Math.floor((rect.y - pad) * zoom));
  return {
    x,
    y,
    width: Math.max(1, Math.ceil((rect.width + pad * 2) * zoom)),
    height: Math.max(1, Math.ceil((rect.height + pad * 2) * zoom)),
  };
}

const MAX_IMAGE_WIDTH = 1600;

/** PNG base64 of a capture, downscaled past MAX_IMAGE_WIDTH. */
function toPngBase64(image: Electron.NativeImage): string | null {
  if (image.isEmpty()) return null;
  const { width } = image.getSize();
  const scaled =
    width > MAX_IMAGE_WIDTH ? image.resize({ width: MAX_IMAGE_WIDTH, quality: 'good' }) : image;
  return scaled.toPNG().toString('base64');
}

const CHANNELS = [
  'browser:devtools',
  'browser:device',
  'browser:zoom',
  'browser:capture',
  'browser:clearData',
  'browser:pick',
  'browser:cancelPick',
  'browser:markers',
] as const;

export function registerBrowserIpc(ipc: IpcRegistrar): () => void {
  const offAttached = onGuestAttached((guest, host) => followGuest(guest, host));
  // DevTools for the page, in their own window (toggle).
  ipc.handle('browser:devtools', (event, p: { guestId?: unknown }) => {
    const guest = ownGuest(event, p?.guestId);
    if (!guest) return false;
    if (guest.isDevToolsOpened()) guest.closeDevTools();
    else guest.openDevTools({ mode: 'detach' });
    return true;
  });

  // Emulate a device's screen, or go back to filling the pane.
  ipc.handle('browser:device', (event, p: { guestId?: unknown; device?: unknown }) => {
    const guest = ownGuest(event, p?.guestId);
    if (!guest) return false;
    if (p.device === null) {
      guest.disableDeviceEmulation();
      emulated.delete(guest.id);
      return true;
    }
    if (!isDeviceRequest(p.device)) return false;
    const d = p.device;
    const params = {
      screenPosition: d.mobile ? ('mobile' as const) : ('desktop' as const),
      screenSize: { width: d.width, height: d.height },
      viewPosition: { x: 0, y: 0 },
      deviceScaleFactor: d.scale,
      viewSize: { width: d.width, height: d.height },
      scale: d.zoom,
    };
    guest.enableDeviceEmulation(params);
    emulated.set(guest.id, params);
    return true;
  });

  // Page zoom of the tab (the toolbar's - / % / +).
  ipc.handle('browser:zoom', (event, p: { guestId?: unknown; factor?: unknown }) => {
    const guest = ownGuest(event, p?.guestId);
    if (!guest) return false;
    const f = p.factor;
    if (typeof f !== 'number' || !Number.isFinite(f) || f < MIN_PAGE_ZOOM || f > MAX_PAGE_ZOOM)
      return false;
    guest.setZoomFactor(f);
    if (f === 1) pageZooms.delete(guest.id);
    else pageZooms.set(guest.id, f);
    return true;
  });

  // Screenshot of what the tab shows now (PNG, base64).
  ipc.handle('browser:capture', async (event, p: { guestId?: unknown }) => {
    const guest = ownGuest(event, p?.guestId);
    if (!guest) return null;
    try {
      return toPngBase64(await guest.capturePage());
    } catch {
      return null;
    }
  });

  // Clear Site Data: cookies, storage and cache of every browser tab.
  ipc.handle('browser:clearData', async (event) => {
    if (!isTrustedSender(event)) return false;
    const ses = session.fromPartition(BROWSER_PARTITION);
    await ses.clearStorageData();
    await ses.clearCache();
    return true;
  });

  // Run the picker in the page; resolves when the user clicks (or Esc).
  ipc.handle('browser:pick', async (event, p: { guestId?: unknown }) => {
    const guest = ownGuest(event, p?.guestId);
    if (!guest) return { error: 'This tab is gone.' };
    // Every frame picks; the one clicked in answers (pick-frames.ts). A
    // frame that loads meanwhile (a new iframe, one that navigated) joins;
    // the page's own reload ends the pick as before.
    const frames = guestFrames(guest);
    const picking = new FramePick(pickerScript());
    picking.start(frames);
    void adoptClosedRootsOf(guest, frames).catch(() => {});
    const onFrameLoad = (
      _e: Electron.Event,
      isMainFrame: boolean,
      processId: number,
      routingId: number,
    ): void => {
      if (isMainFrame) return;
      const frame = webFrameMain.fromId(processId, routingId);
      if (frame && picking.add(frame)) void adoptClosedRootsOf(guest, [frame]).catch(() => {});
    };
    guest.on('did-frame-finish-load', onFrameLoad);
    let answer: Awaited<typeof picking.answer>;
    try {
      answer = await picking.answer;
    } finally {
      guest.removeListener('did-frame-finish-load', onFrameLoad);
    }
    for (const f of picking.frames) {
      if (answer !== 'refused' && f === answer.frame) continue;
      void f.executeJavaScript(CANCEL_PICK_SCRIPT, true).catch(() => {});
    }
    if (answer === 'refused') return { error: 'This page does not allow selecting elements.' };
    const { frame, raw } = answer;
    if (raw === null || raw === undefined) return null;
    const element = sanitizePick(raw);
    if (!element) return { error: 'Could not read that element.' };
    // Placed on the page: an iframe's pick is in that frame's viewport.
    let placed = true;
    if (frame.parent) {
      element.frameUrl = element.url;
      element.url = stripUrl(guest.getURL()).slice(0, LIMITS.url);
      const at = await framePlacement(frame);
      const top = await guest.mainFrame.executeJavaScript(VIEWPORT_SCRIPT).catch(() => null);
      if (at) element.rect = placeRect(element.rect, at);
      else placed = false;
      if (top) element.viewport = sanitizeViewport(top);
    }
    if (element.frame) {
      // The frame's URL from main, never from the payload: a page claiming
      // `file:///` must not get main to fetch local files.
      const source = await resolveFrame(guest.session, element.frame, frame.url).catch(() => null);
      if (source) element.source = source;
      delete element.frame;
    }
    let image: string | null = null;
    try {
      if (placed)
        image = toPngBase64(
          await guest.capturePage(cropRect(screenRect(element), guestZoom(guest.id))),
        );
    } catch {
      image = null;
    }
    return { element, image };
  });

  ipc.handle('browser:cancelPick', async (event, p: { guestId?: unknown }) => {
    const guest = ownGuest(event, p?.guestId);
    if (!guest) return false;
    await Promise.all(
      guestFrames(guest).map((f) => f.executeJavaScript(CANCEL_PICK_SCRIPT, true).catch(() => {})),
    );
    return true;
  });

  // The review's numbered markers on the page (empty list clears them).
  ipc.handle('browser:markers', async (event, p: { guestId?: unknown; markers?: unknown }) => {
    const guest = ownGuest(event, p?.guestId);
    if (!guest || !Array.isArray(p.markers)) return false;
    const markers = (p.markers as MarkerSpec[]).filter(
      (m) =>
        m &&
        Number.isInteger(m.n) &&
        typeof m.selector === 'string' &&
        (m.frame === undefined || typeof m.frame === 'string'),
    );
    // Each frame draws its own elements' markers: the page those without a
    // frame, an iframe those naming its URL.
    const frames = guestFrames(guest);
    await Promise.all(
      frames.map((f) => {
        const here = f.parent ? stripUrl(f.url) : null;
        const mine = markers.filter((m) => (here === null ? !m.frame : m.frame === here));
        return f.executeJavaScript(markersScript(mine), true).catch(() => {});
      }),
    );
    if (markers.some((m) => m.selector.includes(' >>> ')))
      void adoptClosedRootsOf(guest, frames).catch(() => {});
    return true;
  });

  return () => {
    offAttached();
    for (const c of CHANNELS) ipc.removeHandler(c);
  };
}
