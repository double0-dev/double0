import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  AppWindow,
  Power,
  SquareDashedMousePointer,
  SlidersHorizontal,
  ArrowLeft,
  Camera,
  ChevronDown,
  Circle,
  Lock,
  RefreshCw,
  ScrollText,
  Smartphone,
  Square,
  Volume1,
  Volume2,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';
import { isMac } from '@renderer/lib/settings/keyboard-shortcuts';
import { registerEditorFocus } from '@renderer/lib/workspace/surface-focus';
import { cn } from '@renderer/lib/utils';
import type { DeviceAttachWire } from '../../preload/devices';
import { deviceKeyAction, heldModifiers, hidUsage } from './device-keys';
import { fitScreen, mirrorPoint, toDevicePoint, wheelSwipe } from './device-input';
import { DeviceLogsPanel } from './device-logs-panel';
import { DevicePicker } from './device-picker';
import { useDeviceList } from './device-list';
import { startDeviceStream, type StreamStatus } from './device-stream';
import { setDeviceOfTab, useDeviceOfTab } from './device-tabs';
import { WorkspaceLayoutContext } from '@renderer/lib/workspace/layout-context';
import { DevicePickCard, DevicePickOverlay } from './device-pick-ui';
import { DeviceTools, type DeviceTool } from './device-toolbar';
import { useDevicePick } from './device-pick-state';
import {
  acceptsDeviceDrag,
  deviceDropPaths,
  deviceTakesText,
  dropDoneText,
  planDeviceDrop,
} from './device-drop';
import { EXPLORER_DRAG_MIME } from '@renderer/lib/terminal/file-drop';

const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';
const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';

/** What stays in the toolbar longest when the pane is narrow; the rest goes behind "⋮". */
const TOOL_PRIORITY = [
  'back',
  'home',
  'logs',
  'select',
  'screenshot',
  'app-switcher',
  'apps',
  'settings',
  'lock',
  'volume-down',
  'volume-up',
];

const BUTTON_ICONS: Record<string, { icon: typeof Circle; label: string }> = {
  back: { icon: ArrowLeft, label: 'Back' },
  home: { icon: Circle, label: 'Home' },
  'app-switcher': { icon: Square, label: 'Recent apps' },
  lock: { icon: Lock, label: 'Lock' },
  'volume-down': { icon: Volume1, label: 'Volume down' },
  'volume-up': { icon: Volume2, label: 'Volume up' },
};

type Attach = DeviceAttachWire | { error: string } | null;

/**
 * One device tab: the device picker until a device is chosen, then its live
 * screen with touch, keys, paste and the toolbar, and the log panel under it.
 */
