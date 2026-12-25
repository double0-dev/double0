import { sourceFilePath, sourcePlacement } from './source-link';
import { requestEditorReveal } from '@renderer/lib/workspace/editor-reveal';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react';
import { RotateCcwSquare } from 'lucide-react';
import { addressToUrl, originOf, storableUrl } from '@renderer/lib/url';
import {
  addBrowserReviewItem,
  newReviewItemId,
  sendBrowserItem,
  sendBrowserReview,
  useBrowserReview,
} from './browser-review';
import { devicePreset, fitDevice } from './devices';
import type { ConsoleLine } from './element-prompt';
import { rememberVisit } from './recent';
import { guestCall, loadInto } from './webview-calls';
import { stepZoom } from './zoom';
import {
  forwardedAddress,
  openForwardAt,
  resolveServerUrl,
  restoredServerFor,
  sessionServers,
  subscribeServers,
  useServers,
} from './servers';
import { useHosts } from '../hosts/hosts-store';
import { browserTabTitle, hostLabelOf } from './tab-title';
import { registerBrowserTab, setBrowserTabFocused } from './tabs';
import { shellPtyIds, type Tab } from '@renderer/lib/workspace/layout';
import { useWorkspaceLayout } from '@renderer/lib/workspace/layout-context';
import { cn } from '@renderer/lib/utils';
import {
  redactSecrets,
  screenRect,
  stripUrl,
  type BrowserElement,
} from '../../main/browser/element';
import { BrowserToolbar } from './browser-toolbar';
import { ConsolePopover, LoadFailedPage, NewTabPage } from './browser-pages';
import { AgentMarker, AgentStrip, OriginPrompt } from './browser-agent-ui';
import { BrowserReviewBar, ElementComposer } from './browser-review-ui';
import { BrowserZoomControl } from './browser-zoom-control';
import { draftOnNavigate } from './draft-navigation';

// One browser tab: the toolbar over a
// `<webview>` on the browser partition, plus what the renderer draws over the
// page - the new-tab and "can't reach" pages, the comment box for a picked
// element, the console popover and the review bar.
//
// The webview element is created imperatively into a host div that keeps its
// place in the tree for the tab's whole life: moving a webview in the DOM
// destroys its page, so switching device mode only restyles the host.

/** The partition main vets every attach against (main/browser/guard.ts). */
const BROWSER_PARTITION = 'persist:double0-browser';

const MAX_CONSOLE = 200;
const COMPOSER_HEIGHT = 170;
/** ⇧-click picks in a row before picking stops on its own. */
const MAX_PICK_CHAIN = 25;

type Pick = { element: BrowserElement; image: string | null };

type WebviewEl = Electron.WebviewTag;

