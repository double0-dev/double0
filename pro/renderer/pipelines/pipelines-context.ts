import { createContext, useContext } from 'react';

// Context + hook for the workspace Pipelines tool (see
// pipelines-provider.tsx for the provider). Kept JSX-free so
// component files export only components. The data shapes mirror
// pro/main/pipelines/types.ts - the window.api.pipelines calls are typed by
// the preload contract, so drift fails the typecheck.

export type PipelineStatus =
  | 'success'
  | 'failed'
  | 'running'
  | 'pending'
  | 'blocked'
  | 'canceled'
  | 'skipped'
  | 'created'
  | 'scheduled';

export type PipelineSourceKind =
  'branch' | 'tag' | 'merge_request' | 'schedule' | 'manual' | 'other';

/** One step of a GitHub Actions job - the job popover's rows. */
export type JobStep = { name: string; status: PipelineStatus; durationSec: number | null };

/** One job inside a stage - the stage-bubble popover's rows. */
export type StageJob = {
  id: string;
  name: string;
  status: PipelineStatus;
  playable: boolean;
  retryable: boolean;
  cancelable: boolean;
  /** GitHub only: the job's steps, its page (log) and how long it ran. */
  steps?: JobStep[];
  webUrl?: string | null;
  durationSec?: number | null;
};

export type PipelineStage = { name: string; status: PipelineStatus; jobs: StageJob[] };

export type ManualJob = { id: string; name: string };

export type PipelineSummary = {
  id: string;
  number: string;
  title: string;
  webUrl: string;
  ref: string;
  sourceKind: PipelineSourceKind;
  mrNumber: string | null;
  sha: string;
  status: PipelineStatus;
  createdAt: string;
  durationSec: number | null;
  actor: { name: string; avatarUrl: string | null } | null;
  stages: PipelineStage[];
  retryable: boolean;
  /** GitHub: a failed/canceled run can re-run just its failed jobs. */
  canRetryFailed: boolean;
  cancelable: boolean;
  manualJobs: ManualJob[];
  /** GitHub: the workflow the run belongs to; null on GitLab. */
  workflow: string | null;
};

export type PipelinesUnavailableReason =
  'no-root' | 'no-remote' | 'unsupported-remote' | 'not-connected' | 'capability-off';

export type PipelinesProjectContext = {
  provider: 'github' | 'gitlab' | null;
  projectRef: string | null;
  webBase: string | null;
  available: boolean;
  reason: PipelinesUnavailableReason | null;
};

export type PipelinesLive = 'socket' | 'polling' | 'error';

export type PipelinesSnapshot = {
  context: PipelinesProjectContext;
  pipelines: PipelineSummary[];
  hasNextPage: boolean;
  cursor: string | null;
  fetchedAt: string;
  live: PipelinesLive;
  error: string | null;
};

/** An action in flight: which pipeline/job id, gates that row's buttons. */
export type PipelineBusy = {
  kind: 'retry' | 'retry-failed' | 'cancel' | 'play' | 'retry-job' | 'cancel-job';
  id: string;
} | null;

export type PipelinesContextValue = {
  /** The project root the view is scoped to; null when there's no project. */
  root: string | null;
  /** Latest snapshot (pushed by main's feed); null until the first arrives. */
  snapshot: PipelinesSnapshot | null;
  /** True while the very first snapshot for this root is in flight. */
  loading: boolean;
  /** Client-side ref filter from the dock panel; null = all pipelines. */
  refFilter: string | null;
  setRefFilter: (ref: string | null) => void;
  /** Client-side workflow filter (GitHub, the dock's WORKFLOWS); null = all. */
  workflowFilter: string | null;
  setWorkflowFilter: (workflow: string | null) => void;
  busy: PipelineBusy;
  /** Last failed action's message (fetch errors live on the snapshot). */
  actionError: string | null;
  clearActionError: () => void;
  refresh: () => void;
  /** Append the next page (snapshot cursor); no-op while one is loading. */
  loadMore: () => void;
  loadingMore: boolean;
  retryPipeline: (id: string) => void;
  /** GitHub: re-run only the failed jobs of a run. */
  retryFailedJobs: (id: string) => void;
  cancelPipeline: (id: string) => void;
  playJob: (pipelineId: string, jobId: string) => void;
  retryJob: (jobId: string) => void;
  cancelJob: (jobId: string) => void;
};

export const PipelinesContext = createContext<PipelinesContextValue | null>(null);

export function usePipelines(): PipelinesContextValue {
  const value = useContext(PipelinesContext);
  if (!value) throw new Error('usePipelines must be used inside a PipelinesProvider');
  return value;
}
