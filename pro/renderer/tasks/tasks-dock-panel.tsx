import { Diamond, Plus, Search, SquareKanban, X } from 'lucide-react';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu';
import { Trash2 } from 'lucide-react';
import { NameColorPopover } from './task-color-popover';
import { useTasks, type TaskSource } from './context';
import { useJira } from '../jira/context';
import { requestOpenSettings } from '@renderer/lib/settings/open-settings';
import { cn } from '@renderer/lib/utils';

/**
 * The dock while the Tasks overlay is open: a "TASKS" head
 * with a new-task action, a filter input, and the source list - LOCAL ›
 * Tasks with its TAGS right under it while the local board shows (click
 * filters the board, right-click deletes, the + opens the new-tag popover),
 * then the project's mapped JIRA board (one per project; hidden entirely
 * when no site is connected).
 */
export function TasksDockPanel() {
  const jira = useJira();
  const {
    source,
    setSource,
    query,
    setQuery,
    tagFilter,
    setTagFilter,
    totalCount,
    tags,
    tagCounts,
    addTag,
    deleteTag,
    openTask,
  } = useTasks();

  const searching = query.trim().length > 0;
  // The box searches whatever the board shows: the mapped Jira project's
  // tickets, or the local tasks.
  const placeholder =
    source === 'jira' && jira.board ? `Search ${jira.board.projectKey} tickets…` : 'Search tasks…';

  const sourceRow = (
    id: TaskSource,
    icon: React.ReactNode,
    label: string,
    count: number,
  ): React.ReactNode => {
    const active = source === id && tagFilter == null;
    return (
      <button
        type="button"
        onClick={() => {
          setSource(id);
          setTagFilter(null);
        }}
        className={cn(
          'flex w-full items-center gap-1.5 rounded-sm px-2 py-1 text-left transition-colors',
          active ? 'bg-accent' : 'hover:bg-muted/50',
        )}
      >
        {icon}
        <span
          className={cn(
            'min-w-0 flex-1 truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))]',
            active ? 'font-semibold text-accent-foreground' : 'text-foreground-muted',
          )}
        >
          {label}
        </span>
        <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-muted">
          {count}
        </span>
      </button>
    );
  };

  const secLabel = (label: string, action?: React.ReactNode): React.ReactNode => (
    <p className="flex items-center justify-between px-2 pb-0.5 pt-2.5 font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
      {label}
      {action}
    </p>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between border-b border-border bg-surface px-3 py-2.5">
        <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
          TASKS
        </span>
        <button
          type="button"
          aria-label="New task"
          title="New task"
          onClick={() => openTask({ columnId: null })}
          className="flex size-5 items-center justify-center rounded text-foreground-muted transition-colors hover:bg-muted hover:text-foreground"
        >
          <Plus className="size-3.5" />
        </button>
      </div>

      <div className="px-3 py-2">
        <div
          className={cn(
            'flex items-center gap-1.5 rounded-md border bg-input px-2 py-[5px]',
            searching ? 'border-primary' : 'border-border',
          )}
        >
          <Search
            className={cn('size-3 shrink-0', searching ? 'text-primary' : 'text-foreground-muted')}
          />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Esc clears a search first; only an empty box lets it through
              // to whatever else listens (closing the overlay).
              if (e.key === 'Escape' && query) {
                e.preventDefault();
                e.stopPropagation();
                setQuery('');
              }
            }}
            placeholder={placeholder}
            aria-label={placeholder}
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground outline-none placeholder:text-foreground-muted"
          />
          {searching && (
            <>
              <span className="font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] text-foreground-subtle">
                esc
              </span>
              <button
                type="button"
                aria-label="Clear search"
                title="Clear search"
                onClick={() => setQuery('')}
                className="flex size-4 shrink-0 items-center justify-center rounded text-foreground-muted transition-colors hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </>
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto px-2 pb-2">
        {secLabel('LOCAL')}
        {sourceRow(
          'local',
          <SquareKanban
            className={cn(
              'size-3 shrink-0',
              source === 'local' && tagFilter == null ? 'text-primary' : 'text-foreground-muted',
            )}
          />,
          'Tasks',
          totalCount,
        )}

        {/* Tags belong to local tasks, so they sit under LOCAL - the Jira board
            has none to filter, so the section shows only while the local board does. */}
        {source === 'local' && (
          <>
            {secLabel(
              'TAGS',
              <NameColorPopover
                placeholder="Tag name"
                usedColors={tags.map((t) => t.color)}
                onCreate={addTag}
              >
                <button
                  type="button"
                  aria-label="New tag"
                  title="New tag"
                  className="flex size-4 items-center justify-center rounded text-foreground-subtle transition-colors hover:bg-muted hover:text-foreground"
                >
                  <Plus className="size-3" />
                </button>
              </NameColorPopover>,
            )}
            {tags.map((tag) => {
              const active = tagFilter === tag.id;
              return (
                <ContextMenu key={tag.id}>
                  <ContextMenuTrigger asChild>
                    <button
                      type="button"
                      onClick={() => setTagFilter(active ? null : tag.id)}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left transition-colors',
                        active ? 'bg-accent' : 'hover:bg-muted/50',
                      )}
                    >
                      <span
                        className="size-[7px] shrink-0 rounded-full"
                        style={{ backgroundColor: tag.color }}
                      />
                      <span
                        className={cn(
                          'min-w-0 flex-1 truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))]',
                          active ? 'font-semibold text-accent-foreground' : 'text-foreground-muted',
                        )}
                      >
                        {tag.name}
                      </span>
                      <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-muted">
                        {tagCounts.get(tag.id) ?? 0}
                      </span>
                    </button>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="w-40 bg-surface-elevated">
                    <ContextMenuItem
                      variant="destructive"
                      // Deferred so the menu releases its pointer-events lock before
                      // the confirm dialog opens (see radix-menu-confirmdialog-freeze).
                      onSelect={() => setTimeout(() => void deleteTag(tag.id), 0)}
                    >
                      <Trash2 />
                      Delete tag
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              );
            })}
          </>
        )}

        {/* The JIRA section exists only once a site is connected (absence IS
            the empty state); an unmapped project gets the choose-board hint. */}
        {jira.connections.length > 0 && (
          <>
            {secLabel('JIRA')}
            {jira.board && jira.connection ? (
              sourceRow(
                'jira',
                <Diamond
                  className={cn(
                    'size-3 shrink-0',
                    source === 'jira' && tagFilter == null
                      ? 'text-primary'
                      : 'text-foreground-muted',
                  )}
                />,
                `${jira.board.projectKey} · ${jira.connection.site}`,
                [...jira.totalsByColumn.values()].reduce((a, b) => a + b, 0),
              )
            ) : (
              <button
                type="button"
                onClick={() => requestOpenSettings('integrations')}
                className="flex w-full items-center gap-1.5 rounded-sm px-2 py-1 text-left transition-colors hover:bg-muted/50"
              >
                <Diamond className="size-3 shrink-0 text-foreground-subtle" />
                <span className="min-w-0 flex-1 truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
                  Choose a board…
                </span>
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