export function BrowserPage({
  tab,
  active,
  sessionId,
  cwd,
  onActivatePane,
}: {
  tab: Tab;
  /** Shown and in the focused pane - the page gets keys, overlays show. */
  active: boolean;
  sessionId: string | null;
  cwd: string | null;
  onActivatePane: () => void;
}) {
  const { dispatch, addTerminal, layout, openFile } = useWorkspaceLayout();
  // Read through a ref: the webview's listeners are attached once, and the
  // tab can move to another pane after (review, 2026-10-06).
  const onActivateRef = useRef(onActivatePane);
  onActivateRef.current = onActivatePane;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  // The webview's navigation listener (bound once) calls the latest handler.
  const onDraftNavigateRef = useRef<(url: string) => void>(() => {});

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const webviewRef = useRef<WebviewEl | null>(null);
  const guestIdRef = useRef<number | null>(null);
  /** The webview's first dom-ready came: its methods may be called. */
  const readyRef = useRef(false);

  const [url, setUrl] = useState(tab.url ?? '');
  const [hasPage, setHasPage] = useState(!!tab.url);
  const [loading, setLoading] = useState(false);
  const [nav, setNav] = useState({ back: false, forward: false });
  const [guestId, setGuestId] = useState<number | null>(null);
  const [failed, setFailed] = useState<{ url: string; description: string } | null>(null);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [rotated, setRotated] = useState(false);
  const [pageZoom, setPageZoom] = useState(1);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const [picking, setPicking] = useState(false);
  const [draft, setDraft] = useState<Pick | null>(null);
  // The comment being written on the picked element: held here, not in the
  // box, so it outlives the box (a hidden tab, a reload under it).
  const [draftText, setDraftText] = useState('');
  const [draftState, setDraftState] = useState<{ sending: boolean; error: string | null }>({
    sending: false,
    error: null,
  });
  const [consoleLines, setConsoleLines] = useState<ConsoleLine[]>([]);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [focusAddress, setFocusAddress] = useState(tab.url ? 0 : 1);

  const device = devicePreset(deviceId);
  const fit = device && stage.width > 0 ? fitDevice(device, stage, rotated) : null;
  const deviceLabel = device ? device.label : null;
  const isPage = hasPage && /^https?:/.test(url);
  // A page on a forward's local port reads as the host's server.
  useHosts();
  const forwardLabel = useSyncExternalStore(subscribeServers, () =>
    hasPage ? forwardedAddress(url, hostLabelOf) : null,
  );
  const review = useBrowserReview(sessionId);

  const updateNav = useCallback(() => {
    const wv = webviewRef.current;
    if (!wv) return;
    try {
      setNav({ back: wv.canGoBack(), forward: wv.canGoForward() });
    } catch {
      // Not attached yet.
    }
  }, []);

  const reloadGuest = useCallback(
    () => guestCall(webviewRef.current, readyRef.current, (wv) => wv.reload()),
    [],
  );

  /** Create the webview on first navigation, then reuse it. */
  const load = useCallback(
    (target: string) => {
      setFailed(null);
      setHasPage(true);
      setUrl(target);
      const existing = webviewRef.current;
      if (existing) {
        loadInto(existing, target, readyRef.current);
        return;
      }
      const host = hostRef.current;
      if (!host) return;
      const wv = document.createElement('webview') as WebviewEl;
      wv.setAttribute('partition', BROWSER_PARTITION);
      // Popups reach main's window-open handler, which turns them into tabs.
      wv.setAttribute('allowpopups', '');
      wv.setAttribute('src', target);
      wv.style.cssText = 'display:flex;width:100%;height:100%;border:0;background:#fff';
      webviewRef.current = wv;
      host.appendChild(wv);

      wv.addEventListener('dom-ready', () => {
        readyRef.current = true;
        try {
          const id = wv.getWebContentsId();
          guestIdRef.current = id;
          setGuestId(id);
        } catch {
          // Not attached - the next dom-ready tries again.
        }
        updateNav();
      });
      wv.addEventListener('did-start-loading', () => setLoading(true));
      wv.addEventListener('did-stop-loading', () => {
        setLoading(false);
        updateNav();
      });
      wv.addEventListener('did-navigate', (e) => {
        setUrl(e.url);
        setFailed(null);
        setConsoleLines([]);
        onDraftNavigateRef.current(e.url);
        setPicking(false);
        rememberVisit(e.url);
        dispatch({
          type: 'setPageTab',
          tabId: tab.id,
          url: storableUrl(e.url),
          title: browserTabTitle(e.url),
        });
        updateNav();
      });
      wv.addEventListener('did-navigate-in-page', (e) => {
        if (!e.isMainFrame) return;
        setUrl(e.url);
        dispatch({ type: 'setPageTab', tabId: tab.id, url: storableUrl(e.url) });
        updateNav();
      });
      wv.addEventListener('page-title-updated', (e) => {
        dispatch({ type: 'setPageTab', tabId: tab.id, title: e.title });
      });
      wv.addEventListener('did-fail-load', (e) => {
        // -3 is an aborted load (a new navigation replaced it), not a failure.
        if (!e.isMainFrame || e.errorCode === -3) return;
        setFailed({ url: e.validatedURL, description: `${e.errorDescription} (${e.errorCode})` });
        setLoading(false);
      });
      wv.addEventListener('console-message', (e) => {
        if (e.level < 2) return;
        const line: ConsoleLine = {
          level: e.level >= 3 ? 'error' : 'warning',
          message: redactSecrets(String(e.message).slice(0, 2000)),
          source: stripUrl(e.sourceId) || e.sourceId.split(/[?#]/)[0],
          line: e.line,
        };
        setConsoleLines((prev) => [...prev.slice(-(MAX_CONSOLE - 1)), line]);
      });
      // Clicking into the page focuses its pane, like any tab.
      wv.addEventListener('focus', () => onActivateRef.current());
    },
    [dispatch, tab.id, updateNav],
  );

  // A restored tab reopens its page; unmounting drops it. A remount (a
  // reload of this module in dev, a window rebuild) starts from a fresh
  // webview - the old element left the DOM with its host, and with it the page.
  useEffect(() => {
    const initial = layoutRef.current.tabs[tab.id]?.url ?? tab.url;
    if (initial) load(initial);
    return () => {
      webviewRef.current?.remove();
      webviewRef.current = null;
      guestIdRef.current = null;
      readyRef.current = false;
    };
    // Mount only: later tab.url changes are this page's own navigations.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() =>
      setStage({ width: el.clientWidth, height: el.clientHeight }),
    );
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Device emulation follows the preset, the rotation and the room the pane gives.
  useEffect(() => {
    if (guestId === null) return;
    if (!device || !fit) {
      void window.api?.browser?.device(guestId, null);
      return;
    }
    void window.api?.browser?.device(guestId, {
      width: rotated ? device.height : device.width,
      height: rotated ? device.width : device.height,
      scale: device.scale,
      mobile: device.mobile,
      // Scaled by CSS here, so captures and picks stay in page pixels.
      zoom: 1,
    });
  }, [guestId, device, rotated, fit?.zoom]); // eslint-disable-line react-hooks/exhaustive-deps

  // Page zoom goes through main, which keeps it across navigations (Chromium
  // zooms per origin) and scales pick crops by it. A fresh guest (a remount)
  // gets the tab's level again.
  useEffect(() => {
    if (guestId === null) return;
    void window.api?.browser?.zoom?.(guestId, pageZoom);
  }, [guestId, pageZoom]);

  const navigate = useCallback(
    (input: string): boolean => {
      const target = addressToUrl(input);
      if (!target) return false;
      load(target);
      return true;
    },
    [load],
  );

  // --- picking ------------------------------------------------------------

  // `chain`: elements added by ⇧-click in a row. The picker runs in the page,
  // so a page could answer `more` forever - stop after a human-sized run
  // (review, 2026-10-06).
  const runPick = useCallback(async (): Promise<void> => {
    for (let chain = 0; ; chain++) {
      const id = guestIdRef.current;
      if (id === null || !sessionId) return;
      setPicking(true);
      setDraft(null);
      setNotice(null);
      webviewRef.current?.focus();
      let res: Awaited<ReturnType<NonNullable<typeof window.api.browser>['pick']>> | undefined;
      try {
        res = await window.api?.browser?.pick(id);
      } catch {
        res = { error: 'Could not read that element.' };
      } finally {
        setPicking(false);
      }
      if (!res) return;
      if ('error' in res) {
        setNotice(res.error);
        return;
      }
      if (res.element.more) {
        // ⇧-click: straight into the review, keep picking.
        addBrowserReviewItem(sessionId, {
          id: newReviewItemId(),
          kind: 'element',
          element: res.element,
          image: res.image,
          comment: '',
        });
        if (chain + 1 >= MAX_PICK_CHAIN) {
          setNotice(`Added ${MAX_PICK_CHAIN} elements - pick again to add more.`);
          return;
        }
        continue;
      }
      setDraftState({ sending: false, error: null });
      setDraftText('');
      setDraft(res);
      return;
    }
  }, [sessionId]);

  const togglePick = useCallback(() => {
    const id = guestIdRef.current;
    if (id === null) return;
    if (picking) void window.api?.browser?.cancelPick(id);
    else void runPick();
  }, [picking, runPick]);

  // Stop picking when the tab is hidden or closed.
  useEffect(() => {
    if (!active && picking && guestIdRef.current !== null)
      void window.api?.browser?.cancelPick(guestIdRef.current);
  }, [active, picking]);

  const elementItem = (p: Pick, comment: string) => ({
    id: newReviewItemId(),
    kind: 'element' as const,
    element: p.element,
    image: p.image,
    comment,
  });

  // The page navigated (the agent reloading or moving on while the user
  // writes): keep the box over the same page, else file the comment in the
  // review - never drop what was typed (draft-navigation.ts).
  const onDraftNavigate = (newUrl: string): void => {
    if (!draft || draftState.sending) return;
    if (draftOnNavigate(draft.element.url, newUrl) === 'keep') return;
    if (sessionId) {
      addBrowserReviewItem(sessionId, elementItem(draft, draftText));
      setNotice('The page changed - your comment is in the review.');
    }
    setDraft(null);
  };
  useEffect(() => {
    onDraftNavigateRef.current = onDraftNavigate;
  });

  const addDraft = (comment: string): void => {
    if (!draft || !sessionId) return;
    addBrowserReviewItem(sessionId, elementItem(draft, comment));
    setDraft(null);
  };

  const sendDraft = async (comment: string, all: boolean): Promise<void> => {
    if (!draft || !sessionId) return;
    setDraftState({ sending: true, error: null });
    if (all) {
      addBrowserReviewItem(sessionId, elementItem(draft, comment));
      setDraft(null);
      void sendBrowserReview(sessionId, layoutRef.current, cwd, { device: deviceLabel });
      return;
    }
    const res = await sendBrowserItem(
      sessionId,
      layoutRef.current,
      elementItem(draft, comment),
      cwd,
      {
        device: deviceLabel,
      },
    );
    if ('ok' in res) setDraft(null);
    else setDraftState({ sending: false, error: res.error });
  };

  // The review's markers on this page: numbered by their place in the review.
  const markerKey = useMemo(() => {
    const page = url.split(/[?#]/)[0];
    return JSON.stringify(
      review.items
        .map((item, i) =>
          item.kind === 'element' && item.element.url === page
            ? {
                n: i + 1,
                selector: item.element.selector,
                ...(item.element.frameUrl ? { frame: item.element.frameUrl } : {}),
              }
            : null,
        )
        .filter(Boolean),
    );
  }, [review.items, url]);
  useEffect(() => {
    if (guestId === null || !isPage) return;
    void window.api?.browser?.markers(guestId, JSON.parse(markerKey));
  }, [guestId, markerKey, isPage, loading]);

  // --- screenshot / console ---------------------------------------------------

  const screenshot = async (copyOnly: boolean): Promise<void> => {
    const id = guestIdRef.current;
    if (id === null) return;
    const image = await window.api?.browser?.capture(id);
    // Pasted into a data: URL - only ever the base64 string.
    if (typeof image !== 'string' || !image) {
      setNotice('Could not capture this page.');
      return;
    }
    if (copyOnly || !sessionId) {
      try {
        const blob = await (await fetch(`data:image/png;base64,${image}`)).blob();
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        setNotice('Screenshot copied.');
      } catch {
        setNotice('Could not copy the screenshot.');
      }
      return;
    }
    addBrowserReviewItem(sessionId, {
      id: newReviewItemId(),
      kind: 'screenshot',
      url: stripUrl(url),
      title: tab.title,
      image,
      comment: '',
    });
  };

  const sendConsole = (): void => {
    if (!sessionId) return;
    const lines = consoleLines.filter((l) => l.level === 'error');
    if (lines.length === 0) return;
    addBrowserReviewItem(sessionId, {
      id: newReviewItemId(),
      kind: 'console',
      url: stripUrl(url),
      lines,
      comment: '',
    });
    setConsoleOpen(false);
  };

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 3500);
    return () => clearTimeout(t);
  }, [notice]);

  // --- registry ---------------------------------------------------------------

  useEffect(
    () =>
      registerBrowserTab(tab.id, {
        navigate: (u) => load(u),
        guestId: () => guestIdRef.current,
        togglePick: () => togglePick(),
        reload: () => reloadGuest(),
        focusAddress: () => setFocusAddress((n) => n + 1),
        focusPage: () => webviewRef.current?.focus(),
        setDevice: (id) => {
          setDeviceId(id);
          setRotated(false);
        },
      }),
    [tab.id, load, togglePick, reloadGuest],
  );
  useEffect(() => {
    setBrowserTabFocused(tab.id, active);
    return () => setBrowserTabFocused(tab.id, false);
  }, [tab.id, active]);

  // --- layout -----------------------------------------------------------------

  const sessionPtys = useMemo(() => shellPtyIds(layout), [layout]);
  const serverMap = useServers();
  const servers = sessionServers(serverMap, sessionPtys, sessionId);

  // A tab restored onto a forwarded server's local port (a relaunch): once its terminal
  // announces the server again, re-open the forward
  // on the port it had - the user opened it before - and reload. Once per
  // tab; a port the forward cannot get back is left to the chip.
  const restoreTried = useRef(false);
  useEffect(() => {
    if (restoreTried.current) return;
    // Opened in this tab's life: a later Stop (Settings › Hosts › Forwards)
    // is the user's, and must not be undone by re-opening it here.
    if (openForwardAt(url)) {
      restoreTried.current = true;
      return;
    }
    const server = restoredServerFor(url);
    if (!server) return;
    restoreTried.current = true;
    void resolveServerUrl(server.url).then((local) => {
      if (local && originOf(local) === originOf(url)) load(url);
    });
  }, [serverMap, url, load]);

  /** On-screen px per page CSS px: the device fit times the page zoom. */
  const overlayScale = (fit?.zoom ?? 1) * pageZoom;

  /** A rect in page CSS px, placed over the page (device zoom, page zoom and offsets). */
  const placeOverPage = (r: { x: number; y: number; width: number; height: number }) => {
    const root = rootRef.current?.getBoundingClientRect();
    const host = hostRef.current?.getBoundingClientRect();
    if (!root || !host) return null;
    const z = overlayScale;
    return {
      left: host.left - root.left + r.x * z,
      top: host.top - root.top + r.y * z,
      width: r.width * z,
      height: r.height * z,
    };
  };

  const composerStyle = ((): CSSProperties => {
    if (!draft) return {};
    const root = rootRef.current?.getBoundingClientRect();
    const host = hostRef.current?.getBoundingClientRect();
    if (!root || !host) return { left: 8, top: 48, width: 360 };
    const z = overlayScale;
    const r = screenRect(draft.element);
    const width = Math.min(420, root.width - 16);
    const left = Math.max(8, Math.min(host.left - root.left + r.x * z, root.width - width - 8));
    let top = host.top - root.top + (r.y + r.height) * z + 6;
    if (top + COMPOSER_HEIGHT > root.height - 8)
      top = Math.max(48, host.top - root.top + r.y * z - COMPOSER_HEIGHT - 6);
    return { left, top, width };
  })();

  return (
    <div
      ref={rootRef}
      className="relative flex size-full flex-col bg-background"
      onPointerDown={() => onActivateRef.current()}
      // ⌘R / ⌘L with focus on the tab's own controls (the address bar, the
      // composer); with focus in the page, main hands them over instead
      // (review, 2026-10-06).
      onKeyDown={(e) => {
        const mod = navigator.platform.startsWith('Mac') ? e.metaKey : e.ctrlKey;
        if (!mod || e.shiftKey || e.altKey) return;
        if (e.code === 'KeyR') {
          e.preventDefault();
          if (failed) load(failed.url);
          else reloadGuest();
        } else if (e.code === 'KeyL') {
          e.preventDefault();
          setFocusAddress((n) => n + 1);
        }
      }}
    >
      <BrowserToolbar
        url={hasPage ? url : ''}
        originLabel={forwardLabel}
        loading={loading}
        canGoBack={nav.back}
        canGoForward={nav.forward}
        isPage={isPage}
        device={device}
        picking={picking}
        errorCount={consoleLines.filter((l) => l.level === 'error').length}
        focusAddressToken={focusAddress}
        onBack={() => guestCall(webviewRef.current, readyRef.current, (wv) => wv.goBack())}
        onForward={() => guestCall(webviewRef.current, readyRef.current, (wv) => wv.goForward())}
        onReload={() => (failed ? load(failed.url) : reloadGuest())}
        onStop={() => guestCall(webviewRef.current, readyRef.current, (wv) => wv.stop())}
        onNavigate={navigate}
        onDevice={(id) => {
          setDeviceId(id);
          setRotated(false);
        }}
        onRotate={() => setRotated((r) => !r)}
        onTogglePick={togglePick}
        onScreenshot={(copy) => void screenshot(copy)}
        onConsole={() => setConsoleOpen((o) => !o)}
        onDevTools={() =>
          guestIdRef.current !== null && void window.api?.browser?.devtools(guestIdRef.current)
        }
        onOpenExternal={() => window.open(url)}
        onCopyUrl={() => void navigator.clipboard.writeText(url)}
        onClearData={() => {
          void window.api?.browser?.clearData().then(() => reloadGuest());
        }}
      />
      <AgentStrip tabId={tab.id} />
      <div
        ref={stageRef}
        className={cn(
          'relative flex min-h-0 flex-1 flex-col',
          fit && 'items-center justify-center gap-2.5 bg-background',
        )}
      >
        <div
          className={cn(
            'flex',
            fit
              ? 'shrink-0 overflow-hidden rounded-[14px] border border-border-strong'
              : 'size-full',
          )}
          style={fit ? { width: fit.width, height: fit.height } : undefined}
        >
          {/* The page lays out at the device's size and is scaled to fit -
              device emulation's own scale does not apply to a webview guest.
              This element never moves in the tree (see the file comment). */}
          <div
            ref={hostRef}
            className="flex shrink-0"
            style={
              fit && device
                ? {
                    width: rotated ? device.height : device.width,
                    height: rotated ? device.width : device.height,
                    transform: `scale(${fit.zoom})`,
                    transformOrigin: '0 0',
                  }
                : { width: '100%', height: '100%' }
            }
          />
        </div>
        {fit && device && (
          <div className="flex items-center gap-2">
            <span className="font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
              {rotated
                ? `${device.height} × ${device.width}`
                : `${device.width} × ${device.height}`}{' '}
              · {Math.round(fit.zoom * 100)}%
            </span>
            <button
              type="button"
              aria-label="Rotate"
              title="Rotate"
              onClick={() => setRotated((r) => !r)}
              className="text-foreground-muted hover:text-foreground"
            >
              <RotateCcwSquare className="size-3.5" />
            </button>
          </div>
        )}
        {picking && (
          // Floats over the page instead of pushing it down: the page must
          // not move under the pointer the moment picking starts.
          <div className="pointer-events-none absolute bottom-3 left-1/2 z-10 flex max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-2 rounded-md border border-border bg-surface-elevated px-3 py-1.5 shadow-md">
            <span className="size-1.5 shrink-0 rounded-full bg-primary" />
            <span className="shrink-0 text-[length:calc(12px*var(--ui-font-scale,1))] font-medium text-foreground">
              Click an element to select it
            </span>
            <span className="min-w-0 truncate text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground-subtle">
              ⇧-click adds more · ↑ ↓ parent / child · Esc stops
            </span>
          </div>
        )}
        {isPage && !failed && (
          <BrowserZoomControl
            zoom={pageZoom}
            stage={stage}
            onZoom={(dir) => setPageZoom((z) => stepZoom(z, dir))}
            onReset={() => setPageZoom(1)}
          />
        )}
        {!hasPage && (
          <div className="absolute inset-0">
            <NewTabPage
              servers={servers}
              // A remote server not opened yet is forwarded first.
              onOpen={(u) => void resolveServerUrl(u).then((url) => url && load(url))}
            />
          </div>
        )}
        {failed && (
          <div className="absolute inset-0">
            <LoadFailedPage
              url={failed.url}
              description={failed.description}
              onRetry={() => load(failed.url)}
              onOpenTerminal={() => addTerminal()}
            />
          </div>
        )}
      </div>
      {sessionId && (
        <BrowserReviewBar
          sessionId={sessionId}
          getLayout={() => layoutRef.current}
          agentFolder={cwd}
          device={deviceLabel}
          pageUrl={url}
        />
      )}
      <AgentMarker tabId={tab.id} place={placeOverPage} />
      <OriginPrompt tabId={tab.id} />
      {draft && active && (
        <ElementComposer
          key={draft.element.selector + draft.element.rect.y}
          element={draft.element}
          style={composerStyle}
          sending={draftState.sending}
          error={draftState.error}
          onAdd={addDraft}
          onSend={(c) => void sendDraft(c, false)}
          onSendAll={(c) => void sendDraft(c, true)}
          text={draftText}
          onText={setDraftText}
          onClose={() => setDraft(null)}
          onOpenSource={(() => {
            const source = draft.element.source;
            const path = source ? sourceFilePath(source.file, cwd) : null;
            if (!source || !path) return undefined;
            return () => {
              requestEditorReveal(path, { line: source.line, column: source.column });
              openFile(path, sourcePlacement(layoutRef.current, tab.id) ?? {});
            };
          })()}
        />
      )}
      {consoleOpen && active && (
        <ConsolePopover
          lines={consoleLines}
          onSend={sendConsole}
          onClear={() => setConsoleLines([])}
          onClose={() => setConsoleOpen(false)}
        />
      )}
      {notice && (
        <div className="pointer-events-none absolute bottom-14 left-1/2 z-30 -translate-x-1/2 rounded-md border border-border bg-surface-elevated px-3 py-1.5 text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground shadow-md">
          {notice}
        </div>
      )}
    </div>
  );
}
