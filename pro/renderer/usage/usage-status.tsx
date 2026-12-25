import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { useHostStatus, useHostStatuses } from '@renderer/lib/hosts/host-status';
import { useHosts } from '@renderer/lib/hosts/host-directory';
import { currentHostOfPath } from '@renderer/lib/hosts/host-of-path';
import type { StatusBarItemProps } from '@renderer/lib/extension/types';
import { createPortal } from 'react-dom';
import { ChevronDown, Gauge, Hexagon, Info, RefreshCw, Sparkles } from 'lucide-react';
import { refreshUsage, useUsageSnapshot, type UsageProvider } from './usage-store';
import { InsightsFooter } from '../usage-insights/usage-footer';
import {
  buildUsageView,
  formatUpdated,
  groupByMachine,
  lastUpdated,
  staleText,
  type AccountView,
  type UsageHosts,
  type UsageTone,
  type WindowView,
  usageNeedsUpdateText,
} from './usage-view';
import { useNow } from '@renderer/lib/use-now';
import { cn } from '@renderer/lib/utils';

/**
 * The status bar's usage item and its popover (design `StatusBar/Usage`,
 * `StatusBar/Usage - No Agent`, `Popover/Usage`, `Popover/Usage - All
 * Accounts`). The item follows the focused tab: its agent's account and the
 * current-session percentage, or a bare gauge when the tab runs no agent that
 * has reported in. Clicking it opens the popover above it; a click outside or
 * Esc closes it. What is shown when lives in usage-view.ts.
 */

// Literal class names (Tailwind only generates what it can read in the source).
const T10 = 'text-[length:calc(10px*var(--ui-font-scale,1))]';
const T11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';
const T12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';

const TONE_BG: Record<UsageTone, string> = {
  ok: 'bg-primary',
  warning: 'bg-warning',
  danger: 'bg-destructive',
};
const TONE_TEXT: Record<UsageTone, string> = {
  ok: '',
  warning: 'text-warning',
  danger: 'text-destructive',
};

function ProviderIcon({ provider, className }: { provider: UsageProvider; className?: string }) {
  // Claude Code tabs wear Sparkles across the app; Codex has no mark of its own yet.
  const Icon = provider === 'claude' ? Sparkles : Hexagon;
  return <Icon aria-hidden className={className} />;
}

/**
 * A limit bar. The popover's tracks are `bg-border`, not `bg-muted`: in the
 * dark theme `--muted` is a shade off `--surface-elevated` and the track
 * vanished.
 */
function Meter({
  percent,
  tone,
  className,
}: {
  percent: number;
  tone: UsageTone;
  className?: string;
}) {
  return (
    <div className={cn('h-1 overflow-hidden rounded-full', className)}>
      <div className={cn('h-full rounded-full', TONE_BG[tone])} style={{ width: `${percent}%` }} />
    </div>
  );
}

function SectionLabel({ children }: { children: string }) {
  return (
    <div
      className={cn(
        'font-mono font-medium tracking-[0.06em] text-foreground-subtle uppercase',
        T10,
      )}
    >
      {children}
    </div>
  );
}

function AccountTag({ label, active }: { label: string; active?: boolean }) {
  return (
    <span
      className={cn(
        'shrink-0 rounded-sm px-[5px] font-mono font-medium',
        T10,
        active
          ? 'bg-accent text-accent-foreground'
          : 'border border-border-strong text-foreground-muted',
      )}
    >
      {label}
    </span>
  );
}

