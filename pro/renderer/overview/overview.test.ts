import { describe, expect, it } from 'vitest';
import {
  EMPTY_OVERVIEW_FILTER,
  LOCAL_HOST,
  buildOverview,
  overviewStatus,
  type OverviewFilter,
} from './overview';

const day = (d: number): Date => new Date(Date.UTC(2026, 9, d));

const project = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  sortOrder: 0,
  createdAt: day(1),
  hostId: null as string | null,
  linkedProjectId: null as string | null,
  ...extra,
});

let seq = 0;
const session = (
  projectId: string | null,
  status: string,
  extra: Record<string, unknown> = {},
) => ({
  id: `s${++seq}`,
  label: `session ${seq}`,
  status,
  projectId,
  updatedAt: day(10),
  sortOrder: 0,
  ...extra,
});

const filter = (patch: Partial<OverviewFilter> = {}): OverviewFilter => ({
  ...EMPTY_OVERVIEW_FILTER,
  ...patch,
});

describe('overviewStatus', () => {
  it('reads a legacy done session as idle and leaves archived ones out', () => {
    expect(overviewStatus('done')).toBe('idle');
    expect(overviewStatus('idle')).toBe('idle');
    expect(overviewStatus('needs-input')).toBe('needs-input');
    expect(overviewStatus('archived')).toBeNull();
  });
});

describe('buildOverview', () => {
  const acme = project('p-acme', 'acme', { sortOrder: 1 });
  const pipeline = project('p-pipe', 'production-pipeline', { sortOrder: 0 });

  it('groups sessions by project in the sidebar order and drops archived ones', () => {
    const sessions = [
      session('p-acme', 'active'),
      session('p-pipe', 'idle'),
      session('p-pipe', 'archived'),
    ];
    const model = buildOverview(sessions, [acme, pipeline], filter());
    expect(model.groups.map((g) => g.project.id)).toEqual(['p-pipe', 'p-acme']);
    expect(model.total).toBe(2);
    expect(model.groups[0].sessions).toHaveLength(1);
  });

  it('puts the sessions waiting on the user first, then working, finished, idle', () => {
    const idle = session('p-acme', 'idle', { updatedAt: day(20) });
    const finished = session('p-acme', 'finished');
    const waiting = session('p-acme', 'needs-input', { updatedAt: day(2) });
    const working = session('p-acme', 'active');
    const model = buildOverview([idle, finished, waiting, working], [acme], filter());
    expect(model.groups[0].sessions.map((s) => s.id)).toEqual([
      waiting.id,
      working.id,
      finished.id,
      idle.id,
    ]);
  });

  it('orders one status newest first', () => {
    const older = session('p-acme', 'active', { updatedAt: day(3) });
    const newer = session('p-acme', 'active', { updatedAt: day(9) });
    const model = buildOverview([older, newer], [acme], filter());
    expect(model.groups[0].sessions.map((s) => s.id)).toEqual([newer.id, older.id]);
  });

  it('lists a linked host project’s sessions under the local project', () => {
    // Run on a host makes a project of its own; the user sees its sessions
    // under the project they came from (lib/projects/linked.ts).
    const hostCopy = project('p-host', 'acme@build-box', {
      hostId: 'h-build',
      linkedProjectId: 'p-acme',
    });
    const local = session('p-acme', 'idle');
    const remote = session('p-host', 'active');
    const model = buildOverview([local, remote], [acme, hostCopy], filter());
    expect(model.groups).toHaveLength(1);
    expect(model.groups[0].project.id).toBe('p-acme');
    expect(model.groups[0].sessions.map((s) => s.id)).toEqual([remote.id, local.id]);
    // Hosts are counted by where each session runs, this computer first.
    expect(model.hosts).toEqual([
      { hostId: LOCAL_HOST, count: 1 },
      { hostId: 'h-build', count: 1 },
    ]);
  });

  it('keeps the panel counts whole while the view is filtered', () => {
    const sessions = [
      session('p-acme', 'needs-input'),
      session('p-acme', 'active'),
      session('p-pipe', 'active'),
    ];
    const model = buildOverview(sessions, [acme, pipeline], filter({ status: 'needs-input' }));
    // The STATUS list still says what there is to pick.
    expect(model.statusCounts).toEqual({ 'needs-input': 1, active: 2, finished: 0, idle: 0 });
    expect(model.projects.map((p) => [p.project.id, p.count])).toEqual([
      ['p-pipe', 1],
      ['p-acme', 2],
    ]);
    // …while the view keeps only what matches, and drops the emptied group.
    expect(model.groups.map((g) => g.project.id)).toEqual(['p-acme']);
    expect(model.groups[0].counts['needs-input']).toBe(1);
  });

  it('filters by project, host and text', () => {
    const a = session('p-acme', 'active', { label: 'Fix auth token refresh' });
    const b = session('p-pipe', 'active', { label: 'Retry failed webhooks' });
    const both = [a, b];
    const ids = (f: Partial<OverviewFilter>) =>
      buildOverview(both, [acme, pipeline], filter(f))
        .groups.flatMap((g) => g.sessions)
        .map((s) => s.id);
    expect(ids({ projectId: 'p-acme' })).toEqual([a.id]);
    expect(ids({ query: '  WEBHOOK ' })).toEqual([b.id]);
    // A project's name matches too: typing it finds all its sessions.
    expect(ids({ query: 'production' })).toEqual([b.id]);
    expect(ids({ hostId: 'h-other' })).toEqual([]);
    // production-pipeline sits above acme in the sidebar.
    expect(ids({ hostId: LOCAL_HOST })).toEqual([b.id, a.id]);
  });

  it('caps the cards only while no single project is picked', () => {
    const sessions = [session('p-acme', 'active')];
    expect(buildOverview(sessions, [acme], filter()).capGroups).toBe(true);
    // Other filters keep several projects on screen, so the cap stays.
    expect(buildOverview(sessions, [acme], filter({ status: 'active' })).capGroups).toBe(true);
    expect(buildOverview(sessions, [acme], filter({ projectId: 'p-acme' })).capGroups).toBe(false);
  });

  it('skips sessions whose project is gone', () => {
    const model = buildOverview(
      [session('p-gone', 'active'), session(null, 'active')],
      [acme],
      filter(),
    );
    expect(model.total).toBe(0);
    expect(model.groups).toEqual([]);
  });
});
