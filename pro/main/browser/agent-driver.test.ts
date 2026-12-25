import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
import { GuestDriver, htmlText, pngSize, shotOptions } from './agent-driver';

describe('htmlText', () => {
  it('keeps the words of an HTML error page, not its markup or styles', () => {
    expect(
      htmlText(
        '<!DOCTYPE HTML><html><head><style>:root{color:red}</style><title>Error response</title></head><body><h1>Error</h1><p>Message: Unsupported method (&#39;POST&#39;) &amp; more</p></body></html>',
      ),
    ).toBe('Error response Error Message: Unsupported method (&#39;POST&#39;) & more');
  });
});

/**
 * A guest whose debugger answers what a snapshot of one button and a click
 * on it ask, and records every command (and `focus`) in order.
 */
function fakeGuest(): { guest: WebContents; log: string[]; detach: () => void } {
  const log: string[] = [];
  let attached = false;
  const listeners: Record<string, Array<() => void>> = {};
  const answer = (method: string, params: Record<string, unknown> = {}): unknown => {
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'f1' } } };
      case 'Page.createIsolatedWorld':
        return { executionContextId: 1 };
      case 'Runtime.evaluate':
        return { result: { objectId: 'obj' } };
      case 'Runtime.getProperties':
        return { result: [{ name: '0', value: { objectId: 'el0' } }] };
      case 'DOM.describeNode':
        return { node: { backendNodeId: 42 } };
      case 'DOM.resolveNode':
        return { object: { objectId: 'el0' } };
      case 'DOM.getContentQuads':
        return { quads: [[0, 0, 20, 0, 20, 10, 0, 10]] };
      case 'Runtime.callFunctionOn': {
        const fn = String(params.functionDeclaration);
        if (fn.includes('const h = this.__d0hit')) return { result: { value: true } };
        if (fn.includes('__d0hit')) return { result: {} };
        return {
          result: {
            value: { entries: [{ role: 'button', name: 'Go' }], more: 0, title: 'T', url: 'u' },
          },
        };
      }
      default:
        return {};
    }
  };
  const guest = {
    id: 7,
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => 'http://localhost:5173/',
    on: vi.fn(),
    focus: () => log.push('guest.focus'),
    setBackgroundThrottling: (on: boolean) => log.push(`throttle ${on}`),
    debugger: {
      isAttached: () => attached,
      attach: () => {
        attached = true;
      },
      on: (event: string, cb: () => void) => (listeners[event] ??= []).push(cb),
      sendCommand: vi.fn(async (method: string, params?: Record<string, unknown>) => {
        const type = typeof params?.type === 'string' ? ` ${params.type}` : '';
        const enabled = typeof params?.enabled === 'boolean' ? ` ${params.enabled}` : '';
        log.push(`${method}${type}${enabled}`);
        return answer(method, params);
      }),
    },
  } as unknown as WebContents;
  const detach = (): void => {
    attached = false;
    for (const cb of listeners.detach ?? []) cb();
  };
  return { guest, log, detach };
}

