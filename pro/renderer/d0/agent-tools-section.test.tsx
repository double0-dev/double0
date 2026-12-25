import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';

// Settings › Agent tools: the per-project `d0` switch, written to
// `project_agent_tools` (main reads it per request), and the activity list
// with Undo where it still applies.

const PROJECTS = [
  { id: 'p1', name: 'production-pipeline', sortOrder: 0 },
  { id: 'p2', name: 'acme', sortOrder: 1 },
];
let SETTINGS: Array<Record<string, unknown>> = [];
const has = vi.fn((id: string) => SETTINGS.some((r) => r.id === id));
const insert = vi.fn();
const update = vi.fn();

vi.mock('../db/collections', () => ({
  projectAgentToolsCollection: { has: (id: string) => has(id), insert, update },
}));
vi.mock('@renderer/lib/collections', () => ({ projectsCollection: { id: 'projects' } }));
vi.mock('@tanstack/react-db', () => ({
  useLiveQuery: (fn: (q: { from: (s: Record<string, { id?: string }>) => unknown }) => unknown) =>
    fn({
      from: (src) =>
        Object.values(src)[0]?.id === 'projects'
          ? { data: PROJECTS, isReady: true }
          : { data: SETTINGS, isReady: true },
    }),
}));

const { AgentToolsSection } = await import('./agent-tools-section');

const ITEMS = [
  {
    id: 'e1',
    at: '2026-11-25T10:00:00.000Z',
    sessionId: 's1',
    projectId: 'p1',
    ptyId: 'conversation:s1',
    ns: 'commands',
    verb: 'add',
    text: 'added the command "Dev server"',
    undo: { kind: 'command-add', id: 'c1' },
    canUndo: true,
  },
  {
    id: 'e2',
    at: '2026-11-25T09:00:00.000Z',
    sessionId: 's1',
    projectId: 'p1',
    ptyId: 'conversation:s1',
    ns: 'commands',
    verb: 'run',
    text: 'ran the command "Tests"',
    canUndo: false,
  },
];

let undo: ReturnType<typeof vi.fn<(id: string) => Promise<{ ok: true }>>>;
let activityList: ReturnType<typeof vi.fn<() => Promise<typeof ITEMS>>>;

beforeEach(() => {
  SETTINGS = [];
  insert.mockClear();
  update.mockClear();
  undo = vi.fn(async () => ({ ok: true as const }));
  activityList = vi.fn(async () => ITEMS);
  stubApi({ d0: { activityList, undo, onActivity: () => () => {} } });
});

// The list answers through a promise: let its update land before teardown
// (CLAUDE.md › a promise-driven update still queued fails another file).
afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe('Settings › Agent tools', () => {
  it('shows each project with the commands switch on by default and writes a row on change', async () => {
    const user = userEvent.setup();
    render(<AgentToolsSection />);
    const section = screen.getByRole('region', { name: 'production-pipeline' });
    const toggle = within(section).getByRole('switch', { name: 'Run commands' });
    expect(toggle).toBeChecked();
    await user.click(toggle);
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'p1',
        commands: false,
        workspace: true,
        tasks: true,
        sessions: false,
      }),
    );
  });

  it("reads a project's stored switch and updates its row", async () => {
    SETTINGS = [{ id: 'p2', commands: false, workspace: true, tasks: true, sessions: false }];
    const user = userEvent.setup();
    render(<AgentToolsSection />);
    const toggle = within(screen.getByRole('region', { name: 'acme' })).getByRole('switch', {
      name: 'Run commands',
    });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    expect(update).toHaveBeenCalledWith('p2', expect.any(Function));
    expect(insert).not.toHaveBeenCalled();
  });

  it('shows the Workspace switch on by default and writes only it', async () => {
    const user = userEvent.setup();
    render(<AgentToolsSection />);
    const section = screen.getByRole('region', { name: 'production-pipeline' });
    const toggle = within(section).getByRole('switch', { name: 'Workspace' });
    expect(toggle).toBeChecked();
    await user.click(toggle);
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p1', commands: true, workspace: false }),
    );
  });

  it('shows the Tasks switch on by default and writes only it', async () => {
    const user = userEvent.setup();
    render(<AgentToolsSection />);
    const section = screen.getByRole('region', { name: 'production-pipeline' });
    const toggle = within(section).getByRole('switch', { name: 'Tasks' });
    expect(toggle).toBeChecked();
    await user.click(toggle);
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p1', commands: true, workspace: true, tasks: false }),
    );
  });

  it('shows the Start sessions switch OFF by default and turns only it on', async () => {
    // Tier 4: agents starting or prompting other sessions is
    // the user's opt-in, per project.
    const user = userEvent.setup();
    render(<AgentToolsSection />);
    const section = screen.getByRole('region', { name: 'production-pipeline' });
    const toggle = within(section).getByRole('switch', { name: 'Start sessions' });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'p1',
        commands: true,
        workspace: true,
        tasks: true,
        sessions: true,
      }),
    );
  });

  it('lists what agents did, with Undo only where it still applies', async () => {
    const user = userEvent.setup();
    render(<AgentToolsSection />);
    const list = await screen.findByRole('region', { name: 'Recent activity' });
    await waitFor(() =>
      expect(within(list).getByText('An agent added the command "Dev server"')).toBeInTheDocument(),
    );
    expect(within(list).getByText('An agent ran the command "Tests"')).toBeInTheDocument();
    expect(within(list).getAllByRole('button', { name: 'Undo' })).toHaveLength(1);
    await user.click(within(list).getByRole('button', { name: 'Undo' }));
    expect(undo).toHaveBeenCalledWith('e1');
    await waitFor(() => expect(activityList).toHaveBeenCalledTimes(2));
  });

  it("puts an older remove's Undo first, behind a filter per project and Show more", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      ...ITEMS[1],
      id: `n${i}`,
      text: `ran the command "Run ${i}"`,
    }));
    const old = {
      ...ITEMS[0],
      id: 'old',
      projectId: 'p2',
      verb: 'remove',
      text: 'removed the command "Deploy"',
      canUndo: true,
    };
    activityList.mockResolvedValue([...many, old] as never);
    const user = userEvent.setup();
    render(<AgentToolsSection />);
    const list = await screen.findByRole('region', { name: 'Recent activity' });
    const rows = await within(list).findAllByRole('listitem');
    expect(rows).toHaveLength(30);
    expect(rows[0].textContent).toContain('removed the command "Deploy"');
    await user.click(within(list).getByRole('button', { name: 'Show more (11)' }));
    expect(within(list).getAllByRole('listitem')).toHaveLength(41);
    await user.selectOptions(within(list).getByRole('combobox', { name: 'Project' }), 'p2');
    await waitFor(() => expect(activityList).toHaveBeenLastCalledWith('p2'));
  });
});
