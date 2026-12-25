import type { PipelineStatus, PipelineSummary, PipelinesProjectContext } from './pipelines-context';

/**
 * Pure phrasing and grouping for the Pipelines tool window, per provider
 * (designs `GofkA` GitLab / `HNgdq` GitHub, boards `Label/Pipelines · GitHub`).
 * One table serves both: a GitHub workflow run is a row and each of its jobs a
 * bubble, so everything that differs is words, grouping and which actions a row
 * offers - kept here so the components only render.
 */

export type PipelinesProvider = PipelinesProjectContext['provider'];

const CHIP_LABEL: Record<PipelineStatus, string> = {
  success: 'Passed',
  failed: 'Failed',
  running: 'Running',
  blocked: 'Blocked',
  pending: 'Pending',
  canceled: 'Canceled',
  skipped: 'Skipped',
  created: 'Created',
  scheduled: 'Scheduled',
};

/**
 * The status chip's word. GitLab's `blocked` is a manual job ("Blocked", as
 * GitLab says it); on GitHub the same status is a job held for an
 * environment's reviewers, which GitHub itself calls Waiting.
 */
export function statusLabel(status: PipelineStatus, provider: PipelinesProvider): string {
  if (status === 'blocked' && provider === 'github') return 'Waiting';
  return CHIP_LABEL[status];
}

/** The row's source badge - null when the row shows none. */
export function sourceBadge(p: PipelineSummary, provider: PipelinesProvider): string | null {
  if (provider === 'github') {
    switch (p.sourceKind) {
      case 'branch':
        return 'push';
      case 'merge_request':
        return 'pull request';
      case 'schedule':
        return 'schedule';
      case 'manual':
        return 'manual';
      case 'tag':
        return 'release';
      default:
        return null;
    }
  }
  if (p.sourceKind === 'merge_request') return 'merge request';
  if (p.sourceKind === 'schedule') return 'schedule';
  return null;
}

/** A merge/pull request ref reads `!241` on GitLab and `#1241` on GitHub. */
export function requestLabel(mrNumber: string, provider: PipelinesProvider): string {
  return provider === 'github' ? `#${mrNumber}` : `!${mrNumber}`;
}

/** The label the row's ref pill shows: the request number or the branch. */
export function refLabel(p: PipelineSummary, provider: PipelinesProvider): string {
  return p.sourceKind === 'merge_request' && p.mrNumber
    ? requestLabel(p.mrNumber, provider)
    : p.ref;
}

/** Nouns and column heads that differ per provider. */
export function pipelinesVocabulary(provider: PipelinesProvider): {
  provider: string;
  /** `pipeline` / `run` - for counts, empty states and action labels. */
  noun: string;
  columnRun: string;
  columnStages: string;
  requestsSection: string;
  filterPlaceholder: string;
  allLabel: string;
  emptyHint: string;
} {
  if (provider === 'github') {
    return {
      provider: 'GitHub',
      noun: 'run',
      columnRun: 'WORKFLOW RUN',
      columnStages: 'JOBS',
      requestsSection: 'PULL REQUESTS',
      filterPlaceholder: 'Filter by branch or workflow…',
      allLabel: 'All runs',
      emptyHint:
        'No workflow runs yet - add a workflow under .github/workflows and its runs show up here.',
    };
  }
  return {
    provider: 'GitLab',
    noun: 'pipeline',
    columnRun: 'PIPELINE',
    columnStages: 'STAGES',
    requestsSection: 'MERGE REQUESTS',
    filterPlaceholder: 'Filter by ref…',
    allLabel: 'All pipelines',
    emptyHint: 'No pipelines yet - push a commit with a .gitlab-ci.yml and they show up here.',
  };
}

/**
 * The rows the table shows under the dock's filters - a branch/request ref
 * and, on GitHub, a workflow; the two apply together.
 */
export function filterPipelines(
  pipelines: PipelineSummary[],
  refFilter: string | null,
  workflowFilter: string | null,
): PipelineSummary[] {
  return pipelines.filter(
    (p) =>
      (refFilter == null || p.ref === refFilter) &&
      (workflowFilter == null || p.workflow === workflowFilter),
  );
}

export type DockRefEntry = {
  ref: string;
  isRequest: boolean;
  label: string;
  status: PipelineStatus;
};

export type DockWorkflowEntry = { name: string; status: PipelineStatus };

/**
 * The dock's filter lists, in list order (newest first): distinct workflows
 * (GitHub only), branches and merge/pull requests - each carrying its newest
 * row's status for the dot. `query` narrows every list by name.
 */
export function dockEntries(
  pipelines: PipelineSummary[],
  provider: PipelinesProvider,
  query: string,
): { workflows: DockWorkflowEntry[]; branches: DockRefEntry[]; requests: DockRefEntry[] } {
  const refs = new Map<string, DockRefEntry>();
  const workflows = new Map<string, DockWorkflowEntry>();
  for (const p of pipelines) {
    const isRequest = p.sourceKind === 'merge_request';
    const label = isRequest && p.mrNumber ? requestLabel(p.mrNumber, provider) : p.ref;
    if (label && !refs.has(label)) {
      refs.set(label, { ref: p.ref, isRequest, label, status: p.status });
    }
    if (provider === 'github' && p.workflow && !workflows.has(p.workflow)) {
      workflows.set(p.workflow, { name: p.workflow, status: p.status });
    }
  }
  const q = query.trim().toLowerCase();
  const match = (s: string): boolean => !q || s.toLowerCase().includes(q);
  const refList = [...refs.values()].filter((r) => match(r.label));
  return {
    workflows: [...workflows.values()].filter((w) => match(w.name)),
    branches: refList.filter((r) => !r.isRequest),
    requests: refList.filter((r) => r.isRequest),
  };
}

/** Bubbles a row shows before the rest fold into a `+N` pill. */
export const MAX_JOB_BUBBLES = 5;

/**
 * Split a row's bubbles into the ones drawn and the overflow count. Only
 * GitHub folds (a matrix can fan out into dozens of jobs); GitLab stages are
 * few and every one opens its own job list.
 */
export function splitBubbles<T>(
  stages: T[],
  provider: PipelinesProvider,
): { shown: T[]; hidden: number } {
  if (provider !== 'github' || stages.length <= MAX_JOB_BUBBLES) {
    return { shown: stages, hidden: 0 };
  }
  return { shown: stages.slice(0, MAX_JOB_BUBBLES), hidden: stages.length - MAX_JOB_BUBBLES };
}

/** `54s`, `1m 02s`, `1h 04m` - a step's or job's run time; `-` when unknown. */
export function shortDuration(sec: number | null | undefined): string {
  if (sec == null) return '-';
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ${String(sec % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
