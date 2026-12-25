import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { StreamChunk } from '@tanstack/ai';
import { stubApi } from '@renderer/test-support';
import { resetChatStoreForTests } from './chat-store';
import { AcpTranslator } from '../../main/agent-chat/acp-translate';
import { ChatView } from './chat-view';

/**
 * The chat view over a stubbed `window.api.chat`: the log `chat:open` returns
 * (built by the real translator), live chunks through `onChunks`, and the
 * actions the view sends back.
 */

const SID = 'session-1';

function translator() {
  let n = 0;
  return new AcpTranslator({ threadId: SID, genId: () => `id${++n}` });
}

function setup(log: StreamChunk[], promptResult: { ok?: boolean; error?: string } = { ok: true }) {
  let push: ((p: { sessionId: string; chunks: StreamChunk[]; reset?: boolean }) => void) | null =
    null;
  const chat = {
    open: vi.fn(async () => ({ chunks: log })),
    prompt: vi.fn(async () => promptResult),
    cancel: vi.fn(async () => true),
    respondPermission: vi.fn(async () => true),
    setMode: vi.fn(async () => ({ ok: true })),
    stop: vi.fn(async () => true),
    onChunks: vi.fn((cb: typeof push) => {
      push = cb;
      return () => {
        push = null;
      };
    }),
  };
  stubApi({ chat });
  return {
    chat,
    live: (chunks: StreamChunk[]) => act(() => push?.({ sessionId: SID, chunks })),
    reset: () => act(() => push?.({ sessionId: SID, chunks: [], reset: true })),
  };
}

beforeEach(() => resetChatStoreForTests());
afterEach(async () => {
  cleanup();
  // The store publishes on an animation frame and `chat:open` resolves on a
  // promise: let both settle before the environment goes, or the late update
  // fails whichever test file the worker runs next (CLAUDE.md › Gotchas).
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
  resetChatStoreForTests();
});

