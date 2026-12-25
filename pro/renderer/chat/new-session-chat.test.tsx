/**
 * The New session dialog's chat runtime (Pro): the dialog is core, its "Runs in" row and chat
 * pickers come from the
 * chat slot - registered here as the app registers it.
 */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installRendererExtension,
  resetRendererExtensionForTest,
} from '@renderer/lib/extension/registry';
import { chatSlot } from './chat-slot';
import { hostsSlot } from '../hosts/hosts-slot';
import { stubApi } from '@renderer/test-support';
import { applyHostStatuses, resetHostStatusesForTest } from '@renderer/lib/hosts/host-status';

// Run on reads the host's projects and adds one (a found clone): the rest of
// the collections module stays real.
const { hostProjects } = vi.hoisted(() => ({
  hostProjects: [] as {
    id: string;
    name: string;
    path: string;
    hostId: string | null;
    linkedProjectId?: string | null;
  }[],
}));
vi.mock('@renderer/lib/collections', async (orig) => ({
  ...(await orig<typeof import('@renderer/lib/collections')>()),
  projectsCollection: {
    get toArray() {
      return hostProjects;
    },
    get: (id: string) => hostProjects.find((p) => p.id === id),
    insert: (row: {
      id: string;
      name: string;
      path: string;
      hostId: string | null;
      linkedProjectId?: string | null;
    }) => {
      hostProjects.push(row);
    },
    update: (id: string, change: (draft: { linkedProjectId?: string | null }) => void) => {
      const row = hostProjects.find((p) => p.id === id);
      if (row) change(row);
    },
  },
}));
import { NewSessionDialog } from '@renderer/routes/_app/-components/new-session-dialog';

/**
 * The session name is optional when CREATING - an unnamed session auto-names
 * itself from its terminal title (see lib/session/auto-name.ts) - but stays
 * required when EDITING, where a session always has a label to keep.
 */

/** Radix blanks body pointer-events while the dialog is open. */
const setup = () => userEvent.setup({ pointerEventsCheck: 0 });

function renderCreate() {
  const onLaunch = vi.fn();
  render(<NewSessionDialog open onOpenChange={() => {}} onLaunch={onLaunch} />);
  return { onLaunch };
}

beforeEach(() =>
  installRendererExtension({
    railTools: [],
    sessionView: chatSlot,
    hosts: hostsSlot,
  }),
);
afterEach(() => resetRendererExtensionForTest());

describe('NewSessionDialog - a project on a remote host', () => {
  afterEach(() => {
    resetHostStatusesForTest();
    // Later suites read the bundled list (no bridge).
    delete (window as { api?: unknown }).api;
  });

  // Git runs on the host through main, so a remote project's session gets
  // the same worktree flow as a local one.
  // A host whose runtime predates `chats` (or that never connected): no ACP
  // agents there; the CLI chats (a terminal underneath) still run.
  it('hides the chat agents on a host without chats, keeping the CLI chats', async () => {
    const user = setup();
    render(<NewSessionDialog open onOpenChange={() => {}} onLaunch={vi.fn()} hostId="h1" />);
    await user.click(screen.getByRole('radio', { name: /chat/i }));
    expect(screen.queryByText('Goose')).toBeNull();
    expect(screen.getAllByText(/your CLI, in a terminal/).length).toBeGreaterThan(0);
  });

  // A typed ACP command on a host started the agent on this
  // machine. On a host the chat runtime only ever submits a CLI chat (a
  // terminal underneath, runtime null) - a typed command keeps the CLI pick.
  it('submits only CLI chats on a host, even after the command is retyped', async () => {
    const user = setup();
    const onLaunch = vi.fn();
    render(<NewSessionDialog open onOpenChange={() => {}} onLaunch={onLaunch} hostId="h1" />);
    await user.click(screen.getByRole('radio', { name: /chat/i }));
    await user.clear(screen.getByLabelText('Start command'));
    await user.paste('npx -y some-agent --acp');
    expect(screen.queryByTestId('new-session-chat-on-host')).toBeNull();
    await user.click(screen.getByRole('button', { name: /launch session/i }));
    expect(onLaunch).toHaveBeenCalledWith(
      expect.objectContaining({ runtime: null, openInView: true }),
    );
  });

  it("shows the host's chat agents once its runtime runs them", async () => {
    const catalog = vi.fn(async () => ({
      source: 'network' as const,
      fetchedAt: null,
      agents: [
        {
          id: 'gemini',
          name: 'Gemini CLI',
          version: '0.62.0',
          description: '',
          website: null,
          icon: null,
          command: 'npx -y @google/gemini-cli@0.62.0 --acp',
          kind: 'package' as const,
          installed: true,
        },
      ],
    }));
    stubApi({ chat: { catalog } });
    applyHostStatuses([
      {
        id: 'h1',
        state: 'connected',
        message: null,
        details: null,
        facts: null,
        since: null,
        caps: ['chats'],
      },
    ]);
    const user = setup();
    const onLaunch = vi.fn();
    render(<NewSessionDialog open onOpenChange={() => {}} onLaunch={onLaunch} hostId="h1" />);
    await user.click(screen.getByRole('radio', { name: /chat/i }));
    await user.click(await screen.findByRole('button', { name: /Gemini CLI/ }));
    expect(catalog).toHaveBeenCalledWith(false, 'h1');
    await user.click(screen.getByRole('button', { name: /launch session/i }));
    expect(onLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        runtime: 'acp',
        startCommand: 'npx -y @google/gemini-cli@0.62.0 --acp',
      }),
    );
  });

  it('never offers the Codex key chat on a host, and asks for no key there', async () => {
    stubApi({
      chat: {
        catalog: vi.fn(async () => ({
          source: 'network' as const,
          fetchedAt: null,
          agents: [
            {
              id: 'codex-acp',
              name: 'Codex',
              version: '2.1.1',
              description: '',
              website: null,
              icon: null,
              command: 'npx -y @agentclientprotocol/codex-acp@2.1.1',
              kind: 'package' as const,
              installed: true,
              unavailable:
                'Runs on your OpenAI API key, which stays on this computer - use Codex in a terminal tab on build-box.',
            },
          ],
        })),
      },
    });
    applyHostStatuses([
      {
        id: 'h1',
        state: 'connected',
        message: null,
        details: null,
        facts: null,
        since: null,
        caps: ['chats'],
      },
    ]);
    const user = setup();
    render(<NewSessionDialog open onOpenChange={() => {}} onLaunch={vi.fn()} hostId="h1" />);
    await user.click(screen.getByRole('radio', { name: /chat/i }));
    const codex = await screen.findByRole('button', { name: /^Codex$/ });
    expect(codex).toBeDisabled();
    expect(codex).toHaveAttribute('title', expect.stringMatching(/stays on this computer/));
    expect(screen.queryByLabelText(/OpenAI API key/i)).toBeNull();
  });

  it('keeps the chat agents for a local project', async () => {
    const user = setup();
    render(<NewSessionDialog open onOpenChange={() => {}} onLaunch={vi.fn()} />);
    await user.click(screen.getByRole('radio', { name: /chat/i }));
    expect(await screen.findByText('Goose')).toBeInTheDocument();
  });
});

