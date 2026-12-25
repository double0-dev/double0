// Calls into a browser tab's `<webview>` that are safe before it is ready.
// Pure over the element's surface.
//
// A webview's methods (`loadURL`, `reload`, `goBack`, …) throw SYNCHRONOUSLY
// until it is attached and its first `dom-ready` fired - `loadURL(…).catch()`
// never sees that throw. A tab opened on a forwarded server
// navigated twice within a moment (the open, then the restore re-open), and
// the second load threw an uncaught "The WebView must be attached to the DOM
// and the dom-ready event emitted" while the first load carried on.

type LoadTarget = {
  loadURL(url: string): Promise<void>;
  setAttribute(name: string, value: string): void;
};

/**
 * Navigate `wv` to `url`: through `loadURL` once the webview is ready, else
 * through its `src` attribute - which the element applies itself once its
 * guest exists, the latest one winning.
 */
export function loadInto(wv: LoadTarget, url: string, ready: boolean): void {
  if (ready) {
    try {
      void wv.loadURL(url).catch(() => {});
      return;
    } catch {
      // Detached again (a remount in flight): the attribute still applies.
    }
  }
  wv.setAttribute('src', url);
}

/** Run `fn` on the webview only once it is ready; a call it refuses is dropped. */
export function guestCall<W>(wv: W | null, ready: boolean, fn: (wv: W) => void): void {
  if (!wv || !ready) return;
  try {
    fn(wv);
  } catch {
    // Not attached (any more): nothing to go back, reload or stop.
  }
}
