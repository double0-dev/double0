import { listedProjectId, type LinkableProject } from '@renderer/lib/projects/linked';
import { sortProjects } from '@renderer/lib/project-order';
import type {
  InsightsPeriod,
  InsightsQuery,
  InsightsResult,
  Totals,
} from '../../main/usage-insights/schema';
import { TURN_SLOTS_MS } from '../../main/usage-insights/schema';

/**
 * Usage insights' renderer model: which
 * folders count for which project and session (the worker attributes by them), what the
 * Overview filter includes, and the words and numbers
 * the view shows. Pure.
 */

export {
  buildAttribution,
  projectKey,
  sessionKey,
  type Attribution,
  type InsightsProject,
  type InsightsSession,
} from '../../main/usage-insights/attribution';
import type { Attribution } from '../../main/usage-insights/attribution';

/**
 * Every project Insights lists - in the dock and in Spend per project - in
 * the sidebar's order, whether or not it has a session now: usage outlives
 * its sessions (archived, deleted). A linked host project is listed under its
 * own project, as everywhere else.
 */
export function insightsProjects<
  P extends LinkableProject & { sortOrder: number; createdAt: Date },
>(projects: readonly P[]): P[] {
  return sortProjects(projects.filter((p) => (listedProjectId(p, projects) ?? p.id) === p.id));
}

export type InsightsFilter = { projectId: string | null; hostId: string | null };

/** The keys a filter includes; null = everything, Other folders too. */
export function includedKeys(a: Attribution, filter: InsightsFilter): string[] | null {
  if (!filter.projectId && !filter.hostId) return null;
  // A remote host's usage is phase 2: nothing on this computer is its.
  if (filter.hostId && filter.hostId !== 'local') return [];
  return [...a.projectOf]
    .filter(([, project]) => !filter.projectId || project === filter.projectId)
    .map(([key]) => key);
}

export function buildQuery(
  a: Attribution,
  filter: InsightsFilter,
  period: InsightsPeriod,
): InsightsQuery {
  return {
    roots: a.roots,
    include: includedKeys(a, filter),
    period,
    sessionKeys: a.sessionKeys,
  };
}

/** Spend per listed project: the worker's per-key rows folded by project. */
export function projectRows(
  result: InsightsResult,
  a: Attribution,
): (Totals & { projectId: string; sessions: number; prompts: number; spark: number[] })[] {
  const rows = new Map<
    string,
    Totals & { projectId: string; sessions: number; prompts: number; spark: number[] }
  >();
  for (const row of result.byKey) {
    const projectId = a.projectOf.get(row.key);
    if (!projectId) continue;
    const r =
      rows.get(projectId) ??
      ({
        ...zero(),
        projectId,
        sessions: 0,
        prompts: 0,
        spark: row.spark.map(() => 0),
      } as Totals & { projectId: string; sessions: number; prompts: number; spark: number[] });
    for (const k of TOTAL_KEYS) r[k] += row[k];
    r.sessions += row.sessions;
    r.prompts += row.prompts;
    row.spark.forEach((v, i) => (r.spark[i] += v));
    rows.set(projectId, r);
  }
  return [...rows.values()].sort((x, y) => y.cost - x.cost || y.tokens - x.tokens);
}

const zero = (): Totals => ({
  tokens: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
  cost: 0,
  reportedCost: 0,
  unpricedTokens: 0,
  cacheSavings: 0,
  responses: 0,
});
const TOTAL_KEYS = Object.keys(zero()) as (keyof Totals)[];

// --- words and numbers -------------------------------------------------------

/** `950`, `12.4K`, `3.1M`, `9.4B`. */
export function formatTokens(n: number): string {
  const abs = Math.abs(n);
  const fmt = (v: number, unit: string): string =>
    `${v >= 100 ? Math.round(v) : v >= 10 ? v.toFixed(1).replace(/\.0$/, '') : v.toFixed(2).replace(/\.?0+$/, '')}${unit}`;
  if (abs >= 1e9) return fmt(n / 1e9, 'B');
  if (abs >= 1e6) return fmt(n / 1e6, 'M');
  if (abs >= 1e3) return fmt(n / 1e3, 'K');
  return String(Math.round(n));
}

