import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { askOriginInTab, noteAgentActivity, resetAgentActivityForTests } from './agent-activity';
import { AgentStrip, OriginPrompt } from './browser-agent-ui';

const agentTakeOver = vi.fn();
beforeEach(() => {
  resetAgentActivityForTests();
  (window as unknown as { api: unknown }).api = { browser: { agentTakeOver } };
});
afterEach(() => vi.useRealTimers());

describe('AgentStrip', () => {
  it('says who drives the tab and what it did, then goes when the agent is quiet', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
    render(<AgentStrip tabId="t1" />);
    expect(screen.queryByRole('status')).toBeNull();
    act(() => noteAgentActivity('t1', 'Claude Code', 'clicked “Go”'));
    expect(screen.getByRole('status').textContent).toContain(
      'Claude Code is using this tab · clicked “Go”',
    );
    act(() => vi.advanceTimersByTime(13_000));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('takes the tab over and hands it back', async () => {
    render(<AgentStrip tabId="t1" />);
    act(() => noteAgentActivity('t1', 'Codex', 'read the page'));
    await userEvent.click(screen.getByRole('button', { name: 'Take over' }));
    expect(agentTakeOver).toHaveBeenLastCalledWith('t1', true);
    expect(screen.getByRole('status').textContent).toContain('You took over this tab');
    await userEvent.click(screen.getByRole('button', { name: 'Let the agent continue' }));
    expect(agentTakeOver).toHaveBeenLastCalledWith('t1', false);
  });
});

describe('OriginPrompt', () => {
  it('asks in the tab and resolves with the answer', async () => {
    render(<OriginPrompt tabId="t2" />);
    let answer: Promise<string> = Promise.resolve('');
    act(() => {
      answer = askOriginInTab('t2', {
        url: 'https://github.com/acme',
        host: 'github.com',
        agent: 'Claude Code',
      });
    });
    expect(
      screen.getByRole('alertdialog', { name: 'Let Claude Code open github.com?' }),
    ).toBeTruthy();
    await userEvent.click(
      screen.getByRole('button', { name: 'Allow github.com for this session' }),
    );
    expect(await answer).toBe('session');
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it("names the host when a remote host's agent asks for a port or a tab", async () => {
    const { unmount } = render(<OriginPrompt tabId="t4" />);
    let answer: Promise<string> = Promise.resolve('');
    act(() => {
      answer = askOriginInTab('t4', {
        url: 'http://localhost:4444/admin',
        host: 'localhost:4444',
        agent: 'Claude Code',
        kind: 'host-port',
        hostLabel: 'build-box',
      });
    });
    expect(
      screen.getByRole('alertdialog', { name: 'build-box wants to open localhost:4444' }),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
    expect(await answer).toBe('deny');
    unmount();
    render(<OriginPrompt tabId="t5" />);
    act(() => {
      void askOriginInTab('t5', {
        url: 'https://mail.example.com/inbox',
        host: 'mail.example.com',
        agent: 'Claude Code',
        kind: 'host-tab',
        hostLabel: 'build-box',
      });
    });
    expect(
      screen.getByRole('alertdialog', { name: 'build-box wants to use mail.example.com' }),
    ).toBeTruthy();
  });

  it('a newer question denies the one it replaces', async () => {
    let first: Promise<string> = Promise.resolve('');
    act(() => {
      first = askOriginInTab('t3', { url: 'https://a.dev', host: 'a.dev', agent: 'Codex' });
      void askOriginInTab('t3', { url: 'https://b.dev', host: 'b.dev', agent: 'Codex' });
    });
    expect(await first).toBe('deny');
  });
});
