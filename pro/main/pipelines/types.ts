import type { HostingProviderId } from '../integrations/integrations';

/**
 * Provider-neutral model for the Pipelines tool window.
 * GitLab statuses map onto it directly; GitHub Actions maps a workflow run onto
 * a pipeline and each of its jobs onto a one-job stage.
 */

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
  /** Provider-native id (GitLab GID / GitHub job id) - what job actions take. */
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

/** A blocked/manual job the user can play from the row's action menu. */
export type ManualJob = { id: string; name: string };

export type PipelineSummary = {
  /** Provider-native id (GitLab GID / GitHub run id) - what actions take. */
  id: string;
  /** Display number, `#`-less (GitLab iid / GitHub run_number). */
  number: string;
  /** Commit title / run display title. */
  title: string;
  webUrl: string;
  ref: string;
  sourceKind: PipelineSourceKind;
  /** MR/PR number when the pipeline belongs to one. */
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
  /** GitHub: the workflow the run belongs to (`CI`, `Deploy`); null on GitLab. */
  workflow: string | null;
  /**
   * The run's code came from another repository than the project's own - a
   * pull request from a fork, a merge request from another project - or
   * could not be told apart from one. Its log is a stranger's text: the
   * automations never send it to an agent.
   * Absent = the project's own.
   */
  fromFork?: boolean;
};

/** Why the view can't show pipelines for this project (empty states). */
export type PipelinesUnavailableReason =
  'no-root' | 'no-remote' | 'unsupported-remote' | 'not-connected' | 'capability-off';

export type PipelinesContext = {
  /** The matched provider - set even when unavailable for a better message. */
  provider: HostingProviderId | null;
  /** `group/project` on the provider; null when unavailable. */
  projectRef: string | null;
  webBase: string | null;
  available: boolean;
  reason: PipelinesUnavailableReason | null;
};

export type PipelinesLive = 'socket' | 'polling' | 'error';

export type PipelinesSnapshot = {
  context: PipelinesContext;
  pipelines: PipelineSummary[];
  hasNextPage: boolean;
  /** Opaque cursor for the next page (GraphQL endCursor / GitHub page number). */
  cursor: string | null;
  fetchedAt: string;
  live: PipelinesLive;
  /** Last fetch failure (auth/network) - shown as a banner, data stays stale. */
  error: string | null;
};

export type PipelineActionResult = { ok?: true; error?: string };
