import { listedProjectId, type LinkableProject } from '@renderer/lib/projects/linked';
import { sortProjects } from '@renderer/lib/project-order';

/**
 * The Overview tool window's model:
 * every session of every project, grouped by the project the
 * sidebar lists it under, with the status / project / host filters of its
 * dock panel. Pure - the view and the panel only render what this returns.
 *
 * Archived sessions are not listed: the Overview is "what is going on", and
 * the archive has its own group in the Sessions panel.
 */

/** The four states a listed session reads as. Legacy `done` is idle. */
export type OverviewStatus = 'needs-input' | 'active' | 'finished' | 'idle';

/** Display order of the statuses: the one waiting on you first. */
export const OVERVIEW_STATUSES: readonly OverviewStatus[] = [
  'needs-input',
  'active',
  'finished',
  'idle',
];

/** What a session's stored status reads as here; null = not listed (archived). */
export function overviewStatus(status: string): OverviewStatus | null {
  if (status === 'needs-input' || status === 'active' || status === 'finished') return status;
  if (status === 'idle' || status === 'done') return 'idle';
  return null;
}

/** The host filter's value for a project on this machine. */
export const LOCAL_HOST = 'local';

export type OverviewFilter = {
  status: OverviewStatus | 'all';
  /** A listed project's id, or null for every project. */
  projectId: string | null;
  /** A host id, `LOCAL_HOST`, or null for every machine. */
  hostId: string | null;
  /** Free text matched against the session label and its project's name. */
  query: string;
};

export const EMPTY_OVERVIEW_FILTER: OverviewFilter = {
  status: 'all',
  projectId: null,
  hostId: null,
  query: '',
};

export type OverviewSession = {
  id: string;
  label: string;
  status: string;
  projectId: string | null;
  updatedAt: Date;
  sortOrder: number;
};

export type OverviewProject = LinkableProject & {
  name: string;
  sortOrder: number;
  createdAt: Date;
};

export type StatusCounts = Record<OverviewStatus, number>;

export type OverviewGroup<S, P> = {
  /** The listed project - its linked host projects' sessions are in here too. */
  project: P;
  sessions: S[];
  counts: StatusCounts;
};

export type OverviewModel<S, P> = {
  /** Every listed session per status, before any filter - the panel's STATUS list. */
  statusCounts: StatusCounts;
  total: number;
  /** Listed sessions per listed project (before the project filter), in project order. */
  projects: { project: P; count: number }[];
  /** Listed sessions per machine (before the host filter); LOCAL_HOST first. */
  hosts: { hostId: string; count: number }[];
  /** The filtered sessions, grouped. Groups with nothing left are dropped. */
  groups: OverviewGroup<S, P>[];
  /**
   * Whether a card stops at OVERVIEW_GROUP_VISIBLE_ROWS and scrolls the rest.
   * Not while one project is picked: its card is all there is to see, so it
   * takes the whole view (decided 2026-11-01).
   */
  capGroups: boolean;
};

const emptyCounts = (): StatusCounts => ({ 'needs-input': 0, active: 0, finished: 0, idle: 0 });

/**
 * Within a group: waiting on you first, then working, finished, idle; inside
 * one status the most recently updated first, then the sidebar's own order.
 */
function compareSessions(a: OverviewSession, b: OverviewSession): number {
  const rank = (s: OverviewSession): number =>
    OVERVIEW_STATUSES.indexOf(overviewStatus(s.status) ?? 'idle');
  return (
    rank(a) - rank(b) || b.updatedAt.getTime() - a.updatedAt.getTime() || a.sortOrder - b.sortOrder
  );
}

export function buildOverview<S extends OverviewSession, P extends OverviewProject>(
  sessions: readonly S[],
  projects: readonly P[],
  filter: OverviewFilter,
): OverviewModel<S, P> {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const query = filter.query.trim().toLowerCase();

  type Entry = { session: S; listed: P; hostId: string };
  const entries: Entry[] = [];
  for (const session of sessions) {
    if (overviewStatus(session.status) == null) continue;
    const own = session.projectId ? byId.get(session.projectId) : undefined;
    if (!own) continue;
    const listed = byId.get(listedProjectId(own, projects) ?? own.id) ?? own;
    entries.push({ session, listed, hostId: own.hostId ?? LOCAL_HOST });
  }

  const statusCounts = emptyCounts();
  const perProject = new Map<string, number>();
  const perHost = new Map<string, number>();
  for (const e of entries) {
    statusCounts[overviewStatus(e.session.status)!] += 1;
    perProject.set(e.listed.id, (perProject.get(e.listed.id) ?? 0) + 1);
    perHost.set(e.hostId, (perHost.get(e.hostId) ?? 0) + 1);
  }

  const ordered = sortProjects([...new Map(entries.map((e) => [e.listed.id, e.listed])).values()]);

  const kept = entries.filter(
    (e) =>
      (filter.status === 'all' || overviewStatus(e.session.status) === filter.status) &&
      (filter.projectId == null || e.listed.id === filter.projectId) &&
      (filter.hostId == null || e.hostId === filter.hostId) &&
      (!query ||
        e.session.label.toLowerCase().includes(query) ||
        e.listed.name.toLowerCase().includes(query)),
  );

  const groups: OverviewGroup<S, P>[] = [];
  for (const project of ordered) {
    const mine = kept.filter((e) => e.listed.id === project.id).map((e) => e.session);
    if (mine.length === 0) continue;
    const counts = emptyCounts();
    for (const s of mine) counts[overviewStatus(s.status)!] += 1;
    groups.push({ project, sessions: mine.sort(compareSessions), counts });
  }

  return {
    statusCounts,
    total: entries.length,
    projects: ordered.map((project) => ({ project, count: perProject.get(project.id) ?? 0 })),
    hosts: [...perHost.entries()]
      .map(([hostId, count]) => ({ hostId, count }))
      .sort((a, b) => (a.hostId === LOCAL_HOST ? -1 : b.hostId === LOCAL_HOST ? 1 : 0)),
    groups,
    capGroups: filter.projectId == null,
  };
}

/** How many rows a project group shows before it scrolls (decided 2026-11-01). */
export const OVERVIEW_GROUP_VISIBLE_ROWS = 5;
