import { useEffect, useState, type CSSProperties } from 'react';
import { useDraggable } from '@dnd-kit/core';
import {
  ArrowRightLeft,
  Bookmark,
  Plus,
  Bug,
  ChevronDown,
  ChevronUp,
  ChevronsDown,
  ChevronsUp,
  CircleMinus,
  Equal,
  Layers,
  Maximize2,
  Sparkles,
  SquareArrowOutUpRight,
  SquareCheck,
  SquareKanban,
  Check,
  Loader2,
} from 'lucide-react';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu';
import { cn } from '@renderer/lib/utils';
import type { AgentSession } from '@renderer/lib/collections';
import { JIRA_STATUS_META, useJira, type JiraCard, type JiraTransition } from './context';
import { transitionForColumn } from './derive';

const TYPE_META: Record<string, { color: string; Icon: typeof Bookmark }> = {
  story: { color: '#10b981', Icon: Bookmark },
  bug: { color: '#ef4444', Icon: Bug },
  task: { color: '#2563eb', Icon: SquareCheck },
  epic: { color: '#8250df', Icon: Layers },
};

const PRIORITY_META: Record<string, { color: string; Icon: typeof ChevronUp }> = {
  highest: { color: '#ef4444', Icon: ChevronsUp },
  high: { color: '#f97316', Icon: ChevronUp },
  medium: { color: '#f59e0b', Icon: Equal },
  low: { color: '#2563eb', Icon: ChevronDown },
  lowest: { color: '#60a5fa', Icon: ChevronsDown },
};

/** Same look as the TaskCard strip - a jira card's linked agent session. */
const SESSION_STRIP: Record<AgentSession['status'], { label: string; className: string }> = {
  active: { label: 'running', className: 'bg-accent text-primary hover:bg-primary/20' },
  'needs-input': {
    label: 'needs input',
    className: 'bg-warning/[0.12] text-warning hover:bg-warning/20',
  },
  finished: { label: 'finished', className: 'bg-info/[0.12] text-info hover:bg-info/20' },
  idle: { label: 'idle', className: 'bg-muted text-foreground-muted hover:bg-border' },
  done: { label: 'idle', className: 'bg-muted text-foreground-muted hover:bg-border' },
  archived: { label: 'archived', className: 'bg-muted text-foreground-muted hover:bg-border' },
};

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '') + (parts[1]?.[0] ?? '')).toUpperCase() || '?';
}

export function JiraCardBody({
  card,
  ghost = false,
  onOpenSession,
}: {
  card: JiraCard;
  ghost?: boolean;
  onOpenSession?: () => void;
}) {
  const { sessionsById } = useJira();
  const { ticket, placement, bucketColor } = card;
  const type = TYPE_META[ticket.issueType.toLowerCase()] ?? TYPE_META.task;
  const priority = ticket.priority ? PRIORITY_META[ticket.priority.toLowerCase()] : null;
  const status = JIRA_STATUS_META[ticket.statusCategory];
  const session = placement?.sessionId ? sessionsById.get(placement.sessionId) : null;
  const strip = session ? SESSION_STRIP[session.status] : null;

  // The duplicate-tint: a feed copy of a bucketed ticket wears the bucket's color.
  const tint: CSSProperties | undefined = bucketColor
    ? { backgroundColor: `${bucketColor}14`, borderColor: `${bucketColor}40` }
    : undefined;

  return (
    <div
      style={tint}
      className={cn(
        'flex flex-col gap-1.5 rounded-md border border-border bg-surface-elevated p-2.5',
        ghost && 'rotate-2 shadow-lg',
      )}
    >
      <div className="flex items-center gap-1.5">
        <span
          className="flex size-4 shrink-0 items-center justify-center rounded-[4px]"
          style={{ backgroundColor: type.color }}
        >
          <type.Icon className="size-2.5 text-white" />
        </span>
        <span className="font-mono text-[10px] font-medium text-foreground-subtle">
          {ticket.key}
        </span>
        <span className="flex-1" />
        {priority && (
          <priority.Icon className="size-3.5" style={{ color: priority.color }} aria-hidden />
        )}
      </div>
      <p className="text-xs leading-[1.35] font-medium text-foreground">{ticket.summary}</p>
      {strip && session && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenSession?.();
          }}
          className={cn(
            'flex cursor-pointer items-center gap-1.5 rounded-sm px-1.5 py-1 text-left font-mono text-[10px] font-medium',
            strip.className,
          )}
        >
          <Sparkles className="size-2.5 shrink-0" />
          <span className="truncate">
            {session.agent || 'Session'} · {strip.label}
          </span>
        </button>
      )}
      <div className="flex items-center gap-2">
        <span
          className={cn('rounded-sm px-1.5 py-0.5 font-mono text-[9.5px] font-medium', status.chip)}
        >
          {ticket.status}
        </span>
        {ticket.storyPoints != null && (
          <span className="font-mono text-[9.5px] font-medium text-foreground-muted">
            {ticket.storyPoints} SP
          </span>
        )}
        <span className="flex-1" />
        {ticket.assignee && (
          <span
            title={ticket.assignee.displayName}
            className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted font-mono text-[8px] font-semibold text-foreground-muted"
          >
            {initialsOf(ticket.assignee.displayName)}
          </span>
        )}
      </div>
    </div>
  );
}

