import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import type { AgentAuthRow } from '../../main/hosts/agent-sign-in';

/**
 * Agent sign-in on a host: Settings ›
 * Hosts › Agents lists the CLIs the host has, Sign in shows the CLI's own
 * login in a host terminal, and the page it prints is offered only when it is
 * on that CLI's origins - main opens it (and checks again).
 */

const disposePooledTerminal = vi.fn();
vi.mock('@renderer/lib/terminal/pool', () => ({
  disposePooledTerminal: (...args: unknown[]) => disposePooledTerminal(...args),
}));
vi.mock('@renderer/routes/_app/-components/workspace/terminal-view', () => ({
  TerminalView: ({ ptyId }: { ptyId: string }) => <div data-testid="terminal">{ptyId}</div>,
}));

const user = userEvent.setup({ pointerEventsCheck: 0 });

const HOST = {
  id: 'build-box',
  label: 'Build box',
  target: 'emmaw@build-box',
  port: null,
  forwardAgent: false,
  useInstalledNode: false,
  addedAt: 1,
};

const row = (id: AgentAuthRow['id'], auth: AgentAuthRow['auth']): AgentAuthRow => ({
  id,
  label: {
    claude: 'Claude Code',
    codex: 'Codex',
    opencode: 'OpenCode',
    'cursor-agent': 'Cursor Agent',
  }[id],
  account: id === 'claude' ? '~/.claude' : null,
  auth,
});

const agentAuth = vi.fn<(hostId: string) => Promise<{ agents: AgentAuthRow[] }>>(async () => ({
  agents: [
    row('claude', { state: 'signed-out' }),
    row('codex', { state: 'signed-in', detail: 'ChatGPT' }),
    row('opencode', { state: 'missing' }),
    row('cursor-agent', { state: 'missing' }),
  ],
}));
const signInOpen = vi.fn<
  (ptyId: string, url: string) => Promise<{ ok: true; forwarded: number | null }>
>(async () => ({ ok: true, forwarded: null }));
const signInAction = vi.fn<(ptyId: string, agent: string, action: string) => Promise<{ ok: true }>>(
  async () => ({ ok: true }),
);
const activity = new Map<string, (data: string) => void>();

beforeEach(() => {
  vi.resetModules();
  window.localStorage.clear();
  window.localStorage.setItem('double0-hosts', JSON.stringify([HOST]));
  agentAuth.mockReset();
  agentAuth.mockImplementation(async () => ({
    agents: [
      row('claude', { state: 'signed-out' }),
      row('codex', { state: 'signed-in', detail: 'ChatGPT' }),
      row('opencode', { state: 'missing' }),
      row('cursor-agent', { state: 'missing' }),
    ],
  }));
  signInOpen.mockClear();
  signInAction.mockClear();
  disposePooledTerminal.mockClear();
  activity.clear();
  stubApi({
    terminal: {
      onActivity: vi.fn((id: string, cb: (data: string) => void) => {
        activity.set(id, cb);
        return () => activity.delete(id);
      }),
    },
    hosts: {
      agentAuth,
      signInOpen,
      signInAction,
      sync: vi.fn(async () => true),
      statuses: vi.fn(async () => []),
      onChanged: vi.fn(() => () => {}),
    },
  });
});

afterEach(async () => {
  cleanup();
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
});

async function renderAll() {
  const { HostAgents } = await import('./host-agents');
  const { AgentSignInHost } = await import('./agent-sign-in-dialog');
  render(
    <>
      <HostAgents hostId="build-box" label="Build box" />
      <AgentSignInHost />
    </>,
  );
}

const CLAUDE_PAGE =
  'https://claude.com/cai/oauth/authorize?code=true&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=abc';

