// Live browser tabs in this window, by tab id.
// A tab's `<webview>` is owned by its BrowserPage; whoever else needs to steer
// it - opening a URL in an existing tab, a shortcut, a popup routed back from
// main - goes through the controller it registers here.

export type BrowserTabController = {
  /** Load a URL in this tab. */
  navigate: (url: string) => void;
  /** The guest's webContents id once the page attached, else null. */
  guestId: () => number | null;
  /** Start / stop picking elements (⌘⇧C). */
  togglePick: () => void;
  reload: () => void;
  focusAddress: () => void;
  /**
   * Move this window's keyboard focus onto the page (the `<webview>`
   * element's own focus - never the window's or the app's).
   */
  focusPage: () => void;
  /** Emulate a device preset; null fills the pane again. */
  setDevice: (deviceId: string | null) => void;
};

const controllers = new Map<string, BrowserTabController>();

export function registerBrowserTab(tabId: string, controller: BrowserTabController): () => void {
  controllers.set(tabId, controller);
  return () => {
    if (controllers.get(tabId) === controller) controllers.delete(tabId);
  };
}

export function browserTab(tabId: string): BrowserTabController | undefined {
  return controllers.get(tabId);
}

let focused: string | null = null;

/** The browser tab shown in the focused pane of the active session, if any. */
export function focusedBrowserTab(): string | null {
  return focused && controllers.has(focused) ? focused : null;
}

/** Called by a BrowserPage as it gains / loses the focused pane. */
export function setBrowserTabFocused(tabId: string, isFocused: boolean): void {
  if (isFocused) focused = tabId;
  else if (focused === tabId) focused = null;
}

/** The tab whose page is this guest (routes main's popup / key events). */
export function tabOfGuest(guestId: number): string | null {
  for (const [tabId, c] of controllers) if (c.guestId() === guestId) return tabId;
  return null;
}
