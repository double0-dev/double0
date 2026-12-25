/**
 * One browser tab driven by an agent:
 * the guest's own debugger (CDP), page code run in
 * an isolated world the page cannot tamper with, refs (`e12`) mapped to
 * backend node ids until the page navigates.
 */
import type { WebContents } from 'electron';
import { redactSecrets } from './element';
import {
  formatSnapshot,
  SNAPSHOT_CAP,
  SNAPSHOT_FUNCTION,
  type SnapshotEntry,
} from './agent-snapshot';

/** A command the agent can fix by itself (stale ref, wrong element): exit 1 with this. */
export class AgentError extends Error {}

const GROUP = 'double0-agent';
const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Resolve once the guest stops loading (or after `max` ms). */
export function settled(guest: WebContents, max = 8000): Promise<void> {
  if (guest.isDestroyed() || !guest.isLoading()) return delay(50);
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(t);
      guest.removeListener('did-stop-loading', done);
      resolve();
    };
    const t = setTimeout(done, max);
    guest.once('did-stop-loading', done);
  });
}

/**
 * `d0 browser screenshot --full / --width / --height / --scale`: a shot that
 * is not just what the pane shows. A webview's capture is never larger than
 * its box on screen (device emulation and a debugger metrics override both
 * hand back the pane's pixels, the override tiled) - so these render the
 * tab's page off screen instead (offscreen-shot.ts).
 */
export type ShotOptions = { full: boolean; width?: number; height?: number; scale?: number };

export const SHOT_WIDTH = { min: 200, max: 3840 } as const;
export const SHOT_HEIGHT = { min: 200, max: 4000 } as const;
export const SHOT_SCALE = { min: 1, max: 3 } as const;
/** The scale an off-screen shot gets unless told otherwise: sharp on any screen. */
export const SHOT_DEFAULT_SCALE = 2;
/** A full page is cut at this many image pixels tall (Chromium's capture limit). */
export const SHOT_MAX_PIXELS = 16_384;

/** The screenshot's options from its flags, or what is wrong with them. */
export function shotOptions(flags: Record<string, string | boolean>): ShotOptions | string {
  const o: ShotOptions = { full: flags.full === true };
  const num = (
    name: 'width' | 'height' | 'scale',
    range: { min: number; max: number },
    integer: boolean,
  ): string | null => {
    const raw = flags[name];
    if (raw === undefined) return null;
    const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
    if (!Number.isFinite(n) || (integer && !Number.isInteger(n)) || n < range.min || n > range.max)
      return `--${name} takes ${integer ? 'a whole number' : 'a number'} from ${range.min} to ${range.max}`;
    o[name] = n;
    return null;
  };
  const err =
    num('width', SHOT_WIDTH, true) ??
    num('height', SHOT_HEIGHT, true) ??
    num('scale', SHOT_SCALE, false);
  return err ?? o;
}

/** Whether the shot is rendered off screen rather than captured from the pane. */
export function shotOffscreen(o: ShotOptions): boolean {
  return o.full || o.width !== undefined || o.height !== undefined || o.scale !== undefined;
}

/** A PNG's pixel size, read off its header. */
export function pngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24 || png.readUInt32BE(12) !== 0x49484452) return null; // 'IHDR'
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

type LayoutMetrics = {
  cssLayoutViewport?: { clientWidth: number; clientHeight: number };
  layoutViewport?: { clientWidth: number; clientHeight: number };
};

export type ElementBox = { x: number; y: number; width: number; height: number };

/** One request the page made since the agent's first command on the tab. */
export type NetEntry = {
  seq: number;
  method: string;
  url: string;
  type: string;
  status?: number;
  ms?: number;
  /** Network error (`net::ERR_CONNECTION_REFUSED`), for a request that never answered. */
  failed?: string;
  /** Start of a failed response's body (status >= 400, text only). */
  body?: string;
};

/** The Network events' fields read here. */
type NetParams = {
  requestId: string;
  request?: { url?: string; method?: string };
  type?: string;
  timestamp?: number;
  response?: { status?: number; mimeType?: string };
  errorText?: string;
};

/** An HTML error page as its text (an agent reads `Error code: 501 …`, not markup). */
export function htmlText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

