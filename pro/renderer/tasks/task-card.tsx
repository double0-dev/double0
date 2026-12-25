import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  Archive,
  Check,
  Folder,
  Image as ImageIcon,
  Plus,
  Sparkles,
  SquareArrowOutUpRight,
  Tag,
  Trash2,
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
import { useTasks } from './context';
import { AgentCardMark } from './agent-card-mark';
import { describeRoot } from '@renderer/lib/session/root';
import type { AgentSession } from '@renderer/lib/collections';
import type { Task } from '../db/collections';
import { cn } from '@renderer/lib/utils';

/** The session strip's look per linked-session status (design's wip strips). */
const SESSION_STRIP: Record<
  AgentSession['status'],
  { label: string; className: string; icon: string }
> = {
  active: {
    label: 'running',
    className: 'bg-accent text-primary hover:bg-primary/20',
    icon: 'text-primary',
  },
  'needs-input': {
    label: 'needs input',
    className: 'bg-warning/[0.12] text-warning hover:bg-warning/20',
    icon: 'text-warning',
  },
  finished: {
    label: 'finished',
    className: 'bg-info/[0.12] text-info hover:bg-info/20',
    icon: 'text-info',
  },
  idle: {
    label: 'idle',
    className: 'bg-muted text-foreground-muted hover:bg-border',
    icon: 'text-foreground-muted',
  },
  done: {
    label: 'idle',
    className: 'bg-muted text-foreground-muted hover:bg-border',
    icon: 'text-foreground-muted',
  },
  archived: {
    label: 'archived',
    className: 'bg-muted text-foreground-muted hover:bg-border',
    icon: 'text-foreground-muted',
  },
};

