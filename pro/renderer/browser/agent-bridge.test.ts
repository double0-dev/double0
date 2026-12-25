import { describe, expect, it, vi } from 'vitest';

type Req = {
  reqId: string;
  op: 'tabs' | 'open' | 'show' | 'focus';
  ptyId: string;
  url?: string;
  newTab?: boolean;
  tabId?: string;
};
let handler: ((r: Req) => void) | null = null;
const agentReply = vi.fn();
const show = vi.fn();
(window as unknown as { api: unknown }).api = {
  browser: {
    onAgentRequest: (cb: (r: Req) => void) => ((handler = cb), () => {}),
    agentReply,
  },
};

const { agentNameFor, devicePresetFor, registerSessionBrowsers, sessionOfPty } =
  await import('./agent-bridge');

describe('sessionOfPty', () => {
  it('reads the session out of eager and dock shell ids', () => {
    expect(sessionOfPty('conversation:s1')).toBe('s1');
    expect(sessionOfPty('setup:s1')).toBe('s1');
    expect(sessionOfPty('commands:s1:dev')).toBe('s1');
    expect(sessionOfPty('chat:s1')).toBe('s1');
    expect(sessionOfPty('0f8c2e1a-tab')).toBeNull();
  });
});

describe('the agent bridge', () => {
  it('answers for the session that owns the terminal, and only it', async () => {
    const off = registerSessionBrowsers({
      sessionId: 's1',
      ownsPty: (p) => p === 'pty-a',
      tabs: () => [
        { tabId: 't1', guestId: 7, url: 'http://localhost:5173', title: 'App', shown: true },
      ],
      open: async () => ({ tabId: 't2', guestId: 8 }),
      show,
      close: vi.fn(),
      policy: () => ({ agents: true, eval: false }),
      device: () => ({ label: 'iPhone 15' }),
      agentName: () => 'Claude Code',
      ptyIds: () => ['pty-a', 'pty-b'],
    });
    handler!({ reqId: 'r1', op: 'tabs', ptyId: 'pty-a' });
    // The policy is read once the project's settings are loaded: the reply follows.
    await vi.waitFor(() =>
      expect(agentReply).toHaveBeenLastCalledWith('r1', {
        sessionId: 's1',
        tabs: [
          { tabId: 't1', guestId: 7, url: 'http://localhost:5173', title: 'App', shown: true },
        ],
        policy: { agents: true, eval: false },
        // Main checks which of the session's terminals announced a host port.
        ptyIds: ['pty-a', 'pty-b'],
      }),
    );
    handler!({ reqId: 'r2', op: 'tabs', ptyId: 'pty-other' });
    expect(agentReply).toHaveBeenLastCalledWith('r2', null);
    handler!({ reqId: 'r3', op: 'open', ptyId: 'pty-a', url: 'http://localhost:5173' });
    await vi.waitFor(() =>
      expect(agentReply).toHaveBeenLastCalledWith('r3', { tabId: 't2', guestId: 8 }),
    );
    handler!({ reqId: 'r5', op: 'show' as never, ptyId: 'pty-a', tabId: 't1' } as never);
    expect(show).toHaveBeenCalledWith('t1');
    off();
    handler!({ reqId: 'r4', op: 'open', ptyId: 'pty-a', url: 'x' });
    expect(agentReply).toHaveBeenLastCalledWith('r4', {
      error: "this terminal's session is not open in this window",
    });
  });
});

describe('the agent bridge - policy', () => {
  // A settings read that fails must not fall back to the defaults, which let
  // agents drive the browser.
  it('allows nothing when the settings cannot be read', async () => {
    const off = registerSessionBrowsers({
      sessionId: 's1',
      ownsPty: (p) => p === 'pty-a',
      tabs: () => [],
      open: async () => ({ tabId: 't2', guestId: 8 }),
      show,
      close: vi.fn(),
      policy: () => Promise.reject(new Error('db gone')),
      device: () => ({ label: 'iPhone 15' }),
      agentName: () => 'Claude Code',
    });
    handler!({ reqId: 'p1', op: 'tabs', ptyId: 'pty-a' });
    await vi.waitFor(() =>
      expect(agentReply).toHaveBeenLastCalledWith(
        'p1',
        expect.objectContaining({ policy: { agents: false, eval: false } }),
      ),
    );
    off();
  });
});

