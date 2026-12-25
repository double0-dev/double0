import {
  useContext,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type Ref,
} from 'react';
import {
  BookmarkCheck,
  BookmarkPlus,
  Apple,
  Bot,
  Braces,
  ExternalLink,
  AppWindow,
  Check,
  ChevronDown,
  ChevronRight,
  Globe,
  Package,
  Pencil,
  Play,
  Plus,
  RotateCw,
  Smartphone,
  Square,
  SquareTerminal,
  Tag,
  Trash2,
} from 'lucide-react';
import {
  detectedCount,
  detectedId,
  isDetectedId,
  savedNameFor,
  useDetectedCommands,
  type DetectedCommand,
  type DetectedGroup,
} from './detected-commands';
import { TerminalView } from '@renderer/routes/_app/-components/workspace/terminal-view';
import { disposePooledTerminal, getPooledTerminal } from '@renderer/lib/terminal/pool';
import { setOneShotCommand } from '@renderer/lib/session/setup';
import { useTerminalTheme } from '@renderer/lib/settings/terminal-settings';
import {
  addProjectCommand,
  removeProjectCommand,
  reorderProjectCommand,
  savedCommandLabel,
  updateProjectCommand,
  useProjectCommands,
  type ProjectCommand,
} from './saved-commands';
import { confirmDialog } from '@renderer/components/ui/confirm-dialog';
import { DndContext, DragOverlay, closestCenter } from '@dnd-kit/core';
import { SortableContext, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { Sortable } from '@renderer/components/ui/sortable';
import { useSortableList } from '@renderer/lib/use-sortable-list';
import { usePersistedState } from '@renderer/lib/use-persisted-state';
import { registerCommandDockState } from '@renderer/lib/session/bridge';
import type { CommandDockState } from '@renderer/lib/transfer';
import { cn } from '@renderer/lib/utils';
import { addressParts, originOf } from '@renderer/lib/url';
import { resolveServerUrl, trackServers, useServers } from '../browser/servers';
import { browserTab } from '../browser/tabs';
import { WorkspaceLayoutContext } from '@renderer/lib/workspace/layout-context';
import { Checkbox } from '@renderer/components/ui/checkbox';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';
import { TerminalScrollToLatest } from './terminal-scroll-latest';
import { setRunningCommands } from './commands-running';
import { onCommandRunRequest } from './command-run-requests';
import { registerD0Session, type DockRun } from '../d0/d0-bridge';
import { plainArrowStep, stepFocusItem } from '@renderer/lib/workspace/focus-regions';
import { useEdgeResize } from '@renderer/lib/use-edge-resize';
import { deviceRunLine, deviceRunTarget, showDeviceTabActions } from '../devices/device-run';
import { deviceOfTab, setDeviceOfTab } from '../devices/device-tabs';

import {
  DOCK_HEIGHT_KEY,
  DOCK_MAX_HEIGHT,
  DOCK_MIN_HEIGHT,
  LIST_MAX_WIDTH,
  LIST_MIN_WIDTH,
  LIST_WIDTH_KEY,
  decodeHeight,
  decodeListWidth,
} from './dock-size';

/** How long a run `d0` started reads as running before its shell is asked. */
const D0_STARTING_MS = 5000;
/** The time, read only inside the `d0` run handler (never during render). */
const clockMs = (): number => Date.now();

type FormState = { mode: 'closed' } | { mode: 'add' } | { mode: 'edit'; id: string };

// Which list the dock shows: the project's saved commands or the ones its
// folder declares. Per install.
const TAB_KEY = 'double0-commands-tab';
type DockTab = 'saved' | 'detected';
const decodeTab = (raw: string | null): DockTab => (raw === 'detected' ? 'detected' : 'saved');

/**
 * What Run / Stop / Restart act on - a saved command or a detected one. A
 * detected run row on a device carries `device` until the run resolves it.
 */
type Runnable = Pick<ProjectCommand, 'id' | 'name' | 'command' | 'openPreview'> & {
  device?: DetectedCommand['device'];
};

const runnableOf = (cmd: DetectedCommand): Runnable => ({
  id: detectedId(cmd.key),
  name: cmd.name,
  command: cmd.command,
  openPreview: false,
  ...(cmd.device ? { device: cmd.device } : {}),
});

/**
 * The Commands dock: a full-width bottom panel with a saved-command list on the
 * left and a terminal on the right. Each command gets its OWN shell, keyed
 * `commands:<sessionId>:<commandId>`, mounted in a layer (only the selected one is
 * visible) so every command's terminal keeps running while hidden and switching
 * between them is instant.
 *
 * Interaction (for a command WITH a command string): clicking a row only SELECTS
 * (highlights) it - no terminal is opened. Run opens the terminal and runs the
 * command; Stop closes the terminal (kills the shell - not a Ctrl-C, which an
 * agent like Claude Code would ignore); Restart kills it and runs again. A
 * command with NO command string is a plain "blank terminal" entry: it has
 * nothing to run (no Run/Stop/Restart), so clicking it just opens its shell.
 *
 * Nothing is auto-selected/auto-run: a first open shows the command list with an
 * empty terminal pane until the user picks a command. After that, the dock is kept
 * MOUNTED and merely hidden when closed (see workspace-chrome's `contents`/`hidden`
 * wrapper), so toggling it open/closed preserves the exact state - the selected
 * command, every open terminal, its scrollback and its running process - with no
 * teardown, re-run, or replay. State only resets when the session itself is torn
 * down (window close / eviction), where the unmount handler drops the xterms but
 * keeps the shells alive.
 *
 * Commands are scoped to the session's project (`projectId`): each project owns
 * its own list, so switching projects shows a different set, and deleting a
 * project cascades its commands away. A session with no project can't save
 * commands (the list is empty and read-only).
 */
export function CommandsDock({
  sessionId,
  projectId,
  cwd,
  open = true,
  visible = open,
  current = visible,
  initialState,
  onClose,
}: {
  sessionId: string;
  projectId: string | null;
  cwd?: string | null;
  /** Whether the dock is currently shown - published so a tear-off carries it. */
  open?: boolean;
  /**
   * Whether the dock is on screen right now (open, in the session being shown).
   * The running dots are read every 1.2 s while it is.
   */
  visible?: boolean;
  /**
   * The session is the one on screen, the dock open or not: its running state
   * is still read, slower, for the rail's dot. Sessions behind it never poll.
   */
  current?: boolean;
  /** Seed selection + open terminals (a session torn off into this window). */
  initialState?: CommandDockState | null;
  onClose: () => void;
}) {
  const commands = useProjectCommands(projectId);
  const canEdit = projectId != null;
  // Drag a saved row to reorder the project's list (a press that does not
  // move stays a click - select). Off while a row is being edited.
  const commandSort = useSortableList({
    items: commands.map((c) => c.id),
    onReorder: (id, index) => reorderProjectCommand(commands, id, index),
  });
  // First open starts empty (nothing selected) unless this dock was seeded from a
  // torn-off session (initialState). The state then persists for the life of the
  // mount - and the dock stays mounted (just hidden) while closed, so toggling
  // never resets the selection or the open terminals.
  const [selectedId, setSelectedId] = useState<string | null>(
    () => initialState?.selectedId ?? null,
  );
  // Commands whose terminal has been opened; kept mounted so they keep running +
  // updating while another is shown (and while the whole dock is hidden).
  const [mountedIds, setMountedIds] = useState<string[]>(() => initialState?.mountedIds ?? []);
  const [runningMap, setRunningMap] = useState<Record<string, boolean>>({});
  const runningRef = useRef(runningMap);
  runningRef.current = runningMap;
  const [form, setForm] = useState<FormState>({ mode: 'closed' });
  const [formName, setFormName] = useState('');
  const [formCommand, setFormCommand] = useState('');
  const [formPreview, setFormPreview] = useState(false);
  const [height, setHeight] = usePersistedState<number>(DOCK_HEIGHT_KEY, decodeHeight, String);
  const [listWidth, setListWidth] = usePersistedState<number>(
    LIST_WIDTH_KEY,
    decodeListWidth,
    String,
  );
  const { resizing: listResizing, startResize: startListResize } = useEdgeResize({
    min: LIST_MIN_WIDTH,
    max: LIST_MAX_WIDTH,
    onResize: setListWidth,
  });
  const [tab, setTab] = usePersistedState<DockTab>(TAB_KEY, decodeTab, String);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());

  // The folder's own commands, read while the dock is on screen. A detected
  // command whose terminal is open stays listed after its script goes away
  // (renamed, deleted) until it is stopped - `known` remembers it.
  const detected = useDetectedCommands(cwd, visible);
  const known = useRef(new Map<string, Runnable>());
  const detectedById = new Map<string, Runnable>();
  for (const g of detected.groups) {
    for (const c of g.commands) {
      const r = runnableOf(c);
      detectedById.set(r.id, r);
      known.current.set(r.id, r);
    }
  }
  const goneIds = detected.loaded
    ? mountedIds.filter((id) => isDetectedId(id) && !detectedById.has(id) && known.current.has(id))
    : [];
  const findRunnable = (id: string | null): Runnable | null => {
    if (!id) return null;
    if (isDetectedId(id)) return detectedById.get(id) ?? known.current.get(id) ?? null;
    return commands.find((c) => c.id === id) ?? null;
  };
  const savedCommandLines = new Set(commands.map((c) => c.command.trim()));

  // Match the terminal theme so the panel's padding/slack reads as the terminal
  // background instead of a hard black frame around it.
  const terminalBg = useTerminalTheme().background ?? '#0d0d0d';

  const ptyIdFor = (id: string): string => `commands:${sessionId}:${id}`;
  const selected = findRunnable(selectedId);

  // Dev servers the commands announced:
  // the address on the row, the globe that opens it, and -
  // for a command set to "Open preview when ready" - a tab opened (or, on a
  // restart, reloaded) the moment it appears.
  const workspace = useContext(WorkspaceLayoutContext);
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const servers = useServers();
  // Every address a command's shell serves - one command may start several
  // apps (a monorepo's `dev`), each on its own port.
  const serversOf = (id: string): readonly string[] => servers.get(ptyIdFor(id)) ?? NO_SERVERS;
  const trackedIds = [...commands.map((c) => c.id), ...mountedIds.filter(isDetectedId)].join('\n');
  useEffect(() => {
    trackServers(trackedIds ? trackedIds.split('\n').map(ptyIdFor) : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trackedIds, sessionId]);
  // Commands run or restarted from this dock since it mounted - only those
  // open (or reload) a preview when their address shows. A remount (a reload,
  // a tear-off) re-reads servers that were already up and must not reopen a
  // tab the user closed or navigate one they moved on in (review, 2026-10-06).
  const armed = useRef(new Set<string>());
  useEffect(() => {
    for (const c of commands) {
      const url = servers.get(ptyIdFor(c.id))?.[0];
      if (!url || !armed.current.has(c.id)) continue;
      armed.current.delete(c.id);
      if (!c.openPreview) continue;
      const ws = workspaceRef.current;
      if (!ws) continue;
      const existing = Object.values(ws.layout.tabs).find(
        (t) => t.kind === 'browser' && t.url && originOf(t.url) === originOf(url),
      );
      // A restart reloads the tab it already has; never navigates it.
      if (existing) browserTab(existing.id)?.reload();
      else ws.openBrowser?.(url);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [servers, commands]);
  // The globe: a tab here, or - the built-in browser turned off, so the
  // window has no opener - the system browser.
  const openPreview = (url: string): void => {
    const open = workspaceRef.current?.openBrowser;
    if (open) open(url);
    else window.open(url);
  };
  // The chips' right-click: always a new tab (never the one already on the
  // server), or the system browser - a host's server through its forward.
  const openPreviewInNewTab = workspace?.openBrowser
    ? (url: string): void => workspaceRef.current?.openBrowser?.(url, { newTab: true })
    : undefined;
  const openInSystemBrowser = (url: string): void => {
    void resolveServerUrl(url).then((local) => {
      if (local) window.open(local);
    });
  };
  const selectedRunning = selectedId ? !!runningMap[selectedId] : false;
  const selectedMounted = selectedId != null && mountedIds.includes(selectedId);

  // Publish this dock's live view state (open + selection + open terminals) so a
  // session tear-off can restore it verbatim in the new window (see session-bridge
  // / DetachedWindow). Read through refs so the registered getter always reflects
  // the latest render, mirroring how the surface publishes its layout.
  const dockStateRef = useRef<CommandDockState>({ open, selectedId, mountedIds });
  dockStateRef.current = { open, selectedId, mountedIds };
  useEffect(() => registerCommandDockState(sessionId, () => dockStateRef.current), [sessionId]);

  // Clicking a command in the list just HIGHLIGHTS it - it does not open/run a
  // terminal. The user starts it explicitly with Run. The one exception is a
  // blank-terminal entry (no command): it has nothing to run, so selecting it
  // opens its plain shell (the existing blank-terminal behaviour).
  function selectCommand(cmd: Runnable): void {
    setSelectedId(cmd.id);
    if (!cmd.command.trim()) {
      setMountedIds((prev) => (prev.includes(cmd.id) ? prev : [...prev, cmd.id]));
    }
  }

  // Mount (open) a command's terminal and show it - used by Run/Restart.
  function openTerminal(id: string): void {
    setMountedIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setSelectedId(id);
  }

  // Fully close a command's terminal: kill the shell, drop its xterm, unmount it,
  // and clear its running flag. The command stays selected (highlighted).
  function closeTerminal(id: string): void {
    disposePooledTerminal(ptyIdFor(id), true);
    setMountedIds((prev) => prev.filter((x) => x !== id));
    setRunningMap((prev) => {
      if (!(id in prev)) return prev;
      return Object.fromEntries(Object.entries(prev).filter(([key]) => key !== id));
    });
  }

  // On mount, adopt any of this session's command shells that are already running.
  // A session torn off into (or returned to) this window carries its live command
  // shells (see main's reassignSessionShells), but this dock starts blank -
  // so re-mount them (which adopts the transferred shell + replays its output)
  // instead of showing them as not running. Only SEEDS empty state (never clobbers
  // what the user has since opened), so it's a no-op on a fresh session.
  useEffect(() => {
    const api = window.api?.terminal;
    if (!api?.sessionCommandIds) return;
    let alive = true;
    void api.sessionCommandIds(sessionId).then((ids) => {
      if (!alive || ids.length === 0) return;
      setMountedIds((prev) => (prev.length === 0 ? ids : prev));
      setSelectedId((prev) => prev ?? ids[0]);
    });
    return () => {
      alive = false;
    };
  }, [sessionId]);

  // Never auto-select - the terminal pane stays empty until the user picks a
  // command. Only drop a selection whose command was deleted: the collection's
  // snapshot commits atomically, so a non-empty list that lacks the selected id
  // means it's genuinely gone (not just mid-load, when the list is briefly empty).
  // A detected command goes once a scan no longer lists it and its terminal
  // is closed.
  const detectedGone =
    selectedId != null &&
    isDetectedId(selectedId) &&
    detected.loaded &&
    !detectedById.has(selectedId) &&
    !mountedIds.includes(selectedId);
  useEffect(() => {
    if (!selectedId) return;
    if (isDetectedId(selectedId)) {
      if (detectedGone) setSelectedId(null);
    } else if (commands.length > 0 && !commands.some((c) => c.id === selectedId)) {
      setSelectedId(null);
    }
  }, [commands, selectedId, detectedGone]);

  // Poll whether a real program (not just the shell) is in each open terminal's
  // foreground, to drive the per-row running dot + Stop/Restart enablement -
  // and, slower while the panel is closed, the rail's running dot.
  useEffect(() => {
    const api = window.api?.terminal;
    if (!(visible || current) || !api?.foregroundBusy || mountedIds.length === 0) {
      // No shells: nothing runs. Off screen: the last reading stands.
      if (mountedIds.length === 0 && Object.keys(runningRef.current).length > 0) setRunningMap({});
      return;
    }
    let alive = true;
    const tick = async (): Promise<void> => {
      const entries = await Promise.all(
        mountedIds.map(
          async (id) =>
            [
              id,
              await api.foregroundBusy(`commands:${sessionId}:${id}`).catch(() => false),
            ] as const,
        ),
      );
      if (!alive) return;
      // Skip the update when nothing flipped - a fresh object every tick
      // re-rendered the whole dock for no change. Checked against the last
      // committed map, so an unchanged tick never even schedules a render.
      const prev = runningRef.current;
      const same =
        entries.length === Object.keys(prev).length &&
        entries.every(([id, busy]) => prev[id] === busy);
      if (!same) setRunningMap(Object.fromEntries(entries));
    };
    void tick();
    const handle = setInterval(() => void tick(), visible ? 1200 : 3000);
    return () => {
      alive = false;
      clearInterval(handle);
    };
  }, [mountedIds, sessionId, visible, current]);
  const runningCount = Object.values(runningMap).filter(Boolean).length;
  useEffect(() => {
    setRunningCommands(sessionId, runningCount);
  }, [sessionId, runningCount]);
  useEffect(() => () => setRunningCommands(sessionId, 0), [sessionId]);

  // This only fires when the dock truly unmounts - the session is torn down
  // (window close / LRU eviction), NOT on a toggle (the dock is kept mounted while
  // hidden). Drop each open command's xterm but keep its PTY running
  // (killPty=false) and flag the shell for replay, so revisiting the session
  // rebuilds a fresh xterm that adopts the still-live shell with a one-time
  // scrollback replay. Mirrors workspace-host's session eviction.
  const mountedRef = useRef(mountedIds);
  mountedRef.current = mountedIds;
  useEffect(
    () => () => {
      for (const id of mountedRef.current) {
        const ptyId = `commands:${sessionId}:${id}`;
        disposePooledTerminal(ptyId, false);
        window.api?.terminal?.requestReplay(ptyId);
      }
    },
    [sessionId],
  );

  // Vertical drag-resize of the dock's top edge (height in px). Mirrors the
  // sidebar's `useEdgeResize`, but on the Y axis. Teardown also runs on unmount so
  // a drag interrupted by closing the dock can't leak listeners.
  const [resizing, setResizing] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanupRef.current?.(), []);
  function startResize(e: ReactPointerEvent): void {
    e.preventDefault();
    cleanupRef.current?.();
    const startY = e.clientY;
    const startH = height;
    const onMove = (ev: PointerEvent): void => {
      // Dragging up (clientY decreases) grows the dock.
      setHeight(
        Math.min(DOCK_MAX_HEIGHT, Math.max(DOCK_MIN_HEIGHT, startH - (ev.clientY - startY))),
      );
    };
    const cleanup = (): void => {
      cleanupRef.current = null;
      setResizing(false);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
    };
    cleanupRef.current = cleanup;
    setResizing(true);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'row-resize';
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
  }

  function focusTerminal(id: string): void {
    requestAnimationFrame(() => {
      try {
        getPooledTerminal(ptyIdFor(id))?.term.focus();
      } catch {
        // Terminal may not be mounted yet - harmless.
      }
    });
  }

  // A run row on a device: ask
  // main which device the session runs on, hand the line its id, show the
  // device's tab (as a dev server's preview opens) and have its logs follow
  // the app the row launches - before the launch, so its first lines land.
  // `then` gets the command with the device resolved; false = not such a row.
  function onDevice(cmd: Runnable, then: (resolved: Runnable) => void): boolean {
    const device = cmd.device;
    if (!device) return false;
    void deviceRunTarget(sessionId, device).then(({ deviceId, nativeId }) => {
      then({ ...cmd, device: undefined, command: deviceRunLine(cmd.command, nativeId) });
      if (!deviceId) return;
      const ws = workspaceRef.current;
      if (ws) {
        const tabId = crypto.randomUUID();
        const shown = showDeviceTabActions(ws.layout, deviceId, deviceOfTab, tabId);
        if (shown.added) setDeviceOfTab(tabId, deviceId);
        for (const action of shown.actions) ws.dispatch(action);
      }
      if (device.appId) void window.api?.devices?.followApp(deviceId, device.appId);
    });
    return true;
  }

  // Run: open the terminal (if not already) and run the command in it. An
  // agent's run (`d0 commands run`) never takes the keyboard: the user may be
  // typing in the agent's terminal.
  function run(cmd: Runnable | null, opts: { focus?: boolean } = {}): void {
    if (cmd && onDevice(cmd, (resolved) => runRef.current(resolved, opts))) return;
    if (cmd?.openPreview) armed.current.add(cmd.id);
    const api = window.api?.terminal;
    if (!api || !cmd) return;
    const fresh = !mountedIds.includes(cmd.id);
    // A new shell gets the command as its start command: main types it at
    // the shell's first prompt (startup-typer.ts), keeping the echo off the
    // screen. Written from here on a timer it landed before the prompt of a
    // slow shell (a host's login bash) and showed twice - once by the tty,
    // once by the line editor. Blank entry: just the plain shell.
    if (fresh && cmd.command.trim()) setOneShotCommand(ptyIdFor(cmd.id), cmd.command);
    openTerminal(cmd.id);
    // A shell already open sits at its prompt: type the command into it.
    if (!fresh && cmd.command.trim()) {
      setTimeout(() => api.write(ptyIdFor(cmd.id), `${cmd.command}\r`), 60);
    }
    if (opts.focus !== false) focusTerminal(cmd.id);
  }
  // The latest render's `run` - a device row runs once its device is known.
  const runRef = useRef(run);
  runRef.current = run;

  // A command an agent added (`d0 commands add`) runs from here only once the
  // user has seen it: the first run is the keep, behind a confirm that shows
  // the whole command.
  async function keepFirst(cmd: Runnable): Promise<boolean> {
    const saved = commands.find((c) => c.id === cmd.id);
    if (!saved?.addedBy) return true;
    const ok = await confirmDialog({
      title: 'Run a command an agent added?',
      description: `An agent added “${savedCommandLabel(saved)}”. Running it keeps it as yours. It runs: ${saved.command}`,
      confirmLabel: 'Keep and run',
    });
    if (!ok) return false;
    const kept = await window.api?.d0?.keepCommand(saved.id);
    return !!kept && !('error' in kept);
  }
  const runAsUser = (cmd: Runnable): void => {
    void keepFirst(cmd).then((go) => {
      if (go) run(cmd);
    });
  };
  const restartAsUser = (cmd: Runnable): void => {
    void keepFirst(cmd).then((go) => {
      if (go) restart(cmd);
    });
  };
  const keep = (id: string): void => {
    void window.api?.d0?.keepCommand(id);
  };

  // Stop: CLOSE the command's terminal - kill the shell and drop the pane. Not a
  // Ctrl-C: an agent like Claude Code ignores SIGINT, so "stop" has to actually
  // end the process. The row returns to idle.
  function stop(cmd: Runnable | null): void {
    if (!cmd) return;
    closeTerminal(cmd.id);
  }

  // Restart / rerun: close the running shell, then open a fresh one and run the
  // command again. Kill-and-respawn (not Ctrl-C + retype) so it works even for
  // programs that ignore SIGINT.
  function restart(cmd: Runnable | null): void {
    if (cmd && onDevice(cmd, (resolved) => restartRef.current(resolved))) return;
    if (cmd?.openPreview) armed.current.add(cmd.id);
    const api = window.api?.terminal;
    if (!api || !cmd || !cmd.command.trim()) return;
    closeTerminal(cmd.id);
    // Re-open next tick so the old shell is gone before a fresh one spawns under
    // the same id, which types the command at its first prompt (see run).
    setTimeout(() => {
      setOneShotCommand(ptyIdFor(cmd.id), cmd.command);
      openTerminal(cmd.id);
      focusTerminal(cmd.id);
    }, 80);
  }
  const restartRef = useRef(restart);
  restartRef.current = restart;

  // A command picked in Search Everywhere: show its list and run it - or,
  // when it already runs, just show its terminal (a second dev server on the
  // same port would only fail).
  const runRequestRef = useRef<(req: Runnable) => void>(() => {});
  runRequestRef.current = (req) => {
    setTab(isDetectedId(req.id) ? 'detected' : 'saved');
    if (runningRef.current[req.id] && mountedIds.includes(req.id)) {
      setSelectedId(req.id);
      focusTerminal(req.id);
    } else {
      // The palette hands over the line alone: a detected row's device (if
      // it runs on one) comes from the dock's own list.
      const known = isDetectedId(req.id) ? findRunnable(req.id) : null;
      runAsUser(known?.command === req.command ? known : req);
    }
  };
  useEffect(() => onCommandRunRequest(sessionId, (req) => runRequestRef.current(req)), [sessionId]);

  // `d0 commands run`: main asks
  // this window to run a command the user owns. Selected in the dock but
  // never focused, and the dock is not opened for it (the toast says what
  // ran; the dock's toggle is the window's, and a torn-off window only
  // closes it); one already running is only shown - never started twice.
  const d0RunRef = useRef<(cmd: Runnable) => Promise<DockRun>>(async () => ({
    error: 'not ready',
  }));
  // Runs this dock started for `d0` and when: until its shell has had time to
  // reach its first prompt, a second ask answers "already running" - the
  // second run found the shell open and typed the command into it again.
  //
  const d0Starting = useRef(new Map<string, number>());
  d0RunRef.current = async (cmd) => {
    const ptyId = ptyIdFor(cmd.id);
    setTab('saved');
    const started = d0Starting.current.get(cmd.id);
    if (started !== undefined && clockMs() - started < D0_STARTING_MS) {
      setSelectedId(cmd.id);
      return { ptyId, already: true };
    }
    if (mountedIds.includes(cmd.id)) {
      const busy = await window.api?.terminal?.foregroundBusy?.(ptyId).catch(() => false);
      if (busy) {
        setSelectedId(cmd.id);
        return { ptyId, already: true };
      }
    }
    d0Starting.current.set(cmd.id, clockMs());
    run(cmd, { focus: false });
    return { ptyId, already: false };
  };
  useEffect(
    () =>
      registerD0Session({
        sessionId,
        projectId,
        tabs: () => workspaceRef.current?.layout.tabs ?? {},
        runCommand: (cmd) => d0RunRef.current(cmd),
        // `d0 open` / `d0 tab new` place what they open in this layout.
        workspace: () => workspaceRef.current,
      }),
    [sessionId, projectId],
  );

  function openAdd(): void {
    if (!canEdit) return;
    setForm({ mode: 'add' });
    setFormName('');
    setFormCommand('');
    setFormPreview(false);
  }
  function openEdit(c: ProjectCommand): void {
    setForm({ mode: 'edit', id: c.id });
    setFormName(c.name);
    setFormCommand(c.command);
    setFormPreview(c.openPreview);
  }
  function closeForm(): void {
    setForm({ mode: 'closed' });
  }
  function submitForm(): void {
    if (form.mode === 'add') {
      if (!projectId) return;
      const created = addProjectCommand(projectId, {
        name: formName,
        command: formCommand,
        openPreview: formPreview,
      });
      // Just highlight the new command (don't auto-open its terminal).
      selectCommand(created);
    } else if (form.mode === 'edit') {
      updateProjectCommand(form.id, {
        name: formName,
        command: formCommand,
        openPreview: formPreview,
      });
    }
    closeForm();
  }
  async function deleteCommand(id: string): Promise<void> {
    const cmd = commands.find((c) => c.id === id);
    const ok = await confirmDialog({
      title: 'Delete command?',
      description: cmd ? `“${savedCommandLabel(cmd)}” will be removed.` : undefined,
      confirmLabel: 'Delete',
      destructive: true,
    });
    if (!ok) return;
    removeProjectCommand(id);
    // Kill the shell + drop its xterm (a plain dispose would leak the pooled term).
    closeTerminal(id);
    // Drop the selection (back to an empty pane) if it was the deleted command.
    if (selectedId === id) setSelectedId(null);
    if (form.mode === 'edit' && form.id === id) closeForm();
  }

  const editingId = form.mode === 'edit' ? form.id : null;

  // Save to project: a copy - the saved command does not follow later edits
  // of the script it came from.
  function saveDetected(group: DetectedGroup, cmd: DetectedCommand): void {
    if (!projectId) return;
    addProjectCommand(projectId, { name: savedNameFor(group, cmd), command: cmd.command });
  }

  function toggleGroup(id: string): void {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  const rowProps = (c: Runnable) => ({
    selected: c.id === selectedId,
    running: !!runningMap[c.id],
    open: mountedIds.includes(c.id),
    serverUrls: mountedIds.includes(c.id) ? serversOf(c.id) : NO_SERVERS,
    onPreview: openPreview,
    onSelect: () => selectCommand(c),
    onRun: () => run(c),
    onStop: () => stop(c),
    onRestart: () => restart(c),
  });

  return (
    <div
      data-focus-region="bottom"
      // A stored height taller than the window leaves room for the surface
      // and shrinks instead: a fixed, unshrinkable dock overflowed the column,
      // which clipped its bottom - xterm fitted the full box, so the bottom
      // rows of a TUI (Claude Code's footer) sat out of sight.
      style={{ height, maxHeight: 'calc(100% - 120px)' }}
      className="group/region relative flex min-h-0 flex-col overflow-hidden border-t border-border bg-surface focus-frame"
    >
      {/* Top-edge resize handle. */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize commands panel"
        onPointerDown={startResize}
        className={cn(
          'absolute inset-x-0 top-0 z-10 h-1 cursor-row-resize bg-transparent transition-colors hover:bg-primary/60',
          resizing && 'bg-primary',
        )}
      />

      {/* Header: title + selected-command status + close. Run/Stop/Restart live
        per-row in the list. */}
      <div className="flex h-10 shrink-0 items-center gap-2.5 border-b border-border px-3">
        <SquareTerminal className="size-3.5 text-foreground-muted" />
        <span className="text-[length:calc(13px*var(--ui-font-scale,1))] font-semibold text-foreground">
          Run Commands
        </span>
        {selected && (
          <>
            <div className="h-3.5 w-px bg-border" />
            <span className="flex items-center gap-1.5">
              <span
                className={cn(
                  'size-1.5 rounded-full',
                  selectedRunning ? 'bg-success' : 'bg-foreground-subtle',
                )}
              />
              <span className="max-w-[220px] truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
                {savedCommandLabel(selected)}
              </span>
              <span
                className={cn(
                  'font-mono text-[length:calc(11px*var(--ui-font-scale,1))] font-medium',
                  selectedRunning ? 'text-success' : 'text-foreground-subtle',
                )}
              >
                {selectedRunning ? 'running' : 'idle'}
              </span>
            </span>
          </>
        )}

        <div className="flex-1" />

        <button
          type="button"
          aria-label="Hide commands"
          title="Hide commands"
          onClick={onClose}
          className="flex size-6 items-center justify-center rounded text-foreground-muted transition-colors hover:bg-muted hover:text-foreground"
        >
          <ChevronDown className="size-4" />
        </button>
      </div>

      {/* Body: command list + terminal. */}
      <div className="flex min-h-0 flex-1">
        {/* Command list column. */}
        {/* Plain ↑/↓ walk the rows (Enter runs, Space selects); ⇧⌘→ goes to
          the terminal (lib/workspace/focus-regions.ts). */}
        <div
          data-focus-part="list"
          onKeyDown={(e) => {
            const step = plainArrowStep(e);
            if (step == null || (e.target as HTMLElement).closest('input, textarea')) return;
            const next = stepFocusItem(e.currentTarget, e.target as Element, step);
            if (!next) return;
            e.preventDefault();
            next.focus();
          }}
          style={{ width: listWidth }}
          className="relative flex shrink-0 flex-col border-r border-border"
        >
          {/* Right-edge resize handle, straddling the border. */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize command list"
            onPointerDown={(e) => startListResize(e, listWidth)}
            className={cn(
              'absolute inset-y-0 -right-[3px] z-10 w-1.5 cursor-col-resize bg-transparent transition-colors hover:bg-primary/60',
              listResizing && 'bg-primary',
            )}
          />
          <div
            role="tablist"
            aria-label="Command lists"
            className="flex h-8 shrink-0 items-stretch gap-0.5 border-b border-border pr-2 pl-1"
          >
            <DockTabButton
              label="SAVED"
              count={commands.length}
              active={tab === 'saved'}
              onClick={() => setTab('saved')}
            />
            <DockTabButton
              label="DETECTED"
              count={detected.loaded ? detectedCount(detected.groups) : null}
              active={tab === 'detected'}
              onClick={() => setTab('detected')}
            />
            <div className="flex-1" />
            {tab === 'saved' ? (
              <button
                type="button"
                aria-label="Add command"
                title={canEdit ? 'Add command' : 'Open a project to add commands'}
                onClick={openAdd}
                disabled={!canEdit}
                className={cn(
                  'flex size-5.5 items-center justify-center self-center rounded-sm border transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                  form.mode === 'add'
                    ? 'border-ring bg-accent text-primary'
                    : 'border-border bg-muted text-foreground-muted hover:text-foreground',
                )}
              >
                <Plus className="size-3.5" />
              </button>
            ) : (
              <button
                type="button"
                aria-label="Rescan commands"
                title="Rescan package.json and .vscode/tasks.json"
                onClick={detected.rescan}
                disabled={!cwd}
                className="flex size-5.5 items-center justify-center self-center rounded-sm text-foreground-muted transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
              >
                <RotateCw className="size-3.5" />
              </button>
            )}
          </div>

          {tab === 'saved' ? (
            <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-2">
              {form.mode === 'add' && (
                <CommandForm
                  title="New command"
                  name={formName}
                  command={formCommand}
                  openPreview={formPreview}
                  onName={setFormName}
                  onCommand={setFormCommand}
                  onOpenPreview={setFormPreview}
                  onCancel={closeForm}
                  onSubmit={submitForm}
                  submitLabel="Add command"
                />
              )}

              {commands.length === 0 && form.mode !== 'add' ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center">
                  <SquareTerminal className="size-5 text-foreground-subtle" />
                  {canEdit ? (
                    <>
                      <p className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
                        No commands yet. Add one to run it in its own terminal - leave the command
                        empty for a blank terminal.
                      </p>
                      <button
                        type="button"
                        onClick={openAdd}
                        className="mt-1 flex items-center gap-1.5 rounded-md bg-primary px-2.5 py-1.5 text-[length:calc(12px*var(--ui-font-scale,1))] font-semibold text-primary-foreground transition-colors hover:bg-primary/90"
                      >
                        <Plus className="size-3.5" />
                        Add command
                      </button>
                    </>
                  ) : (
                    <p className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
                      This session isn’t in a project, so it has no saved commands. Commands are
                      saved per project.
                    </p>
                  )}
                </div>
              ) : (
                <DndContext
                  sensors={commandSort.sensors}
                  collisionDetection={closestCenter}
                  {...commandSort.handlers}
                >
                  <SortableContext
                    items={commands.map((c) => c.id)}
                    strategy={verticalListSortingStrategy}
                  >
                    {commands.map((c) =>
                      editingId === c.id ? (
                        <CommandForm
                          key={c.id}
                          title="Edit command"
                          name={formName}
                          command={formCommand}
                          openPreview={formPreview}
                          onName={setFormName}
                          onCommand={setFormCommand}
                          onOpenPreview={setFormPreview}
                          onCancel={closeForm}
                          onSubmit={submitForm}
                          submitLabel="Save"
                          onDelete={() => void deleteCommand(c.id)}
                        />
                      ) : (
                        <Sortable key={c.id} id={c.id} disabled={editingId != null}>
                          {(item) => (
                            <CommandRow
                              sortable={item}
                              command={c}
                              selected={c.id === selectedId}
                              running={!!runningMap[c.id]}
                              open={mountedIds.includes(c.id)}
                              serverUrls={mountedIds.includes(c.id) ? serversOf(c.id) : NO_SERVERS}
                              onPreview={openPreview}
                              onSelect={() => {
                                if (commandSort.consumeDragClick()) return;
                                selectCommand(c);
                              }}
                              onRun={() => runAsUser(c)}
                              onStop={() => stop(c)}
                              onRestart={() => restartAsUser(c)}
                              onKeep={() => keep(c.id)}
                              onEdit={() => openEdit(c)}
                              onDelete={() => void deleteCommand(c.id)}
                            />
                          )}
                        </Sortable>
                      ),
                    )}
                  </SortableContext>
                  {/* The ghost riding the cursor; the row itself dims in place. */}
                  <DragOverlay>
                    {commandSort.activeId &&
                      (() => {
                        const c = commands.find((x) => x.id === commandSort.activeId);
                        return c ? (
                          <div className="flex items-center gap-2.5 rounded-md border border-border-strong bg-surface px-2.5 py-1.5 shadow-lg">
                            <span className="size-1.5 shrink-0 rounded-full bg-foreground-subtle" />
                            <span className="min-w-0 flex-1 truncate text-[length:calc(12px*var(--ui-font-scale,1))] font-semibold text-foreground">
                              {savedCommandLabel(c)}
                            </span>
                          </div>
                        ) : null;
                      })()}
                  </DragOverlay>
                </DndContext>
              )}
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2">
              {!cwd ? (
                <ListNote>This session has no folder to look in.</ListNote>
              ) : !detected.loaded ? (
                <ListNote>Looking for commands…</ListNote>
              ) : detected.groups.length === 0 && goneIds.length === 0 ? (
                <ListNote>
                  Nothing to run found: no package.json scripts, .vscode tasks, Gradle builds or
                  Xcode schemes. Saved commands work for anything else.
                </ListNote>
              ) : (
                <>
                  {detected.groups.map((g) => (
                    <div key={g.id} className="flex flex-col gap-0.5">
                      <GroupHeader
                        group={g}
                        collapsed={collapsed.has(g.id)}
                        onToggle={() => toggleGroup(g.id)}
                      />
                      {!collapsed.has(g.id) &&
                        g.commands.map((c) => {
                          const r = runnableOf(c);
                          return (
                            <DetectedRow
                              key={r.id}
                              focusKey={r.id}
                              name={c.name}
                              detail={c.detail}
                              {...rowProps(r)}
                              saved={savedCommandLines.has(c.command)}
                              canSave={canEdit}
                              onSave={() => saveDetected(g, c)}
                            />
                          );
                        })}
                    </div>
                  ))}
                  {goneIds.length > 0 && (
                    <div className="flex flex-col gap-0.5">
                      <div className="flex h-5.5 items-center px-1.5 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-foreground-subtle">
                        No longer declared
                      </div>
                      {goneIds.map((id) => {
                        const r = known.current.get(id)!;
                        return (
                          <DetectedRow
                            key={id}
                            focusKey={id}
                            name={r.name}
                            detail={r.command}
                            {...rowProps(r)}
                            saved={false}
                            canSave={false}
                            gone
                            onSave={() => {}}
                          />
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {/* Terminal column - one shell per command, only the selected one shown. */}
        <div
          data-focus-part="terminal"
          className="flex min-w-0 flex-1 flex-col"
          style={{ backgroundColor: terminalBg }}
        >
          <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-3">
            <ChevronRight
              className={cn('size-3', selectedRunning ? 'text-success' : 'text-foreground-subtle')}
            />
            <span className="min-w-0 flex-1 truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
              {selected ? savedCommandLabel(selected) : 'Terminal'}
            </span>
            {selectedMounted && selectedId && (
              <ServerChips
                urls={serversOf(selectedId)}
                onOpen={openPreview}
                onOpenInNewTab={openPreviewInNewTab}
                onOpenInSystemBrowser={openInSystemBrowser}
              />
            )}
            <span
              className={cn(
                'shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-medium',
                selectedRunning ? 'text-success' : 'text-foreground-subtle',
              )}
            >
              {selectedRunning ? 'running' : 'idle'}
            </span>
          </div>
          <div className="relative min-h-0 flex-1">
            {mountedIds.map((id) => (
              <div
                key={id}
                data-focus-item
                data-focus-current={id === selectedId || undefined}
                className="absolute inset-0 overflow-hidden p-2"
                style={{
                  display: id === selectedId ? 'block' : 'none',
                  backgroundColor: terminalBg,
                }}
              >
                <TerminalView
                  ptyId={ptyIdFor(id)}
                  cwd={cwd}
                  active={id === selectedId}
                  className="size-full"
                />
                {id === selectedId && <TerminalScrollToLatest ptyId={ptyIdFor(id)} />}
              </div>
            ))}
            {/* Placeholder whenever the selected command has no open terminal:
              a selected-but-not-started command prompts Run; nothing selected
              prompts a pick. (A blank-terminal entry opens on select, so it's
              already mounted and shows its shell instead.) */}
            {!selectedMounted && (
              <div className="flex h-full items-center justify-center px-6 text-center font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
                {selected
                  ? 'Press Run to start this command in its terminal.'
                  : 'Select a command, then press Run to start it.'}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

const NO_SERVERS: readonly string[] = [];

/** One of the list's SAVED / DETECTED tabs; `count` null while unknown. */
function DockTabButton({
  label,
  count,
  active,
  onClick,
}: {
  label: string;
  count: number | null;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        'flex items-center gap-1.5 border-b-2 px-2 pt-0.5 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] transition-colors',
        active
          ? 'border-primary text-foreground'
          : 'border-transparent text-foreground-subtle hover:text-foreground-muted',
      )}
    >
      {label}
      {count != null && (
        <span
          className={cn(
            'rounded-[3px] px-1 py-px text-[length:calc(9px*var(--ui-font-scale,1))] tracking-normal',
            active ? 'bg-accent text-primary' : 'bg-muted text-foreground-subtle',
          )}
        >
          {count}
        </span>
      )}
    </button>
  );
}

/** A centred line in place of a list. */
function ListNote({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center">
      <SquareTerminal className="size-5 text-foreground-subtle" />
      <p className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
        {children}
      </p>
    </div>
  );
}

const GROUP_ICONS: Record<DetectedGroup['kind'], typeof Package> = {
  package: Package,
  vscode: Braces,
  gradle: Smartphone,
  xcode: Apple,
};

/** A detected group's header: where the commands come from and what runs them. */
function GroupHeader({
  group,
  collapsed,
  onToggle,
}: {
  group: DetectedGroup;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const Icon = GROUP_ICONS[group.kind] ?? Package;
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  return (
    <button
      type="button"
      aria-expanded={!collapsed}
      onClick={onToggle}
      className="flex h-5.5 min-w-0 items-center gap-1.5 rounded-sm px-1.5 text-left font-mono text-[length:calc(10px*var(--ui-font-scale,1))] hover:bg-muted/50"
    >
      <Chevron className="size-3 shrink-0 text-foreground-subtle" />
      <Icon className="size-3 shrink-0 text-foreground-subtle" />
      <span className="shrink-0 font-semibold text-foreground-muted">{group.label}</span>
      {group.runner && <span className="truncate text-foreground-subtle">· {group.runner}</span>}
    </button>
  );
}

/** One detected command: the script name and what it runs on one line, the
 * preview globe and Run / Stop at the end; Restart and Save to project live
 * in the right-click menu. */
function DetectedRow({
  focusKey,
  name,
  detail,
  selected,
  running,
  open,
  serverUrls,
  saved,
  canSave,
  gone = false,
  onPreview,
  onSelect,
  onRun,
  onStop,
  onRestart,
  onSave,
}: {
  /** The runnable id - the row's `data-focus-key`. */
  focusKey: string;
  name: string;
  detail: string;
  selected: boolean;
  running: boolean;
  open: boolean;
  serverUrls: readonly string[];
  /** A saved command already runs the same line. */
  saved: boolean;
  canSave: boolean;
  /** No longer declared - listed only while its terminal is open. */
  gone?: boolean;
  onPreview: (url: string) => void;
  onSelect: () => void;
  onRun: () => void;
  onStop: () => void;
  onRestart: () => void;
  onSave: () => void;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          role="button"
          tabIndex={0}
          title={detail}
          data-focus-item
          data-focus-key={focusKey}
          data-focus-current={selected || undefined}
          onClick={onSelect}
          onDoubleClick={onRun}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              onRun();
            } else if (e.key === ' ') {
              e.preventDefault();
              onSelect();
            }
          }}
          className={cn(
            'group flex h-7 shrink-0 cursor-pointer items-center gap-2 rounded-sm border pr-1.5 pl-[23px] outline-none transition-colors kbd-focus:ring-1 kbd-focus:ring-inset kbd-focus:ring-primary',
            selected ? 'border-border bg-accent' : 'border-transparent hover:bg-muted/50',
          )}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 font-mono">
            <span
              className={cn(
                'shrink-0 text-[length:calc(12px*var(--ui-font-scale,1))] font-medium',
                gone ? 'text-foreground-muted line-through' : 'text-foreground',
              )}
            >
              {name}
            </span>
            {serverUrls.length > 0 ? (
              <ServerNote urls={serverUrls} starting={false} selected={selected} />
            ) : running ? (
              <span className="shrink-0 text-[length:calc(11px*var(--ui-font-scale,1))] font-medium text-success">
                running
              </span>
            ) : (
              <span className="truncate text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
                {detail}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <PreviewButton urls={serverUrls} selected={selected} onPreview={onPreview} />
            <RunStopButton running={running} onRun={onRun} onStop={onStop} />
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52 bg-surface-elevated">
        <RunMenuItems
          running={running}
          open={open}
          onRun={onRun}
          onStop={onStop}
          onRestart={onRestart}
        />
        <PreviewMenuItems urls={serverUrls} onPreview={onPreview} />
        {canSave && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem disabled={saved} onSelect={onSave}>
              {saved ? <BookmarkCheck /> : <BookmarkPlus />}
              {saved ? 'Saved to this project' : 'Save to project'}
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** Play, or Stop while the command runs - the row's one always-visible run
 * control. A finished command's shell stays open; Play types it again. */
function RunStopButton({
  running,
  onRun,
  onStop,
}: {
  running: boolean;
  onRun: () => void;
  onStop: () => void;
}) {
  return running ? (
    <RowIcon title="Stop" onClick={onStop} className="text-destructive hover:bg-destructive/15">
      <Square className="size-3.5" />
    </RowIcon>
  ) : (
    <RowIcon title="Run" onClick={onRun} className="hover:bg-primary/15 hover:text-primary">
      <Play className="size-3.5" />
    </RowIcon>
  );
}

/** Run / Stop / Restart at the top of a row's right-click menu. */
function RunMenuItems({
  running,
  open,
  onRun,
  onStop,
  onRestart,
}: {
  running: boolean;
  /** The command's shell is open (running or done) - Stop and Restart apply. */
  open: boolean;
  onRun: () => void;
  onStop: () => void;
  onRestart: () => void;
}) {
  return (
    <>
      {!running && (
        <ContextMenuItem onSelect={onRun}>
          <Play />
          Run
        </ContextMenuItem>
      )}
      {open && (
        <ContextMenuItem onSelect={onRestart}>
          <RotateCw />
          Restart
        </ContextMenuItem>
      )}
      {open && (
        <ContextMenuItem variant="destructive" onSelect={onStop}>
          <Square />
          Stop
        </ContextMenuItem>
      )}
    </>
  );
}

/** One "Open <address>" item per server the command's shell serves. */
function PreviewMenuItems({
  urls,
  onPreview,
}: {
  urls: readonly string[];
  onPreview: (url: string) => void;
}) {
  if (urls.length === 0) return null;
  return (
    <>
      <ContextMenuSeparator />
      {urls.map((url) => (
        <ContextMenuItem key={url} onSelect={() => onPreview(url)}>
          <Globe />
          Open {addressParts(url).origin}
        </ContextMenuItem>
      ))}
    </>
  );
}

/** The row's globe: one server opens at once; several open a menu that
 * names each address. */
function PreviewButton({
  urls,
  selected,
  onPreview,
}: {
  urls: readonly string[];
  selected: boolean;
  onPreview: (url: string) => void;
}) {
  const className = cn(
    'hover:bg-muted hover:text-foreground',
    selected && 'bg-muted text-foreground',
  );
  if (urls.length === 0) return null;
  if (urls.length === 1)
    return (
      <RowIcon
        title={`Open preview - ${addressParts(urls[0]).origin}`}
        onClick={() => onPreview(urls[0])}
        className={className}
      >
        <Globe className="size-3.5" />
      </RowIcon>
    );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={`Open preview - ${urls.length} servers`}
          aria-label="Open preview"
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className={cn(
            'relative flex size-6 items-center justify-center rounded-sm text-foreground-subtle transition-colors',
            className,
          )}
        >
          <Globe className="size-3.5" />
          <span className="absolute -top-0.5 -right-0.5 flex size-3 items-center justify-center rounded-full bg-success font-mono text-[length:calc(8px*var(--ui-font-scale,1))] font-semibold text-background">
            {urls.length}
          </span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="bg-surface-elevated">
        {urls.map((url) => (
          <DropdownMenuItem key={url} onSelect={() => onPreview(url)}>
            <Globe />
            {addressParts(url).origin}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Every address the selected command serves, in the terminal's header -
 * each a click away from its preview; right-click opens it in a new tab or
 * the system browser. */
function ServerChips({
  urls,
  onOpen,
  onOpenInNewTab,
  onOpenInSystemBrowser,
}: {
  urls: readonly string[];
  onOpen: (url: string) => void;
  /** Absent when the window has no built-in browser. */
  onOpenInNewTab?: (url: string) => void;
  onOpenInSystemBrowser: (url: string) => void;
}) {
  if (urls.length === 0) return null;
  return (
    <div className="flex min-w-0 shrink items-center gap-1 overflow-hidden">
      {urls.map((url) => (
        <ContextMenu key={url}>
          <ContextMenuTrigger asChild>
            <button
              type="button"
              title={`Open preview - ${url}`}
              onClick={() => onOpen(url)}
              className="flex min-w-0 shrink items-center gap-1.5 rounded-sm px-1.5 py-0.5 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-muted transition-colors hover:bg-muted hover:text-foreground"
            >
              <span className="size-[5px] shrink-0 rounded-full bg-success" />
              <span className="truncate">{addressParts(url).origin}</span>
              <Globe className="size-3 shrink-0 opacity-60" />
            </button>
          </ContextMenuTrigger>
          <ContextMenuContent className="w-52 bg-surface-elevated">
            {onOpenInNewTab && (
              <ContextMenuItem onSelect={() => onOpenInNewTab(url)}>
                <AppWindow />
                Open in new tab
              </ContextMenuItem>
            )}
            <ContextMenuItem onSelect={() => onOpenInSystemBrowser(url)}>
              <ExternalLink />
              Open in system browser
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      ))}
    </div>
  );
}

/** A compact icon-only action button inside a command row. */
function RowIcon({
  title,
  onClick,
  disabled,
  className,
  children,
}: {
  title: string;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cn(
        'flex size-6 items-center justify-center rounded-sm text-foreground-subtle transition-colors disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-foreground-subtle',
        className,
      )}
    >
      {children}
    </button>
  );
}

/** One command in the list: status dot, name/command, the preview globe and
 * Run / Stop; Restart, Edit and Delete live in the right-click menu. */
function CommandRow({
  sortable,
  command,
  selected,
  running,
  open,
  serverUrls,
  onPreview,
  onSelect,
  onRun,
  onStop,
  onRestart,
  onKeep,
  onEdit,
  onDelete,
}: {
  /** The drag handle (`Sortable`'s render prop): the whole row drags. */
  sortable: {
    ref: Ref<HTMLElement | null>;
    style: CSSProperties;
    handleProps: Record<string, unknown>;
    isDragging: boolean;
  };
  command: ProjectCommand;
  selected: boolean;
  running: boolean;
  /** Whether this command's terminal is currently open (mounted) - drives Stop. */
  open: boolean;
  /** The dev servers its shell announced. */
  serverUrls: readonly string[];
  onPreview: (url: string) => void;
  onSelect: () => void;
  onRun: () => void;
  onStop: () => void;
  onRestart: () => void;
  /** Keep a command an agent added: the user's from now on. */
  onKeep: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const hasName = command.name.trim().length > 0;
  // Added by an agent and not kept yet: marked, its whole command shown -
  // a planted `curl … | sh` must not hide behind a friendly name.
  const byAgent = !!command.addedBy;
  // A blank-command entry only opens a plain terminal - there's nothing to
  // Run/Stop/Restart, so those controls are hidden (Edit/Delete stay).
  const hasCommand = command.command.trim().length > 0;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={sortable.ref as Ref<HTMLDivElement>}
          {...sortable.handleProps}
          style={sortable.style}
          role="button"
          tabIndex={0}
          data-focus-item
          data-focus-key={command.id}
          data-focus-current={selected || undefined}
          onClick={onSelect}
          onDoubleClick={hasCommand ? onRun : onSelect}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              if (hasCommand) onRun();
              else onSelect();
            } else if (e.key === ' ') {
              e.preventDefault();
              onSelect();
            }
          }}
          className={cn(
            'group flex cursor-pointer items-center gap-2.5 rounded-md border px-2.5 py-1.5 text-left outline-none transition-colors kbd-focus:ring-1 kbd-focus:ring-inset kbd-focus:ring-primary',
            selected ? 'border-border bg-accent' : 'border-transparent hover:bg-muted/50',
            sortable.isDragging && 'opacity-30',
          )}
        >
          <span
            className={cn(
              'size-1.5 shrink-0 rounded-full',
              running ? 'bg-success' : selected ? 'bg-primary' : 'bg-foreground-subtle',
            )}
          />
          <div className="flex min-w-0 flex-1 flex-col">
            {hasName ? (
              <>
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="min-w-[6ch] truncate text-[length:calc(12px*var(--ui-font-scale,1))] font-semibold text-foreground">
                    {command.name}
                  </span>
                  {byAgent && <AgentMark />}
                </span>
                <span className="flex min-w-0 items-center gap-1.5 font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
                  <span
                    className={cn(
                      'min-w-[4ch]',
                      byAgent ? 'whitespace-pre-wrap break-all' : 'truncate',
                    )}
                  >
                    {command.command || 'blank terminal'}
                  </span>
                  <ServerNote
                    urls={serverUrls}
                    starting={open && command.openPreview}
                    selected={selected}
                  />
                </span>
              </>
            ) : (
              <span className="truncate font-mono text-[length:calc(12px*var(--ui-font-scale,1))] font-medium text-foreground">
                {command.command || 'Blank terminal'}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <PreviewButton urls={serverUrls} selected={selected} onPreview={onPreview} />
            {byAgent && (
              <RowIcon
                title="Keep - make it yours, so agents can run it"
                onClick={onKeep}
                className="hover:bg-primary/15 hover:text-primary"
              >
                <Check className="size-3.5" />
              </RowIcon>
            )}
            {hasCommand && <RunStopButton running={running} onRun={onRun} onStop={onStop} />}
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52 bg-surface-elevated">
        {hasCommand && (
          <RunMenuItems
            running={running}
            open={open}
            onRun={onRun}
            onStop={onStop}
            onRestart={onRestart}
          />
        )}
        <PreviewMenuItems urls={serverUrls} onPreview={onPreview} />
        {hasCommand && <ContextMenuSeparator />}
        {byAgent && (
          <ContextMenuItem onSelect={onKeep}>
            <Check />
            Keep
          </ContextMenuItem>
        )}
        {/* Off the menu's own close: Delete opens a dialog (CLAUDE.md, Radix). */}
        <ContextMenuItem onSelect={() => setTimeout(onEdit, 0)}>
          <Pencil />
          Edit
        </ContextMenuItem>
        <ContextMenuItem variant="destructive" onSelect={() => setTimeout(onDelete, 0)}>
          <Trash2 />
          Delete
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** The "added by an agent" mark on a saved command not kept yet. In a narrow
 * list its words give way before the command's name does (down to the glyph;
 * the title still says it) - the name was squeezed to nothing beside it. */
function AgentMark() {
  return (
    <span
      title="Added by an agent - keep it to let agents run it"
      className="flex min-w-0 shrink-[4] items-center gap-1 rounded-sm bg-warning/15 px-1 text-[length:calc(10px*var(--ui-font-scale,1))] font-medium text-warning"
    >
      <Bot className="size-3 shrink-0" />
      <span className="truncate">added by an agent</span>
    </span>
  );
}

/** Inline add/edit form. Both fields are optional; an empty command opens a
 * blank terminal. */
function CommandForm({
  title,
  name,
  command,
  openPreview,
  onName,
  onCommand,
  onOpenPreview,
  onCancel,
  onSubmit,
  submitLabel,
  onDelete,
}: {
  title: string;
  name: string;
  command: string;
  openPreview: boolean;
  onName: (v: string) => void;
  onCommand: (v: string) => void;
  onOpenPreview: (v: boolean) => void;
  onCancel: () => void;
  onSubmit: () => void;
  submitLabel: string;
  onDelete?: () => void;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-md border border-ring bg-muted p-2.5">
      <div className="flex items-center gap-1.5">
        <Pencil className="size-3 text-primary" />
        <span className="text-[length:calc(12px*var(--ui-font-scale,1))] font-semibold text-foreground">
          {title}
        </span>
        <div className="flex-1" />
        {onDelete && (
          <button
            type="button"
            onClick={onDelete}
            className="flex items-center gap-1 rounded-sm border border-destructive/40 bg-destructive/[0.12] px-2 py-0.5 text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold text-destructive transition-colors hover:bg-destructive/20"
          >
            <Trash2 className="size-3" />
            Delete
          </button>
        )}
      </div>
      <label className="flex h-8 items-center gap-1.5 rounded-sm border border-border bg-input px-2.5">
        <Tag className="size-3 shrink-0 text-foreground-subtle" />
        <input
          value={name}
          onChange={(e) => onName(e.target.value)}
          placeholder="Name (optional)"
          className="min-w-0 flex-1 bg-transparent text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground outline-none placeholder:text-foreground-subtle"
        />
      </label>
      <label className="flex h-8 items-center gap-1.5 rounded-sm border border-ring bg-input px-2.5">
        <ChevronRight className="size-3 shrink-0 text-primary" />
        <input
          value={command}
          onChange={(e) => onCommand(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              onSubmit();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onCancel();
            }
          }}
          autoFocus
          placeholder="Command (optional)"
          spellCheck={false}
          className="min-w-0 flex-1 bg-transparent font-mono text-[length:calc(12px*var(--ui-font-scale,1))] text-foreground outline-none placeholder:text-foreground-subtle"
        />
      </label>
      <p className="flex items-center gap-1.5 text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
        <SquareTerminal className="size-3 shrink-0 text-foreground-subtle" />
        Leave the command empty to open a blank terminal - nothing runs.
      </p>
      <label className="flex cursor-pointer items-start gap-2 pt-0.5">
        <Checkbox
          checked={openPreview}
          onCheckedChange={(v) => onOpenPreview(v === true)}
          className="mt-[1px]"
          aria-label="Open preview when ready"
        />
        <span className="flex flex-col gap-0.5">
          <span className="text-[length:calc(12px*var(--ui-font-scale,1))] font-medium text-foreground">
            Open preview when ready
          </span>
          <span className="text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-muted">
            Opens a browser tab when the command prints its address. Restarting reloads that tab
            instead of opening another.
          </span>
        </span>
      </label>
      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-sm border border-border px-3 py-1 text-[length:calc(12px*var(--ui-font-scale,1))] font-medium text-foreground-muted transition-colors hover:text-foreground"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={onSubmit}
          className="flex items-center gap-1.5 rounded-sm bg-primary px-3 py-1 text-[length:calc(12px*var(--ui-font-scale,1))] font-semibold text-primary-foreground transition-colors hover:bg-primary/90"
        >
          <Plus className="size-3" />
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

/** The row's address: `● localhost:5173` while its server is up, `starting…`
 * for a preview command still waiting for one. */
function ServerNote({
  urls,
  starting,
  selected,
}: {
  urls: readonly string[];
  starting: boolean;
  selected: boolean;
}) {
  if (urls.length > 0) {
    // Shrinks with its row: a fixed-width address overflowed a narrow dock's
    // row and ran under the row's buttons (the preview globe sat on it).
    // Several servers: the first, then how many more (all in the title and
    // the terminal's header).
    return (
      <span
        className="flex min-w-0 items-center gap-1.5"
        title={urls.map((u) => addressParts(u).origin).join('\n')}
      >
        <span className="size-[5px] shrink-0 rounded-full bg-success" />
        <span className={cn('truncate', selected ? 'text-foreground' : 'text-foreground-muted')}>
          {addressParts(urls[0]).origin}
        </span>
        {urls.length > 1 && (
          <span className="shrink-0 text-foreground-subtle">+{urls.length - 1}</span>
        )}
      </span>
    );
  }
  if (!starting) return null;
  return <span className="shrink-0 font-sans text-foreground-subtle">starting…</span>;
}
