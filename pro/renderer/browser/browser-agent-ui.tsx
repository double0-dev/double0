import { useEffect, useState, type CSSProperties } from 'react';
import { Bot, GlobeLock, Hand } from 'lucide-react';
import { setAgentTakeOver, useTabAgent, type AgentRect } from './agent-activity';
import { cn } from '@renderer/lib/utils';

// What an agent driving a browser tab looks like:
// the strip under the toolbar,
// a marker on the element it clicked or typed into, and the question before
// it opens a site that is not local.

const TEXT_11 = 'text-[length:calc(11px*var(--ui-font-scale,1))]';
const TEXT_12 = 'text-[length:calc(12px*var(--ui-font-scale,1))]';
const TEXT_13 = 'text-[length:calc(13px*var(--ui-font-scale,1))]';

/** How long the strip stays after the agent's last command. */
const STRIP_MS = 12_000;
/** How long the click marker shows. */
const MARKER_MS = 1600;

/** Re-render once `ms` from now (to hide something that timed out). */
function useExpiry(until: number): boolean {
  const [, tick] = useState(0);
  // Reading the clock in render is the point: a render after `until` must
  // hide at once, and the timer below re-renders when it passes.
  // eslint-disable-next-line react-hooks/purity -- see above
  const left = until - Date.now();
  useEffect(() => {
    if (left <= 0) return;
    const t = setTimeout(() => tick((n) => n + 1), left + 20);
    return () => clearTimeout(t);
  }, [left]);
  return left > 0;
}

export function AgentStrip({ tabId }: { tabId: string }) {
  const s = useTabAgent(tabId);
  const recent = useExpiry(s.at + STRIP_MS);
  if (!s.taken && (!recent || !s.agent)) return null;
  return (
    <div
      role="status"
      className={cn(
        'flex h-8 shrink-0 items-center gap-2 border-b px-2.5',
        s.taken ? 'border-border bg-surface' : 'border-primary bg-accent',
      )}
    >
      <Bot
        className={cn('size-3.5 shrink-0', s.taken ? 'text-foreground-muted' : 'text-primary')}
      />
      {s.taken ? (
        <span className={cn('min-w-0 truncate text-foreground-muted', TEXT_12)}>
          {`You took over this tab - ${s.agent ?? 'the agent'}'s commands here are refused`}
        </span>
      ) : (
        <span className={cn('min-w-0 truncate', TEXT_12)}>
          <span className="font-semibold text-foreground">{s.agent} is using this tab</span>
          {s.action && <span className="text-foreground-muted"> · {s.action}</span>}
        </span>
      )}
      <div className="min-w-0 flex-1" />
      <button
        type="button"
        onClick={() => setAgentTakeOver(tabId, !s.taken)}
        className={cn(
          'flex h-[22px] shrink-0 items-center gap-1.5 rounded-sm border border-border-strong bg-surface px-2 font-semibold text-foreground hover:bg-muted',
          TEXT_11,
        )}
      >
        {!s.taken && <Hand className="size-3" />}
        {s.taken ? 'Let the agent continue' : 'Take over'}
      </button>
    </div>
  );
}

/** The element the agent just clicked or typed into: outlined, with a bot badge. */
export function AgentMarker({
  tabId,
  place,
}: {
  tabId: string;
  /** Page CSS px → position over the page (zoom and offsets applied). */
  place: (r: AgentRect) => CSSProperties | null;
}) {
  const s = useTabAgent(tabId);
  const shown = useExpiry((s.marker?.at ?? 0) + MARKER_MS);
  if (!shown || !s.marker) return null;
  const style = place(s.marker.rect);
  if (!style) return null;
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute z-20 rounded-sm outline-2 outline-info outline-offset-2"
      style={style}
    >
      <span className="absolute -left-2.5 -top-2.5 flex size-5 items-center justify-center rounded-full bg-info ring-2 ring-background">
        <Bot className="size-3 text-white" />
      </span>
    </div>
  );
}

/** "Let Claude Code open github.com?" - over the page of the tab it would open in. */
export function OriginPrompt({ tabId }: { tabId: string }) {
  const { confirm } = useTabAgent(tabId);
  if (!confirm) return null;
  const who = confirm.agent === 'An agent' ? 'the agent' : confirm.agent;
  // A remote host's agent: the host
  // asks, since anything running on it can send these requests.
  const hostLabel = confirm.hostLabel ?? 'The host';
  const title =
    confirm.kind === 'host-port'
      ? `${hostLabel} wants to open ${confirm.host}`
      : confirm.kind === 'host-tab'
        ? `${hostLabel} wants to use ${confirm.host}`
        : `Let ${who} open ${confirm.host}?`;
  const detail =
    confirm.kind === 'host-port'
      ? `No terminal of this session on ${hostLabel} announced that port. Allowing it forwards ${hostLabel}'s ${confirm.host} to this computer and opens it here.`
      : confirm.kind === 'host-tab'
        ? `An agent on ${hostLabel} asked to read or drive this tab, which is not one of ${hostLabel}'s pages. It uses your logged-in browser profile, so on ${confirm.host} it would act as you.`
        : `The agent wants to leave localhost. This tab uses your logged-in browser profile, so on ${confirm.host} it would act as you.`;
  const button = (label: string, onClick: () => void, primary = false) => (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'h-[26px] rounded-sm px-2.5 font-semibold',
        primary
          ? 'bg-primary text-primary-foreground hover:bg-primary-hover'
          : 'border border-border-strong bg-surface text-foreground hover:bg-muted',
        TEXT_11,
      )}
    >
      {label}
    </button>
  );
  return (
    <div className="pointer-events-auto absolute inset-x-0 top-6 z-30 flex justify-center px-3">
      <div
        role="alertdialog"
        aria-label={title}
        onKeyDown={(e) => {
          if (e.key === 'Escape') confirm.answer('deny');
        }}
        className="flex w-full max-w-[440px] flex-col gap-3 rounded-lg border border-border-strong bg-surface-elevated p-4 shadow-lg"
      >
        <div className="flex items-center gap-2">
          <GlobeLock className="size-4 shrink-0 text-warning" />
          <span className={cn('font-semibold text-foreground', TEXT_13)}>{title}</span>
        </div>
        <p className={cn('leading-relaxed text-foreground-muted', TEXT_12)}>{detail}</p>
        <div className="truncate rounded-sm bg-muted px-2.5 py-1.5 font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
          {confirm.url}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {button('Deny', () => confirm.answer('deny'))}
          {button('Allow once', () => confirm.answer('once'))}
          {button(`Allow ${confirm.host} for this session`, () => confirm.answer('session'), true)}
        </div>
      </div>
    </div>
  );
}
