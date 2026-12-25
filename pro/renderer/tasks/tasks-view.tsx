import { useMemo, useRef, useState } from 'react';
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  closestCorners,
  rectIntersection,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  horizontalListSortingStrategy,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  Plus,
  Tag as TagIcon,
  Trash2,
  X,
} from 'lucide-react';
import { Button } from '@renderer/components/ui/button';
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
import { TaskCard, TaskCardBody } from './task-card';
import { NameColorPopover } from './task-color-popover';
import { useTasks } from './context';
import { JiraBoardView } from '../jira/jira-board';
import { dropOrder } from './order';
import { relativeShort } from '@renderer/lib/format';
import type { Task, TaskColumn } from '../db/collections';
import { cn } from '@renderer/lib/utils';

/**
 * The Tasks overlay's main area: a slim toolbar (count, New
 * task, tag filter) over the kanban board - dnd-kit sortable cards within and
 * across columns, sortable columns (drag the header), a horizontal board
 * scroll, per-column card scroll, and the slim Archived rail with the
 * add-column popover on top.
 */
export function TasksView() {
  const { source, query, setQuery } = useTasks();
  // The Jira source swaps the whole board for the Jira one - same overlay,
  // same dock panel (its filter searches Jira), different provider underneath.
  if (source === 'jira') return <JiraBoardView query={query} onClearQuery={() => setQuery('')} />;
  return <LocalTasksView />;
}

