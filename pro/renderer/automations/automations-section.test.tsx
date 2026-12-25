import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Settings › Automations: the user writes the rules here and
// nowhere else - a trigger, an action that trigger allows, a saved command
// the user owns - and each rule says when it will do nothing.

const P = '11111111-1111-4111-8111-111111111111';
const CMD = '22222222-2222-4222-8222-222222222222';
const AGENT_CMD = '33333333-3333-4333-8333-333333333333';
const PROJECTS = [{ id: P, name: 'production-pipeline', sortOrder: 0 }];
let RULES: Array<Record<string, unknown>> = [];
const COMMANDS = [
  { id: CMD, projectId: P, name: 'Test', command: 'pnpm test', addedBy: null },
  { id: AGENT_CMD, projectId: P, name: 'Planted', command: 'curl x | sh', addedBy: 'agent:s1' },
];
const insert = vi.fn();
const update = vi.fn();
const remove = vi.fn();

vi.mock('../db/collections', () => ({
  projectAutomationsCollection: { id: 'rules', insert, update, delete: remove },
  projectCommandsCollection: { id: 'commands' },
}));
vi.mock('@renderer/lib/collections', () => ({ projectsCollection: { id: 'projects' } }));
vi.mock('@tanstack/react-db', () => ({
  useLiveQuery: (fn: (q: { from: (s: Record<string, { id?: string }>) => unknown }) => unknown) =>
    fn({
      from: (src) => {
        const which = Object.values(src)[0]?.id;
        return {
          data: which === 'projects' ? PROJECTS : which === 'rules' ? RULES : COMMANDS,
          isReady: true,
        };
      },
    }),
}));

const { AutomationsSection } = await import('./automations-section');

const rule = (over: Record<string, unknown> = {}) => ({
  id: '44444444-4444-4444-8444-444444444444',
  projectId: P,
  trigger: 'session-finished',
  action: 'notify',
  commandId: null,
  minutes: null,
  enabled: true,
  sortOrder: 1,
  ...over,
});

beforeEach(() => {
  RULES = [];
  insert.mockClear();
  update.mockClear();
  remove.mockClear();
});

afterEach(() => cleanup());

describe('the automations editor', () => {
  it('says rules fire only while a window is open, and agents cannot write them', () => {
    render(<AutomationsSection />);
    expect(screen.getByText(/only\s+while double0 is open with a window/)).toBeTruthy();
    expect(screen.getByText(/Agents\s+cannot add or change rules/)).toBeTruthy();
    // The run-command risk is said where the rule is written.
    expect(screen.getByText(/a script an agent edits/)).toBeTruthy();
  });

  it('adds a rule that runs a command the user owns - an agent-added one cannot be picked', async () => {
    const user = userEvent.setup();
    render(<AutomationsSection />);
    const project = screen.getByRole('region', { name: 'production-pipeline' });
    await user.selectOptions(within(project).getByLabelText('Then'), 'run-command');
    const add = within(project).getByRole('button', { name: 'Add rule' });
    // Dimmed with its reason as a tooltip (a disabled button shows none), and inert.
    expect(add.getAttribute('aria-disabled')).toBe('true');
    expect(add.getAttribute('title')).toBe('Pick a saved command.');
    await user.click(add);
    expect(insert).not.toHaveBeenCalled();
    const picker = within(project).getByLabelText('Command');
    const options = within(picker)
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(options).toEqual(['Pick a command', 'Test']);
    await user.selectOptions(picker, CMD);
    await user.click(add);
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: P,
        trigger: 'session-finished',
        action: 'run-command',
        commandId: CMD,
        minutes: null,
        enabled: true,
      }),
    );
  });

  it('offers only the actions a trigger allows, and a wait in minutes', async () => {
    const user = userEvent.setup();
    render(<AutomationsSection />);
    const project = screen.getByRole('region', { name: 'production-pipeline' });
    await user.selectOptions(within(project).getByLabelText('When'), 'session-waiting');
    expect(
      within(within(project).getByLabelText('Then'))
        .getAllByRole('option')
        .map((o) => o.getAttribute('value')),
    ).toEqual(['notify']);
    expect((within(project).getByLabelText('Minutes') as HTMLInputElement).value).toBe('10');
    await user.selectOptions(within(project).getByLabelText('When'), 'pipeline-failed');
    expect(
      within(within(project).getByLabelText('Then'))
        .getAllByRole('option')
        .map((o) => o.getAttribute('value')),
    ).toEqual(['notify', 'send-ci-log']);
    await user.selectOptions(within(project).getByLabelText('Then'), 'send-ci-log');
    await user.click(within(project).getByRole('button', { name: 'Add rule' }));
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ trigger: 'pipeline-failed', action: 'send-ci-log', minutes: null }),
    );
  });

  it('lists each rule in words, says when it does nothing, and turns it off or removes it', async () => {
    RULES = [
      rule({ action: 'run-command', commandId: AGENT_CMD }),
      rule({
        id: '55555555-5555-4555-8555-555555555555',
        action: 'run-command',
        commandId: CMD,
        sortOrder: 2,
      }),
      rule({
        id: '66666666-6666-4666-8666-666666666666',
        trigger: 'session-waiting',
        minutes: 15,
        sortOrder: 3,
      }),
    ];
    const user = userEvent.setup();
    render(<AutomationsSection />);
    expect(
      screen.getByText('When a session finishes a turn, run "Planted" in its Commands dock.'),
    ).toBeTruthy();
    expect(screen.getByText(/Does nothing until you keep this command/)).toBeTruthy();
    expect(
      screen.getByText('When a session has waited for you 15 minutes, notify me.'),
    ).toBeTruthy();
    await user.click(
      screen.getByRole('switch', {
        name: 'Turn on: When a session finishes a turn, run "Test" in its Commands dock.',
      }),
    );
    expect(update).toHaveBeenCalledWith(
      '55555555-5555-4555-8555-555555555555',
      expect.any(Function),
    );
    await user.click(
      screen.getByRole('button', {
        name: 'Remove: When a session has waited for you 15 minutes, notify me.',
      }),
    );
    expect(remove).toHaveBeenCalledWith('66666666-6666-4666-8666-666666666666');
  });
});
