import { createContext, useContext, useState } from 'react';
import { useGitOptional } from '@renderer/lib/git/context';
import { useReviewScope } from '@renderer/lib/review/review-scope';
import { formatFailedJobPrompt } from '../changes/review-prompt';
import { reviewTarget, sendTextToAgent } from '../changes/review-store';
import { usePipelines, type PipelineSummary, type StageJob } from './pipelines-context';

/**
 * "Fix with agent" on a failed CI job:
 * the end of the job's log - cleaned and masked in main - goes to the
 * session's agent with what failed and where. Offered only when the
 * pipeline ran on the branch checked out in this session's repository:
 * anywhere else the agent would change code the pipeline never saw.
 */

/** Failed jobs whose logs one prompt carries, at most. */
export const MAX_FIXED_JOBS = 3;

/** The failed jobs of a pipeline, first ones first, capped. */
export function failedJobsOf(p: PipelineSummary): StageJob[] {
  return p.stages
    .flatMap((s) => s.jobs ?? [])
    .filter((j) => j.status === 'failed')
    .slice(0, MAX_FIXED_JOBS);
}

/** The pipeline a job popover belongs to (set by its row). */
export const PipelineOfRow = createContext<PipelineSummary | null>(null);

export type FixState = { jobId: string; state: 'sending' | 'sent' | 'error'; text: string };

export function useFixWithAgent(): {
  /** Null when this job's fix cannot go to an agent here. */
  fixable: (job: StageJob) => boolean;
  fix: (job: StageJob) => Promise<void>;
  state: FixState | null;
} {
  const pipeline = useContext(PipelineOfRow);
  const { root, snapshot } = usePipelines();
  const git = useGitOptional();
  const scope = useReviewScope();
  const [state, setState] = useState<FixState | null>(null);
  const status = git?.status;
  const branch = status?.repo && !status.detached ? status.branch : null;
  const target = scope ? reviewTarget(scope.sessionId, scope.getLayout()) : null;
  const eligible =
    !!pipeline &&
    !!root &&
    !!scope &&
    !!target &&
    git?.cwd === root &&
    branch !== null &&
    pipeline.ref === branch;

  async function fix(job: StageJob): Promise<void> {
    if (!eligible || !pipeline || !root || !scope) return;
    setState({ jobId: job.id, state: 'sending', text: 'Reading the log…' });
    const r: unknown = await window.api.pipelines.jobLog(root, job.id);
    const log = r as { log?: unknown; truncated?: unknown; error?: unknown };
    if (typeof log.error === 'string')
      return setState({ jobId: job.id, state: 'error', text: log.error });
    if (typeof log.log !== 'string') return setState(null);
    const provider = snapshot?.context.provider ?? null;
    const sent = await sendTextToAgent(
      scope.sessionId,
      scope.getLayout(),
      formatFailedJobPrompt({
        job: job.name,
        pipeline: `${provider === 'gitlab' ? 'pipeline' : 'run'} #${pipeline.number}`,
        ref: pipeline.ref,
        sha: pipeline.sha,
        log: log.log,
        truncated: log.truncated === true,
      }),
    );
    setState(
      'error' in sent
        ? { jobId: job.id, state: 'error', text: sent.error }
        : { jobId: job.id, state: 'sent', text: `Sent to ${target?.label ?? 'the agent'}.` },
    );
  }

  return { fixable: (job) => eligible && job.status === 'failed', fix, state };
}