function LocalTasksView() {
  const {
    columns,
    tasksByColumn,
    visibleCount,
    searchTotal,
    columnTotals,
    archivedCount,
    archivedTasks,
    archivedMatches,
    query,
    setQuery,
    tags,
    tagFilter,
    setTagFilter,
    openTask,
    openTaskSession,
    moveTask,
    reorderColumn,
    deleteColumn,
    addColumn,
    unarchiveTask,
  } = useTasks();

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));

  const taskById = useMemo(() => {
    const map = new Map<string, Task>();
    for (const list of tasksByColumn.values()) for (const t of list) map.set(t.id, t);
    return map;
  }, [tasksByColumn]);

  // While a card drag is live, the board renders from this working map (task
  // ids per column) so the card visibly leaves/enters columns; committed to the
  // collection only on drop.
  const [working, setWorking] = useState<Map<string, string[]> | null>(null);
  const [activeTask, setActiveTask] = useState<Task | null>(null);
  const [activeColumn, setActiveColumn] = useState<TaskColumn | null>(null);
  // Where the dragged card started, to skip the write when nothing moved.
  const dragOrigin = useRef<{ columnId: string; index: number } | null>(null);
  // Cards get a click-to-open handler; a click fired by the pointer-up that
  // ended a drag must not open the dialog.
  const recentDragEnd = useRef(0);

  const findContainer = (map: Map<string, string[]>, id: string): string | null => {
    if (map.has(id)) return id;
    for (const [columnId, ids] of map) if (ids.includes(id)) return columnId;
    return null;
  };

  const onDragStart = (e: DragStartEvent): void => {
    const type = e.active.data.current?.type;
    if (type === 'column') {
      setActiveColumn(columns.find((c) => c.id === e.active.id) ?? null);
      return;
    }
    const task = taskById.get(String(e.active.id));
    if (!task) return;
    setActiveTask(task);
    const snapshot = new Map<string, string[]>();
    for (const c of columns)
      snapshot.set(
        c.id,
        (tasksByColumn.get(c.id) ?? []).map((t) => t.id),
      );
    setWorking(snapshot);
    dragOrigin.current = {
      columnId: task.columnId!,
      index: snapshot.get(task.columnId!)?.indexOf(task.id) ?? 0,
    };
  };

  const onDragOver = (e: DragOverEvent): void => {
    if (!working || !e.over) return;
    const activeId = String(e.active.id);
    const overId = String(e.over.id);
    const from = findContainer(working, activeId);
    const to = findContainer(working, overId);
    if (!from || !to || from === to) return;
    // Entering a column over one of its cards: land below it when the dragged
    // card already hangs past that card's bottom edge (dnd-kit's
    // multiple-containers recipe), so aiming at the lower part of a column
    // appends instead of always inserting above the nearest card.
    const activeTop = e.active.rect.current.translated?.top;
    const below = activeTop != null && activeTop > e.over.rect.top + e.over.rect.height;
    setWorking((prev) => {
      if (!prev) return prev;
      const next = new Map(prev);
      const fromList = next.get(from)!.filter((id) => id !== activeId);
      const toList = [...next.get(to)!];
      const overIndex = toList.indexOf(overId);
      const index = overIndex === -1 ? toList.length : overIndex + (below ? 1 : 0);
      toList.splice(index, 0, activeId);
      next.set(from, fromList);
      next.set(to, toList);
      return next;
    });
  };

  const onDragEnd = (e: DragEndEvent): void => {
    recentDragEnd.current = Date.now();
    const type = e.active.data.current?.type;
    if (type === 'column') {
      const overId = e.over ? String(e.over.id) : null;
      const activeId = String(e.active.id);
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
    if (working) {
      const activeId = String(e.active.id);
      const container = findContainer(working, activeId);
      if (container) {
        let list = [...working.get(container)!];
        const overId = e.over ? String(e.over.id) : null;
        if (overId && overId !== activeId && list.includes(overId)) {
          list = arrayMove(list, list.indexOf(activeId), list.indexOf(overId));
        }
        const index = list.indexOf(activeId);
        const origin = dragOrigin.current;
        if (!origin || origin.columnId !== container || origin.index !== index) {
          const ordered = list.map((id) => taskById.get(id)).filter((t): t is Task => t != null);
          moveTask(activeId, container, dropOrder(ordered, index));
        }
      }
    }
    setActiveTask(null);
    setWorking(null);
    dragOrigin.current = null;
  };

  const openCard = (task: Task): void => {
    if (Date.now() - recentDragEnd.current < 200) return;
    openTask(task);
  };

  const openSession = (task: Task): void => {
    if (Date.now() - recentDragEnd.current < 200) return;
    openTaskSession(task);
  };

  const columnTasks = (columnId: string): Task[] => {
    if (!working) return tasksByColumn.get(columnId) ?? [];
    return (working.get(columnId) ?? [])
      .map((id) => taskById.get(id))
      .filter((t): t is Task => t != null);
  };

  // Card drags target the column nearest the dragged card's visible position
  // (the overlay's center), by distance clamped to each column's rect - zero
  // inside a column, growing past its edges. What you see is what you get: a
  // card hovering over a column drops there no matter where inside the card it
  // was grabbed (the pointer can lag the overlay by half a card width), and
  // drops in the gaps between columns, over a header, in the board's padding,
  // or below a short column land in the closest column instead of snapping
  // back or falling one column short. (closestCorners alone has that exact
  // mis-drop: an empty column is a full-height droppable whose far corners put
  // it hundreds of px away, so a neighbouring column's card outbids it.)
  // Column drags keep corner distance but only compete against other columns.
  const collisionDetection: CollisionDetection = (args) => {
    if (args.active.data.current?.type === 'column') {
      return closestCorners({
        ...args,
        droppableContainers: args.droppableContainers.filter(
          (c) => c.data.current?.type === 'column',
        ),
      });
    }
    const anchor = args.pointerCoordinates
      ? {
          x: (args.collisionRect.left + args.collisionRect.right) / 2,
          y: (args.collisionRect.top + args.collisionRect.bottom) / 2,
        }
      : null;
    if (!anchor) return rectIntersection(args);
    let column: string | null = null;
    let best = Infinity;
    for (const container of args.droppableContainers) {
      if (container.data.current?.type !== 'column') continue;
      const rect = container.rect.current;
      if (!rect) continue;
      const dx = Math.max(rect.left - anchor.x, 0, anchor.x - rect.right);
      const dy = Math.max(rect.top - anchor.y, 0, anchor.y - rect.bottom);
      const dist = Math.hypot(dx, dy);
      if (dist < best) {
        best = dist;
        column = String(container.id);
      }
    }
    if (column == null) return [];
    // Within the chosen column, the closest card (same overlay-center anchor)
    // carries the insertion index; the bare column id covers an empty column.
    const cardIds = new Set(columnTasks(column).map((t) => t.id));
    if (cardIds.size > 0) {
      const closest = closestCenter({
        ...args,
        droppableContainers: args.droppableContainers.filter((c) => cardIds.has(String(c.id))),
      });
      if (closest.length > 0) return closest;
    }
    return [{ id: column }];
  };

  const activeFilterTag = tagFilter ? tags.find((t) => t.id === tagFilter) : null;
  const q = query.trim();

  return (
    <div className="flex min-w-0 flex-1 flex-col bg-background">
      <div className="flex shrink-0 items-center gap-2.5 px-4 py-2">
        <span className="text-[length:calc(13px*var(--ui-font-scale,1))] font-semibold text-foreground">
          Tasks
        </span>
        <span className="font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
          {q
            ? `${String(visibleCount)} of ${String(searchTotal)} tasks match “${q}”`
            : visibleCount}
        </span>
        <Button size="sm" className="h-7 font-medium" onClick={() => openTask({ columnId: null })}>
          <Plus className="size-3.5" />
          New task
        </Button>
        <div className="flex-1" />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="flex items-center gap-1.5 rounded-md border border-border bg-input px-2.5 py-1 font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted transition-colors hover:text-foreground"
            >
              <TagIcon className="size-3" />
              {activeFilterTag ? activeFilterTag.name : 'tag: all'}
              <ChevronDown className="size-3 text-foreground-subtle" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44 bg-surface-elevated">
            <DropdownMenuItem onSelect={() => setTagFilter(null)}>
              All tags
              {tagFilter == null && <Check className="ml-auto size-3.5 text-primary" />}
            </DropdownMenuItem>
            {tags.map((tag) => (
              <DropdownMenuItem key={tag.id} onSelect={() => setTagFilter(tag.id)}>
                <span
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: tag.color }}
                />
                <span className="min-w-0 flex-1 truncate">{tag.name}</span>
                {tagFilter === tag.id && <Check className="size-3.5 text-primary" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragEnd={onDragEnd}
      >
        {/* Columns scroll horizontally; the slim add/archive rail sits OUTSIDE
            the scroll container, pinned to the board's right edge - always
            visible regardless of column count or scroll position. */}
        <div className="flex min-h-0 flex-1 items-stretch">
          <div className="flex min-w-0 flex-1 items-stretch gap-2.5 overflow-x-auto pb-4 pl-4 pr-2.5 pt-1">
            {archivedMatches.length > 0 && (
              <ArchivedMatchesColumn
                tasks={archivedMatches}
                query={q}
                onRestore={unarchiveTask}
                onClose={() => setQuery('')}
              />
            )}
            <SortableContext
              items={columns.map((c) => c.id)}
              strategy={horizontalListSortingStrategy}
            >
              {columns.map((column) => (
                <BoardColumn
                  key={column.id}
                  column={column}
                  tasks={columnTasks(column.id)}
                  count={
                    q
                      ? `${String(columnTasks(column.id).length)} of ${String(columnTotals.get(column.id) ?? 0)}`
                      : String(columnTasks(column.id).length)
                  }
                  searching={q.length > 0}
                  onOpenCard={openCard}
                  onOpenSession={openSession}
                  onQuickAdd={() => openTask({ columnId: column.id })}
                  onDelete={() => void deleteColumn(column.id)}
                />
              ))}
            </SortableContext>
          </div>

          <div className="flex w-9 shrink-0 flex-col items-center gap-2 self-stretch rounded-lg bg-surface py-2.5 mb-4 mr-4 mt-1">
            <NameColorPopover
              placeholder="Column name"
              usedColors={columns.map((c) => c.color)}
              onCreate={addColumn}
              align="end"
            >
              <button
                type="button"
                aria-label="Add column"
                title="Add column"
                className="flex size-6 items-center justify-center rounded text-foreground-subtle transition-colors hover:bg-muted hover:text-foreground"
              >
                <Plus className="size-4" />
              </button>
            </NameColorPopover>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Archived tasks"
                  title="Archived tasks"
                  className="flex size-6 items-center justify-center rounded text-foreground-subtle transition-colors hover:bg-muted hover:text-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground"
                >
                  <Archive className="size-[15px]" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                side="left"
                sideOffset={8}
                className="w-[300px] rounded-lg border-border-strong bg-surface-elevated p-1.5"
              >
                <div className="flex items-center gap-1.5 px-2 pb-1 pt-1.5">
                  <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
                    ARCHIVED
                  </span>
                  <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
                    {archivedTasks.length}
                  </span>
                </div>
                {archivedTasks.length === 0 ? (
                  <p className="px-2 pb-2 pt-1 text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-muted">
                    Nothing archived yet.
                  </p>
                ) : (
                  <div className="flex max-h-[min(360px,50vh)] flex-col gap-px overflow-y-auto">
                    {archivedTasks.map((task) => (
                      <div
                        key={task.id}
                        className="group flex items-center gap-2 rounded-sm px-2 py-1.5 hover:bg-muted"
                      >
                        <span className="min-w-0 flex-1 truncate text-[length:calc(11.5px*var(--ui-font-scale,1))] text-foreground">
                          {task.title}
                        </span>
                        <span className="shrink-0 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
                          {relativeShort(task.archivedAt ?? task.updatedAt)}
                        </span>
                        <button
                          type="button"
                          aria-label={`Unarchive ${task.title}`}
                          title="Unarchive"
                          onClick={() => unarchiveTask(task.id)}
                          className="flex size-5 shrink-0 items-center justify-center rounded text-foreground-muted transition-colors hover:text-primary group-hover:text-primary"
                        >
                          <ArchiveRestore className="size-[13px]" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                <div className="mx-1 my-1 h-px bg-border" />
                <p className="px-2 pb-1.5 pt-0.5 text-[length:calc(9.5px*var(--ui-font-scale,1))] text-foreground-subtle">
                  Unarchive restores a task to its column.
                </p>
              </DropdownMenuContent>
            </DropdownMenu>
            <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
              {archivedCount}
            </span>
          </div>
        </div>

        <DragOverlay>
          {activeTask ? (
            <div className="w-56">
              <TaskCardBody task={activeTask} ghost />
            </div>
          ) : activeColumn ? (
            <div className="flex w-60 items-center gap-1.5 rounded-lg bg-surface px-3 py-2.5 shadow-2xl">
              <span
                className="size-1.5 rounded-full"
                style={{ backgroundColor: activeColumn.color }}
              />
              <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-muted">
                {activeColumn.name.toUpperCase()}
              </span>
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
    </div>
  );
}

/** One sortable board column: draggable header (with context menu) + card list. */
function BoardColumn({
  column,
  tasks,
  count,
  searching,
  onOpenCard,
  onOpenSession,
  onQuickAdd,
  onDelete,
}: {
  column: TaskColumn;
  tasks: Task[];
  /** `4`, or `2 of 4` while the dock search narrows the board. */
  count: string;
  /** A search is narrowing the board - an emptied column says so. */
  searching: boolean;
  onOpenCard: (task: Task) => void;
  onOpenSession: (task: Task) => void;
  onQuickAdd: () => void;
  onDelete: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: column.id,
    data: { type: 'column' },
  });

  return (
    <ContextMenu>
      {/* The whole column is the trigger - header and empty list space alike;
          cards stop contextmenu propagation so their own menu wins. */}
      <ContextMenuTrigger asChild>
        <div
          ref={setNodeRef}
          style={{ transform: CSS.Translate.toString(transform), transition }}
          className={cn(
            'flex max-h-full w-60 shrink-0 flex-col rounded-lg bg-surface',
            isDragging && 'opacity-40',
          )}
        >
          <div
            {...attributes}
            {...listeners}
            className="flex cursor-grab items-center gap-1.5 px-3 pb-1.5 pt-2.5 outline-none active:cursor-grabbing"
          >
            <span
              className="size-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: column.color }}
            />
            <span className="min-w-0 truncate font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-muted">
              {column.name.toUpperCase()}
            </span>
            <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
              {count}
            </span>
            <span className="flex-1" />
            <button
              type="button"
              aria-label={`New task in ${column.name}`}
              title="New task"
              // Keep the press from starting a column drag.
              onPointerDown={(e) => e.stopPropagation()}
              onClick={onQuickAdd}
              className="flex size-5 items-center justify-center rounded text-foreground-subtle transition-colors hover:bg-muted hover:text-foreground"
            >
              <Plus className="size-3.5" />
            </button>
          </div>
          <SortableContext items={tasks.map((t) => t.id)} strategy={verticalListSortingStrategy}>
            <div className="flex min-h-9 flex-1 flex-col gap-2 overflow-y-auto p-2 pt-0.5">
              {searching && tasks.length === 0 && (
                <p className="rounded-md border border-border px-3 py-5 text-center font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
                  No matches
                </p>
              )}
              {tasks.map((task) => (
                <TaskCard
                  key={task.id}
                  task={task}
                  onOpen={onOpenCard}
                  onOpenSession={onOpenSession}
                />
              ))}
            </div>
          </SortableContext>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-44 bg-surface-elevated">
        {/* Both items open dialogs - deferred so the menu releases its
            pointer-events lock first (see radix-menu-confirmdialog-freeze). */}
        <ContextMenuItem onSelect={() => setTimeout(onQuickAdd, 0)}>
          <Plus />
          New task
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onSelect={() => setTimeout(onDelete, 0)}>
          <Trash2 />
          Delete column
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/**
 * The search's ARCHIVED column: archived tasks
 * never sit on the board, so the ones the dock query matches get a column of
 * their own while it is typed - each with Restore, which puts it back in its
 * column (and so on the narrowed board, if it still matches).
 */
function ArchivedMatchesColumn({
  tasks,
  query,
  onRestore,
  onClose,
}: {
  tasks: Task[];
  query: string;
  onRestore: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <div
      data-testid="archived-matches-column"
      className="flex max-h-full w-60 shrink-0 flex-col rounded-lg border border-primary bg-surface"
    >
      <div className="flex flex-col gap-0.5 px-3 pb-1.5 pt-2.5">
        <div className="flex items-center gap-1.5">
          <Archive className="size-3 shrink-0 text-primary" />
          <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground">
            ARCHIVED
          </span>
          <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
            {tasks.length}
          </span>
          <span className="flex-1" />
          <button
            type="button"
            aria-label="Clear search"
            title="Clear search"
            onClick={onClose}
            className="flex size-5 items-center justify-center rounded text-foreground-subtle transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
        <p className="truncate pl-[18px] font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] text-foreground-subtle">
          archived tasks matching “{query}”
        </p>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2 pt-0.5">
        {tasks.map((task) => (
          <div
            key={task.id}
            className="group flex flex-col gap-1.5 rounded-md border border-border bg-surface-elevated p-2.5 opacity-85 transition-opacity hover:border-border-strong hover:opacity-100"
          >
            <p className="text-[length:calc(12px*var(--ui-font-scale,1))] font-medium leading-snug text-foreground-muted">
              {task.title}
            </p>
            {task.description && (
              <p className="line-clamp-2 text-[length:calc(11px*var(--ui-font-scale,1))] leading-snug text-foreground-subtle">
                {task.description}
              </p>
            )}
            <div className="flex items-center gap-1.5">
              <Archive className="size-[11px] text-foreground-subtle" />
              <span className="font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] text-foreground-subtle">
                archived {relativeShort(task.archivedAt ?? task.updatedAt)}
              </span>
              <span className="flex-1" />
              <button
                type="button"
                aria-label={`Restore ${task.title}`}
                onClick={() => onRestore(task.id)}
                className="flex items-center gap-1 rounded-sm px-1.5 py-0.5 font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] text-foreground-muted transition-colors hover:bg-muted hover:text-primary group-hover:text-primary"
              >
                <ArchiveRestore className="size-[11px]" />
                Restore
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
