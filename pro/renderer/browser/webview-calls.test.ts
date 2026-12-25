import { describe, expect, it, vi } from 'vitest';
import { guestCall, loadInto } from './webview-calls';

/**
 * A webview's methods throw synchronously until its first dom-ready - the
 * uncaught "The WebView must be attached to the DOM and the dom-ready event
 * emitted" a forwarded preview's second load hit.
 */
function fakeWebview() {
  let ready = false;
  const notReady = () => {
    if (!ready) {
      throw new Error(
        'The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.',
      );
    }
  };
  return {
    setReady: () => {
      ready = true;
    },
    loadURL: vi.fn<(url: string) => Promise<void>>(() => {
      notReady();
      return Promise.resolve();
    }),
    reload: vi.fn(() => notReady()),
    setAttribute: vi.fn<(name: string, value: string) => void>(),
  };
}

describe('webview calls before dom-ready', () => {
  it('navigates through the src attribute until the webview is ready', () => {
    const wv = fakeWebview();
    expect(() => loadInto(wv, 'http://127.0.0.1:41234/', false)).not.toThrow();
    expect(wv.loadURL).not.toHaveBeenCalled();
    expect(wv.setAttribute).toHaveBeenCalledWith('src', 'http://127.0.0.1:41234/');
  });

  it('uses loadURL once ready', () => {
    const wv = fakeWebview();
    wv.setReady();
    loadInto(wv, 'http://localhost:5173/app', true);
    expect(wv.loadURL).toHaveBeenCalledWith('http://localhost:5173/app');
    expect(wv.setAttribute).not.toHaveBeenCalled();
  });

  it('falls back to the attribute when a ready webview refuses (detached again)', () => {
    const wv = fakeWebview();
    expect(() => loadInto(wv, 'http://localhost:5173/', true)).not.toThrow();
    expect(wv.setAttribute).toHaveBeenCalledWith('src', 'http://localhost:5173/');
  });

  it('drops reload / back / stop before ready, and a refused one after', () => {
    const wv = fakeWebview();
    guestCall(wv, false, (w) => w.reload());
    expect(wv.reload).not.toHaveBeenCalled();
    expect(() => guestCall(wv, true, (w) => w.reload())).not.toThrow();
    wv.setReady();
    guestCall(wv, true, (w) => w.reload());
    expect(wv.reload).toHaveBeenCalledTimes(2);
    guestCall(null, true, (w: typeof wv) => w.reload());
  });
});