function JiraMoveItems({ card }: { card: JiraCard }) {
  const { boardColumns, moveToJiraColumn, transitionsFor, applyTransition, openInJira } = useJira();
  const ticketKey = card.ticket.key;
  const [transitions, setTransitions] = useState<JiraTransition[] | null>(null);
  // Radix mounts submenu content on open, so mounting IS the fetch trigger;
  // the provider's promise cache dedupes StrictMode's double effect.
  useEffect(() => {
    let live = true;
    void transitionsFor(ticketKey).then((t) => {
      if (live) setTransitions(t);
    });
    return () => {
      live = false;
    };
  }, [ticketKey, transitionsFor]);
  if (transitions === null) {
    return (
      <ContextMenuItem disabled>
        <Loader2 className="animate-spin" /> Loading moves…
      </ContextMenuItem>
    );
  }
  // The board's columns are how the user thinks (TODO/BLOCKED/…): moving to
  // one resolves the matching transition. No software board → raw transitions.
  if (boardColumns.length > 0) {
    return (
      <>
        {boardColumns.map((column) => {
          const current =
            card.ticket.statusId != null && column.statusIds.includes(card.ticket.statusId);
          const pick = transitionForColumn(transitions, column);
          const dot = current
            ? JIRA_STATUS_META[card.ticket.statusCategory].dot
            : pick
              ? JIRA_STATUS_META[pick.toCategory].dot
              : 'bg-border-strong';
          return (
            <ContextMenuItem
              key={column.name}
              disabled={!current && !pick}
              onSelect={() => {
                if (!current) void moveToJiraColumn(ticketKey, column);
              }}
            >
              <span className={cn('size-2 shrink-0 rounded-full', dot)} />
              <span className="min-w-0 flex-1 truncate">{column.name}</span>
              {current && <Check className="text-primary" />}
              {!current && pick?.hasScreen && (
                <SquareArrowOutUpRight className="size-3 shrink-0 text-foreground-subtle" />
              )}
            </ContextMenuItem>
          );
        })}
      </>
    );
  }
  if (transitions.length === 0) {
    return <ContextMenuItem disabled>No moves available</ContextMenuItem>;
  }
  return (
    <>
      {transitions.map((t) => (
        <ContextMenuItem
          key={t.id}
          onSelect={() => {
            // A transition demanding a screen (required fields) can't finish
            // here - hand it to Jira instead of failing the POST.
            if (t.hasScreen) openInJira(ticketKey);
            else void applyTransition(ticketKey, t.id);
          }}
        >
          <span
            className={cn('size-2 shrink-0 rounded-full', JIRA_STATUS_META[t.toCategory].dot)}
          />
          <span className="min-w-0 flex-1 truncate">{t.name}</span>
          {t.hasScreen && (
            <SquareArrowOutUpRight className="size-3 shrink-0 text-foreground-subtle" />
          )}
        </ContextMenuItem>
      ))}
    </>
  );
}

export function JiraTicketCard({
  card,
  dndId,
  draggable = true,
}: {
  card: JiraCard;
  dndId: string;
  /** Every card drags BY DEFAULT - out of feeds and between buckets alike;
   * only local columns accept drops (filter columns are queries). Pass false
   * to render a static card. */
  draggable?: boolean;
}) {
  const {
    columns,
    moveTicket,
    openTicket,
    openInJira,
    startTicketSession,
    openTicketSession,
    openColumnEditor,
  } = useJira();
  const { ticket, placement } = card;
  const buckets = columns.filter((c) => c.kind === 'local');
  const bucketed = placement?.columnId != null;
  const hasSession = placement?.sessionId != null;

  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: dndId,
    data: { type: 'jira-ticket', key: ticket.key },
    disabled: !draggable,
  });

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={setNodeRef}
          {...attributes}
          {...(draggable ? listeners : {})}
          onClick={() => openTicket(ticket)}
          onContextMenu={(e) => e.stopPropagation()}
          className={cn('cursor-pointer', isDragging && 'opacity-40')}
        >
          <JiraCardBody card={card} onOpenSession={() => openTicketSession(ticket.key)} />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-56 bg-surface-elevated">
        {hasSession && (
          <ContextMenuItem onSelect={() => openTicketSession(ticket.key)}>
            <SquareArrowOutUpRight className="text-foreground-muted" /> Open session
          </ContextMenuItem>
        )}
        <ContextMenuItem onSelect={() => setTimeout(() => void startTicketSession(ticket), 0)}>
          <Sparkles className="text-primary" /> Create session
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => setTimeout(() => openTicket(ticket), 0)}>
          <Maximize2 className="text-foreground-muted" /> Open details
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <ArrowRightLeft className="text-foreground-muted" /> Move in Jira
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-48 bg-surface-elevated">
            <JiraMoveItems card={card} />
          </ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <SquareKanban className="text-foreground-muted" /> Move to column
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-48 bg-surface-elevated">
            {buckets.length === 0 && (
              <ContextMenuItem disabled>No local columns yet</ContextMenuItem>
            )}
            {buckets.map((bucket) => (
              <ContextMenuItem key={bucket.id} onSelect={() => moveTicket(ticket.key, bucket.id)}>
                <span
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: bucket.color }}
                />
                <span className="min-w-0 flex-1 truncate">{bucket.name}</span>
                {placement?.columnId === bucket.id && <Check className="text-primary" />}
              </ContextMenuItem>
            ))}
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => setTimeout(() => openColumnEditor(null, 'local'), 0)}>
              <Plus className="text-foreground-muted" /> New local column…
            </ContextMenuItem>
          </ContextMenuSubContent>
        </ContextMenuSub>
        {bucketed && (
          <ContextMenuItem onSelect={() => moveTicket(ticket.key, null)}>
            <CircleMinus className="text-foreground-muted" /> Remove from column
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => openInJira(ticket.key)}>
          <SquareArrowOutUpRight className="text-foreground-muted" /> Open in Jira
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
