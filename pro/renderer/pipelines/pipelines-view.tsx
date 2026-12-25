import { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Ban,
  Blocks,
  Circle,
  CircleCheck,
  CircleChevronRight,
  CircleDot,
  CirclePause,
  CircleSlash,
  CircleX,
  Clock,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Bot,
  LoaderCircle,
  Play,
  RefreshCw,
  RotateCcw,
  Settings,
  Workflow,
  X,
} from 'lucide-react';
import { EmptyState } from '@renderer/components/ui/empty-state';
import { Button } from '@renderer/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu';
import { SettingsDialog } from '@renderer/routes/_app/-components/settings/settings-dialog';
import { usePipelines } from './pipelines-context';
import { PipelineOfRow, useFixWithAgent } from './fix-with-agent';
import type { PipelineStage, PipelineStatus, PipelineSummary, StageJob } from './pipelines-context';
import {
  filterPipelines,
  pipelinesVocabulary,
  refLabel,
  shortDuration,
  sourceBadge,
  splitBubbles,
  statusLabel,
  type PipelinesProvider,
} from './pipelines-view-model';
import { initialsOf, relativeShort } from '@renderer/lib/format';
import { useNow } from '@renderer/lib/use-now';
import { cn } from '@renderer/lib/utils';

const CHIP: Record<PipelineStatus, { className: string; dot: string }> = {
  success: {
    className: 'border-success/30 bg-success/[0.15] text-success',
    dot: 'bg-success',
  },
  failed: {
    className: 'border-destructive/30 bg-destructive/10 text-destructive',
    dot: 'bg-destructive',
  },
  running: {
    className: 'border-primary/30 bg-accent text-accent-foreground',
    dot: 'bg-primary',
  },
  blocked: {
    className: 'border-warning/40 bg-warning/[0.12] text-warning',
    dot: 'bg-warning',
  },
  pending: {
    className: 'border-border bg-muted text-foreground-muted',
    dot: 'bg-foreground-subtle',
  },
  canceled: {
    className: 'border-border bg-muted text-foreground-muted',
    dot: 'bg-foreground-subtle',
  },
  skipped: {
    className: 'border-border bg-muted text-foreground-muted',
    dot: 'bg-foreground-subtle',
  },
  created: {
    className: 'border-border bg-muted text-foreground-muted',
    dot: 'bg-foreground-subtle',
  },
  scheduled: {
    className: 'border-border bg-muted text-foreground-muted',
    dot: 'bg-foreground-subtle',
  },
};

/** GitLab's manual-job glyph: a small gear in a circle, neutral gray - a
 * manual job is awaiting a human, not paused/alarming (lucide has no circled
 * gear, so it's composed). */
function ManualIcon({ title }: { title: string }) {
  return (
    <span
      aria-label={title}
      className="flex size-[18px] items-center justify-center rounded-full border-[1.5px] border-foreground-muted text-foreground-muted"
    >
      <Settings className="size-3" />
    </span>
  );
}

/** Stage/job bubble: one status icon (tooltip = name · status). */
function StageIcon({
  status,
  name,
  provider,
  size = 'bubble',
}: {
  status: PipelineStatus;
  name: string;
  provider: PipelinesProvider;
  /** `step` = the 16px glyph of a GitHub job's step row. */
  size?: 'bubble' | 'step';
}) {
  const title = `${name} · ${statusLabel(status, provider).toLowerCase()}`;
  const px = size === 'step' ? 'size-4' : 'size-[18px]';
  switch (status) {
    case 'success':
      return <CircleCheck className={cn(px, 'text-success')} aria-label={title} />;
    case 'failed':
      return <CircleX className={cn(px, 'text-destructive')} aria-label={title} />;
    case 'running':
      return <LoaderCircle className={cn(px, 'animate-spin text-primary')} aria-label={title} />;
    case 'blocked':
      // GitHub: a job held for an environment's reviewers ("Waiting").
      if (provider === 'github') {
        return <CirclePause className={cn(px, 'text-warning')} aria-label={title} />;
      }
      // `blocked` = GitLab `manual` - render it the way GitLab does.
      return <ManualIcon title={`${name} · manual`} />;
    case 'created':
      // Waiting on earlier jobs (dependencies) - GitLab's dot-in-circle.
      return (
        <CircleDot
          className={cn(px, 'text-foreground-muted')}
          aria-label={`${name} · waiting on earlier jobs`}
        />
      );
    case 'skipped':
      return <CircleChevronRight className={cn(px, 'text-foreground-subtle')} aria-label={title} />;
    case 'canceled':
      return <CircleSlash className={cn(px, 'text-foreground-subtle')} aria-label={title} />;
    default:
      return <Circle className={cn(px, 'text-foreground-subtle')} aria-label={title} />;
  }
}