describe('NewSessionDialog - chat runtime', () => {
  it('launches a chat session with the picked ACP agent command', async () => {
    const user = setup();
    const { onLaunch } = renderCreate();

    await user.click(screen.getByRole('radio', { name: /Chat/ }));
    await user.click(screen.getByRole('button', { name: 'OpenCode' }));
    expect(screen.getByLabelText('Agent command')).toHaveValue('opencode acp');
    // Terminal-only options are gone.
    expect(screen.queryByText(/each time I open a new terminal/)).toBeNull();
    expect(screen.queryByText('Save as template')).toBeNull();
    await user.click(screen.getByRole('button', { name: /Launch session/ }));

    expect(onLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        runtime: 'acp',
        startCommand: 'opencode acp',
        agentLabel: 'OpenCode',
        runOnNewTerminal: false,
      }),
    );
  });

  it('a custom ACP command launches labelled Custom; an empty one cannot launch', async () => {
    const user = setup();
    const { onLaunch } = renderCreate();
    await user.click(screen.getByRole('radio', { name: /Chat/ }));
    await user.click(screen.getByRole('button', { name: 'OpenCode' }));
    await user.clear(screen.getByLabelText('Agent command'));
    expect(screen.getByRole('button', { name: /Launch session/ })).toBeDisabled();
    await user.paste('my-agent --acp');
    await user.click(screen.getByRole('button', { name: /Launch session/ }));
    expect(onLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        runtime: 'acp',
        startCommand: 'my-agent --acp',
        agentLabel: 'Custom',
      }),
    );
  });

  it("defaults to Claude Code's own CLI: a terminal session opened on the chat view", async () => {
    const user = setup();
    const { onLaunch } = renderCreate();
    await user.click(screen.getByRole('radio', { name: /Chat/ }));
    expect(screen.getByRole('button', { name: /Claude Code/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // An alias keeps it Claude Code's CLI.
    await user.clear(screen.getByLabelText('Start command'));
    await user.paste('claude-personal');
    await user.click(screen.getByRole('button', { name: /Launch session/ }));
    expect(onLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        runtime: null,
        openInView: true,
        startCommand: 'claude-personal',
        agentLabel: 'Claude Code',
        runOnNewTerminal: true,
      }),
    );
  });

  it("offers Codex's own CLI the same way: a terminal session on the chat view, no API key", async () => {
    const user = setup();
    const { onLaunch } = renderCreate();
    await user.click(screen.getByRole('radio', { name: /Chat/ }));
    await user.click(screen.getByRole('button', { name: /Codex.*your CLI/ }));
    expect(screen.getByRole('button', { name: /Claude Code.*your CLI/ })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.getByText(/trust double0’s hooks in Codex/)).toBeInTheDocument();
    // Its own terminal login: the API key field is the ACP agent's only.
    expect(screen.queryByLabelText(/OpenAI API key/i)).toBeNull();
    await user.click(screen.getByRole('button', { name: /Launch session/ }));
    expect(onLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        runtime: null,
        openInView: true,
        startCommand: 'codex',
        agentLabel: 'Codex',
      }),
    );
  });

  it('a terminal launch carries no runtime', async () => {
    const user = setup();
    const { onLaunch } = renderCreate();
    await user.click(screen.getByRole('button', { name: /Launch session/ }));
    expect(onLaunch).toHaveBeenCalledWith(
      expect.objectContaining({ runtime: null, openInView: false }),
    );
  });

  it('editing a chat session keeps it a chat: the runtime is locked', () => {
    render(
      <NewSessionDialog
        open
        onOpenChange={() => {}}
        editSession={{
          label: 'x',
          agent: 'OpenCode',
          startCommand: 'opencode acp',
          runtime: 'acp',
        }}
        onSave={vi.fn()}
      />,
    );
    expect(screen.getByRole('radio', { name: /Chat/ })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: /Terminal/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'OpenCode' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });
});
