import { useEffect, useState } from 'react';
import {
  Check,
  ChevronDown,
  CircleCheck,
  Columns3,
  Funnel,
  Loader2,
  SquareKanban,
  TriangleAlert,
} from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog';
import { Button } from '@renderer/components/ui/button';
import { Input } from '@renderer/components/ui/input';
import { Label } from '@renderer/components/ui/label';
import { cn } from '@renderer/lib/utils';
import type { JiraColumn } from '../db/collections';
import { TASK_COLORS } from '../tasks/context';
import { JIRA_STATUS_META, useJira, type JiraBoardColumn, type JiraTicket } from './context';
import { jqlForColumn } from './derive';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';

/** Quick-fill JQL snippets under the query field (design's preset chips). */
const PRESETS: { label: string; jql: string }[] = [
  { label: 'Assigned to me', jql: 'assignee = currentUser() AND resolution = EMPTY' },
  { label: 'Open bugs', jql: 'type = Bug AND resolution = EMPTY ORDER BY priority DESC' },
  { label: 'Updated this week', jql: 'updated >= -1w ORDER BY updated DESC' },
];

type Preview =
  | { state: 'idle' }
  | { state: 'checking' }
  | { state: 'ok'; total: number; tickets: JiraTicket[] }
  | { state: 'error'; message: string };

/**
 * Create/edit a board column. Two kinds: a read-only JQL
 * filter - with a live "Valid query · N matching tickets" check that expands
 * into the first matches - or a local bucket with a name and a dot color.
 * The kind is chosen at creation and fixed afterwards.
 */
