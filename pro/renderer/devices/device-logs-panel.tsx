import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ChevronDown, Pause, Play, Trash2 } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';
import { cn } from '@renderer/lib/utils';
import type { DeviceLogEntryWire } from '../../preload/devices';
import { appendEntries, filterEntries, timeOf, type LogFilter } from './device-logs-view';

const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';
const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';
const HEIGHT_KEY = 'double0-device-logs-height';

const LEVEL_TONE: Record<DeviceLogEntryWire['level'], string> = {
  debug: 'text-foreground-subtle',
  info: 'text-foreground-muted',
  warn: 'text-warning',
  error: 'text-destructive',
  fault: 'text-destructive',
};

function readHeight(): number {
  try {
    const n = Number(window.localStorage.getItem(HEIGHT_KEY));
    return Number.isFinite(n) && n >= 120 ? n : 220;
  } catch {
    return 220;
  }
}

/**
 * The device's logs under its screen: the followed app's output, its system
 * log and its crashes (pinned on top). The ring lives in main; this panel
 * reads it once and then takes the pushed batches.
 */
export function DeviceLogsPanel({ deviceId }: { deviceId: string }) {
  const api = window.api?.devices;
  const [entries, setEntries] = useState<DeviceLogEntryWire[]>([]);
  const [app, setApp] = useState<string | null>(null);
  const [apps, setApps] = useState<{ id: string; name: string }[]>([]);
  const [filter, setFilter] = useState<LogFilter>({ level: 'all', query: '' });
  const [paused, setPaused] = useState(false);
  const [height, setHeight] = useState(readHeight);
  const listRef = useRef<HTMLDivElement>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    if (!api) return;
    let live = true;
    void api.logs(deviceId).then((r) => {
      if (!live || 'error' in r) return;
      setEntries(r.entries);
      setApp(r.app);
    });
    void api.watchLogs(deviceId);
    const off = api.onLog((id, batch) => {
      if (id !== deviceId || pausedRef.current) return;
      setEntries((cur) => appendEntries(cur, batch));
    });
    return () => {
      live = false;
      off();
      void api.unwatchLogs(deviceId);
    };
  }, [api, deviceId]);

  const follow = (appId: string): void => {
    setEntries([]);
    setApp(appId);
    void api?.logs(deviceId, { follow: appId }).then((r) => {
      if (!('error' in r)) setEntries(r.entries);
    });
  };

  const view = useMemo(() => filterEntries(entries, filter), [entries, filter]);

  // Stick to the bottom unless the user scrolled up.
  const stick = useRef(true);
  /** Scrolled up and lines arrived since: the "latest" arrow shows. */
  const [awayFromEnd, setAwayFromEnd] = useState(false);
  useEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [view.rows.length]);
  const toLatest = (): void => {
    const el = listRef.current;
    if (!el) return;
    stick.current = true;
    setAwayFromEnd(false);
    el.scrollTop = el.scrollHeight;
  };

  const startDrag = (e: React.PointerEvent): void => {
    const y0 = e.clientY;
    const h0 = height;
    const move = (ev: PointerEvent): void =>
      setHeight(Math.max(120, Math.min(800, h0 - (ev.clientY - y0))));
    const up = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setHeight((h) => {
        try {
          window.localStorage.setItem(HEIGHT_KEY, String(h));
        } catch {
          // per-install memory only
        }
        return h;
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const appName = apps.find((a) => a.id === app)?.name ?? app;

  return (
    <div className="flex shrink-0 flex-col border-t border-border bg-surface" style={{ height }}>
      <div
        className="h-1 shrink-0 cursor-row-resize hover:bg-primary/40"
        onPointerDown={startDrag}
        aria-hidden
      />
      <div className="flex h-8 shrink-0 items-center gap-1.5 px-2">
        <DropdownMenu
          onOpenChange={(open) => {
            if (open) void api?.apps(deviceId).then((r) => !('error' in r) && setApps(r.apps));
          }}
        >
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={cn(
                'flex h-6 items-center gap-1 rounded-sm px-1.5 hover:bg-muted',
                TEXT_12,
              )}
            >
              <span className={app ? 'text-foreground' : 'text-foreground-muted'}>
                {appName ?? 'Choose an app'}
              </span>
              <ChevronDown className="size-3 text-foreground-subtle" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-[50vh] min-w-[220px] overflow-y-auto">
            <DropdownMenuLabel className="text-foreground-subtle">
              Follow the logs of
            </DropdownMenuLabel>
            {apps.map((a) => (
              <DropdownMenuItem key={a.id} onSelect={() => follow(a.id)}>
                <span className="flex-1 truncate">{a.name}</span>
                <span className={cn('truncate text-foreground-subtle', TEXT_11)}>{a.id}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <select
          aria-label="Level"
          value={filter.level}
          onChange={(e) =>
            setFilter((f) => ({ ...f, level: e.target.value as LogFilter['level'] }))
          }
          className={cn('h-6 rounded-sm bg-muted px-1 text-foreground', TEXT_11)}
        >
          <option value="all">All levels</option>
          <option value="warn">Warnings and errors</option>
          <option value="error">Errors only</option>
        </select>
        <input
          aria-label="Filter"
          placeholder="Filter"
          value={filter.query}
          onChange={(e) => setFilter((f) => ({ ...f, query: e.target.value }))}
          className={cn(
            'h-6 min-w-0 flex-1 rounded-sm bg-muted px-2 text-foreground outline-none',
            TEXT_12,
          )}
        />
        <button
          type="button"
          aria-label={paused ? 'Resume' : 'Pause'}
          title={paused ? 'Resume' : 'Pause'}
          onClick={() => setPaused((p) => !p)}
          className="flex size-6 items-center justify-center rounded-sm text-foreground-muted hover:bg-muted hover:text-foreground"
        >
          {paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
        </button>
        <button
          type="button"
          aria-label="Clear"
          title="Clear"
          onClick={() => setEntries([])}
          className="flex size-6 items-center justify-center rounded-sm text-foreground-muted hover:bg-muted hover:text-foreground"
        >
          <Trash2 className="size-3.5" />
        </button>
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={listRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            setAwayFromEnd(!stick.current);
          }}
          className={cn('min-h-0 flex-1 overflow-y-auto px-2 pb-2 font-mono', TEXT_11)}
        >
          {view.crashes.map((e) => (
            <pre
              key={`c${e.seq}`}
              className="mb-1 whitespace-pre-wrap rounded-sm bg-destructive/10 px-2 py-1 text-destructive"
            >
              {e.text}
            </pre>
          ))}
          {!app && !view.rows.length && (
            <div className="py-2 font-sans text-foreground-muted">
              Launch an app from the Apps menu, or pick one above to follow its logs. Values the
              system marks private show as &lt;private&gt;.
            </div>
          )}
          {app && !view.rows.length && !view.crashes.length && (
            <div className="py-2 font-sans text-foreground-muted">
              {entries.length
                ? 'No lines match the filter.'
                : `No lines from ${appName} yet - they show here while it runs.`}
            </div>
          )}
          {view.rows.map((e) => (
            <div key={e.seq} className="flex gap-2 whitespace-pre-wrap break-words leading-[1.45]">
              <span className="shrink-0 text-foreground-subtle">{timeOf(e.ts)}</span>
              <span className={cn('min-w-0', LEVEL_TONE[e.level])}>
                {e.tag && <span className="text-foreground-subtle">{e.tag}: </span>}
                {e.text}
              </span>
            </div>
          ))}
        </div>
        {awayFromEnd && (
          <button
            type="button"
            aria-label="Scroll to the latest line"
            title="Scroll to the latest line"
            onClick={toLatest}
            className="absolute bottom-3 right-4 flex size-7 items-center justify-center rounded-full border border-border bg-surface-elevated text-foreground-muted shadow-md transition-colors hover:text-foreground"
          >
            <ArrowDown className="size-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}
