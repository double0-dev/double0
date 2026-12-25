import { useMemo, useState } from 'react';
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCorners,
  pointerWithin,
  rectIntersection,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  horizontalListSortingStrategy,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  Diamond,
  Funnel,
  Loader2,
  Palette,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SearchX,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
import { EmptyState } from '@renderer/components/ui/empty-state';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu';
import { cn } from '@renderer/lib/utils';
import type { JiraColumn } from '../db/collections';
import { useJira, type JiraCard } from './context';
import { searchCards, ticketMatches } from './search';
import { useTicketSearch, type TicketSearch } from './use-ticket-search';
import { betweenOrder, dropOrder, sortByOrder } from '../tasks/order';
import { requestOpenSettings } from '@renderer/lib/settings/open-settings';
import { JiraCardBody, JiraTicketCard } from './jira-ticket-card';

/** Drop-target ids: a whole bucket (append) or a card inside one (before). */
const colDropId = (columnId: string): string => `col:${columnId}`;
const cardDropId = (placementId: string): string => `place:${placementId}`;

function relativeTime(date: Date): string {
  const mins = Math.floor((Date.now() - date.getTime()) / 60_000);
  if (mins < 1) return 'just now';
  if (mins === 1) return '1 min ago';
  return `${String(mins)} min ago`;
}

function BucketDropZone({ column, children }: { column: JiraColumn; children: React.ReactNode }) {
  const { isOver, setNodeRef } = useDroppable({
    id: colDropId(column.id),
    data: { columnId: column.id },
  });
  return (
    <div
      ref={setNodeRef}
      className={cn(
        'flex min-h-8 flex-1 flex-col gap-2 overflow-y-auto rounded-md p-0.5',
        isOver && 'bg-primary/5 outline-1 outline-dashed outline-primary/40',
      )}
    >
      {children}
    </div>
  );
}

function BucketCardSlot({
  placementId,
  children,
}: {
  placementId: string;
  children: React.ReactNode;
}) {
  const { isOver, setNodeRef } = useDroppable({
    id: cardDropId(placementId),
    data: { placementId },
  });
  return (
    <div ref={setNodeRef} className={cn(isOver && 'rounded-md ring-1 ring-primary/50')}>
      {children}
    </div>
  );
}