describe('agentNameFor', () => {
  const tabs = {
    conversation: { title: 'Claude Code', ptyId: 'conversation:s1' },
    t2: { title: 'Terminal 2', ptyId: 'pty-2' },
    t3: { title: 'Codex', ptyId: 'pty-3' },
  };
  it("is the terminal tab's name, the conversation's for dock shells, never a shell's", () => {
    expect(agentNameFor(tabs, 'pty-3')).toBe('Codex');
    expect(agentNameFor(tabs, 'commands:s1:dev')).toBe('Claude Code');
    expect(agentNameFor(tabs, 'pty-2')).toBe('An agent');
    expect(agentNameFor(tabs, 'pty-9')).toBe('An agent');
  });
});

describe('devicePresetFor', () => {
  it('finds a preset by id or name, and off', () => {
    expect(devicePresetFor('iPhone 15')).toEqual({ id: 'iphone-15', label: 'iPhone 15' });
    expect(devicePresetFor('iphone15')).toEqual({ id: 'iphone-15', label: 'iPhone 15' });
    expect(devicePresetFor('pixel-8')?.label).toBe('Pixel 8');
    expect(devicePresetFor('off')).toEqual({ id: null, label: 'Responsive' });
    expect(devicePresetFor('toaster')).toBeNull();
  });
});

describe('the agent bridge - the keyboard', () => {
  // A key press reaches the page only while the page holds the WINDOW's
  // focus. Main used to get it there with the guest's webContents.focus(),
  // which on macOS and Linux raises the window and activates the app over
  // whatever the user works in; the window now focuses the tab's <webview>
  // element itself, which never leaves the window.
  it("moves the keyboard onto a key press's page inside the window, and back", async () => {
    const { registerBrowserTab } = await import('./tabs');
    const input = document.createElement('input');
    const page = document.createElement('webview');
    page.tabIndex = 0;
    document.body.append(input, page);
    const windowFocus = vi.spyOn(window, 'focus').mockImplementation(() => {});
    const off = registerBrowserTab('t1', {
      navigate: () => {},
      guestId: () => 7,
      togglePick: () => {},
      reload: () => {},
      focusAddress: () => {},
      focusPage: () => page.focus(),
      setDevice: () => {},
    });
    try {
      input.focus();
      // A click's borrow names no tab: its mouse press moves the focus.
      handler!({ reqId: 'p0', op: 'focus', ptyId: 'pty-a', mode: 'save' } as never);
      expect(document.activeElement).toBe(input);
      handler!({ reqId: 'p1', op: 'focus', ptyId: 'pty-a', mode: 'save', tabId: 't1' } as never);
      expect(document.activeElement).toBe(page);
      // Answered only after the page holds the focus: main sends the keys next.
      expect(agentReply).toHaveBeenLastCalledWith('p1', true);
      handler!({ reqId: 'p2', op: 'focus', ptyId: 'pty-a', mode: 'restore' } as never);
      expect(document.activeElement).toBe(input);
      // A tab that is gone: nothing to focus, still answered.
      handler!({ reqId: 'p3', op: 'focus', ptyId: 'pty-a', mode: 'save', tabId: 'nope' } as never);
      expect(document.activeElement).toBe(input);
      expect(agentReply).toHaveBeenLastCalledWith('p3', true);
      handler!({ reqId: 'p4', op: 'focus', ptyId: 'pty-a', mode: 'restore' } as never);
      expect(windowFocus).not.toHaveBeenCalled();
    } finally {
      vi.clearAllTimers();
      off();
      windowFocus.mockRestore();
      input.remove();
      page.remove();
    }
  });

  // `d0 browser click e1 && d0 browser press Enter`: the click's late check
  // fired between the press's own guest.focus() and its keys, put the
  // terminal back in front, and Enter went to the terminal.
  it("cancels the previous command's late hand-back checks when the next one borrows", () => {
    vi.useFakeTimers();
    try {
      const input = document.createElement('input');
      const page = document.createElement('webview');
      page.tabIndex = 0;
      document.body.append(input, page);
      input.focus();
      handler!({ reqId: 'k1', op: 'focus', ptyId: 'pty-a', mode: 'save' } as never);
      handler!({ reqId: 'k2', op: 'focus', ptyId: 'pty-a', mode: 'restore' } as never);
      // The next command borrows, and the page takes the keyboard for its key.
      handler!({ reqId: 'k3', op: 'focus', ptyId: 'pty-a', mode: 'save' } as never);
      page.focus();
      vi.advanceTimersByTime(600);
      expect(document.activeElement).toBe(page);
      // Its own restore still hands it back.
      handler!({ reqId: 'k4', op: 'focus', ptyId: 'pty-a', mode: 'restore' } as never);
      expect(document.activeElement).toBe(input);
      input.remove();
      page.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});