/**
 * The job list shared by a GitLab stage bubble and a GitHub row's `+N` pill:
 * each job with its one applicable action - cancel a running job, play a
 * manual one, retry a finished one.
 */
function JobListContent({
  title,
  jobs,
  pipelineId,
  provider,
}: {
  title: string;
  jobs: StageJob[];
  pipelineId: string;
  provider: PipelinesProvider;
}) {
  const { busy, playJob, retryJob, cancelJob } = usePipelines();
  const agent = useFixWithAgent();
  const retryWord = provider === 'github' ? 'Re-run' : 'Retry';
  return (
    <>
      <div className="border-b border-border px-3 py-2 text-xs font-semibold text-foreground">
        {title}
      </div>
      <div className="flex max-h-80 flex-col gap-px overflow-y-auto p-1">
        {jobs.length === 0 && (
          <p className="px-2 py-1.5 text-xs text-foreground-muted">No jobs in this stage.</p>
        )}
        {jobs.map((job) => {
          // One action per row. Cancel only for jobs that actually started
          // (running) or queued for a runner (pending) - a `created` job is
          // just waiting on its dependencies (GitLab reports it cancelable,
          // but surfacing cancel there reads as "actionable" and it isn't).
          const action =
            job.cancelable && (job.status === 'running' || job.status === 'pending')
              ? ({ label: `Cancel ${job.name}`, kind: 'cancel' } as const)
              : job.playable
                ? ({ label: `Play ${job.name}`, kind: 'play' } as const)
                : job.retryable
                  ? ({ label: `${retryWord} ${job.name}`, kind: 'retry' } as const)
                  : null;
          return (
            <div key={job.id} className="flex items-center gap-2 rounded-sm px-2 py-1.5">
              <StageIcon status={job.status} name={job.name} provider={provider} />
              <span className="min-w-0 flex-1 truncate font-mono text-[length:calc(12.5px*var(--ui-font-scale,1))] text-foreground">
                {job.name}
              </span>
              {agent.fixable(job) && (
                <RowAction
                  label={`Fix ${job.name} with the agent`}
                  disabled={agent.state?.state === 'sending'}
                  onClick={() => void agent.fix(job)}
                >
                  {agent.state?.jobId === job.id && agent.state.state === 'sending' ? (
                    <LoaderCircle className="size-3 animate-spin" />
                  ) : (
                    <Bot className="size-3 text-primary" />
                  )}
                </RowAction>
              )}
              {action && (
                <RowAction
                  label={action.label}
                  destructive={action.kind === 'cancel'}
                  disabled={busy != null}
                  onClick={() => {
                    if (action.kind === 'cancel') cancelJob(job.id);
                    else if (action.kind === 'play') playJob(pipelineId, job.id);
                    else retryJob(job.id);
                  }}
                >
                  {busy?.id === job.id ? (
                    <LoaderCircle className="size-3 animate-spin" />
                  ) : action.kind === 'cancel' ? (
                    <Ban className="size-3" />
                  ) : action.kind === 'play' ? (
                    <Play className="size-3 text-primary" />
                  ) : (
                    <RotateCcw className="size-3" />
                  )}
                </RowAction>
              )}
            </div>
          );
        })}
      </div>
      {agent.state && <FixNote state={agent.state} />}
    </>
  );
}