function LimitRow({ w }: { w: WindowView }) {
  return (
    <div className="flex flex-col gap-[5px]">
      <div className="flex items-center gap-2">
        <span className={cn('min-w-0 flex-1 truncate text-foreground-muted', T12)}>{w.label}</span>
        {w.resetText && (
          <span className={cn('shrink-0 font-mono text-foreground-subtle', T10)}>
            {w.resetText}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2.5">
        <Meter percent={w.percent} tone={w.tone} className="flex-1 bg-border" />
        <span
          className={cn(
            'w-[34px] shrink-0 text-right font-mono font-medium text-foreground',
            T11,
            TONE_TEXT[w.tone],
          )}
        >
          {w.percent}%
        </span>
      </div>
    </div>
  );
}

/** What an account with no windows says instead. */
function emptyText(a: AccountView): string {
  if (a.stale) return staleText(a);
  if (a.error) return a.error;
  return a.provider === 'claude'
    ? "No limits reported yet. They appear after Claude's first reply."
    : 'No limits reported yet.';
}

function AccountHead({ a, active }: { a: AccountView; active?: boolean }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <ProviderIcon
        provider={a.provider}
        className={cn('size-[13px] shrink-0', active ? 'text-primary' : 'text-foreground-muted')}
      />
      <span className={cn('shrink-0 font-medium text-foreground', T12)}>{a.providerName}</span>
      <AccountTag label={a.tag} active={active} />
    </div>
  );
}

/** The focused tab's account: every window in full. */
function ActiveAccount({ a }: { a: AccountView }) {
  return (
    <div
      className={cn('flex flex-col gap-2.5 px-3 py-3', a.stale && 'opacity-60')}
      data-stale={a.stale || undefined}
    >
      <SectionLabel>This tab</SectionLabel>
      <div className="flex flex-col gap-[3px]">
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <AccountHead a={a} active />
          </div>
          {a.plan && (
            <span
              className={cn(
                'shrink-0 rounded-sm bg-muted px-1.5 font-mono font-medium text-foreground-muted',
                T10,
              )}
            >
              {a.plan}
            </span>
          )}
        </div>
        {a.email && (
          <div
            className={cn('truncate pl-[19px] font-mono text-foreground-subtle', T10)}
            title={a.email}
          >
            {a.email}
          </div>
        )}
      </div>
      {a.windows.map((w) => (
        <LimitRow key={w.id} w={w} />
      ))}
      {(a.windows.length === 0 || a.error || a.stale) && (
        <p
          className={cn(
            'leading-snug',
            T11,
            a.error && !a.stale ? 'text-warning' : 'text-foreground-subtle',
          )}
        >
          {emptyText(a)}
        </p>
      )}
    </div>
  );
}

/** Any other account: two compact meters, the full rows behind the chevron. */
function CompactAccount({
  a,
  expanded,
  onToggle,
}: {
  a: AccountView;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <div
      className={cn('flex flex-col gap-1.5 rounded-sm px-2 py-1.5', a.stale && 'opacity-60')}
      data-stale={a.stale || undefined}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-label={`${a.providerName} ${a.tag}: ${expanded ? 'hide' : 'show'} limits`}
        className="flex w-full items-center gap-2 text-left"
      >
        <div className="min-w-0 flex-1">
          <AccountHead a={a} />
        </div>
        <ChevronDown
          aria-hidden
          className={cn(
            'size-3 shrink-0 text-foreground-subtle transition-transform',
            expanded && 'rotate-180',
          )}
        />
      </button>
      {expanded ? (
        <div className="flex flex-col gap-2.5 pl-[19px]">
          {a.email && (
            <div className={cn('truncate font-mono text-foreground-subtle', T10)} title={a.email}>
              {a.email}
              {a.plan ? ` · ${a.plan}` : ''}
            </div>
          )}
          {a.windows.map((w) => (
            <LimitRow key={w.id} w={w} />
          ))}
          {(a.windows.length === 0 || a.error || a.stale) && (
            <p
              className={cn(
                'leading-snug',
                T11,
                a.error && !a.stale ? 'text-warning' : 'text-foreground-subtle',
              )}
            >
              {emptyText(a)}
            </p>
          )}
        </div>
      ) : a.windows.length > 0 ? (
        <div className="flex items-center gap-3.5 pl-[19px]">
          {a.windows.slice(0, 2).map((w) => (
            <div key={w.id} className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className={cn('w-[26px] shrink-0 font-mono text-foreground-subtle', T10)}>
                {w.short}
              </span>
              <Meter percent={w.percent} tone={w.tone} className="min-w-0 flex-1 bg-border" />
              <span
                className={cn(
                  'w-[28px] shrink-0 text-right font-mono font-medium text-foreground-muted',
                  T10,
                  TONE_TEXT[w.tone],
                )}
              >
                {w.percent}%
              </span>
            </div>
          ))}
        </div>
      ) : (
        <p
          className={cn(
            'truncate pl-[19px]',
            T10,
            a.error ? 'text-warning' : 'text-foreground-subtle',
          )}
        >
          {a.stale ? staleText(a) : (a.error ?? 'No limits reported yet')}
        </p>
      )}
      {a.stale && !expanded && a.windows.length > 0 && (
        <p className={cn('truncate pl-[19px] text-foreground-subtle', T10)}>{staleText(a)}</p>
      )}
    </div>
  );
}

function UsagePopover({
  active,
  others,
  now,
  panelRef,
  anchor,
  updateHostLabel,
  onClose,
}: {
  active: AccountView | null;
  others: AccountView[];
  now: number;
  panelRef: RefObject<HTMLDivElement | null>;
  anchor: { right: number; bottom: number };
  updateHostLabel?: string | null;
  onClose?: () => void;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [refreshing, setRefreshing] = useState(false);
  const updated = formatUpdated(lastUpdated(active ? [active] : others), now);
  const toggle = (key: string): void =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const refresh = (): void => {
    if (refreshing) return;
    setRefreshing(true);
    void refreshUsage(true).finally(() => setRefreshing(false));
  };

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label="Usage limits"
      tabIndex={-1}
      style={{
        right: anchor.right,
        bottom: anchor.bottom,
        width: 'calc(300px * var(--ui-font-scale, 1))',
      }}
      className="fixed z-50 flex max-h-[70vh] flex-col overflow-hidden rounded-lg border border-border-strong bg-popover font-sans text-popover-foreground shadow-[0_12px_32px_rgba(0,0,0,0.18)] outline-none"
    >
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border px-3 py-2.5">
        <Gauge aria-hidden className="size-[13px] text-foreground-muted" />
        <span className={cn('font-semibold text-foreground', T12)}>Usage limits</span>
        <div className="flex-1" />
        {updated && <span className={cn('font-mono text-foreground-subtle', T10)}>{updated}</span>}
        <button
          type="button"
          onClick={refresh}
          aria-label="Refresh usage"
          title="Refresh"
          className="rounded-sm p-0.5 text-foreground-subtle hover:bg-muted hover:text-foreground-muted"
        >
          <RefreshCw aria-hidden className={cn('size-[11px]', refreshing && 'animate-spin')} />
        </button>
      </div>
      <div className="min-h-0 overflow-y-auto">
        {updateHostLabel && (
          // A tab on a host whose daemon predates `usage`:
          // its limits stay there until the runtime is updated.
          <p
            data-testid="usage-remote"
            className={cn('border-b border-border px-3 py-2.5 text-foreground-muted', T12)}
          >
            {usageNeedsUpdateText(updateHostLabel)}
          </p>
        )}
        {active && <ActiveAccount a={active} />}
        {others.length > 0 && (
          <div
            className={cn('flex flex-col gap-0.5 px-1 py-2.5', active && 'border-t border-border')}
          >
            <div className="px-2 pb-1">
              <SectionLabel>{active ? 'Other accounts' : 'Accounts'}</SectionLabel>
            </div>
            {groupByMachine(others, !!active?.hostId).map((g) => (
              <div
                key={g.hostId ?? 'local'}
                className="flex flex-col gap-0.5"
                data-machine={g.title}
              >
                {g.title && (
                  <div className={cn('px-2 pt-1 font-medium text-foreground-muted', T10)}>
                    {g.title}
                  </div>
                )}
                {g.accounts.map((a) => (
                  <CompactAccount
                    key={a.key}
                    a={a}
                    expanded={expanded.has(a.key)}
                    onToggle={() => toggle(a.key)}
                  />
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
      <InsightsFooter now={now} onDone={() => onClose?.()} />
      <div
        className={cn(
          'flex shrink-0 items-center gap-1.5 border-t border-border bg-muted px-3 py-2 text-foreground-subtle',
          T11,
        )}
      >
        <Info aria-hidden className="size-[11px] shrink-0" />
        <span className="truncate">Claude updates while it runs · Codex every 5 min</span>
      </div>
    </div>
  );
}

export function UsageStatusItem({
  focusedPtyId,
  updateHostLabel = null,
}: {
  focusedPtyId: string | null;
  /**
   * The session's host label when its daemon predates `usage`
   * - the popover says to update the runtime there.
   */
  updateHostLabel?: string | null;
}) {
  const snapshot = useUsageSnapshot();
  const now = useNow();
  const statuses = useHostStatuses();
  const hostList = useHosts();
  const hosts = useMemo<UsageHosts>(() => {
    const out: UsageHosts = {};
    for (const h of hostList) {
      out[h.id] = { label: h.label, reachable: statuses[h.id]?.state === 'connected' };
    }
    return out;
  }, [hostList, statuses]);
  const view = useMemo(
    () => buildUsageView(snapshot, focusedPtyId, now, hosts),
    [snapshot, focusedPtyId, now, hosts],
  );
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ right: number; bottom: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const place = useCallback(() => {
    const r = triggerRef.current?.getBoundingClientRect();
    if (!r) return;
    setAnchor({
      right: Math.max(8, window.innerWidth - r.right),
      bottom: window.innerHeight - r.top + 6,
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    // Opening is the moment someone wants current numbers: Codex is re-asked
    // if its last answer is more than a minute old.
    void refreshUsage(false);
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  // Focus moves into the panel once it is placed, so Esc and Tab start there.
  const placed = anchor !== null;
  useEffect(() => {
    if (open && placed) panelRef.current?.focus();
  }, [open, placed]);

  if (view.kind === 'hidden') return null;

  const first = view.kind === 'agent' ? view.active.windows[0] : undefined;
  const alertClass = view.alert ? TONE_TEXT[view.alert] : '';
  const label =
    view.kind === 'agent'
      ? `Usage limits: ${view.active.providerName} ${view.active.tag}${first ? `, ${first.label} ${first.percent}%` : ''}`
      : 'Usage limits';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        title={label}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          'flex h-[18px] shrink-0 items-center gap-[5px] rounded-sm px-1.5 hover:bg-muted hover:text-foreground',
          open && 'bg-muted text-foreground',
        )}
      >
        {view.kind === 'agent' ? (
          <>
            <ProviderIcon
              provider={view.active.provider}
              className={cn('size-[11px]', alertClass)}
            />
            <span>{view.active.tag}</span>
            {first && (
              <>
                <Meter
                  percent={first.percent}
                  tone={first.tone}
                  className="w-[18px] bg-border-strong"
                />
                <span>{first.percent}%</span>
              </>
            )}
          </>
        ) : (
          <Gauge aria-hidden className={cn('size-3', alertClass)} />
        )}
      </button>
      {open &&
        anchor &&
        createPortal(
          <UsagePopover
            active={view.kind === 'agent' ? view.active : null}
            others={view.kind === 'agent' ? view.others : view.accounts}
            now={now}
            panelRef={panelRef}
            anchor={anchor}
            updateHostLabel={updateHostLabel}
            onClose={() => setOpen(false)}
          />,
          document.body,
        )}
    </>
  );
}

/**
 * The status bar slot (`RendererExtension.statusBarItems`): the item for the
 * focused tab, told when the session's host runs a daemon that predates
 * `usage` - connected without the cap only; an unreachable
 * host's accounts show greyed instead.
 */
export function UsageStatusBarItem({ focusedPtyId, sessionPath }: StatusBarItemProps) {
  const hosts = useHosts();
  const sessionHost = currentHostOfPath(sessionPath);
  const status = useHostStatus(sessionHost);
  const updateHostLabel =
    sessionHost && status?.state === 'connected' && status.caps && !status.caps.includes('usage')
      ? (hosts.find((h) => h.id === sessionHost)?.label ?? 'the server')
      : null;
  return <UsageStatusItem focusedPtyId={focusedPtyId} updateHostLabel={updateHostLabel} />;
}