export function JiraColumnDialog({
  open,
  column,
  initialKind = 'filter',
  onClose,
}: {
  open: boolean;
  column: JiraColumn | null;
  /** Preselected type when creating (e.g. the card menu's "New local column…"). */
  initialKind?: 'filter' | 'local';
  onClose: () => void;
}) {
  const { addColumn, updateColumn, previewQuery, boardColumns } = useJira();
  const editing = column != null;
  const [kind, setKind] = useState<'filter' | 'local'>('filter');
  const [name, setName] = useState('');
  const [jql, setJql] = useState('');
  const [color, setColor] = useState<string>(TASK_COLORS[2]);
  const [preview, setPreview] = useState<Preview>({ state: 'idle' });
  // The picked Jira board column, display-only provenance: picking one fills
  // the JQL box (and an untouched name); the box stays the source of truth,
  // so any manual edit clears the pick. Nothing about the pick is stored.
  const [picked, setPicked] = useState<string | null>(null);

  // Re-seed the form whenever the dialog (re)opens for a different target.
  useEffect(() => {
    if (!open) return;
    setKind(column?.kind ?? initialKind);
    setName(column?.name ?? '');
    setJql(column?.jql ?? '');
    setColor(column?.color && column.kind === 'local' ? column.color : TASK_COLORS[2]);
    setPreview({ state: 'idle' });
    setPicked(null);
  }, [open, column, initialKind]);

  const testQuery = async (): Promise<void> => {
    if (jql.trim().length === 0) return;
    setPreview({ state: 'checking' });
    const res = await previewQuery(jql);
    if ('error' in res) setPreview({ state: 'error', message: res.error });
    else setPreview({ state: 'ok', total: res.total, tickets: res.tickets.slice(0, 6) });
  };

  const pickJiraColumn = (jiraColumn: JiraBoardColumn): void => {
    setPicked(jiraColumn.name);
    setJql(jqlForColumn(jiraColumn));
    setPreview({ state: 'idle' });
    // Fill the name only while it is still "auto" - never clobber typing.
    if (name.trim().length === 0 || name === picked) setName(jiraColumn.name);
  };

  const canSave = name.trim().length > 0 && (kind === 'local' || jql.trim().length > 0);
  const save = (): void => {
    if (!canSave) return;
    if (editing) {
      updateColumn(column.id, kind === 'filter' ? { name, jql } : { name, color });
    } else if (kind === 'filter') {
      addColumn({ kind, name: name.trim(), jql: jql.trim() });
    } else {
      addColumn({ kind, name: name.trim(), color });
    }
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{editing ? 'Edit column' : 'New column'}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-3.5">
          {!editing && (
            <div className="flex gap-2">
              {(
                [
                  {
                    id: 'filter',
                    Icon: Funnel,
                    title: 'Filter column',
                    hint: 'Tickets matching a JQL query. Read-only - tickets can’t be dropped in.',
                  },
                  {
                    id: 'local',
                    Icon: SquareKanban,
                    title: 'Local column',
                    hint: 'Your own bucket - drag tickets in to plan work. Lives only in double0.',
                  },
                ] as const
              ).map((option) => (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => setKind(option.id)}
                  className={cn(
                    'flex flex-1 flex-col gap-1 rounded-md border p-3 text-left transition-colors',
                    kind === option.id
                      ? 'border-primary bg-input ring-1 ring-primary/40'
                      : 'border-border hover:border-border-strong',
                  )}
                >
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <option.Icon
                      className={cn(
                        'size-3.5',
                        kind === option.id ? 'text-primary' : 'text-foreground-muted',
                      )}
                    />
                    {option.title}
                  </span>
                  <span className="text-[11px] leading-snug text-foreground-muted">
                    {option.hint}
                  </span>
                </button>
              ))}
            </div>
          )}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="jira-column-name">Name</Label>
            <Input
              id="jira-column-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={kind === 'filter' ? 'Payments' : 'Next up'}
            />
          </div>
          {kind === 'filter' ? (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-baseline gap-2">
                <Label htmlFor="jira-column-jql">JQL</Label>
                <span className="flex-1" />
                <span className="font-mono text-[10px] text-foreground-subtle">
                  project scope added automatically
                </span>
              </div>
              {boardColumns.length > 0 && (
                <div className="flex items-center gap-2">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        className={cn(
                          'flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-xs transition-colors',
                          picked
                            ? 'border-border-strong font-semibold text-foreground hover:bg-accent'
                            : 'border-border text-foreground-subtle hover:border-border-strong',
                        )}
                      >
                        <Columns3
                          className={cn(
                            'size-3',
                            picked ? 'text-primary' : 'text-foreground-muted',
                          )}
                        />
                        {picked ?? 'Start from a Jira column'}
                        <ChevronDown className="size-3 text-foreground-subtle" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="w-52 bg-surface-elevated">
                      {boardColumns.map((jiraColumn) => (
                        <DropdownMenuItem
                          key={jiraColumn.name}
                          onSelect={() => pickJiraColumn(jiraColumn)}
                        >
                          <span
                            className={cn(
                              'size-2 shrink-0 rounded-full',
                              jiraColumn.statuses[0]
                                ? JIRA_STATUS_META[jiraColumn.statuses[0].category].dot
                                : 'bg-border-strong',
                            )}
                          />
                          <span className="min-w-0 flex-1 truncate">{jiraColumn.name}</span>
                          {picked === jiraColumn.name && <Check className="text-primary" />}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <span className="font-mono text-[10.5px] text-foreground-subtle">
                    fills the query from the column’s statuses
                  </span>
                </div>
              )}
              <textarea
                id="jira-column-jql"
                value={jql}
                onChange={(e) => {
                  setJql(e.target.value);
                  setPreview({ state: 'idle' });
                  setPicked(null);
                }}
                rows={3}
                placeholder='component = "payments" AND resolution = EMPTY ORDER BY updated DESC'
                className="resize-none rounded-md border border-border bg-input px-3 py-2 font-mono text-xs text-foreground outline-none transition-colors placeholder:text-foreground-subtle focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
              />
              <div className="flex flex-wrap items-center gap-1.5">
                {PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      setJql(preset.jql);
                      setPreview({ state: 'idle' });
                    }}
                    className="rounded-full border border-border bg-input px-2.5 py-0.5 font-mono text-[10.5px] text-foreground-muted transition-colors hover:border-border-strong"
                  >
                    {preset.label}
                  </button>
                ))}
                <span className="flex-1" />
                <Button
                  variant="outline"
                  size="xs"
                  disabled={jql.trim().length === 0 || preview.state === 'checking'}
                  onClick={() => void testQuery()}
                >
                  Test query
                </Button>
              </div>
              {preview.state === 'checking' && (
                <p className="flex items-center gap-1.5 font-mono text-[11px] text-foreground-muted">
                  <Loader2 className="size-3 animate-spin" /> checking…
                </p>
              )}
              {preview.state === 'error' && (
                <p className="flex items-center gap-1.5 font-mono text-[11px] text-destructive">
                  <TriangleAlert className="size-3" /> {preview.message}
                </p>
              )}
              {preview.state === 'ok' && (
                <div className="flex flex-col gap-1">
                  <p className="flex items-center gap-1.5 font-mono text-[11px] text-foreground-muted">
                    <CircleCheck className="size-3 text-success" /> Valid query · {preview.total}{' '}
                    matching tickets
                  </p>
                  {preview.tickets.length > 0 && (
                    <div className="max-h-36 overflow-y-auto rounded-md border border-border bg-surface">
                      {preview.tickets.map((ticket, i) => (
                        <div
                          key={ticket.key}
                          className={cn(
                            'flex items-center gap-2 px-2.5 py-1.5',
                            i > 0 && 'border-t border-border',
                          )}
                        >
                          <span className="shrink-0 font-mono text-[10px] font-medium text-foreground-subtle">
                            {ticket.key}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                            {ticket.summary}
                          </span>
                          <span className="shrink-0 font-mono text-[9.5px] text-foreground-muted">
                            {ticket.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <Label>Color</Label>
              <div className="flex items-center gap-2">
                {TASK_COLORS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    aria-label={`color ${preset}`}
                    onClick={() => setColor(preset)}
                    className={cn(
                      'size-4 rounded-full transition-shadow',
                      color === preset && 'ring-2 ring-ring ring-offset-2 ring-offset-surface',
                    )}
                    style={{ backgroundColor: preset }}
                  />
                ))}
                <label
                  className="relative size-4 cursor-pointer overflow-hidden rounded-full"
                  style={{
                    background:
                      'conic-gradient(#ef4444, #eab308, #22c55e, #06b6d4, #6366f1, #d946ef, #ef4444)',
                  }}
                >
                  <input
                    type="color"
                    value={color}
                    onChange={(e) => setColor(e.target.value)}
                    className="absolute inset-0 size-full cursor-pointer opacity-0"
                  />
                </label>
              </div>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" size="xs" onClick={onClose}>
            Cancel
          </Button>
          <Button size="xs" disabled={!canSave} onClick={save}>
            {editing ? 'Save' : 'Create column'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