/** What "Fix with agent" did, under the job list. */
function FixNote({ state }: { state: { state: string; text: string } }) {
  return (
    <p
      role={state.state === 'error' ? 'alert' : 'status'}
      className={cn(
        'border-t border-border px-3 py-1.5 text-[length:calc(11px*var(--ui-font-scale,1))]',
        state.state === 'error' ? 'text-destructive' : 'text-foreground-muted',
      )}
    >
      {state.text}
    </p>
  );
}

/** A clickable GitLab stage bubble: opens the stage's job list. */
function StageBubble({ pipelineId, stage }: { pipelineId: string; stage: PipelineStage }) {
  // Tolerate a jobs-less stage: during a hot reload the renderer can briefly
  // hold a snapshot produced by the previous main process (pre-jobs shape).
  const jobs = stage.jobs ?? [];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Jobs in stage ${stage.name}`}
          title={`${stage.name} · ${statusLabel(stage.status, 'gitlab').toLowerCase()}`}
          className="flex items-center justify-center rounded-full outline-none transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <StageIcon status={stage.status} name={stage.name} provider="gitlab" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64 p-0">
        <JobListContent
          title={`Stage: ${stage.name}`}
          jobs={jobs}
          pipelineId={pipelineId}
          provider="gitlab"
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * A GitHub job bubble: opens the job's steps with their run times, plus View
 * log (the job's page) and Re-run job once the run has finished (design
 * `YcVVF`, popover `tuzSh`).
 */
function JobBubble({ job }: { job: StageJob }) {
  const { busy, retryJob } = usePipelines();
  const agent = useFixWithAgent();
  const steps = job.steps ?? [];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Steps of job ${job.name}`}
          title={`${job.name} · ${statusLabel(job.status, 'github').toLowerCase()}`}
          className="flex items-center justify-center rounded-full outline-none transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <StageIcon status={job.status} name={job.name} provider="github" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[272px] p-0">
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          <span className="min-w-0 truncate text-xs font-semibold text-foreground">
            Job: {job.name}
          </span>
          {job.durationSec != null && (
            <span className="flex shrink-0 items-center gap-1 font-mono text-[length:calc(10.5px*var(--ui-font-scale,1))] text-foreground-muted">
              <Clock className="size-2.5" />
              {fmtDuration(job.durationSec)}
            </span>
          )}
        </div>
        <div className="flex max-h-80 flex-col gap-px overflow-y-auto p-1">
          {steps.length === 0 && (
            <p className="px-2 py-1.5 text-xs text-foreground-muted">No steps reported yet.</p>
          )}
          {steps.map((step, i) => (
            <div key={`${step.name}-${i}`} className="flex items-center gap-2 rounded-sm px-2 py-1">
              <StageIcon status={step.status} name={step.name} provider="github" size="step" />
              <span
                className={cn(
                  'min-w-0 flex-1 truncate font-mono text-[length:calc(12px*var(--ui-font-scale,1))]',
                  step.status === 'skipped' ? 'text-foreground-muted' : 'text-foreground',
                )}
              >
                {step.name}
              </span>
              <span className="shrink-0 font-mono text-[length:calc(10.5px*var(--ui-font-scale,1))] text-foreground-subtle">
                {shortDuration(step.durationSec)}
              </span>
            </div>
          ))}
        </div>
        <div className="flex items-center justify-end gap-1.5 border-t border-border px-2 py-1.5">
          {job.webUrl && (
            <Button
              variant="outline"
              size="sm"
              className="h-6 gap-1.5 px-2 text-[length:calc(11.5px*var(--ui-font-scale,1))]"
              onClick={() => window.open(job.webUrl!)}
            >
              <ArrowUpRight className="size-3" />
              View log
            </Button>
          )}
          {agent.fixable(job) && (
            <Button
              variant="outline"
              size="sm"
              disabled={agent.state?.state === 'sending'}
              className="h-6 gap-1.5 px-2 text-[length:calc(11.5px*var(--ui-font-scale,1))]"
              onClick={() => void agent.fix(job)}
            >
              {agent.state?.state === 'sending' ? (
                <LoaderCircle className="size-3 animate-spin" />
              ) : (
                <Bot className="size-3" />
              )}
              Fix with agent
            </Button>
          )}
          {job.retryable && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy != null}
              className="h-6 gap-1.5 px-2 text-[length:calc(11.5px*var(--ui-font-scale,1))]"
              onClick={() => retryJob(job.id)}
            >
              {busy?.id === job.id ? (
                <LoaderCircle className="size-3 animate-spin" />
              ) : (
                <RotateCcw className="size-3" />
              )}
              Re-run job
            </Button>
          )}
        </div>
        {agent.state && <FixNote state={agent.state} />}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The `+N` pill after a GitHub row's first bubbles: the full job list. */