/** The card body, shared by the sortable card and the DragOverlay ghost. */
export function TaskCardBody({
  task,
  ghost = false,
  onOpenSession,
}: {
  task: Task;
  ghost?: boolean;
  /** Session-strip click (guarded against click-after-drag by the board);
   * absent = the context's unguarded navigate (the DragOverlay ghost). */
  onOpenSession?: (task: Task) => void;
}) {
  const { projectPath, tags, tagIdsByTask, imagesByTask, sessionsById, openTaskSession } =
    useTasks();
  const imageCount = imagesByTask.get(task.id)?.length ?? 0;
  // Only worth a chip when the card targets something other than the project -
  // on a single-repo board every card would otherwise carry the same label.
  const folder = describeRoot(task.path, projectPath);
  const folderLabel = folder.isDefault ? null : folder.leaf;
  const taskTags = (tagIdsByTask.get(task.id) ?? [])
    .map((id) => tags.find((t) => t.id === id))
    .filter((t): t is NonNullable<typeof t> => t != null);
  const session = task.sessionId ? sessionsById.get(task.sessionId) : null;
  const strip = session ? SESSION_STRIP[session.status] : null;
  return (
    <div
      className={cn(
        // Hover: border sharpens + soft
        // shadow lift - bg stays so the muted session strip keeps its band.
        'flex flex-col gap-1.5 rounded-md border border-border bg-surface-elevated p-2.5 transition-[border-color,box-shadow] group-hover/card:border-border-strong group-hover/card:shadow-md',
        ghost && 'shadow-2xl',
      )}
    >
      <p className="text-[length:calc(12px*var(--ui-font-scale,1))] font-medium leading-snug text-foreground">
        {task.title}
      </p>
      {task.description.trim() && (
        <p className="line-clamp-2 text-[length:calc(11px*var(--ui-font-scale,1))] leading-relaxed text-foreground-muted">
          {task.description}
        </p>
      )}
      {session && strip && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            (onOpenSession ?? openTaskSession)(task);
          }}
          className={cn(
            // Hover: the band brightens and
            // an open-arrow slides in - the strip is clickable, not decoration.
            'group/strip flex cursor-pointer items-center gap-1.5 rounded-sm px-1.5 py-1 text-left transition-colors',
            strip.className,
          )}
        >
          <Sparkles className={cn('size-3 shrink-0', strip.icon)} />
          <span className="min-w-0 flex-1 truncate font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-medium">
            {session.agent || 'Session'} · {strip.label}
          </span>
          <SquareArrowOutUpRight className="size-3 shrink-0 opacity-0 transition-opacity group-hover/strip:opacity-100" />
        </button>
      )}
      {(taskTags.length > 0 ||
        task.number > 0 ||
        imageCount > 0 ||
        folderLabel ||
        task.addedBy) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {/* `d0 tasks add`: the agent's until the user takes it up. */}
          {task.addedBy && <AgentCardMark />}
          {taskTags.map((tag) => (
            <span
              key={tag.id}
              className="inline-flex items-center rounded-full px-2 py-px font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] font-semibold"
              style={{ backgroundColor: `${tag.color}20`, color: tag.color }}
            >
              {tag.name}
            </span>
          ))}
          {task.number > 0 && (
            <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle">
              #{task.number}
            </span>
          )}
          {folderLabel && (
            <span
              className="inline-flex min-w-0 items-center gap-1 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle"
              title={`Runs in ${task.path}`}
            >
              <Folder className="size-2.5 shrink-0" />
              <span className="truncate">{folderLabel}</span>
            </span>
          )}
          {imageCount > 0 && (
            <span
              // Pushed to the trailing edge,
              // so the foot reads tag → key … → images.
              className="ml-auto inline-flex items-center gap-1 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-subtle"
              title={`${imageCount} ${imageCount === 1 ? 'image' : 'images'} attached`}
            >
              <ImageIcon className="size-2.5" />
              {imageCount}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * One draggable board card: click
 * opens the details dialog, right-click the menu - create/open session, tag
 * submenu, archive, delete.
 */
export function TaskCard({
  task,
  onOpen,
  onOpenSession,
}: {
  task: Task;
  onOpen: (task: Task) => void;
  onOpenSession?: (task: Task) => void;
}) {
  const {
    tags,
    tagIdsByTask,
    toggleTaskTag,
    archiveTask,
    deleteTask,
    createSessionFromTask,
    openTaskSession,
    openTask,
  } = useTasks();
  const assigned = tagIdsByTask.get(task.id) ?? [];
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: task.id,
    data: { type: 'task', columnId: task.columnId },
  });

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={setNodeRef}
          {...attributes}
          {...listeners}
          style={{ transform: CSS.Translate.toString(transform), transition }}
          onClick={() => onOpen(task)}
          // The column is a context-menu trigger too - the card menu wins.
          onContextMenu={(e) => e.stopPropagation()}
          className={cn('group/card cursor-pointer outline-none', isDragging && 'opacity-40')}
        >
          <TaskCardBody task={task} onOpenSession={onOpenSession} />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52 bg-surface-elevated">
        {task.sessionId ? (
          <ContextMenuItem onSelect={() => openTaskSession(task)}>
            <SquareArrowOutUpRight className="text-primary" />
            Open session
          </ContextMenuItem>
        ) : (
          <ContextMenuItem
            // Deferred: launching can open an alert dialog (worktree failure)
            // - see radix-menu-confirmdialog-freeze.
            onSelect={() => setTimeout(() => void createSessionFromTask(task), 0)}
          >
            <Sparkles className="text-primary" />
            Create session
          </ContextMenuItem>
        )}
        <ContextMenuItem
          // Deferred: opens the details dialog (radix-menu-confirmdialog-freeze).
          onSelect={() => setTimeout(() => openTask({ columnId: task.columnId }), 0)}
        >
          <Plus />
          New task
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <Tag />
            Add tag
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-44 bg-surface-elevated">
            {tags.length === 0 && (
              <ContextMenuItem disabled>No tags yet - add one in the sidebar</ContextMenuItem>
            )}
            {tags.map((tag) => (
              <ContextMenuItem
                key={tag.id}
                // preventDefault keeps the menu open - the list is a
                // multi-select checklist, not a one-shot action.
                onSelect={(e) => {
                  e.preventDefault();
                  toggleTaskTag(task.id, tag.id);
                }}
              >
                <span
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: tag.color }}
                />
                <span className="min-w-0 flex-1 truncate">{tag.name}</span>
                {assigned.includes(tag.id) && <Check className="text-primary" />}
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => archiveTask(task.id)}>
          <Archive />
          Archive
        </ContextMenuItem>
        <ContextMenuItem variant="destructive" onSelect={() => deleteTask(task.id)}>
          <Trash2 />
          Delete task
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
