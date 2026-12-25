import { useMemo, useState } from 'react';
import {
  GitBranch,
  GitMerge,
  GitPullRequest,
  List,
  RefreshCw,
  Search,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { usePipelines } from './pipelines-context';
import type { PipelineStatus } from './pipelines-context';
import { dockEntries, pipelinesVocabulary, type DockRefEntry } from './pipelines-view-model';
import { cn } from '@renderer/lib/utils';
import { RepoPicker } from '../changes/repo-picker';
import { PIPELINES_REPO_TOOL } from './pipelines-parts';

const DOT: Record<PipelineStatus, string> = {
  success: 'bg-success',
  failed: 'bg-destructive',
  running: 'bg-primary',
  blocked: 'bg-warning',
  pending: 'bg-foreground-subtle',
  canceled: 'bg-foreground-subtle',
  skipped: 'bg-foreground-subtle',
  created: 'bg-foreground-subtle',
  scheduled: 'bg-foreground-subtle',
};

/**
 * The dock while the Pipelines overlay is open (designs `GofkA` GitLab /
 * `HNgdq` GitHub): a "PIPELINES" head with the live indicator + refresh, a
 * filter input, and what the loaded rows carry - All, the workflows (GitHub),
 * branches and merge/pull requests - each with its newest row's status dot.
 * Clicking one filters the table client-side; a workflow and a ref combine.
 */
export function PipelinesDockPanel() {
  const { snapshot, refFilter, setRefFilter, workflowFilter, setWorkflowFilter, refresh } =
    usePipelines();
  const [query, setQuery] = useState('');
  const provider = snapshot?.context.provider ?? null;
  const words = pipelinesVocabulary(provider);

  const { workflows, branches, requests } = useMemo(
    () => dockEntries(snapshot?.pipelines ?? [], provider, query),
    [snapshot, provider, query],
  );

  const live = snapshot?.live ?? 'polling';

  const filterRow = (
    key: string,
    icon: LucideIcon,
    label: string,
    status: PipelineStatus,
    active: boolean,
    onClick: () => void,
  ): React.ReactNode => {
    const Icon = icon;
    return (
      <button
        key={key}
        type="button"
        onClick={onClick}
        className={cn(
          'flex w-full items-center gap-1.5 rounded-sm px-2 py-1 text-left transition-colors',
          active ? 'bg-accent' : 'hover:bg-muted/50',
        )}
      >
        <Icon className="size-3 shrink-0 text-foreground-muted" />
        <span
          className={cn(
            'min-w-0 flex-1 truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))]',
            active ? 'font-semibold text-accent-foreground' : 'text-foreground-muted',
          )}
        >
          {label}
        </span>
        <span className={cn('size-1.5 shrink-0 rounded-full', DOT[status])} />
      </button>
    );
  };

  const refRow = (entry: DockRefEntry): React.ReactNode => {
    const active = refFilter === entry.ref;
    const icon = !entry.isRequest ? GitBranch : provider === 'github' ? GitPullRequest : GitMerge;
    return filterRow(entry.label, icon, entry.label, entry.status, active, () =>
      setRefFilter(active ? null : entry.ref),
    );
  };

  const sectionLabel = (text: string): React.ReactNode => (
    <p className="px-2 pb-0.5 pt-2.5 font-mono text-[length:calc(9.5px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
      {text}
    </p>
  );
  const allActive = refFilter == null && workflowFilter == null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between border-b border-border bg-surface px-3 py-2.5">
        <span className="flex items-center gap-2">
          <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold tracking-[1px] text-foreground-subtle">
            PIPELINES
          </span>
          <span
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full border px-2 py-px text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold',
              live === 'socket'
                ? 'border-success/30 bg-success/[0.15] text-success'
                : live === 'error'
                  ? 'border-destructive/30 bg-destructive/10 text-destructive'
                  : 'border-border bg-muted text-foreground-muted',
            )}
          >
            <span
              className={cn(
                'size-1.5 rounded-full',
                live === 'socket'
                  ? 'bg-success'
                  : live === 'error'
                    ? 'bg-destructive'
                    : 'bg-foreground-subtle',
              )}
            />
            {live === 'socket' ? 'Live' : live === 'error' ? 'Error' : 'Polling'}
          </span>
        </span>
        <button
          type="button"
          aria-label="Refresh pipelines"
          title="Refresh"
          onClick={refresh}
          className="flex size-5 items-center justify-center rounded text-foreground-muted transition-colors hover:bg-muted hover:text-foreground"
        >
          <RefreshCw className="size-3" />
        </button>
      </div>

      <RepoPicker tool={PIPELINES_REPO_TOOL} />

      <div className="px-3 py-2">
        <div className="flex items-center gap-1.5 rounded-md border border-border bg-input px-2 py-[5px]">
          <Search className="size-3 shrink-0 text-foreground-muted" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={words.filterPlaceholder}
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground outline-none placeholder:text-foreground-muted"
          />
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto px-2 pb-2">
        <button
          type="button"
          onClick={() => {
            setRefFilter(null);
            setWorkflowFilter(null);
          }}
          className={cn(
            'flex w-full items-center gap-1.5 rounded-sm px-2 py-1 text-left transition-colors',
            allActive ? 'bg-accent' : 'hover:bg-muted/50',
          )}
        >
          <List
            className={cn('size-3 shrink-0', allActive ? 'text-primary' : 'text-foreground-muted')}
          />
          <span
            className={cn(
              'min-w-0 flex-1 truncate font-mono text-[length:calc(11px*var(--ui-font-scale,1))]',
              allActive ? 'font-semibold text-accent-foreground' : 'text-foreground-muted',
            )}
          >
            {words.allLabel}
          </span>
          <span className="font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-muted">
            {snapshot?.pipelines.length ?? 0}
          </span>
        </button>
        {workflows.length > 0 && sectionLabel('WORKFLOWS')}
        {workflows.map((w) => {
          const active = workflowFilter === w.name;
          return filterRow(`workflow:${w.name}`, Workflow, w.name, w.status, active, () =>
            setWorkflowFilter(active ? null : w.name),
          );
        })}
        {branches.length > 0 && sectionLabel('BRANCHES')}
        {branches.map(refRow)}
        {requests.length > 0 && sectionLabel(words.requestsSection)}
        {requests.map(refRow)}
      </div>
    </div>
  );
}