describe('ChatView', () => {
  it('renders the conversation from the log: user prompt, markdown answer, tool card', async () => {
    const t = translator();
    const log = [
      t.custom('double0.agent', { name: 'test-agent', title: 'Test Agent' }),
      t.custom('double0.session', { acpSessionId: 'a1' }),
      ...t.beginTurn('fix the bug'),
      ...t.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc1',
        title: 'Read src/auth.ts',
        kind: 'read',
        status: 'completed',
      }),
      ...t.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Found it in **auth.ts**.' },
      }),
      ...t.endTurn('end_turn'),
    ];
    const { chat } = setup(log);
    render(<ChatView sessionId={SID} active={false} />);
    expect(await screen.findByText('fix the bug')).toBeTruthy();
    expect(await screen.findByText('Read src/auth.ts')).toBeTruthy();
    // Markdown, not raw asterisks.
    expect((await screen.findByText('auth.ts')).tagName).toBe('STRONG');
    expect(screen.getByText('Test Agent')).toBeTruthy();
    expect(chat.open).toHaveBeenCalledWith(SID);
  });

  it('shows live chunks that arrive after the log', async () => {
    const t = translator();
    const { live } = setup([t.custom('double0.session', { acpSessionId: 'a1' })]);
    render(<ChatView sessionId={SID} active={false} />);
    await screen.findByText('Ready');
    live([
      ...t.beginTurn('hello'),
      ...t.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi!' } }),
    ]);
    expect(await screen.findByText('Hi!')).toBeTruthy();
    expect(screen.getByText('Working')).toBeTruthy();
  });

  it('answers a permission request with the option the user picks', async () => {
    const t = translator();
    const log = [
      t.custom('double0.session', { acpSessionId: 'a1' }),
      ...t.beginTurn('clean up'),
      ...t.update({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc1',
        title: 'rm -rf build',
        kind: 'execute',
        rawInput: { command: 'rm -rf build' },
      }),
      t.custom('double0.permission', {
        requestId: 'p1',
        toolCallId: 'tc1',
        title: 'rm -rf build',
        options: [
          { optionId: 'yes', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      }),
    ];
    const { chat } = setup(log);
    const user = userEvent.setup();
    render(<ChatView sessionId={SID} active={false} />);
    const dialog = await screen.findByRole('alertdialog', { name: 'Permission request' });
    expect(dialog.textContent).toContain('$ rm -rf build');
    expect(screen.getByText('Needs you')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    expect(chat.respondPermission).toHaveBeenCalledWith(SID, 'p1', 'no');
  });

  it('sends with Enter, keeps the draft and shows why when the send fails', async () => {
    const t = translator();
    const { chat } = setup([t.custom('double0.session', { acpSessionId: 'a1' })], {
      error: 'The agent is still working - stop it or wait for it to finish.',
    });
    const user = userEvent.setup();
    render(<ChatView sessionId={SID} active={false} />);
    const box = await screen.findByRole('textbox', { name: 'Message the agent' });
    await user.click(box);
    await user.paste('add a test');
    await user.keyboard('{Enter}');
    expect(chat.prompt).toHaveBeenCalledWith(SID, 'add a test', []);
    expect(await screen.findByText(/still working/)).toBeTruthy();
    expect((box as HTMLTextAreaElement).value).toBe('add a test');
  });

  it('shows the working dots from the send until the turn is over', async () => {
    const t = translator();
    const { live } = setup([t.custom('double0.session', { acpSessionId: 'a1' })]);
    const user = userEvent.setup();
    render(<ChatView sessionId={SID} active={false} />);
    const box = await screen.findByRole('textbox', { name: 'Message the agent' });
    expect(screen.queryByRole('status', { name: 'The agent is working' })).toBeNull();
    await user.click(box);
    await user.paste('add a test');
    await user.keyboard('{Enter}');
    // Sent, nothing back yet: already waiting.
    expect(await screen.findByRole('status', { name: 'The agent is working' })).toBeTruthy();
    live([...t.beginTurn('add a test')]);
    expect(screen.getByRole('status', { name: 'The agent is working' })).toBeTruthy();
    live([
      ...t.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Done.' },
      }),
      ...t.endTurn('end_turn'),
    ]);
    await waitFor(() =>
      expect(screen.queryByRole('status', { name: 'The agent is working' })).toBeNull(),
    );
  });

  it('holds a message sent while the agent works and sends it when the turn is over', async () => {
    const t = translator();
    const { chat, live } = setup([
      t.custom('double0.session', { acpSessionId: 'a1' }),
      ...t.beginTurn('first'),
    ]);
    const user = userEvent.setup();
    render(<ChatView sessionId={SID} active={false} />);
    const box = await screen.findByRole('textbox', { name: 'Message the agent' });
    await screen.findByText('first');
    await user.click(box);
    await user.paste('second');
    await user.keyboard('{Enter}');
    expect(chat.prompt).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Queued messages').textContent).toContain('second');
    expect((box as HTMLTextAreaElement).value).toBe('');
    live(t.endTurn('end_turn'));
    await waitFor(() => expect(chat.prompt).toHaveBeenCalledWith(SID, 'second', []));
    await waitFor(() => expect(screen.queryByLabelText('Queued messages')).toBeNull());
  });

  it('walks earlier prompts with the up and down arrows, back to the draft', async () => {
    const t = translator();
    setup([
      t.custom('double0.session', { acpSessionId: 'a1' }),
      ...t.beginTurn('one'),
      ...t.endTurn('end_turn'),
      ...t.beginTurn('two'),
      ...t.endTurn('end_turn'),
    ]);
    const user = userEvent.setup();
    render(<ChatView sessionId={SID} active={false} />);
    const box = (await screen.findByRole('textbox', {
      name: 'Message the agent',
    })) as HTMLTextAreaElement;
    await screen.findByText('two');
    await user.click(box);
    await user.paste('draft');
    box.setSelectionRange(0, 0);
    await user.keyboard('{ArrowUp}');
    expect(box.value).toBe('two');
    await user.keyboard('{ArrowUp}');
    expect(box.value).toBe('one');
    await user.keyboard('{ArrowUp}');
    expect(box.value).toBe('one');
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(box.value).toBe('draft');
  });

  it('animates what arrives after the chat opened, never the history it opened with', async () => {
    const t = translator();
    const { live } = setup([
      t.custom('double0.session', { acpSessionId: 'a1' }),
      ...t.beginTurn('old question'),
      ...t.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Old answer.' },
      }),
      ...t.endTurn('end_turn'),
    ]);
    render(<ChatView sessionId={SID} active={false} />);
    const old = await screen.findByText('old question');
    expect(old.closest('[data-user-message]')?.className).not.toContain('chat-enter');
    expect(screen.getByText('Old answer.').closest('.chat-enter')).toBeNull();
    live([
      ...t.beginTurn('new question'),
      ...t.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'New answer.' },
      }),
    ]);
    const fresh = await screen.findByText('new question');
    expect(fresh.closest('[data-user-message]')?.className).toContain('chat-enter-user');
    expect((await screen.findByText('New answer.')).closest('.chat-enter')).not.toBeNull();
  });

  it("shows the agent's background work above the input, its list on a click, gone when the agent exits", async () => {
    const t = translator();
    const log = [
      t.custom('double0.agent', { name: 'claude', title: 'Claude Code' }),
      t.custom('double0.session', {}),
      ...t.beginTurn('review it'),
      ...t.endTurn('end_turn'),
      t.custom('double0.background', {
        tasks: [{ id: 'ag1', kind: 'agent', title: 'Review the diff' }],
      }),
    ];
    const { live } = setup(log);
    const user = userEvent.setup();
    render(<ChatView sessionId={SID} active />);
    const panel = await screen.findByLabelText('Background work');
    // The turn is over and only an agent runs: said as the terminal says it.
    expect(panel.textContent).toBe('Waiting for 1 background agent to finish');
    await user.click(screen.getByRole('button', { name: /Waiting for 1 background agent/ }));
    expect(panel.textContent).toContain('Review the diff');
    live([
      t.custom('double0.background', {
        tasks: [
          { id: 'ag1', kind: 'agent', title: 'Review the diff' },
          { id: 'bk1', kind: 'shell', title: 'Start the dev server' },
        ],
      }),
    ]);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /running/ }).textContent).toBe(
        '1 background agent · 1 shell running',
      ),
    );
    live([t.custom('double0.exit', {})]);
    await waitFor(() => expect(screen.queryByLabelText('Background work')).toBeNull());
  });

  it('takes a queued message back into the box to edit it, the rest staying queued', async () => {
    const t = translator();
    const { chat, live } = setup([
      t.custom('double0.session', { acpSessionId: 'a1' }),
      ...t.beginTurn('first'),
    ]);
    const user = userEvent.setup();
    render(<ChatView sessionId={SID} active={false} />);
    const box = (await screen.findByRole('textbox', {
      name: 'Message the agent',
    })) as HTMLTextAreaElement;
    await screen.findByText('first');
    for (const text of ['one', 'two']) {
      await user.click(box);
      await user.paste(text);
      await user.keyboard('{Enter}');
    }
    await user.click(screen.getByRole('button', { name: 'Edit queued message 2' }));
    await waitFor(() => expect(box.value).toBe('two'));
    expect(screen.getByLabelText('Queued messages').textContent).toBe('Queuedone');
    await user.clear(box);
    await user.paste('two, edited');
    await user.keyboard('{Enter}');
    live(t.endTurn('end_turn'));
    await waitFor(() => expect(chat.prompt).toHaveBeenCalledTimes(1));
    expect(chat.prompt).toHaveBeenCalledWith(SID, 'one', []);
    expect(screen.getByLabelText('Queued messages').textContent).toBe('Queuedtwo, edited');
  });

  it('removes one queued message and keeps the rest in order', async () => {
    const t = translator();
    const { chat, live } = setup([
      t.custom('double0.session', { acpSessionId: 'a1' }),
      ...t.beginTurn('first'),
    ]);
    const user = userEvent.setup();
    render(<ChatView sessionId={SID} active={false} />);
    const box = await screen.findByRole('textbox', { name: 'Message the agent' });
    await screen.findByText('first');
    for (const text of ['one', 'two', 'three']) {
      await user.click(box);
      await user.paste(text);
      await user.keyboard('{Enter}');
    }
    await user.click(screen.getByRole('button', { name: 'Remove queued message 2' }));
    expect(screen.getByLabelText('Queued messages').textContent).toBe('QueuedoneQueuedthree');
    // The turn ends: only the next one goes, not the whole queue.
    live(t.endTurn('end_turn'));
    await waitFor(() => expect(chat.prompt).toHaveBeenCalledTimes(1));
    expect(chat.prompt).toHaveBeenCalledWith(SID, 'one', []);
  });

  it('keeps the draft when a recalled prompt is edited', async () => {
    const t = translator();
    setup([
      t.custom('double0.session', { acpSessionId: 'a1' }),
      ...t.beginTurn('one'),
      ...t.endTurn('end_turn'),
    ]);
    const user = userEvent.setup();
    render(<ChatView sessionId={SID} active={false} />);
    const box = (await screen.findByRole('textbox', {
      name: 'Message the agent',
    })) as HTMLTextAreaElement;
    await screen.findByText('one');
    await user.click(box);
    await user.paste('my draft');
    box.setSelectionRange(0, 0);
    await user.keyboard('{ArrowUp}');
    expect(box.value).toBe('one');
    await user.paste('!');
    await user.keyboard('{ArrowDown}');
    expect(box.value).toBe('my draft');
  });

  it('Escape stops a running turn', async () => {
    const t = translator();
    const { chat } = setup([
      t.custom('double0.session', { acpSessionId: 'a1' }),
      ...t.beginTurn('long job'),
    ]);
    const user = userEvent.setup();
    render(<ChatView sessionId={SID} active={false} />);
    await screen.findByText('Working');
    await user.click(screen.getByRole('textbox', { name: 'Message the agent' }));
    await user.keyboard('{Escape}');
    expect(chat.cancel).toHaveBeenCalledWith(SID);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy());
  });

  it('attaches a pasted image when the agent takes images, and sends it with the prompt', async () => {
    const t = translator();
    const { chat } = setup([
      t.custom('double0.agent', { name: 'a', images: true }),
      t.custom('double0.session', { acpSessionId: 'a1' }),
    ]);
    render(<ChatView sessionId={SID} active={false} />);
    // The agent's capabilities come with the log - paste once it has loaded.
    await screen.findByText('Ready');
    const box = screen.getByRole('textbox', { name: 'Message the agent' });
    const file = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
    fireEvent.paste(box, { clipboardData: { files: [file], getData: () => '' } });
    expect(await screen.findByAltText('Attachment 1')).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(chat.prompt).toHaveBeenCalledWith(SID, '', [
      { mimeType: 'image/png', data: expect.any(String) },
    ]);
  });

  it('ignores pasted images for an agent that does not take them', async () => {
    const t = translator();
    setup([
      t.custom('double0.agent', { name: 'a' }),
      t.custom('double0.session', { acpSessionId: 'a1' }),
    ]);
    render(<ChatView sessionId={SID} active={false} />);
    await screen.findByText('Ready');
    const box = screen.getByRole('textbox', { name: 'Message the agent' });
    const file = new File([new Uint8Array([1])], 'shot.png', { type: 'image/png' });
    fireEvent.paste(box, { clipboardData: { files: [file], getData: () => '' } });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByAltText('Attachment 1')).toBeNull();
  });

  it('reloads the chat from its log when main says it missed events', async () => {
    const t = translator();
    const log = [t.custom('double0.session', { acpSessionId: 'a1' }), ...t.beginTurn('first')];
    const { chat, reset } = setup(log);
    render(<ChatView sessionId={SID} active={false} />);
    await screen.findByText('Working');
    // The daemon finished the turn while main's socket was down: the log has it.
    log.push(
      ...t.update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Done.' },
      }),
      ...t.endTurn('end_turn'),
    );
    reset();
    expect(await screen.findByText('Done.')).toBeTruthy();
    expect(screen.getByText('Ready')).toBeTruthy();
    expect(chat.open).toHaveBeenCalledTimes(2);
  });

  it('a reset while the first load is still in flight shows each message once', async () => {
    const t = translator();
    const log = [
      t.custom('double0.session', { acpSessionId: 'a1' }),
      ...t.beginTurn('only once'),
      ...t.endTurn('end_turn'),
    ];
    const { chat, reset } = setup(log);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    chat.open.mockImplementationOnce(async () => {
      await gate;
      return { chunks: log };
    });
    render(<ChatView sessionId={SID} active={false} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    reset();
    release();
    await screen.findByText('only once');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.getAllByText('only once')).toHaveLength(1);
  });

  it('refuses image types the agents do not take, and says so', async () => {
    const t = translator();
    setup([
      t.custom('double0.agent', { name: 'a', images: true }),
      t.custom('double0.session', { acpSessionId: 'a1' }),
    ]);
    render(<ChatView sessionId={SID} active={false} />);
    await screen.findByText('Ready');
    const box = screen.getByRole('textbox', { name: 'Message the agent' });
    const tiff = new File([new Uint8Array([1])], 'shot.tiff', { type: 'image/tiff' });
    fireEvent.paste(box, { clipboardData: { files: [tiff], getData: () => '' } });
    expect((await screen.findByRole('alert')).textContent).toMatch(/Only PNG, JPEG, GIF and WebP/);
    expect(screen.queryByAltText('Attachment 1')).toBeNull();
  });

  it('shows a start failure with the agent output', async () => {
    const t = translator();
    setup([
      t.custom('double0.starting', {}),
      t.custom('double0.error', { message: "Couldn't start the agent\n\nnpx: command not found" }),
    ]);
    render(<ChatView sessionId={SID} active={false} />);
    expect((await screen.findByRole('alert')).textContent).toContain('npx: command not found');
    expect(screen.getByText('Failed')).toBeTruthy();
  });
});

describe('ChatView of a session on a remote host', () => {
  it('says the host is away and turns the composer off - and back on once it is connected', async () => {
    const { applyHostStatuses, resetHostStatusesForTest } =
      await import('@renderer/lib/hosts/host-status');
    setup([]);
    const status = (state: 'connected' | 'unreachable') => ({
      id: 'h1',
      state,
      message: null,
      details: null,
      facts: null,
      since: null,
    });
    try {
      act(() => applyHostStatuses([status('unreachable')]));
      render(<ChatView sessionId={SID} hostId="h1" active />);
      expect(await screen.findByTestId('chat-host-away')).toHaveTextContent(
        'is unreachable - the agent keeps running there.',
      );
      expect(screen.getByRole('textbox')).toBeDisabled();
      act(() => applyHostStatuses([status('connected')]));
      await waitFor(() => expect(screen.queryByTestId('chat-host-away')).toBeNull());
    } finally {
      resetHostStatusesForTest();
    }
  });
});