function ColumnHeader({
  column,
  count,
  handleProps,
  onEdit,
  onDelete,
}: {
  column: JiraColumn;
  /** `7`, or `1 of 7` while a search narrows the board. */
  count: string;
  /** dnd-kit's drag listeners - the header is the column's drag handle. */
  handleProps: Record<string, unknown>;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          {...handleProps}
          className="flex cursor-grab flex-col gap-0.5 px-1 pt-0.5 outline-none active:cursor-grabbing"
        >
          <div className="flex items-center gap-1.5">
            {column.kind === 'filter' ? (
              <Funnel className="size-3 shrink-0 text-foreground-subtle" />
            ) : (
              <span
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: column.color }}
              />
            )}
            <span className="truncate font-mono text-[10px] font-semibold tracking-[0.5px] text-foreground-muted uppercase">
              {column.name}
            </span>
            <span className="font-mono text-[10px] text-foreground-subtle">{count}</span>
          </div>
          {column.kind === 'filter' && (
            <p
              title={column.jql}
              className="truncate pl-[18px] font-mono text-[9.5px] text-foreground-subtle"
            >
              {column.jql}
            </p>
          )}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52 bg-surface-elevated">
        <ContextMenuItem onSelect={() => setTimeout(onEdit, 0)}>
          {column.kind === 'filter' ? (
            <>
              <Pencil className="text-foreground-muted" /> Edit column…
            </>
          ) : (
            <>
              <Palette className="text-foreground-muted" /> Edit name & color…
            </>
          )}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onSelect={() => setTimeout(onDelete, 0)}>
          <Trash2 /> Delete column
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** One sortable board column: drag its header to reorder (tasks-board parity). */
function BoardColumn({
  column,
  cards,
  count,
  searching,
  loading,
  onEdit,
  onDelete,
}: {
  column: JiraColumn;
  cards: JiraCard[];
  count: string;
  /** A search narrows the board - an empty column says No matches. */
  searching: boolean;
  loading: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: column.id,
    data: { type: 'column' },
  });

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        'flex max-h-full w-[232px] shrink-0 flex-col gap-2 rounded-lg bg-surface p-2',
        isDragging && 'opacity-40',
      )}
    >
      <ColumnHeader
        column={column}
        count={count}
        handleProps={{ ...attributes, ...listeners }}
        onEdit={onEdit}
        onDelete={onDelete}
      />
      {column.kind === 'local' ? (
        <BucketDropZone column={column}>
          {cards.length === 0 && (
            <p className="rounded-md border border-border px-3 py-6 text-center text-[11px] text-foreground-subtle">
              {searching ? 'No matches' : 'Drag tickets here'}
            </p>
          )}
          {cards.map((card) => (
            <BucketCardSlot
              key={card.placement?.id ?? card.ticket.key}
              placementId={card.placement?.id ?? ''}
            >
              <JiraTicketCard card={card} dndId={`${column.id}::${card.ticket.key}`} />
            </BucketCardSlot>
          ))}
        </BucketDropZone>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-0.5">
          {loading && cards.length === 0 && (
            <p className="flex items-center justify-center gap-1.5 py-6 font-mono text-[10.5px] text-foreground-subtle">
              <Loader2 className="size-3 animate-spin" /> loading
            </p>
          )}
          {!loading && cards.length === 0 && (
            <p className="px-3 py-6 text-center text-[11px] text-foreground-subtle">
              {searching ? 'No matches' : 'No tickets match'}
            </p>
          )}
          {cards.map((card) => (
            <JiraTicketCard
              key={card.ticket.key}
              card={card}
              dndId={`${column.id}::${card.ticket.key}`}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** Drag id prefix of a SEARCH column card (a column id never takes this form). */
const SEARCH_COLUMN = 'search';

/**
 * The SEARCH column: every project ticket the
 * dock query matches, including ones on no column. Cards behave like a filter
 * column's - drag into a bucket, click for details - and the column itself is
 * neither sortable nor a drop target.
 */
function SearchColumn({
  search,
  cards,
  query,
  projectKey,
  onClose,
}: {
  search: TicketSearch;
  cards: JiraCard[];
  query: string;
  projectKey: string;
  onClose: () => void;
}) {
  const waiting = search.pending && cards.length === 0;
  const count = waiting ? '…' : search.error ? '-' : String(search.total);
  return (
    <div
      data-testid="jira-search-column"
      className="flex max-h-full w-[232px] shrink-0 flex-col gap-2 rounded-lg border border-primary bg-surface p-2"
    >
      <div className="flex flex-col gap-0.5 px-1 pt-0.5">
        <div className="flex items-center gap-1.5">
          {search.pending ? (
            <Loader2 className="size-3 shrink-0 animate-spin text-primary" />
          ) : (
            <Search className="size-3 shrink-0 text-primary" />
          )}
          <span className="font-mono text-[10px] font-semibold tracking-[0.5px] text-foreground">
            SEARCH
          </span>
          <span className="font-mono text-[10px] text-foreground-subtle">{count}</span>
          <span className="flex-1" />
          <button
            type="button"
            aria-label="Clear search"
            title="Clear search"
            onClick={onClose}
            className="flex size-4 items-center justify-center rounded text-foreground-subtle transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="size-3" />
          </button>
        </div>
        <p className="truncate pl-[18px] font-mono text-[9.5px] text-foreground-subtle">
          “{query.trim()}” · all of {projectKey}
        </p>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-0.5">
        {waiting && (
          <p className="flex items-center justify-center gap-1.5 rounded-md border border-border py-6 font-mono text-[10.5px] text-foreground-subtle">
            <Loader2 className="size-3 animate-spin text-primary" /> Searching {projectKey}…
          </p>
        )}
        {!search.pending && cards.length === 0 && (
          <div className="flex flex-col items-center gap-1.5 rounded-md border border-border px-3 py-5 text-center">
            {search.error ? (
              <TriangleAlert className="size-3.5 text-warning" />
            ) : (
              <SearchX className="size-3.5 text-foreground-subtle" />
            )}
            <p className="font-mono text-[10px] text-foreground-muted">
              {search.error
                ? 'Jira did not answer'
                : `No ${projectKey} tickets match “${query.trim()}”`}
            </p>
            <p className="font-mono text-[9.5px] text-foreground-subtle">
              {search.error ?? 'Searches summary, description and comments'}
            </p>
          </div>
        )}
        {cards.map((card) => (
          <JiraTicketCard
            key={card.ticket.key}
            card={card}
            dndId={`${SEARCH_COLUMN}::${card.ticket.key}`}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * The Jira board: read-only JQL filter columns next to droppable local
 * buckets. Cards drag from anywhere (a feed copy
 * and a bucket copy are the same ticket); only buckets accept drops.
 * Columns themselves are sortable by their header, like the tasks board.
 *
 * `query` is the dock filter: it narrows every column to the cards whose key
 * or summary match and opens the SEARCH column over the whole project.
 */
export function JiraBoardView({
  query = '',
  onClearQuery = () => {},
}: {
  query?: string;
  onClearQuery?: () => void;
} = {}) {
  const {
    board,
    connection,
    tokenOk,
    columns,
    cardsByColumn,
    totalsByColumn,
    loading,
    syncError,
    lastSyncAt,
    refresh,
    moveTicket,
    deleteColumn,
    reorderColumn,
    openColumnEditor,
    placementByKey,
  } = useJira();

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const [activeCard, setActiveCard] = useState<JiraCard | null>(null);
  const [activeColumn, setActiveColumn] = useState<JiraColumn | null>(null);

  const q = query.trim();
  const search = useTicketSearch(q);
  const resultCards = useMemo(
    () => searchCards(search.tickets, placementByKey, columns),
    [search.tickets, placementByKey, columns],
  );
  const shownByColumn = useMemo(() => {
    if (!q) return cardsByColumn;
    const map = new Map<string, JiraCard[]>();
    for (const [columnId, cards] of cardsByColumn) {
      map.set(
        columnId,
        cards.filter((card) => ticketMatches(card.ticket, q)),
      );
    }
    return map;
  }, [cardsByColumn, q]);
  // The toolbar's "3 of 18 on the board match": distinct tickets - one that
  // shows in a feed and in its bucket is still one ticket.
  const boardMatch = useMemo(() => {
    const all = new Set<string>();
    const hit = new Set<string>();
    for (const [columnId, cards] of cardsByColumn) {
      for (const card of cards) all.add(card.ticket.key);
      for (const card of shownByColumn.get(columnId) ?? []) hit.add(card.ticket.key);
    }
    return { hit: hit.size, all: all.size };
  }, [cardsByColumn, shownByColumn]);

  const cardsById = useMemo(() => {
    const map = new Map<string, JiraCard>();
    for (const [columnId, cards] of cardsByColumn) {
      for (const card of cards) map.set(`${columnId}::${card.ticket.key}`, card);
    }
    for (const card of resultCards) map.set(`${SEARCH_COLUMN}::${card.ticket.key}`, card);
    return map;
  }, [cardsByColumn, resultCards]);

  // A column drag only competes against the other columns (corner distance,
  // as on the tasks board). Card drags are the reverse: the column sortables
  // cover the whole board, so they are filtered OUT - a card's targets are the
  // bucket zones alone. Buckets are sparse targets on a busy board, so the
  // pointer hit comes first and rects are the fallback, which lands a card
  // dragged mostly-over a bucket edge.
  const collisionDetection: CollisionDetection = (args) => {
    if (args.active.data.current?.type === 'column') {
      return closestCorners({
        ...args,
        droppableContainers: args.droppableContainers.filter(
          (c) => c.data.current?.type === 'column',
        ),
      });
    }
    const buckets = args.droppableContainers.filter((c) => c.data.current?.type !== 'column');
    const within = pointerWithin({ ...args, droppableContainers: buckets });
    return within.length > 0 ? within : rectIntersection({ ...args, droppableContainers: buckets });
  };

  const onDragStart = (event: DragStartEvent): void => {
    if (event.active.data.current?.type === 'column') {
      setActiveColumn(columns.find((c) => c.id === event.active.id) ?? null);
      return;
    }
    setActiveCard(cardsById.get(String(event.active.id)) ?? null);
  };

  const onDragEnd = (event: DragEndEvent): void => {
    if (event.active.data.current?.type === 'column') {
      const activeId = String(event.active.id);
      const overId = event.over ? String(event.over.id) : null;
      if (overId && overId !== activeId) {
        const ids = columns.map((c) => c.id);
        const oldIndex = ids.indexOf(activeId);
        const newIndex = ids.indexOf(overId);
        if (oldIndex !== -1 && newIndex !== -1) {
          reorderColumn(activeId, dropOrder(arrayMove([...columns], oldIndex, newIndex), newIndex));
        }
      }
      setActiveColumn(null);
      return;
    }
    const card = activeCard;
    setActiveCard(null);
    const over = event.over?.id;
    if (!card || typeof over !== 'string') return;
    const key = card.ticket.key;
    if (over.startsWith('col:')) {
      const columnId = over.slice(4);
      if (card.placement?.columnId !== columnId) moveTicket(key, columnId);
      return;
    }
    if (over.startsWith('place:')) {
      const targetId = over.slice(6);
      const target = [...placementByKey.values()].find((p) => p.id === targetId);
      if (!target?.columnId || target.ticketKey === key) return;
      // Insert above the card dropped on, between it and its predecessor.
      const bucket = sortByOrder(
        [...placementByKey.values()].filter((p) => p.columnId === target.columnId),
      );
      const index = bucket.findIndex((p) => p.id === target.id);
      const prev = bucket[index - 1];
      moveTicket(key, target.columnId, betweenOrder(prev?.sortOrder, target.sortOrder));
    }
  };

  if (!board || !connection) {
    return (
      <div className="flex flex-1 items-center justify-center bg-background p-8">
        <EmptyState
          icon={Diamond}
          title="No Jira board"
          description="Pick a board for this project in Settings → Integrations."
          action={<Button onClick={() => requestOpenSettings('integrations')}>Choose board</Button>}
        />
      </div>
    );
  }

  if (tokenOk === false) {
    return (
      <div className="flex flex-1 items-center justify-center bg-background p-8">
        <EmptyState
          icon={TriangleAlert}
          title="Jira connection needs attention"
          description={`No usable API token for ${connection.site} on this machine - reconnect it to load tickets.`}
          action={
            <Button onClick={() => requestOpenSettings('integrations')}>Open Settings</Button>
          }
        />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      <div className="flex items-center gap-2 border-b border-border px-4 py-2">
        <span className="text-sm font-semibold text-foreground">{board.projectKey}</span>
        <span className="font-mono text-[11px] text-foreground-subtle">{connection.site}</span>
        {q && (
          <span className="font-mono text-[10.5px] text-foreground-subtle">
            {boardMatch.hit} of {boardMatch.all} on the board match “{q}”
          </span>
        )}
        {syncError && (
          <span className="flex items-center gap-1 font-mono text-[10.5px] text-warning">
            <TriangleAlert className="size-3" /> {syncError}
          </span>
        )}
        <span className="flex-1" />
        <span className="font-mono text-[10.5px] text-foreground-subtle">
          {loading ? 'syncing…' : lastSyncAt ? `synced ${relativeTime(lastSyncAt)}` : ''}
        </span>
        <Button variant="ghost" size="icon-sm" onClick={refresh} title="Refresh">
          <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
        </Button>
        <Button variant="outline" size="sm" onClick={() => openColumnEditor(null)}>
          <Plus className="size-3.5" /> New column
        </Button>
      </div>
      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
      >
        <div className="flex min-h-0 flex-1 gap-2.5 overflow-x-auto p-3">
          {search.active && (
            <SearchColumn
              search={search}
              cards={resultCards}
              query={q}
              projectKey={board.projectKey}
              onClose={onClearQuery}
            />
          )}
          <SortableContext
            items={columns.map((c) => c.id)}
            strategy={horizontalListSortingStrategy}
          >
            {columns.map((column) => {
              const all = cardsByColumn.get(column.id) ?? [];
              const cards = shownByColumn.get(column.id) ?? [];
              const total = String(totalsByColumn.get(column.id) ?? all.length);
              return (
                <BoardColumn
                  key={column.id}
                  column={column}
                  cards={cards}
                  count={q ? `${String(cards.length)} of ${total}` : total}
                  searching={q.length > 0}
                  loading={loading}
                  onEdit={() => openColumnEditor(column)}
                  onDelete={() => void deleteColumn(column.id)}
                />
              );
            })}
          </SortableContext>
        </div>
        <DragOverlay>
          {activeCard ? (
            <JiraCardBody card={activeCard} ghost />
          ) : activeColumn ? (
            <div className="flex w-[232px] items-center gap-1.5 rounded-lg bg-surface px-3 py-2.5 shadow-2xl">
              {activeColumn.kind === 'filter' ? (
                <Funnel className="size-3 shrink-0 text-foreground-subtle" />
              ) : (
                <span
                  className="size-1.5 shrink-0 rounded-full"
                  style={{ backgroundColor: activeColumn.color }}
                />
              )}
              <span className="truncate font-mono text-[10px] font-semibold tracking-[0.5px] text-foreground-muted uppercase">
                {activeColumn.name}
              </span>
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
    </div>
  );
}