function MoreJobsPill({
  pipelineId,
  jobs,
  hidden,
}: {
  pipelineId: string;
  jobs: StageJob[];
  hidden: number;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`All ${jobs.length} jobs`}
          title={`${hidden} more job${hidden === 1 ? '' : 's'}`}
          className="flex h-[18px] items-center rounded-full border border-border bg-muted px-1.5 font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-foreground-muted outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          +{hidden}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64 p-0">
        <JobListContent
          title={`Jobs (${jobs.length})`}
          jobs={jobs}
          pipelineId={pipelineId}
          provider="github"
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function fmtDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function RowAvatar({ actor }: { actor: PipelineSummary['actor'] }) {
  const [failed, setFailed] = useState(false);
  if (!actor) return <span className="text-foreground-subtle">-</span>;
  if (actor.avatarUrl && !failed) {
    return (
      <img
        src={actor.avatarUrl}
        alt={actor.name}
        title={actor.name}
        onError={() => setFailed(true)}
        className="size-6 rounded-full border border-border object-cover"
      />
    );
  }
  return (
    <span
      title={actor.name}
      className="flex size-6 items-center justify-center rounded-full bg-accent font-mono text-[length:calc(10px*var(--ui-font-scale,1))] font-semibold text-accent-foreground"
    >
      {initialsOf(actor.name)}
    </span>
  );
}

/** A 24px bordered icon action, matching the design's row buttons. */
function RowAction({
  label,
  onClick,
  disabled,
  destructive = false,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  destructive?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex size-6 items-center justify-center rounded-md border border-border transition-colors disabled:opacity-40',
        destructive
          ? 'text-destructive hover:border-destructive/40 hover:bg-destructive/10'
          : 'text-foreground-muted hover:bg-muted hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
}

function PipelineRow({
  pipeline,
  now,
  provider,
}: {
  pipeline: PipelineSummary;
  now: number;
  provider: PipelinesProvider;
}) {
  const { busy, retryPipeline, retryFailedJobs, cancelPipeline, playJob } = usePipelines();
  const chip = CHIP[pipeline.status];
  const rowBusy = busy?.id === pipeline.id;
  const github = provider === 'github';
  const words = pipelinesVocabulary(provider);
  const badge = sourceBadge(pipeline, provider);
  const isRequest = pipeline.sourceKind === 'merge_request';
  const { shown, hidden } = splitBubbles(pipeline.stages, provider);
  const retrying = rowBusy && (busy?.kind === 'retry' || busy?.kind === 'retry-failed');
  const openWeb = (): void => {
    window.open(pipeline.webUrl);
  };
  return (
    <div className="flex items-center gap-5 border-b border-border px-4 py-2">
      {/* Status: chip + duration + age */}
      <div className="flex w-[110px] shrink-0 flex-col gap-[3px]">
        <span
          className={cn(
            'inline-flex w-fit items-center gap-1.5 rounded-full border px-2 py-[2px] text-[length:calc(10.5px*var(--ui-font-scale,1))] font-semibold',
            chip.className,
          )}
        >
          <span className={cn('size-1.5 rounded-full', chip.dot)} />
          {statusLabel(pipeline.status, provider)}
        </span>
        {pipeline.durationSec != null && (
          <span className="flex items-center gap-1 pl-0.5 font-mono text-[length:calc(10.5px*var(--ui-font-scale,1))] text-foreground-muted">
            <Clock className="size-2.5" />
            {fmtDuration(pipeline.durationSec)}
          </span>
        )}
        <span className="pl-0.5 text-[length:calc(10.5px*var(--ui-font-scale,1))] text-foreground-subtle">
          {relativeShort(pipeline.createdAt, now)} ago
        </span>
      </div>

      {/* Pipeline / run: #number + workflow + source badge, title, ref + sha */}
      <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            onClick={openWeb}
            className="shrink-0 font-mono text-xs font-semibold text-primary hover:underline"
          >
            #{pipeline.number}
          </button>
          {pipeline.workflow && (
            <span className="min-w-0 truncate text-[length:calc(11px*var(--ui-font-scale,1))] font-semibold text-foreground">
              {pipeline.workflow}
            </span>
          )}
          {badge && (
            <span className="shrink-0 rounded-full border border-border bg-muted px-1.5 py-px text-[length:calc(9.5px*var(--ui-font-scale,1))] font-semibold text-foreground-muted">
              {badge}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={openWeb}
          title={pipeline.title}
          className="w-fit max-w-full truncate text-left text-[length:calc(12.5px*var(--ui-font-scale,1))] font-medium text-foreground hover:underline"
        >
          {pipeline.title}
        </button>
        <div className="flex items-center gap-2">
          <span className="flex min-w-0 items-center gap-1 rounded-sm bg-muted px-1.5 py-px font-mono text-[length:calc(10.5px*var(--ui-font-scale,1))] text-foreground-muted">
            {!isRequest ? (
              <GitBranch className="size-2.5 shrink-0" />
            ) : github ? (
              <GitPullRequest className="size-2.5 shrink-0" />
            ) : (
              <GitMerge className="size-2.5 shrink-0" />
            )}
            <span className="truncate">{refLabel(pipeline, provider)}</span>
          </span>
          <span className="flex shrink-0 items-center gap-1 font-mono text-[length:calc(10.5px*var(--ui-font-scale,1))] text-foreground-subtle">
            <GitCommitHorizontal className="size-2.5" />
            {pipeline.sha.slice(0, 8)}
          </span>
        </div>
      </div>

      {/* Created by */}
      <div className="flex w-[76px] shrink-0 items-center justify-center">
        <RowAvatar actor={pipeline.actor} />
      </div>

      {/* Stages (GitLab) / jobs (GitHub) - each bubble opens its popover */}
      <PipelineOfRow.Provider value={pipeline}>
        <div className="flex w-[110px] shrink-0 items-center gap-1">
          {pipeline.stages.length === 0 ? (
            <span className="text-foreground-subtle">-</span>
          ) : github ? (
            <>
              {shown.map((stage, i) => {
                const job = stage.jobs?.[0];
                return job ? <JobBubble key={`${job.id}-${i}`} job={job} /> : null;
              })}
              {hidden > 0 && (
                <MoreJobsPill
                  pipelineId={pipeline.id}
                  jobs={pipeline.stages.flatMap((stage) => stage.jobs ?? [])}
                  hidden={hidden}
                />
              )}
            </>
          ) : (
            shown.map((stage, i) => (
              <StageBubble key={`${stage.name}-${i}`} pipelineId={pipeline.id} stage={stage} />
            ))
          )}
        </div>
      </PipelineOfRow.Provider>

      {/* Actions */}
      <div className="flex w-[104px] shrink-0 items-center justify-end gap-1.5">
        {pipeline.manualJobs.length === 1 && (
          <RowAction
            label={`Play ${pipeline.manualJobs[0].name}`}
            disabled={rowBusy}
            onClick={() => playJob(pipeline.id, pipeline.manualJobs[0].id)}
          >
            <Play className="size-3 text-primary" />
          </RowAction>
        )}
        {pipeline.manualJobs.length > 1 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Play a manual job"
                title="Play a manual job"
                disabled={rowBusy}
                className="flex size-6 items-center justify-center rounded-md border border-border text-primary transition-colors hover:bg-muted disabled:opacity-40"
              >
                <Play className="size-3" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel>Play manual job</DropdownMenuLabel>
              {pipeline.manualJobs.map((job) => (
                <DropdownMenuItem key={job.id} onSelect={() => playJob(pipeline.id, job.id)}>
                  <Play className="size-3" />
                  {job.name}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {pipeline.retryable && pipeline.canRetryFailed && (
          // GitHub, a failed/canceled run: re-run just the failed jobs or all.
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Re-run"
                title="Re-run"
                disabled={rowBusy}
                className="flex size-6 items-center justify-center rounded-md border border-border text-foreground-muted transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40 data-[state=open]:border-border-strong data-[state=open]:bg-muted"
              >
                {retrying ? (
                  <LoaderCircle className="size-3 animate-spin" />
                ) : (
                  <RotateCcw className="size-3" />
                )}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem onSelect={() => retryFailedJobs(pipeline.id)}>
                <RotateCcw className="size-3.5" />
                Re-run failed jobs
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => retryPipeline(pipeline.id)}>
                <RefreshCw className="size-3.5" />
                Re-run all jobs
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {pipeline.retryable && !pipeline.canRetryFailed && (
          <RowAction
            label={github ? 'Re-run all jobs' : 'Retry pipeline'}
            disabled={rowBusy}
            onClick={() => retryPipeline(pipeline.id)}
          >
            {retrying ? (
              <LoaderCircle className="size-3 animate-spin" />
            ) : (
              <RotateCcw className="size-3" />
            )}
          </RowAction>
        )}
        {pipeline.cancelable && (
          <RowAction
            label={`Cancel ${words.noun}`}
            destructive
            disabled={rowBusy}
            onClick={() => cancelPipeline(pipeline.id)}
          >
            {rowBusy && busy?.kind === 'cancel' ? (
              <LoaderCircle className="size-3 animate-spin" />
            ) : (
              <Ban className="size-3" />
            )}
          </RowAction>
        )}
        <RowAction label={`Open on ${words.provider}`} onClick={openWeb}>
          <ArrowUpRight className="size-3" />
        </RowAction>
      </div>
    </div>
  );
}

/**
 * The content area while the rail's Pipelines tool is open (designs `GofkA`
 * GitLab / `HNgdq` GitHub): a slim project-label toolbar over one pipelines
 * table - GitLab pipelines with stage bubbles, or GitHub workflow runs with
 * job bubbles. The terminal surface stays mounted (hidden) behind this,
 * exactly like Changes.
 */
export function PipelinesView() {
  const {
    root,
    snapshot,
    loading,
    refFilter,
    workflowFilter,
    actionError,
    clearActionError,
    loadMore,
    loadingMore,
  } = usePipelines();
  const now = useNow();
  const [settingsOpen, setSettingsOpen] = useState(false);

  const context = snapshot?.context ?? null;
  const provider = context?.provider ?? null;
  const words = pipelinesVocabulary(provider);
  const rows = useMemo(
    () => filterPipelines(snapshot?.pipelines ?? [], refFilter, workflowFilter),
    [snapshot, refFilter, workflowFilter],
  );
  const filtered = refFilter != null || workflowFilter != null;
  const filterPhrase = [workflowFilter, refFilter].filter(Boolean).join(' on ');

  // The unavailable states (no repo / wrong host / not connected / unticked).
  if (root == null || (context != null && !context.available)) {
    const reason = root == null ? 'no-root' : (context?.reason ?? null);
    const showCta = reason === 'not-connected' || reason === 'capability-off';
    const host = words.provider;
    return (
      <div className="flex min-w-0 flex-1 flex-col items-center justify-center bg-background px-6">
        <EmptyState
          icon={reason === 'unsupported-remote' ? Blocks : Workflow}
          title={
            reason === 'no-root'
              ? 'No project folder'
              : reason === 'no-remote'
                ? 'No origin remote'
                : reason === 'unsupported-remote'
                  ? 'Unsupported git host'
                  : reason === 'capability-off'
                    ? `Pipelines are switched off for ${host}`
                    : provider === 'github'
                      ? 'Connect GitHub to see workflow runs'
                      : 'Connect GitLab to see pipelines'
          }
          description={
            reason === 'no-root'
              ? 'This session has no project folder, so there is no repository to show pipelines for.'
              : reason === 'no-remote'
                ? 'The project has no origin remote - push it to GitLab or GitHub to see its pipelines here.'
                : reason === 'unsupported-remote'
                  ? 'Pipelines are available for projects hosted on gitlab.com or github.com.'
                  : reason === 'capability-off'
                    ? `The ${host} connection exists, but this project has its Pipelines tick off.`
                    : provider === 'github'
                      ? 'Connect your GitHub account in Settings → Integrations, and this project’s GitHub Actions runs show up here.'
                      : 'Connect your GitLab account in Settings → Integrations, and this project’s CI pipelines show up here.'
          }
          action={
            showCta ? (
              <Button className="font-medium" onClick={() => setSettingsOpen(true)}>
                Open Settings → Integrations
              </Button>
            ) : undefined
          }
        />
        <SettingsDialog
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          initialSection="integrations"
        />
      </div>
    );
  }

  const host = context?.webBase ? context.webBase.replace(/^https?:\/\//, '') : null;

  return (
    <div className="flex min-w-0 flex-1 flex-col bg-background text-[length:calc(11px*var(--ui-font-scale,1))]">
      {/* Slim toolbar: just the project identity (filter/refresh live in the dock). */}
      <div className="flex shrink-0 items-center gap-2.5 border-b border-border px-4 py-2">
        <span className="text-[length:calc(13px*var(--ui-font-scale,1))] font-semibold text-foreground">
          {context?.projectRef ?? '…'}
        </span>
        {host && (
          <span className="font-mono text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
            {host}
          </span>
        )}
        {workflowFilter != null && (
          <span className="flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-px font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-muted">
            <Workflow className="size-2.5" />
            {workflowFilter}
          </span>
        )}
        {refFilter != null && (
          <span className="flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-px font-mono text-[length:calc(10px*var(--ui-font-scale,1))] text-foreground-muted">
            <GitBranch className="size-2.5" />
            {refFilter}
          </span>
        )}
      </div>

      {(snapshot?.error || actionError) && (
        <div className="flex items-start gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-2">
          <p className="min-w-0 flex-1 break-words text-xs leading-relaxed text-destructive">
            {actionError ?? snapshot?.error}
          </p>
          {actionError && (
            <button
              type="button"
              aria-label="Dismiss"
              onClick={clearActionError}
              className="mt-0.5 shrink-0 text-foreground-muted hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Table head */}
      <div className="flex shrink-0 items-center gap-5 border-b border-border px-4 py-1.5">
        {(
          [
            ['STATUS', 'w-[110px]'],
            [words.columnRun, 'min-w-0 flex-1'],
            ['CREATED BY', 'w-[76px] text-center'],
            [words.columnStages, 'w-[110px]'],
            ['ACTIONS', 'w-[104px] text-right'],
          ] as const
        ).map(([label, className]) => (
          <span
            key={label}
            className={cn(
              'shrink-0 whitespace-nowrap text-[length:calc(10.5px*var(--ui-font-scale,1))] font-semibold tracking-[0.6px] text-foreground-subtle',
              className,
            )}
          >
            {label}
          </span>
        ))}
      </div>

      {/* Rows */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {loading ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-foreground-muted">
            <LoaderCircle className="size-4 animate-spin" />
            <span className="text-xs">Loading {words.noun}s…</span>
          </div>
        ) : rows.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <Workflow className="size-5 text-foreground-subtle" />
            <p className="text-xs text-foreground-muted">
              {filtered ? `No loaded ${words.noun}s for ${filterPhrase}.` : words.emptyHint}
            </p>
          </div>
        ) : (
          <>
            {rows.map((p) => (
              <PipelineRow key={p.id} pipeline={p} now={now} provider={provider} />
            ))}
            <div className="flex items-center justify-center gap-1.5 px-4 py-2.5 text-[length:calc(11px*var(--ui-font-scale,1))] text-foreground-subtle">
              <span>
                Showing {rows.length} {words.noun}
                {rows.length === 1 ? '' : 's'}
                {filtered ? ` for ${filterPhrase}` : ''}
              </span>
              {!filtered && snapshot?.hasNextPage && (
                <>
                  <span>·</span>
                  <button
                    type="button"
                    disabled={loadingMore}
                    onClick={loadMore}
                    className="font-semibold text-primary hover:underline disabled:opacity-50"
                  >
                    {loadingMore ? 'Loading…' : 'Load more'}
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