describe("GuestDriver and the user's keyboard", () => {
  afterEach(() => vi.useRealTimers());

  // The user types in the terminal while an agent tests a UI: a click held
  // the keyboard in the page until the page settled (seconds), and every key
  // typed meanwhile went into the page.
  it('hands the keyboard back right after the mouse events, before waiting on the page', async () => {
    const { guest, log } = fakeGuest();
    const d = new GuestDriver(guest);
    await d.ready();
    await d.snapshot();
    log.length = 0;
    await d.click('e1', async () => {
      log.push('giveBack');
    });
    const released = log.lastIndexOf('Input.dispatchMouseEvent mouseReleased');
    const back = log.indexOf('giveBack');
    expect(released).toBeGreaterThan(-1);
    expect(back).toBe(released + 1);
    // The hit check comes after the keyboard is back.
    expect(log.slice(back + 1)).toContain('Runtime.callFunctionOn');
  });

  // The page holds the window's keyboard while the keys are sent (the window
  // focused its <webview> element before - agent-server's lendKeyboard) and
  // gives it back right after the two events.
  it('hands the keyboard back right after a key press, before waiting on the page', async () => {
    const { guest, log } = fakeGuest();
    const d = new GuestDriver(guest);
    await d.ready();
    log.length = 0;
    await d.press('Enter', async () => {
      log.push('giveBack');
    });
    expect(log).toEqual([
      'Input.dispatchKeyEvent keyDown',
      'Input.dispatchKeyEvent keyUp',
      'giveBack',
    ]);
  });

  // The user works in another app (or another window of this one) while the
  // agent drives: a webview's `webContents.focus()` focuses nothing in the
  // page (Electron returns early for a guest) - it only activates the app
  // and makes the window key, in front of the user's work, on every key
  // press. No command of the driver may call it.
  it('never focuses the guest webContents: that raises the window and activates the app', async () => {
    const { guest, log } = fakeGuest();
    const d = new GuestDriver(guest);
    await d.ready();
    await d.snapshot();
    await d.click('e1');
    await d.press('Enter');
    await d.press('Control+a');
    await d.check('e1', true).catch(() => {});
    await d.scroll('down');
    await d.scroll('e1');
    await d.select('e1', 'x').catch(() => {});
    await d.fill('e1', 'hello').catch(() => {});
    expect(log).toContain('Input.dispatchKeyEvent keyDown');
    expect(log).not.toContain('guest.focus');
  });

  // With the keyboard back in the terminal the page would see a blur after
  // every click (menus that close on blur, focus styles); emulated focus
  // keeps it focused while the agent works - and only then, since Chromium
  // also keeps an emulated page awake.
  it('emulates page focus while the agent works and stops with the paint window', async () => {
    vi.useFakeTimers();
    const { guest, log } = fakeGuest();
    const d = new GuestDriver(guest);
    await d.ready();
    await d.ready();
    expect(log.filter((l) => l.startsWith('Emulation.setFocusEmulationEnabled'))).toEqual([
      'Emulation.setFocusEmulationEnabled true',
    ]);
    log.length = 0;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(log).toEqual(['throttle true', 'Emulation.setFocusEmulationEnabled false']);
    await d.ready();
    expect(log).toContain('Emulation.setFocusEmulationEnabled true');
  });

  // DevTools opened on the tab ends the debugger session; the next command
  // attaches a new one, which must get the emulation again - else every
  // click blurs the page for the rest of the tab's life.
  it('emulates focus again on a session attached after a detach', async () => {
    const { guest, log, detach } = fakeGuest();
    const d = new GuestDriver(guest);
    await d.ready();
    detach();
    log.length = 0;
    await d.ready();
    expect(log).toContain('Emulation.setFocusEmulationEnabled true');
  });
});

/** A PNG header for a `width` x `height` image, base64 as CDP sends it. */
function pngData(width: number, height: number): string {
  const b = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b.toString('base64');
}

describe('screenshot options', () => {
  it('reads --full, --width, --height and --scale', () => {
    expect(shotOptions({})).toEqual({ full: false });
    expect(shotOptions({ full: true, width: '1440', height: '900', scale: '1.5' })).toEqual({
      full: true,
      width: 1440,
      height: 900,
      scale: 1.5,
    });
  });

  it('refuses a value it cannot lay a page out at', () => {
    // An old host's d0 sends a value flag it does not know as a switch.
    expect(shotOptions({ width: true })).toMatch(/--width takes a whole number/);
    expect(shotOptions({ width: '1440.5' })).toMatch(/--width/);
    expect(shotOptions({ width: '99999' })).toMatch(/--width/);
    expect(shotOptions({ height: '10' })).toMatch(/--height/);
    expect(shotOptions({ scale: '8' })).toMatch(/--scale takes a number from 1 to 3/);
    expect(shotOptions({ scale: '' })).toMatch(/--scale/);
  });

  it('reads a PNG size off its header, and nothing off anything else', () => {
    expect(pngSize(Buffer.from(pngData(2880, 1800), 'base64'))).toEqual({
      width: 2880,
      height: 1800,
    });
    expect(pngSize(Buffer.alloc(24))).toBeNull();
    expect(pngSize(Buffer.alloc(3))).toBeNull();
  });
});
