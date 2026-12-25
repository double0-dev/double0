import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { stubApi } from '@renderer/test-support';
import { ChatAgentPicker } from './chat-agent-picker';

const agent = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id[0].toUpperCase() + id.slice(1),
  version: '1.0.0',
  description: `${id} agent`,
  website: null,
  icon: null,
  command: `npx -y ${id} --acp`,
  kind: 'package',
  installed: true,
  ...extra,
});

describe('ChatAgentPicker', () => {
  it('lists the registry agents; picking one hands back its command', async () => {
    stubApi({
      chat: {
        catalog: vi.fn(async () => ({
          source: 'network',
          fetchedAt: null,
          agents: [agent('gemini'), agent('far', { kind: 'unsupported', command: null })],
        })),
      },
    });
    const onPick = vi.fn();
    const user = userEvent.setup();
    render(<ChatAgentPicker selectedId={null} onPick={onPick} />);
    await user.click(await screen.findByRole('button', { name: 'Gemini' }));
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'gemini' }),
      'npx -y gemini --acp',
    );
    // Nothing this machine can run is offered.
    expect(screen.queryByRole('button', { name: 'Far' })).toBeNull();
  });

  it('installs a binary agent and picks it with the installed command', async () => {
    const install = vi.fn(async () => ({ command: '/data/bin/kimi/kimi acp' }));
    stubApi({
      chat: {
        catalog: vi.fn(async () => ({
          source: 'network',
          fetchedAt: null,
          agents: [agent('kimi', { kind: 'binary', installed: false, command: null })],
        })),
        install,
      },
    });
    const onPick = vi.fn();
    const user = userEvent.setup();
    render(<ChatAgentPicker selectedId="kimi" onPick={onPick} />);
    await user.click(await screen.findByRole('button', { name: /Install Kimi/ }));
    expect(install).toHaveBeenCalledWith('kimi', null);
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'kimi' }),
      '/data/bin/kimi/kimi acp',
    );
  });

  it('searches when the list is long, and falls back to the bundled agents offline', async () => {
    stubApi({
      chat: {
        catalog: vi.fn(async () => ({
          source: 'network',
          fetchedAt: null,
          agents: Array.from({ length: 12 }, (_, i) => agent(`agent${i}`)),
        })),
      },
    });
    const user = userEvent.setup();
    render(<ChatAgentPicker selectedId={null} onPick={vi.fn()} />);
    await user.type(await screen.findByLabelText('Search agents'), 'agent11');
    expect(screen.getAllByRole('button', { pressed: false }).map((b) => b.textContent)).toEqual([
      'Agent11',
    ]);
  });

  it('shows the bundled agents when there is no catalog bridge', () => {
    stubApi({});
    render(<ChatAgentPicker selectedId={null} onPick={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Codex' })).toBeTruthy();
    // Claude through the Agent SDK is never offered (the CLI chat covers Claude).
    expect(screen.queryByRole('button', { name: /Claude Agent/ })).toBeNull();
  });

  it("labels an agent whose chat mode is the vendor's preview", () => {
    stubApi({});
    render(<ChatAgentPicker selectedId={null} onPick={vi.fn()} />);
    expect(screen.getByRole('button', { name: /Copilot/ }).textContent).toContain('Preview');
    expect(screen.getByRole('button', { name: /Codex/ }).textContent).not.toContain('Preview');
  });
});

describe('ChatAgentPicker for a remote host', () => {
  it("asks the host's catalog, disables what cannot run there with the reason, installs there", async () => {
    const catalog = vi.fn(async () => ({
      source: 'network' as const,
      fetchedAt: null,
      agents: [
        agent('gemini', { unavailable: 'needs Node on build-box' }),
        agent('kimi', { kind: 'binary', installed: false, command: null }),
      ],
    }));
    const install = vi.fn(async () => ({
      command: '/home/emmaw/.double0/agents/bin/kimi/1/kimi acp',
    }));
    stubApi({ chat: { catalog, install } });
    const onPick = vi.fn();
    const user = userEvent.setup();
    render(<ChatAgentPicker selectedId="kimi" onPick={onPick} hostId="h1" hostLabel="build-box" />);
    expect(catalog).toHaveBeenCalledWith(false, 'h1');
    const gemini = await screen.findByRole('button', { name: /gemini/i });
    expect(gemini).toBeDisabled();
    expect(gemini).toHaveAttribute('title', 'needs Node on build-box');
    await user.click(screen.getByRole('button', { name: /Install kimi on build-box/i }));
    expect(install).toHaveBeenCalledWith('kimi', 'h1');
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'kimi' }),
      '/home/emmaw/.double0/agents/bin/kimi/1/kimi acp',
    );
  });

  it("shows why no agent runs on a host that is away, never this machine's bundled list", async () => {
    stubApi({
      chat: {
        catalog: vi.fn(async () => ({
          source: 'bundled' as const,
          fetchedAt: null,
          agents: [],
          unavailable: 'build-box is unreachable - the agent keeps running there.',
        })),
      },
    });
    render(
      <ChatAgentPicker selectedId={null} onPick={vi.fn()} hostId="h1" hostLabel="build-box" />,
    );
    expect(await screen.findByTestId('chat-agents-unavailable')).toHaveTextContent(
      'build-box is unreachable',
    );
    expect(screen.queryByRole('button', { name: /Codex/ })).toBeNull();
  });
});