/** `$0`, `$0.42`, `$12.30`, `$1,204`. */
export function formatUsd(n: number): string {
  if (n === 0) return '$0';
  if (Math.abs(n) < 0.01) return '<$0.01';
  if (Math.abs(n) >= 1000) return `$${Math.round(n).toLocaleString('en-US')}`;
  return `$${n.toFixed(2)}`;
}

/** `+12%` / `-4%` against the previous period; null when there is nothing to compare. */
export function formatDelta(now: number, before: number): string | null {
  if (before <= 0 || !Number.isFinite(before)) return null;
  const pct = Math.round(((now - before) / before) * 100);
  return `${pct >= 0 ? '+' : ''}${pct}%`;
}

/** `45s`, `12m`, `3h 20m`, `2d 4h`. */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}

export const PERIOD_LABELS: Record<InsightsPeriod, string> = {
  today: 'Today',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  all: 'All time',
};

export const AGENT_LABELS: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  chat: 'Chat',
};

export type ToolCategory = 'edit' | 'command' | 'read' | 'search' | 'agent' | 'mcp' | 'other';

const TOOL_CATEGORY: Record<string, ToolCategory> = {
  Edit: 'edit',
  Write: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  apply_patch: 'edit',
  edit: 'edit',
  write: 'edit',
  patch: 'edit',
  multiedit: 'edit',
  Bash: 'command',
  bash: 'command',
  shell: 'command',
  local_shell: 'command',
  exec_command: 'command',
  shell_command: 'command',
  Read: 'read',
  Grep: 'read',
  Glob: 'read',
  LS: 'read',
  read: 'read',
  grep: 'read',
  glob: 'read',
  list: 'read',
  view_image: 'read',
  WebSearch: 'search',
  WebFetch: 'search',
  web_search: 'search',
  websearch: 'search',
  webfetch: 'search',
  Agent: 'agent',
  Task: 'agent',
  task: 'agent',
  spawn_agent: 'agent',
};

export function toolCategory(name: string): ToolCategory {
  if (name.startsWith('mcp__')) return 'mcp';
  return TOOL_CATEGORY[name] ?? 'other';
}

export const TOOL_CATEGORY_LABELS: Record<ToolCategory, string> = {
  edit: 'Edits',
  command: 'Commands',
  read: 'Reads',
  search: 'Web',
  agent: 'Subagents',
  mcp: 'MCP tools',
  other: 'Other',
};

/** Tool calls per category, largest first. */
export function toolMix(
  tools: Record<string, number>,
): { category: ToolCategory; count: number }[] {
  const out = new Map<ToolCategory, number>();
  for (const [name, n] of Object.entries(tools)) {
    const c = toolCategory(name);
    out.set(c, (out.get(c) ?? 0) + n);
  }
  return [...out]
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count);
}

/** The median turn length from the histogram: the slot it falls in, as a range label. */
export function medianTurn(hist: number[]): string | null {
  const total = hist.reduce((a, b) => a + b, 0);
  if (!total) return null;
  let seen = 0;
  for (let i = 0; i < hist.length; i++) {
    seen += hist[i];
    if (seen >= total / 2) {
      const lo = i === 0 ? 0 : TURN_SLOTS_MS[i - 1];
      const hi = TURN_SLOTS_MS[i];
      return hi === Infinity
        ? `over ${formatDuration(lo)}`
        : `${formatDuration(lo)}-${formatDuration(hi)}`;
    }
  }
  return null;
}

/** The share as a whole percentage, `0` with no total. */
export const percent = (part: number, total: number): number =>
  total > 0 ? Math.round((part / total) * 100) : 0;

/** A path shown relative to the project folder it sits in. */
export function shortPath(path: string, base: string | null): string {
  if (base && path.startsWith(base.replace(/[\\/]+$/, '') + '/'))
    // A session's worktree is in the project: the file reads from its own root.
    return path.slice(base.replace(/[\\/]+$/, '').length + 1).replace(/^\.worktree\/[^/]+\//, '');
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : path;
}

/** The last folder name of a path (an Other folder's label). */
export const folderName = (path: string): string =>
  path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** `12 Nov` - a day no locale reads the other way round. */
export const shortDate = (t: number): string =>
  new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