export function DeviceView({
  tabId,
  sessionId,
  shown,
  active,
  onActivatePane,
}: {
  tabId: string;
  sessionId: string | null;
  cwd: string | null;
  shown: boolean;
  active: boolean;
  onActivatePane: () => void;
}) {
  const deviceId = useDeviceOfTab(tabId);
  const api = window.api?.devices;
  const devices = useDeviceList();
  const device = devices.list.find((d) => d.id === deviceId) ?? null;
  const [attach, setAttach] = useState<Attach>(null);
  const [preparing, setPreparing] = useState<string | null>(null);
  const [status, setStatus] = useState<StreamStatus>({ state: 'connecting' });
  const [frame, setFrame] = useState<{ width: number; height: number } | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  // Nullable: a window with no workspace around the tab has no agent to send to.
  const workspaceLayout = useContext(WorkspaceLayoutContext)?.layout ?? null;
  const [note, setNote] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [starting, setStarting] = useState(false);
  /** The user shut the device down from this tab: it stays off until Start. */
  const [stoppedHere, setStoppedHere] = useState(false);
  const devicesRef = useRef(devices.list);
  devicesRef.current = devices.list;
  const areaRef = useRef<HTMLDivElement>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [area, setArea] = useState({ width: 0, height: 0 });
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [toolbarWidth, setToolbarWidth] = useState(1_000);
  useEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setToolbarWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  });

  // The helper compiles on first use; say so instead of a blank screen.
  useEffect(() => api?.onPreparing((_p, line) => setPreparing(line)), [api]);

  // Attach (and hand the device to this session) once a device is chosen.
  useEffect(() => {
    setAttach(null);
    setFrame(null);
    if (!deviceId || !sessionId || !api) return;
    let live = true;
    // A stopped device starts first (picked from the toolbar's list, or
    // shut down since the tab last showed it); the first picker already
    // booted its pick, the toolbar's list does not.
    const stopped = (state: string | undefined): boolean =>
      state === 'shutdown' || state === 'offline';
    const boot = async (): Promise<{ error: string } | null> => {
      setStarting(true);
      const r = await api.boot(deviceId);
      if (live) setStarting(false);
      return 'error' in r ? { error: r.error } : null;
    };
    void (async () => {
      if (stopped(devicesRef.current.find((d) => d.id === deviceId)?.state)) {
        const failed = await boot();
        if (failed) return live && setAttach(failed);
      }
      let r = await api.attach(sessionId, deviceId);
      // The list had not loaded (or was stale): main says it is not running.
      if ('error' in r && r.code === 'ENOTRUNNING' && live) {
        const failed = await boot();
        if (failed) return live && setAttach(failed);
        r = await api.attach(sessionId, deviceId);
      }
      if (live) setAttach('error' in r ? { error: r.error } : r);
    })();
    return () => {
      live = false;
    };
  }, [deviceId, sessionId, api, attempt]);

  // The session lets the device go when the tab goes (closed) or shows another one.
  useEffect(() => {
    if (!deviceId || !sessionId) return;
    return () => void api?.release(sessionId, deviceId);
  }, [deviceId, sessionId, api]);

  // The tab the user clicks makes its device the session's active one.
  useEffect(() => {
    if (active && deviceId && sessionId && attach && !('error' in attach))
      void api?.activate(sessionId, deviceId);
  }, [active, deviceId, sessionId, attach, api]);

  const attached = attach && !('error' in attach) ? attach : null;

  // The stream runs only while the tab shows (a hidden tab costs nothing).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!shown || !attached || !deviceId || !canvas) return;
    return startDeviceStream(deviceId, canvas, setStatus, (width, height) =>
      setFrame({ width, height }),
    );
  }, [shown, attached, deviceId]);

  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() =>
      setArea({ width: el.clientWidth, height: el.clientHeight }),
    );
    ro.observe(el);
    return () => ro.disconnect();
  }, [attached]);

  // The focus walk and a click on the tab focus the screen (it takes the keys).
  useEffect(
    () => registerEditorFocus(tabId, () => screenRef.current?.focus({ preventScroll: true })),
    [tabId],
  );

  const flash = useCallback((text: string) => {
    setNote(text);
    window.setTimeout(() => setNote((n) => (n === text ? null : n)), 4_000);
  }, []);

  const aspect =
    frame ?? (attached ? { width: attached.pixelWidth, height: attached.pixelHeight } : null);
  const size = aspect ? fitScreen(area, aspect) : { width: 0, height: 0 };

  // ---- input -------------------------------------------------------------
  const pointerDown = useRef(false);
  /** ⌥-drag on a device that takes two fingers: a pinch around the centre. */
  const pinching = useRef(false);
  // The second finger, mirrored through the screen's centre (device-input.ts).
  const send = (phase: 'down' | 'move' | 'up', p: { x: number; y: number }): void => {
    if (!deviceId) return;
    if (pinching.current) api?.pinch(deviceId, phase, p, mirrorPoint(p));
    else api?.touch(deviceId, phase, p.x, p.y);
  };
  const lastMove = useRef<{ x: number; y: number } | null>(null);
  const moveRaf = useRef(0);
  const wheel = useRef({ dx: 0, dy: 0, timer: 0 });

  const box = (): DOMRect | null => canvasRef.current?.getBoundingClientRect() ?? null;
  const canInput = !!attached?.capabilities.input && !!deviceId;
  // "Select element": hover shows the element under the pointer, a click
  // picks it for the agent - no touch reaches the device meanwhile.
  const pick = useDevicePick({
    deviceId,
    deviceName: device?.name ?? null,
    sessionId,
    canvas: () => canvasRef.current,
    layout: () => workspaceLayout,
    onError: (t: string) => flash(t),
  });

  const onPointerDown = (e: React.PointerEvent): void => {
    onActivatePane();
    screenRef.current?.focus({ preventScroll: true });
    if (pick.picking) {
      const b0 = box();
      const at = b0 && toDevicePoint(e.clientX, e.clientY, b0);
      if (at && e.button === 0) pick.select(at);
      return;
    }
    if (!canInput || e.button !== 0) return;
    const b = box();
    const p = b && toDevicePoint(e.clientX, e.clientY, b);
    if (!p || !deviceId) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    pointerDown.current = true;
    pinching.current = e.altKey && !!attached?.capabilities.pinch;
    send('down', p);
  };
  const onPointerMove = (e: React.PointerEvent): void => {
    if (pick.picking) {
      const b0 = box();
      pick.hover(b0 && toDevicePoint(e.clientX, e.clientY, b0));
      return;
    }
    if (!pointerDown.current || !deviceId) return;
    const b = box();
    lastMove.current = b && toDevicePoint(e.clientX, e.clientY, b, true);
    // One move per animation frame: the device cannot use more.
    if (moveRaf.current) return;
    moveRaf.current = requestAnimationFrame(() => {
      moveRaf.current = 0;
      const p = lastMove.current;
      if (p && pointerDown.current) send('move', p);
    });
  };
  const onPointerUp = (e: React.PointerEvent): void => {
    if (!pointerDown.current || !deviceId) return;
    pointerDown.current = false;
    const b = box();
    const p = (b && toDevicePoint(e.clientX, e.clientY, b, true)) ?? { x: 0.5, y: 0.5 };
    send('up', p);
    pinching.current = false;
  };
  const onWheel = (e: React.WheelEvent): void => {
    if (!canInput || !deviceId) return;
    const w = wheel.current;
    w.dx += e.deltaX;
    w.dy += e.deltaY;
    window.clearTimeout(w.timer);
    // One swipe per scroll gesture, once the wheel rests.
    w.timer = window.setTimeout(() => {
      const b = box();
      const s = b && wheelSwipe(w.dx, w.dy, b);
      w.dx = 0;
      w.dy = 0;
      if (s) void api?.swipe(deviceId, s.from, s.to, 200);
    }, 120);
  };

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (pick.picking && e.key === 'Escape') {
      e.preventDefault();
      pick.stop();
      return;
    }
    if (pick.picking) return;
    if (!deviceId || !canInput) return;
    const action = deviceKeyAction(e, isMac);
    if (action === 'app' || action === 'ignore') return;
    e.preventDefault();
    e.stopPropagation();
    if (action === 'paste') {
      void navigator.clipboard
        .readText()
        .then((text) => (text ? api?.paste(deviceId, text) : null))
        .then((r) => r && 'error' in r && flash(r.error));
      return;
    }
    const usage = hidUsage(e.code);
    if (usage === null) return;
    const mods = heldModifiers(e);
    for (const m of mods) api?.key(deviceId, m, true);
    api?.key(deviceId, usage);
    for (const m of [...mods].reverse()) api?.key(deviceId, m, false);
    if (action === 'copy') {
      // The device copied: bring its clipboard to this computer's.
      window.setTimeout(() => {
        void api?.copy(deviceId).then((r) => {
          if ('text' in r && r.text) void navigator.clipboard.writeText(r.text);
        });
      }, 400);
    }
  };

  // ---- toolbar actions ---------------------------------------------------
  const shutDown = async (): Promise<void> => {
    if (!deviceId) return;
    setStoppedHere(true);
    setAttach(null);
    const r = await api?.shutdown(deviceId);
    if (r && 'error' in r) {
      setStoppedHere(false);
      flash(r.error);
      setAttempt((n) => n + 1);
    }
  };
  const press = (name: string): void => {
    if (deviceId) void api?.button(deviceId, name).then((r) => 'error' in r && flash(r.error));
  };
  const screenshot = async (): Promise<void> => {
    if (!deviceId) return;
    const r = await api?.screenshot(deviceId);
    if (!r || 'error' in r) return flash(r?.error ?? 'No screenshot');
    const bytes = Uint8Array.from(atob(r.png), (c) => c.charCodeAt(0));
    try {
      await navigator.clipboard.write([
        new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) }),
      ]);
      flash('Screenshot copied');
    } catch {
      flash('Could not copy the screenshot');
    }
  };

  // ---- files dropped on the screen ---------------------------------------
  // An app build installs, photos and videos go to the library; main reads
  // the files from their paths (device-drop.ts).
  const [dropping, setDropping] = useState(false);
  const onDragOver = (e: React.DragEvent<HTMLDivElement>): void => {
    if (!attached || !acceptsDeviceDrag(e.dataTransfer?.types)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!dropping) setDropping(true);
  };
  const onDragLeave = (e: React.DragEvent<HTMLDivElement>): void => {
    const next = e.relatedTarget;
    if (next instanceof Node && e.currentTarget.contains(next)) return;
    setDropping(false);
  };
  const onDrop = (e: React.DragEvent<HTMLDivElement>): void => {
    setDropping(false);
    if (!attached || !deviceId || !acceptsDeviceDrag(e.dataTransfer?.types)) return;
    e.preventDefault();
    const pathOf = window.api?.files?.pathOf;
    const paths = deviceDropPaths({
      explorer: e.dataTransfer.getData(EXPLORER_DRAG_MIME),
      osPaths: pathOf ? Array.from(e.dataTransfer.files, (f) => pathOf(f)) : [],
    });
    const platform = deviceId.startsWith('android:') ? 'android' : 'ios';
    const plan = paths ? planDeviceDrop(paths, platform) : null;
    if (!plan || (plan.install.length === 0 && plan.media.length === 0)) {
      flash(paths ? deviceTakesText(platform) : 'Only files on this computer can go to a device');
      return;
    }
    void (async () => {
      flash(plan.install.length ? 'Installing…' : 'Adding…');
      for (const path of plan.install) {
        const r = await api?.install(deviceId, path);
        if (!r || 'error' in r) return flash(r?.error ?? 'Could not install');
      }
      if (plan.media.length) {
        const r = await api?.addMedia(deviceId, plan.media);
        if (!r || 'error' in r) return flash(r?.error ?? 'Could not add the files');
      }
      flash(dropDoneText(plan));
    })();
  };

  const tools: DeviceTool[] = [
    ...(attached?.capabilities.buttons ?? []).flatMap((b): DeviceTool[] => {
      const meta = BUTTON_ICONS[b];
      return meta
        ? [
            {
              key: b,
              label: meta.label,
              icon: meta.icon,
              onClick: () => press(b),
              disabled: !canInput,
            },
          ]
        : [];
    }),
    ...(attached
      ? [
          { key: 'apps', label: 'Apps', icon: AppWindow, menu: 'apps' as const },
          {
            key: 'settings',
            label: 'Device settings',
            icon: SlidersHorizontal,
            menu: 'settings' as const,
          },
        ]
      : []),
    {
      key: 'select',
      label: pick.picking ? 'Stop selecting (Esc)' : 'Select element',
      icon: SquareDashedMousePointer,
      onClick: pick.toggle,
      lit: pick.picking,
      disabled: !attached || !attached.capabilities.tree,
    },
    {
      key: 'screenshot',
      label: 'Copy a screenshot',
      icon: Camera,
      onClick: () => void screenshot(),
      disabled: !attached,
    },
    {
      key: 'logs',
      label: 'Logs',
      icon: ScrollText,
      onClick: () => setLogsOpen((o) => !o),
      lit: logsOpen,
      disabled: !attached,
    },
  ];

  if (!deviceId) {
    return (
      <DevicePicker
        devices={devices}
        onPick={(id) => setDeviceOfTab(tabId, id)}
        onActivatePane={onActivatePane}
      />
    );
  }

  const name = device?.name ?? deviceId.replace(/^(ios|android):/, '');

  return (
    <div className="flex size-full flex-col" onPointerDown={onActivatePane}>
      <div
        ref={toolbarRef}
        className="@container flex h-10 shrink-0 items-center gap-1 border-b border-border bg-surface px-2"
      >
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={cn(
                'flex h-7 min-w-[7rem] shrink items-center gap-1.5 rounded-md px-2 text-foreground hover:bg-muted',
                TEXT_12,
              )}
            >
              <Smartphone className="size-[13px] shrink-0 text-foreground-subtle" />
              <span className="truncate font-medium">{name}</span>
              {device?.os && (
                // The OS gives way first in a narrow pane: the name stays readable.
                <span className="hidden truncate text-foreground-subtle @[640px]:inline">
                  {device.os}
                </span>
              )}
              <ChevronDown className="size-3 shrink-0 text-foreground-subtle" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-[60vh] min-w-[240px] overflow-y-auto">
            {(['ios', 'android'] as const).map((p) => {
              const list = devices.list.filter((d) => d.platform === p);
              if (!list.length) return null;
              return (
                <div key={p}>
                  <DropdownMenuLabel className="text-foreground-subtle">
                    {p === 'ios' ? 'iOS simulators' : 'Android'}
                  </DropdownMenuLabel>
                  {list.map((d) => (
                    <DropdownMenuItem key={d.id} onSelect={() => setDeviceOfTab(tabId, d.id)}>
                      <span className="flex-1 truncate">{d.name}</span>
                      <span className={cn('text-foreground-subtle', TEXT_11)}>
                        {d.state === 'booted' ? 'running' : d.os}
                      </span>
                    </DropdownMenuItem>
                  ))}
                </div>
              );
            })}
            <DropdownMenuSeparator />
            {device && !device.physical && device.state === 'booted' && (
              <DropdownMenuItem onSelect={() => void shutDown()}>
                <Power className="size-3.5 text-foreground-muted" />
                Shut down {device.name}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => setDeviceOfTab(tabId, null)}>
              Choose another…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="flex-1" />
        <DeviceTools
          tools={tools}
          priority={TOOL_PRIORITY}
          width={toolbarWidth}
          deviceId={deviceId}
          flash={flash}
        />
      </div>

      <div
        ref={areaRef}
        className="relative min-h-0 flex-1 bg-background"
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {stoppedHere ? (
          <CenterNote
            title={`${name} is shut down`}
            action={{
              label: 'Start',
              onClick: () => {
                setStoppedHere(false);
                setAttempt((n) => n + 1);
              },
            }}
          />
        ) : attach && 'error' in attach ? (
          <CenterNote
            title={`Could not open ${name}`}
            body={attach.error}
            action={{ label: 'Try again', onClick: () => setAttempt((n) => n + 1) }}
          />
        ) : !attached ? (
          <CenterNote
            title={preparing ?? (starting ? `Starting ${name}…` : `Connecting to ${name}…`)}
            body={
              preparing
                ? 'This happens once per Xcode version and takes a few seconds.'
                : starting
                  ? 'An emulator takes up to a minute to start, without a window of its own.'
                  : undefined
            }
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center">
            <div
              ref={screenRef}
              tabIndex={0}
              role="application"
              aria-label={`${name} screen`}
              onKeyDown={onKeyDown}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onWheel={onWheel}
              className="relative overflow-hidden rounded-[18px] bg-black shadow-lg outline-none ring-border focus-visible:ring-2 [&[data-focus-mode=keyboard]]:ring-2"
              style={{ width: size.width, height: size.height, touchAction: 'none' }}
            >
              <canvas ref={canvasRef} className="block size-full" />
              <DevicePickOverlay pick={pick} />
              {status.state !== 'live' && (
                <div
                  className={cn(
                    'absolute inset-0 flex items-center justify-center text-white/70',
                    TEXT_12,
                  )}
                >
                  {status.state === 'error' ? status.message : 'Waiting for the screen…'}
                </div>
              )}
            </div>
          </div>
        )}
        {attached?.inputNote && (
          <div
            className={cn(
              'absolute bottom-2 left-2 right-2 rounded-md bg-muted px-2 py-1 text-foreground-muted',
              TEXT_11,
            )}
          >
            {attached.inputNote}
          </div>
        )}
        {dropping && (
          <div
            data-testid="device-drop-target"
            className={cn(
              'pointer-events-none absolute inset-2 flex items-end justify-center rounded-lg border-2 border-dashed border-primary bg-primary/10 pb-3 text-foreground',
              TEXT_12,
            )}
          >
            {deviceId.startsWith('android:')
              ? 'Drop to install the .apk or add photos and videos'
              : 'Drop to install the app or add photos and videos'}
          </div>
        )}
        {note && (
          <div
            role="status"
            className={cn(
              'absolute left-1/2 top-2 -translate-x-1/2 rounded-md bg-muted px-2.5 py-1 text-foreground shadow',
              TEXT_12,
            )}
          >
            {note}
          </div>
        )}
      </div>
      <DevicePickCard pick={pick} />
      {logsOpen && attached && <DeviceLogsPanel deviceId={deviceId} />}
    </div>
  );
}

function CenterNote({
  title,
  body,
  action,
}: {
  title: string;
  body?: string;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
      <div className={cn('font-medium text-foreground', TEXT_12)}>{title}</div>
      {body && (
        <div className={cn('max-w-md whitespace-pre-wrap text-foreground-muted', TEXT_12)}>
          {body}
        </div>
      )}
      {action && (
        <button
          type="button"
          onClick={action.onClick}
          className={cn(
            'mt-1 flex items-center gap-1.5 rounded-md bg-muted px-2.5 py-1 text-foreground hover:bg-muted/70',
            TEXT_12,
          )}
        >
          <RefreshCw className="size-3" />
          {action.label}
        </button>
      )}
    </div>
  );
}