const MAX_NET = 300;
const MAX_BODY = 2000;
let netSeq = 0;

export class GuestDriver {
  private readonly refs = new Map<string, number>();
  /** The last mouse click never reached the page (a window not painting). */
  private mouseMissed = false;
  /** `button "Go"` per ref - what the driving strip names. */
  private readonly labels = new Map<string, string>();
  private next = 1;

  constructor(private readonly guest: WebContents) {
    // A new document: every ref points at nothing now.
    guest.on('did-navigate', () => this.reset());
    // DevTools opened on the guest or a crashed target ends the session; the
    // next command attaches a fresh one, which has no emulation.
    guest.debugger.on('detach', () => {
      this.focusEmulated = false;
    });
  }

  private reset(): void {
    this.refs.clear();
    this.labels.clear();
    this.next = 1;
  }

  private async cdp<T = Record<string, unknown>>(method: string, params?: object): Promise<T> {
    const d = this.guest.debugger;
    if (!d.isAttached()) {
      d.attach('1.3');
      // The listener outlives a detach: a second one would record every
      // request twice.
      if (!this.watchingNetwork) {
        this.watchingNetwork = true;
        this.watchNetwork();
      }
    }
    return (await d.sendCommand(method, params)) as T;
  }

  /** Attach (and start recording the network) without doing anything else. */
  async ready(): Promise<void> {
    this.keepPainting();
    await this.cdp('Runtime.evaluate', { expression: '0' });
    if (!this.focusEmulated) {
      this.focusEmulated = true;
      await this.cdp('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {
        this.focusEmulated = false;
      });
    }
  }

  private paintTimer: NodeJS.Timeout | null = null;
  private watchingNetwork = false;
  /**
   * While the agent works the page acts focused whether it holds the
   * keyboard or not, so the keyboard goes back to the user right after each
   * click or key press and the page never sees a blur (no `blur` /
   * `focusout`, `document.hasFocus()` stays true - probed on Electron 43).
   * Ends with the paint window: Chromium keeps an emulated page awake.
   */
  private focusEmulated = false;

  /**
   * A covered or minimized window stops painting its pages, and a page that
   * does not paint stalls (no animation frames) and drops the debugger's
   * mouse input (found driving the app with another app in front). While
   * the agent works the tab keeps painting; a minute after its last command
   * it is throttled like any other page again.
   */
  private keepPainting(): void {
    if (this.guest.isDestroyed()) return;
    if (!this.paintTimer) this.guest.setBackgroundThrottling(false);
    if (this.paintTimer) clearTimeout(this.paintTimer);
    this.paintTimer = setTimeout(() => {
      this.paintTimer = null;
      if (this.guest.isDestroyed()) return;
      this.guest.setBackgroundThrottling(true);
      const wasEmulated = this.focusEmulated;
      this.focusEmulated = false;
      if (wasEmulated && this.guest.debugger.isAttached()) {
        void this.guest.debugger
          .sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false })
          .catch(() => {});
      }
    }, 60_000);
    this.paintTimer.unref?.();
  }

  /** Requests the page made, recorded from the agent's first command on. */
  readonly network: NetEntry[] = [];
  private readonly pendingNet = new Map<string, NetEntry & { start: number }>();

  private watchNetwork(): void {
    const d = this.guest.debugger;
    d.on('message', (_e, method, params: NetParams) => {
      if (method === 'Network.requestWillBeSent') {
        const url: string = params.request?.url ?? '';
        if (url.startsWith('data:')) return;
        this.pendingNet.set(params.requestId, {
          seq: ++netSeq,
          method: params.request?.method ?? 'GET',
          url,
          type: String(params.type ?? 'Other').toLowerCase(),
          start: params.timestamp ?? 0,
        });
      } else if (method === 'Network.responseReceived') {
        const e = this.pendingNet.get(params.requestId);
        if (e) {
          e.status = params.response?.status;
          (e as { mime?: string }).mime = params.response?.mimeType;
        }
      } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
        const e = this.pendingNet.get(params.requestId);
        if (!e) return;
        this.pendingNet.delete(params.requestId);
        e.ms = Math.max(0, Math.round(((params.timestamp ?? e.start) - e.start) * 1000));
        if (method === 'Network.loadingFailed') e.failed = params.errorText || 'failed';
        const { start: _s, ...entry } = e;
        void _s;
        this.network.push(entry);
        if (this.network.length > MAX_NET) this.network.splice(0, this.network.length - MAX_NET);
        const mime = (e as { mime?: string }).mime ?? '';
        if ((e.status ?? 0) >= 400 && /json|text|xml|html/.test(mime)) {
          void d
            .sendCommand('Network.getResponseBody', { requestId: params.requestId })
            .then((r: { body?: string; base64Encoded?: boolean }) => {
              if (r.body && !r.base64Encoded)
                entry.body = (/html/.test(mime) ? htmlText(r.body) : r.body).slice(0, MAX_BODY);
            })
            .catch(() => {});
        }
      }
    });
    void d.sendCommand('Network.enable').catch(() => {});
  }

  /** A fresh isolated world in the main frame (contexts die with each navigation). */
  private async world(): Promise<number> {
    const { frameTree } = await this.cdp<{ frameTree: { frame: { id: string } } }>(
      'Page.getFrameTree',
    );
    const { executionContextId } = await this.cdp<{ executionContextId: number }>(
      'Page.createIsolatedWorld',
      { frameId: frameTree.frame.id, worldName: 'double0-agent' },
    );
    return executionContextId;
  }

  /** What a ref points at, for people: `“Go”`, or its role. */
  label(ref: string): string {
    return this.labels.get(ref) ?? ref;
  }

  private nodeOf(ref: string): number {
    const id = this.refs.get(ref);
    if (id === undefined)
      throw new AgentError(
        `unknown ref ${ref} - run \`d0 browser snapshot\` (refs end when the page navigates)`,
      );
    return id;
  }

  private async objectOf(ref: string, ctx: number): Promise<string> {
    try {
      const { object } = await this.cdp<{ object: { objectId: string } }>('DOM.resolveNode', {
        backendNodeId: this.nodeOf(ref),
        executionContextId: ctx,
        objectGroup: GROUP,
      });
      return object.objectId;
    } catch (err) {
      if (err instanceof AgentError) throw err;
      throw new AgentError(`${ref} is gone from the page - run \`d0 browser snapshot\` again`);
    }
  }

  private async call<T>(objectId: string, fn: string, args: unknown[] = []): Promise<T> {
    const r = await this.cdp<{ result: { value?: T }; exceptionDetails?: { text: string } }>(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: fn,
        arguments: args.map((value) => ({ value })),
        returnByValue: true,
        awaitPromise: true,
      },
    );
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value as T;
  }

  async snapshot(rootRef?: string): Promise<string> {
    await this.cdp('DOM.getDocument', { depth: 0 });
    const ctx = await this.world();
    let rootId: string;
    if (rootRef) rootId = await this.objectOf(rootRef, ctx);
    else {
      const r = await this.cdp<{ result: { objectId: string } }>('Runtime.evaluate', {
        expression: 'document.body || document.documentElement',
        contextId: ctx,
        objectGroup: GROUP,
      });
      rootId = r.result.objectId;
    }
    try {
      const res = await this.call<{
        entries: SnapshotEntry[];
        more: number;
        title: string;
        url: string;
      }>(rootId, SNAPSHOT_FUNCTION, [SNAPSHOT_CAP]);
      const list = await this.cdp<{ result: { objectId: string } }>('Runtime.evaluate', {
        expression: 'globalThis.__d0Elements',
        contextId: ctx,
        objectGroup: GROUP,
      });
      const props = await this.cdp<{
        result: Array<{ name: string; value?: { objectId?: string } }>;
      }>('Runtime.getProperties', { objectId: list.result.objectId, ownProperties: true });
      const ids: number[] = [];
      for (const p of props.result) {
        if (!/^\d+$/.test(p.name) || !p.value?.objectId) continue;
        const { node } = await this.cdp<{ node: { backendNodeId: number } }>('DOM.describeNode', {
          objectId: p.value.objectId,
        });
        ids[Number(p.name)] = node.backendNodeId;
      }
      // A whole-page snapshot starts the numbering over; one inside an
      // element adds to the refs the agent already has.
      if (!rootRef) this.reset();
      const refs = res.entries.map((_, i) => {
        const ref = `e${this.next++}`;
        if (ids[i] !== undefined) this.refs.set(ref, ids[i]);
        const e = res.entries[i];
        this.labels.set(ref, e.name ? `“${e.name.slice(0, 40)}”` : e.role);
        return ref;
      });
      return formatSnapshot({ ...res, refs });
    } finally {
      await this.cdp('Runtime.releaseObjectGroup', { objectGroup: GROUP }).catch(() => {});
    }
  }

  /** The page's viewport in CSS px (the emulated device's while one is on). */
  async viewport(): Promise<{ width: number; height: number }> {
    const m = await this.cdp<LayoutMetrics>('Page.getLayoutMetrics');
    const view = m.cssLayoutViewport ?? m.layoutViewport;
    return {
      width: Math.round(view?.clientWidth ?? 0),
      height: Math.round(view?.clientHeight ?? 0),
    };
  }

  /** The element's box in page (CSS) pixels, scrolled into view first. */
  async box(ref: string): Promise<ElementBox> {
    const backendNodeId = this.nodeOf(ref);
    try {
      await this.cdp('DOM.scrollIntoViewIfNeeded', { backendNodeId });
      const { quads } = await this.cdp<{ quads: number[][] }>('DOM.getContentQuads', {
        backendNodeId,
      });
      const q = quads[0];
      if (!q) throw new Error('no box');
      const xs = [q[0], q[2], q[4], q[6]];
      const ys = [q[1], q[3], q[5], q[7]];
      const x = Math.min(...xs);
      const y = Math.min(...ys);
      return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
    } catch {
      throw new AgentError(`${ref} is gone or not shown - run \`d0 browser snapshot\` again`);
    }
  }

  /**
   * `inputSent` runs once the mouse events are out: a press moves the
   * keyboard into the page (the webview takes focus in the window), and the
   * caller hands it back then rather than after the page settled.
   */
  async click(ref: string, inputSent?: () => Promise<void>): Promise<string> {
    const b = await this.box(ref);
    const ctx = await this.world();
    const obj = await this.objectOf(ref, ctx);
    // Did the element get the click? A listener in our world says; a page
    // covering it, or a click that missed, falls back to its own click().
    await this.call(
      obj,
      `function () { const el = this; el.__d0hit = false; const h = (e) => { if (e.target === el || el.contains(e.target)) el.__d0hit = true; }; addEventListener('click', h, true); el.__d0off = () => removeEventListener('click', h, true); }`,
    );
    const x = b.x + b.width / 2;
    const y = b.y + b.height / 2;
    const before = this.guest.getURL();
    // A page that is not painting holds input events: don't wait on it.
    const mouse = (async () => {
      await this.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      for (const type of ['mousePressed', 'mouseReleased'])
        await this.cdp('Input.dispatchMouseEvent', {
          type,
          x,
          y,
          button: 'left',
          buttons: 1,
          clickCount: 1,
        });
    })();
    await Promise.race([mouse.catch(() => {}), delay(this.mouseMissed ? 300 : 2000)]);
    await inputSent?.();
    await delay(120);
    let how = '';
    const hit = await this.call<boolean>(
      obj,
      'function () { const h = this.__d0hit; if (this.__d0off) this.__d0off(); return h; }',
    ).catch(
      () => true, // the click navigated: the context is gone
    );
    // A window that is hidden or covered does not paint, and a page that
    // does not paint never gets the mouse (found driving the app): the
    // element's own click() does it, and the next click waits less.
    this.mouseMissed = !hit;
    if (!hit) {
      await this.call(obj, 'function () { this.click(); }').catch(() => {});
      how = ' (by script - the page did not take the mouse; is the window hidden or covered?)';
    }
    await settled(this.guest);
    const after = this.guest.getURL();
    return `clicked ${ref}${how}${after !== before ? `\nnow on ${after}` : ''}`;
  }

  /** Evaluate in a fresh isolated world (the page cannot tamper with it). */
  private async evaluate<T>(expression: string): Promise<T> {
    const ctx = await this.world();
    const r = await this.cdp<{ result: { value?: T } }>('Runtime.evaluate', {
      expression,
      contextId: ctx,
      returnByValue: true,
    });
    return r.result.value as T;
  }

  /**
   * The agent's own JavaScript, in the page's world (it can read the app's
   * state) - only when the project allows it. The result as JSON, capped
   * and with secret-looking values masked.
   */
  async evalInPage(code: string): Promise<string> {
    const r = await this.cdp<{
      result: { value?: unknown; description?: string; type: string };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression: code,
      returnByValue: true,
      awaitPromise: true,
      timeout: 10_000,
    });
    if (r.exceptionDetails)
      throw new AgentError(
        `the page threw: ${(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).split('\n')[0]}`,
      );
    const v = r.result.value;
    const text =
      v === undefined ? (r.result.description ?? r.result.type) : JSON.stringify(v, null, 2);
    return redactSecrets(text ?? 'undefined').slice(0, 8000);
  }

  /** Until the URL contains `url`, the page shows `text`, or `gone` is gone. */
  async wait(o: {
    url?: string;
    text?: string;
    gone?: string;
    timeoutMs: number;
  }): Promise<string> {
    const end = Date.now() + o.timeoutMs;
    for (;;) {
      await settled(this.guest, Math.max(0, end - Date.now()));
      const url = this.guest.getURL();
      const body =
        o.text || o.gone
          ? ((await this.evaluate<string>('document.body ? document.body.innerText : ""').catch(
              () => '',
            )) ?? '')
          : '';
      const urlOk = !o.url || url.includes(o.url);
      const textOk = !o.text || body.includes(o.text);
      const goneOk = !o.gone || !body.includes(o.gone);
      if (urlOk && textOk && goneOk) return `ready - ${url}`;
      if (Date.now() >= end) {
        const missing = [
          !urlOk && `url ${o.url}`,
          !textOk && `text "${o.text}"`,
          !goneOk && `"${o.gone}" still shown`,
        ]
          .filter(Boolean)
          .join(', ');
        throw new AgentError(`timed out waiting for ${missing} (on ${url})`);
      }
      await delay(250);
    }
  }

  /** A key (`Enter`, `Escape`, `ArrowDown`, `a`), optionally with modifiers (`Control+a`). */
  async press(combo: string, inputSent?: () => Promise<void>): Promise<string> {
    const parts = combo.split('+');
    const key = parts.pop() ?? '';
    const MODS: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, shift: 8 };
    let modifiers = 0;
    for (const m of parts) {
      const bit = MODS[m.toLowerCase()];
      if (!bit) throw new AgentError(`unknown modifier ${m} - use Alt, Control, Meta or Shift`);
      modifiers |= bit;
    }
    const NAMED: Record<string, [string, number]> = {
      Enter: ['Enter', 13],
      Escape: ['Escape', 27],
      Tab: ['Tab', 9],
      Backspace: ['Backspace', 8],
      Delete: ['Delete', 46],
      ArrowUp: ['ArrowUp', 38],
      ArrowDown: ['ArrowDown', 40],
      ArrowLeft: ['ArrowLeft', 37],
      ArrowRight: ['ArrowRight', 39],
      Home: ['Home', 36],
      End: ['End', 35],
      PageUp: ['PageUp', 33],
      PageDown: ['PageDown', 34],
      Space: ['Space', 32],
    };
    const named = NAMED[key];
    if (!named && key.length !== 1)
      throw new AgentError(`unknown key ${key} - e.g. Enter, Escape, ArrowDown, a`);
    const code = named ? named[0] : /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : '';
    const vk = named ? named[1] : key.toUpperCase().charCodeAt(0);
    const text = named
      ? key === 'Enter'
        ? '\r'
        : key === 'Space'
          ? ' '
          : undefined
      : modifiers & ~8
        ? undefined
        : key;
    // Keys go to whatever holds the focus in the WINDOW - with the terminal
    // focused they land in the terminal, page focus emulation or not
    // (probed). The caller has the window focus this tab's <webview> element
    // first (agent-server.ts › `lendKeyboard`) and `inputSent` hands the
    // keyboard back. Never `guest.focus()` here: for a webview Electron
    // focuses nothing in the page - it only activates the app and makes its
    // window key, in front of whatever the user works in.
    await this.cdp('Input.dispatchKeyEvent', {
      type: text ? 'keyDown' : 'rawKeyDown',
      key: key === 'Space' ? ' ' : key,
      code,
      windowsVirtualKeyCode: vk,
      modifiers,
      text,
    });
    await this.cdp('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: key === 'Space' ? ' ' : key,
      code,
      windowsVirtualKeyCode: vk,
      modifiers,
    });
    await inputSent?.();
    await delay(120);
    await settled(this.guest);
    return `pressed ${combo}`;
  }

  /** Choose an option of a `<select>` by its value or its text. */
  async select(ref: string, value: string): Promise<string> {
    const ctx = await this.world();
    const obj = await this.objectOf(ref, ctx);
    const chosen = await this.call<string | null>(
      obj,
      `function (v) {
        if (this.tagName !== 'SELECT') return null;
        const o = [...this.options].find((x) => x.value === v) || [...this.options].find((x) => x.text.trim() === v);
        if (!o) return '';
        this.value = o.value;
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return o.text.trim();
      }`,
      [value],
    );
    if (chosen === null) throw new AgentError(`${ref} is not a select - click it instead`);
    if (chosen === '') throw new AgentError(`${ref} has no option "${value}"`);
    return `selected “${chosen}” in ${ref}`;
  }

  /** Check or uncheck a checkbox / radio / switch: clicks it only when it must change. */
  async check(ref: string, on: boolean, inputSent?: () => Promise<void>): Promise<string> {
    const ctx = await this.world();
    const obj = await this.objectOf(ref, ctx);
    const state = await this.call<boolean | null>(
      obj,
      `function () { if ('checked' in this && (this.type === 'checkbox' || this.type === 'radio')) return this.checked; const a = this.getAttribute('aria-checked'); return a === null ? null : a === 'true'; }`,
    );
    if (state === null) throw new AgentError(`${ref} is not a checkbox, radio or switch`);
    if (state === on) return `${ref} already ${on ? 'checked' : 'unchecked'}`;
    await this.click(ref, inputSent);
    return `${on ? 'checked' : 'unchecked'} ${ref}`;
  }

  /** Scroll an element into view, or the page by most of a screen. */
  async scroll(target: string | 'down' | 'up'): Promise<string> {
    if (target === 'down' || target === 'up') {
      const y = await this.evaluate<number>(
        `(window.scrollBy(0, ${target === 'down' ? 1 : -1} * Math.round(innerHeight * 0.8)), Math.round(scrollY))`,
      );
      return `scrolled ${target} - now at ${y}px`;
    }
    await this.box(target);
    return `scrolled ${target} into view`;
  }

  async fill(ref: string, text: string): Promise<string> {
    const ctx = await this.world();
    const obj = await this.objectOf(ref, ctx);
    const kind = await this.call<string | null>(
      obj,
      `function () { const t = this.tagName; if (t === 'TEXTAREA') return 'text'; if (t === 'INPUT') { const ty = (this.type || 'text').toLowerCase(); return ['checkbox','radio','button','submit','reset','file','image','range','color','hidden'].includes(ty) ? null : 'text'; } return this.isContentEditable ? 'text' : null; }`,
    );
    if (kind !== 'text') throw new AgentError(`${ref} is not a text field - fill takes a textbox`);
    // Typed through the element, not the keyboard: Input.insertText reaches
    // only a page with focus, and focusing the page would take the keyboard
    // from the user (found driving the app). The native value setter (not
    // the page's own `value` property - React wraps that) plus input/change
    // events is what a framework's onChange sees.
    await this.call(
      obj,
      `function (text) {
        this.focus({ preventScroll: true });
        if (this.isContentEditable) this.textContent = text;
        else {
          const proto = this instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(this, text);
        }
        this.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
      }`,
      [text],
    );
    await this.cdp('Runtime.releaseObjectGroup', { objectGroup: GROUP }).catch(() => {});
    return text ? `filled ${ref} (${text.length} characters)` : `cleared ${ref}`;
  }
}
