import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import { registerD0Session, resetD0BridgeForTest } from './d0-bridge';
import {
  activityLine,
  currentToasts,
  resetD0ActivityForTest,
  takeActivity,
  TOAST_MS,
  type D0ActivityEntry,
} from './d0-activity';
import { D0ActivityToasts } from './activity-toast';

// What agents did through `d0`, said in the window that shows the session:
// the toast names the agent by its tab, offers Undo for
// a data write, and goes when the entry is undone elsewhere.

const S = '11111111-1111-4111-8111-111111111111';
const entry = (over: Partial<D0ActivityEntry> = {}): D0ActivityEntry => ({
  id: 'e1',
  at: '2026-11-25T10:00:00.000Z',
  sessionId: S,
  projectId: 'p1',
  ptyId: `conversation:${S}`,
  ns: 'commands',
  verb: 'add',
  text: 'added the command "Dev server"',
  undo: { kind: 'command-add', id: 'c1' },
  ...over,
});

let undo: ReturnType<typeof vi.fn<(id: string) => Promise<{ ok: true } | { error: string }>>>;

beforeEach(() => {
  resetD0ActivityForTest();
  resetD0BridgeForTest();
  undo = vi.fn(async () => ({ ok: true as const }));
  stubApi({ d0: { undo, onActivity: () => () => {}, onAgentRequest: () => () => {} } });
});

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

const showSession = () =>
  registerD0Session({
    sessionId: S,
    projectId: 'p1',
    tabs: () => ({ conversation: { title: 'Claude Code', ptyId: `conversation:${S}` } }),
    runCommand: async () => ({ error: 'x' }),
  });

describe('the d0 activity toasts', () => {
  it('raises a toast only in a window that shows the session, naming its agent', () => {
    takeActivity({ kind: 'added', entry: entry() });
    expect(currentToasts()).toEqual([]);
    showSession();
    takeActivity({ kind: 'added', entry: entry() });
    expect(currentToasts()).toEqual([{ entry: entry(), agent: 'Claude Code' }]);
  });

  it('says which host relayed it', () => {
    expect(activityLine(entry({ hostLabel: 'build-box' }), 'Codex')).toBe(
      'Codex added the command "Dev server" on build-box',
    );
  });

  // A rule's run must never read as an agent's doing: no
  // terminal asked, and the line names the automation, whatever the tab.
  it("names one of the user's rules as Automation, never an agent", () => {
    showSession();
    const ran = entry({
      ptyId: '',
      ruleId: 'r1',
      ns: 'automations',
      verb: 'run-command',
      text: 'ran "Test" after the session finished a turn',
      undo: undefined,
    });
    takeActivity({ kind: 'added', entry: ran });
    const [toast] = currentToasts();
    expect(activityLine(toast.entry, toast.agent)).toBe(
      'Automation ran "Test" after the session finished a turn',
    );
    expect(activityLine(ran, 'Claude Code')).toMatch(/^Automation /);
  });

  it('goes after a while, and at once when the entry is undone elsewhere', () => {
    vi.useFakeTimers();
    showSession();
    takeActivity({ kind: 'added', entry: entry() });
    takeActivity({ kind: 'added', entry: entry({ id: 'e2' }) });
    takeActivity({ kind: 'changed', entry: entry({ undoneAt: '2026-11-25T10:00:05.000Z' }) });
    expect(currentToasts().map((t) => t.entry.id)).toEqual(['e2']);
    vi.advanceTimersByTime(TOAST_MS);
    expect(currentToasts()).toEqual([]);
  });

  it('draws the toasts once per window and undoes from one', async () => {
    showSession();
    const user = userEvent.setup();
    // Two session views mount the item: one draws.
    render(
      <>
        <D0ActivityToasts />
        <D0ActivityToasts />
      </>,
    );
    act(() => takeActivity({ kind: 'added', entry: entry() }));
    expect(screen.getAllByText('Claude Code added the command "Dev server"')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(undo).toHaveBeenCalledWith('e1');
    await waitFor(() => expect(screen.queryByText(/added the command/)).toBeNull());
  });

  it('shows why an Undo did not apply, and offers none for an entry without one', async () => {
    undo.mockResolvedValue({ error: 'The command is gone already.' });
    showSession();
    const user = userEvent.setup();
    render(<D0ActivityToasts />);
    act(() => {
      takeActivity({ kind: 'added', entry: entry() });
      takeActivity({
        kind: 'added',
        entry: entry({ id: 'e2', verb: 'run', text: 'ran the command "Tests"', undo: undefined }),
      });
    });
    expect(screen.getAllByRole('button', { name: 'Undo' })).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('The command is gone already.')).toBeInTheDocument();
  });
});