describe('Settings › Hosts › Agents', () => {
  it('points to the terminal when no CLI is installed', async () => {
    agentAuth.mockResolvedValue({
      agents: [row('claude', { state: 'missing' }), row('codex', { state: 'missing' })],
    });
    await renderAll();
    expect(
      await screen.findByText(
        'No agent CLI is installed on Build box. Open a terminal to install one.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('host-agent')).toBeNull();
  });

  it('lists the installed CLIs with their state, never the missing ones', async () => {
    await renderAll();
    const rows = await screen.findAllByTestId('host-agent');
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining('Not signed in · ~/.claude'),
      expect.stringContaining('Signed in - ChatGPT'),
    ]);
    expect(within(rows[1]).getByRole('button', { name: 'Sign in again' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull();
    expect(agentAuth).toHaveBeenCalledWith('build-box');
  });

  it('runs the sign-in and offers only a page on the CLI origins', async () => {
    await renderAll();
    const [claude] = await screen.findAllByTestId('host-agent');
    await user.click(within(claude).getByRole('button', { name: 'Sign in' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Sign in to Claude Code on Build box');
    const ptyId = within(dialog).getByTestId('terminal').textContent!;
    expect(ptyId).toMatch(/^host-signin:build-box:claude:[0-9a-f]{8}$/);
    const open = within(dialog).getByRole('button', { name: /Open sign-in page/ });
    expect(open).toBeDisabled();

    // Something else on the host prints a look-alike: still nothing to open.
    act(() => activity.get(ptyId)!('visit https://claude.com.evil.example/login\r\n'));
    expect(open).toBeDisabled();

    act(() =>
      activity.get(ptyId)!(
        `If the browser didn't open, visit: \x1b]8;;${CLAUDE_PAGE}\x07\x1b[94m${CLAUDE_PAGE}\x1b[39m\x1b]8;;\x07\r\nPaste code here if prompted > `,
      ),
    );
    await waitFor(() => expect(open).toBeEnabled());
    expect(open).toHaveTextContent('Open sign-in page (claude.com)');
    await user.click(open);
    expect(signInOpen).toHaveBeenCalledWith(ptyId, CLAUDE_PAGE);

    agentAuth.mockResolvedValueOnce({
      agents: [row('claude', { state: 'signed-in', detail: 'emmaw@example.com' })],
    });
    await user.click(within(dialog).getByRole('button', { name: 'Check again' }));
    await waitFor(() =>
      expect(within(dialog).getByTestId('agent-sign-in-state')).toHaveTextContent(
        'Claude Code: signed in as emmaw@example.com.',
      ),
    );

    // Done ends the host terminal (and its forward) and reads the list again.
    const reads = agentAuth.mock.calls.length;
    await user.click(within(dialog).getByRole('button', { name: 'Done' }));
    expect(disposePooledTerminal).toHaveBeenCalledWith(ptyId);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(agentAuth.mock.calls.length).toBeGreaterThan(reads));
  });

  it("shows main's refusal, e.g. a callback port busy on this computer", async () => {
    signInOpen.mockResolvedValueOnce({
      error: 'Port 1455 is in use on this computer',
      code: 'EADDRINUSE',
    } as never);
    await renderAll();
    const [, codex] = await screen.findAllByTestId('host-agent');
    await user.click(within(codex).getByRole('button', { name: 'Sign in again' }));
    const dialog = await screen.findByRole('dialog');
    const ptyId = within(dialog).getByTestId('terminal').textContent!;
    const page = `https://auth.openai.com/oauth/authorize?redirect_uri=${encodeURIComponent('http://localhost:1455/auth/callback')}`;
    act(() => activity.get(ptyId)!(`${page}\r\n`));
    await user.click(await within(dialog).findByRole('button', { name: /auth\.openai\.com/ }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Port 1455 is in use');
  });

  it('offers Install / Sign in buttons beside a plain terminal, typing only once it shows a prompt', async () => {
    await renderAll();
    await user.click(await screen.findByRole('button', { name: 'Open a terminal…' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Agents on Build box');
    const ptyId = within(dialog).getByTestId('terminal').textContent!;
    expect(ptyId).toMatch(/^host-signin:build-box:shell:/);
    // No login ran in it yet: nothing to open.
    expect(within(dialog).queryByRole('button', { name: /Open sign-in page/ })).toBeNull();
    const install = await within(dialog).findByRole('button', { name: 'Install OpenCode' });
    // Typed before the shell's prompt, a login bash shows the line twice.
    expect(install).toBeDisabled();
    act(() => activity.get(ptyId)!('emmaw@build-box:~$ '));
    await waitFor(() => expect(install).toBeEnabled());
    await user.click(install);
    expect(signInAction).toHaveBeenCalledWith(ptyId, 'opencode', 'install');
    expect(within(dialog).getByTestId('agent-install-state')).toHaveTextContent(
      'Installing OpenCode',
    );
    // A login from the bar: that agent's pages, printed from now on, may open.
    await user.click(within(dialog).getByRole('button', { name: 'Sign in to Claude Code' }));
    expect(signInAction).toHaveBeenLastCalledWith(ptyId, 'claude', 'login');
    act(() => activity.get(ptyId)!(`${CLAUDE_PAGE}\r\n`));
    expect(
      await within(dialog).findByRole('button', { name: /Open sign-in page \(claude\.com\)/ }),
    ).toBeEnabled();
  });

  it('notices when a CLI installed from the terminal shows up', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await renderAll();
      await user.click(await screen.findByRole('button', { name: 'Open a terminal…' }));
      const dialog = await screen.findByRole('dialog');
      const ptyId = within(dialog).getByTestId('terminal').textContent!;
      act(() => activity.get(ptyId)!('emmaw@build-box:~$ '));
      await user.click(await within(dialog).findByRole('button', { name: 'Install OpenCode' }));
      expect(within(dialog).getByTestId('agent-install-state')).toHaveTextContent(
        'Installing OpenCode',
      );
      agentAuth.mockResolvedValue({ agents: [row('opencode', { state: 'signed-out' })] });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      await waitFor(() =>
        expect(within(dialog).getByTestId('agent-install-state')).toHaveTextContent(
          'OpenCode is installed on Build box.',
        ),
      );
      expect(
        within(dialog).getByRole('button', { name: 'Sign in to OpenCode' }),
      ).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
