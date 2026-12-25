import { useEffect, useState } from 'react';
import { Bot, CircleX, Loader2 } from 'lucide-react';
import { useGitOptional } from '@renderer/lib/git/context';
import { useReviewScope } from '@renderer/lib/review/review-scope';
import { cn } from '@renderer/lib/utils';
import { formatFailedJobsPrompt, type FailedJobLog } from '../changes/review-prompt';
import { reviewTarget, sendTextToAgent } from '../changes/review-store';
import type { PipelineSummary } from './pipelines-context';
import { failedJobsOf } from './fix-with-agent';

const SMALL = 'text-[length:calc(11px*var(--ui-font-scale,1))]';
/**
 * "Checks failed on export-dialog · Fix with agent":
 * the newest pipeline of the session's checked-out
 * branch, read once when this mounts (and again when the window regains
 * focus); when it failed, one click sends up to three failed jobs' logs to
 * the session's agent in one prompt. Shown in the request panel and the
 * session drawer - only for the branch checked out here.
 */
export function FailedChecksLine({ refName, className }: { refName: string; className?: string }) {
  const git = useGitOptional();
  const scope = useReviewScope();
  const root = git?.cwd ?? null;
  const branch = git?.status?.repo && !git.status.detached ? git.status.branch : null;
  const eligible = !!root && !!scope && branch === refName;
  const [pipeline, setPipeline] = useState<PipelineSummary | null>(null);
  const [provider, setProvider] = useState<string | null>(null);
  const [state, setState] = useState<{ busy: boolean; text: string | null; error: boolean }>({
    busy: false,
    text: null,
    error: false,
  });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!eligible || !root || !window.api?.pipelines) return;
    let alive = true;
    void window.api.pipelines.list(root, { ref: refName }).then((r) => {
      if (!alive) return;
      const newest = r.snapshot?.pipelines[0] ?? null;
      setPipeline(newest && newest.ref === refName ? newest : null);
      setProvider(r.snapshot?.context.provider ?? null);
    });
    return () => {
      alive = false;
    };
  }, [eligible, root, refName, tick]);

  useEffect(() => {
    const onFocus = (): void => setTick((t) => t + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  if (!eligible || !pipeline || pipeline.status !== 'failed' || !scope || !root) return null;
  const jobs = failedJobsOf(pipeline);
  if (!jobs.length) return null;
  const target = reviewTarget(scope.sessionId, scope.getLayout());

  async function fix(): Promise<void> {
    if (!pipeline || !scope || !root) return;
    setState({ busy: true, text: 'Reading the logs…', error: false });
    const logs: FailedJobLog[] = [];
    let firstError: string | null = null;
    for (const job of jobs) {
      const r: unknown = await window.api.pipelines.jobLog(root, job.id);
      const l = r as { log?: unknown; truncated?: unknown; error?: unknown };
      if (typeof l.log === 'string') {
        logs.push({ job: job.name, log: l.log, truncated: l.truncated === true });
      } else if (typeof l.error === 'string') firstError ??= l.error;
    }
    if (!logs.length) {
      return setState({ busy: false, text: firstError ?? 'Could not read the logs.', error: true });
    }
    const sent = await sendTextToAgent(
      scope.sessionId,
      scope.getLayout(),
      formatFailedJobsPrompt({
        jobs: logs,
        pipeline: `${provider === 'gitlab' ? 'pipeline' : 'run'} #${pipeline.number}`,
        ref: pipeline.ref,
        sha: pipeline.sha,
      }),
    );
    setState(
      'error' in sent
        ? { busy: false, text: sent.error, error: true }
        : { busy: false, text: `Sent to ${target?.label ?? 'the agent'}.`, error: false },
    );
  }

  return (
    <div className={cn('flex flex-col gap-1', SMALL, className)}>
      <div className="flex items-center gap-1.5">
        <CircleX className="size-3 shrink-0 text-destructive" />
        <span className="min-w-0 flex-1 truncate text-foreground">
          Checks failed on <span className="font-mono">{refName}</span>
          {jobs.length > 0 && ` - ${jobs.map((j) => j.name).join(', ')}`}
        </span>
        {target && (
          <button
            type="button"
            disabled={state.busy}
            onClick={() => void fix()}
            className="flex shrink-0 items-center gap-1 font-semibold text-primary hover:underline disabled:opacity-50"
          >
            {state.busy ? <Loader2 className="size-3 animate-spin" /> : <Bot className="size-3" />}
            Fix with agent
          </button>
        )}
      </div>
      {state.text && (
        <span
          role={state.error ? 'alert' : 'status'}
          className={state.error ? 'text-destructive' : 'text-foreground-muted'}
        >
          {state.text}
        </span>
      )}
    </div>
  );
}
