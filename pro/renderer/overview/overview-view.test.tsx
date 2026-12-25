import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentSession, Project } from '@renderer/lib/collections';
import { EMPTY_OVERVIEW_FILTER, buildOverview } from './overview';
import { getOverviewFilter, resetOverviewFilter } from './overview-filter';
import { OverviewDockPanel } from './overview-dock-panel';
import { getInsightsMode, setInsightsMode } from '../usage-insights/insights-store';
import { OverviewView, type OverviewRowInfo } from './overview-view';

const OWNER = '00000000-0000-4000-8000-000000000000';

const project = (id: string, name: string, sortOrder: number): Project =>
  ({
    id,
    name,
    path: `/work/${name}`,
    color: null,
    hostId: null,
    linkedProjectId: null,
    sortOrder,
    createdAt: new Date('2026-10-01'),
  }) as unknown as Project;

let seq = 0;
const session = (projectId: string, status: AgentSession['status'], label?: string) => {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    label: label ?? `session ${seq}`,
    detail: '',
    agent: 'claude',
    status,
    projectId,
    ownerId: OWNER,
    sortOrder: seq,
    createdAt: new Date('2026-10-01'),
    updatedAt: new Date(Date.now() - seq * 60_000),
  } as AgentSession;
};

const NO_INFO: OverviewRowInfo = { place: null, hostId: null, stats: null, released: false };

const ACME = project('p-acme', 'acme', 1);
const PIPE = project('p-pipe', 'production-pipeline', 0);

afterEach(() => resetOverviewFilter());

describe('OverviewView', () => {
  it('shows every project as its own card, waiting sessions first', () => {
    const sessions = [
      session('p-acme', 'idle', 'Draft release notes'),
      session('p-acme', 'needs-input', 'Fix auth token refresh'),
      session('p-pipe', 'active', 'Retry failed webhooks'),
    ];
    render(
      <OverviewView
        model={buildOverview(sessions, [ACME, PIPE], EMPTY_OVERVIEW_FILTER)}
        rowInfo={() => NO_INFO}
        currentSessionId={null}
        onOpen={() => {}}
      />,
    );
    const groups = screen.getAllByTestId('overview-group');
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual([
      'production-pipeline',
      'acme',
    ]);
    const acmeRows = within(groups[1]).getAllByRole('button');
    expect(acmeRows[0]).toHaveTextContent('Fix auth token refresh');
    expect(acmeRows[1]).toHaveTextContent('Draft release notes');
    expect(screen.getByText('1 working')).toBeInTheDocument();
    expect(screen.getByText('1 needs you')).toBeInTheDocument();
  });

  it('caps a project card at five rows and scrolls the rest (decided 2026-11-01)', () => {
    // A project with many sessions must not push every other project off screen.
    const sessions = Array.from({ length: 8 }, () => session('p-acme', 'active'));
    render(
      <OverviewView
        model={buildOverview(sessions, [ACME], EMPTY_OVERVIEW_FILTER)}
        rowInfo={() => NO_INFO}
        currentSessionId={null}
        onOpen={() => {}}
      />,
    );
    const rows = screen.getByTestId('overview-group-rows');
    // Every session is still there - one scroll away, not dropped.
    expect(within(rows).getAllByRole('button')).toHaveLength(8);
    expect(rows).toHaveClass('overflow-y-auto');
    expect(rows.className).toContain('max-h-[calc(5*32px*var(--ui-font-scale,1)+4*2px)]');
  });

  it('lifts the cap while one project is picked - its card is the whole view', () => {
    const sessions = Array.from({ length: 8 }, () => session('p-acme', 'active'));
    render(
      <OverviewView
        model={buildOverview(sessions, [ACME], { ...EMPTY_OVERVIEW_FILTER, projectId: 'p-acme' })}
        rowInfo={() => NO_INFO}
        currentSessionId={null}
        onOpen={() => {}}
      />,
    );
    const rows = screen.getByTestId('overview-group-rows');
    expect(within(rows).getAllByRole('button')).toHaveLength(8);
    expect(rows.className).not.toContain('max-h-');
    expect(rows).not.toHaveClass('overflow-y-auto');
  });

  it('shows a long agent name in full, never cut short', () => {
    // "Claude Code" read "Claude …" in a fixed-width column.
    const s = { ...session('p-acme', 'active'), agent: 'Claude Code' };
    render(
      <OverviewView
        model={buildOverview([s], [ACME], EMPTY_OVERVIEW_FILTER)}
        rowInfo={() => NO_INFO}
        currentSessionId={null}
        onOpen={() => {}}
      />,
    );
    const agent = screen.getByText('Claude Code');
    expect(agent).not.toHaveClass('truncate');
    expect(agent).toHaveClass('whitespace-nowrap', 'shrink-0');
  });

  it('opens the clicked session', async () => {
    const target = session('p-acme', 'finished', 'Sync icon set');
    const onOpen = vi.fn<(s: AgentSession) => void>();
    render(
      <OverviewView
        model={buildOverview([target], [ACME], EMPTY_OVERVIEW_FILTER)}
        rowInfo={() => NO_INFO}
        currentSessionId={null}
        onOpen={onOpen}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Sync icon set/ }));
    expect(onOpen).toHaveBeenCalledWith(target);
  });

  it('offers a way back when the filter hides everything', async () => {
    const sessions = [session('p-acme', 'idle')];
    render(
      <OverviewView
        model={buildOverview(sessions, [ACME], { ...EMPTY_OVERVIEW_FILTER, status: 'active' })}
        rowInfo={() => NO_INFO}
        currentSessionId={null}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByText('No sessions match')).toBeInTheDocument();
  });
});

describe('OverviewDockPanel', () => {
  const sessions = [
    session('p-acme', 'needs-input'),
    session('p-acme', 'active'),
    session('p-pipe', 'idle'),
  ];
  const model = buildOverview(sessions, [ACME, PIPE], EMPTY_OVERVIEW_FILTER);

  it('narrows the view to a status, and a second click lifts it', async () => {
    render(<OverviewDockPanel model={model} />);
    const needs = screen.getByRole('button', { name: /Needs you/ });
    expect(needs).toHaveTextContent('1');
    await userEvent.click(needs);
    expect(getOverviewFilter().status).toBe('needs-input');
    expect(needs).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(needs);
    expect(getOverviewFilter().status).toBe('all');
  });

  it('filters to one project', async () => {
    render(<OverviewDockPanel model={model} />);
    await userEvent.click(screen.getByRole('button', { name: /acme/ }));
    expect(getOverviewFilter().projectId).toBe('p-acme');
  });

  // Insights count usage that outlived its sessions (decided 2026-12-02).
  it('lists every project in Insights, sessions or not, with PERIOD instead of STATUS', async () => {
    const quiet = project('p-quiet', 'quiet-tools', 2);
    setInsightsMode({ mode: 'insights' });
    try {
      render(<OverviewDockPanel model={model} projects={[ACME, PIPE, quiet]} />);
      expect(screen.getByRole('button', { name: /quiet-tools/ })).toBeInTheDocument();
      expect(screen.getByText('PERIOD')).toBeInTheDocument();
      expect(screen.queryByText('STATUS')).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: /Last 30 days/ }));
      expect(getInsightsMode().period).toBe('30d');
    } finally {
      setInsightsMode({ mode: 'sessions', period: '7d' });
    }
  });

  it('hides HOSTS while every session runs on this computer', () => {
    render(<OverviewDockPanel model={model} />);
    expect(screen.queryByText('HOSTS')).toBeNull();
  });
});
