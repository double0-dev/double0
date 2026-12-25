import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import {
  getPane,
  initialLayout,
  paneOf,
  type WorkspaceLayout,
} from '@renderer/lib/workspace/layout';
import { workspaceReducer, type WorkspaceAction } from '@renderer/lib/workspace/reducer';

const { choice } = vi.hoisted(() => ({
  choice:
    vi.fn<
      (opts: {
        title: string;
        description?: string;
        literal?: string;
        choices: { value: string; label: string }[];
        cancelLabel?: string;
        focusCancel?: boolean;
        signal?: AbortSignal;
      }) => Promise<string | null>
    >(),
}));
vi.mock('@renderer/components/ui/confirm-dialog', () => ({ choiceDialog: choice }));
import { registerD0Session, resetD0BridgeForTest } from './d0-bridge';
import { deviceOfTab } from '../devices/device-tabs';

// The window's half of `d0 device`: a device tab
// opened behind the agent's terminal, and the user's say before an agent
// drives a simulator or a phone. Main checks every answer; the window only
// asks and shows.

const S = '11111111-1111-4111-8111-111111111111';
const AGENT = `conversation:${S}`;
const IPHONE = 'ios:5A3F1C2E-8B4D-4E6F-9A1B-2C3D4E5F6A7B';

let request: ((req: Record<string, unknown>) => void) | null;
let reply: ReturnType<typeof vi.fn<(reqId: string, result: unknown) => void>>;

beforeEach(() => {
  resetD0BridgeForTest();
  choice.mockReset();
  request = null;
  reply = vi.fn();
  stubApi({
    d0: {
      onAgentRequest: (cb: (req: Record<string, unknown>) => void) => {
        request = cb;
        return () => {};
      },
      agentReply: reply,
    },
  });
});
afterEach(() => resetD0BridgeForTest());

/** A session whose workspace is a real layout run through the reducer. */
function withWorkspace(tabs?: () => Record<string, { title: string; ptyId?: string }>) {
  let layout: WorkspaceLayout = initialLayout(S, 'Claude Code', 'claude');
  const dispatch = vi.fn((a: WorkspaceAction) => {
    layout = workspaceReducer(layout, a);
  });
  registerD0Session({
    sessionId: S,
    projectId: 'p1',
    tabs: tabs ?? (() => layout.tabs),
    runCommand: vi.fn(),
    workspace: () => ({ layout, dispatch }),
  });
  return { layout: () => layout, dispatch };
}

/** Another session is shown, so the bridge listens - but not to `S`. */
function otherSessionOnly(): void {
  registerD0Session({
    sessionId: '22222222-2222-4222-8222-222222222222',
    projectId: 'p1',
    tabs: () => ({}),
    runCommand: vi.fn(),
    workspace: () => ({ layout: initialLayout('x', 'zsh', ''), dispatch: vi.fn() }),
  });
}

const deviceTabs = (layout: WorkspaceLayout) =>
  Object.values(layout.tabs).filter((t) => (t.kind as string) === 'device');

describe('open-device', () => {
  it("adds a device tab behind the agent's terminal and remembers its device", () => {
    const ws = withWorkspace();
    const before = ws.layout();
    request!({
      reqId: 'd1',
      op: 'open-device',
      sessionId: S,
      callerPtyId: AGENT,
      deviceId: IPHONE,
    });
    expect(reply).toHaveBeenLastCalledWith('d1', { ok: true });
    const tabs = deviceTabs(ws.layout());
    expect(tabs).toHaveLength(1);
    expect(deviceOfTab(tabs[0].id)).toBe(IPHONE);
    expect(paneOf(ws.layout(), tabs[0].id)).toBe(before.activePaneId);
    // The agent's terminal stays in front: the user's keys stay where they were.
    expect(getPane(ws.layout(), before.activePaneId)?.activeTabId).toBe('conversation');
  });

  it('does not add a second tab for a device a tab already shows', () => {
    const ws = withWorkspace();
    request!({
      reqId: 'd2',
      op: 'open-device',
      sessionId: S,
      callerPtyId: AGENT,
      deviceId: IPHONE,
    });
    const dispatched = ws.dispatch.mock.calls.length;
    request!({
      reqId: 'd3',
      op: 'open-device',
      sessionId: S,
      callerPtyId: AGENT,
      deviceId: IPHONE,
    });
    expect(reply).toHaveBeenLastCalledWith('d3', { ok: true });
    expect(deviceTabs(ws.layout())).toHaveLength(1);
    expect(ws.dispatch.mock.calls.length).toBe(dispatched);
  });

  it('refuses a malformed device id without touching the layout', () => {
    const ws = withWorkspace();
    for (const deviceId of ['tvos:x', 'ios:', 'ios:a b', `ios:${'x'.repeat(121)}`, 42, undefined]) {
      request!({ reqId: 'd4', op: 'open-device', sessionId: S, callerPtyId: AGENT, deviceId });
      expect(reply).toHaveBeenLastCalledWith('d4', { error: 'bad request', code: 1 });
    }
    expect(ws.dispatch).not.toHaveBeenCalled();
  });

  it('answers null for a session this window does not show', () => {
    otherSessionOnly();
    request!({
      reqId: 'd5',
      op: 'open-device',
      sessionId: S,
      callerPtyId: AGENT,
      deviceId: IPHONE,
    });
    expect(reply).toHaveBeenLastCalledWith('d5', null);
  });
});

describe('confirm-device', () => {
  const ask = (over: Record<string, unknown>) =>
    request!({
      reqId: 'c1',
      op: 'confirm-device',
      sessionId: S,
      callerPtyId: AGENT,
      device: { name: 'iPhone 17', physical: false },
      action: 'use',
      everyTime: false,
      ...over,
    });

  it('asks "Let <agent> use <device>?" with For this session and Once', async () => {
    withWorkspace(() => ({ conversation: { title: 'Claude Code', ptyId: AGENT } }));
    choice.mockResolvedValueOnce('session');
    ask({});
    await vi.waitFor(() => expect(reply).toHaveBeenLastCalledWith('c1', 'session'));
    const opts = choice.mock.calls[0][0];
    expect(opts.title).toBe('Let Claude Code use iPhone 17?');
    expect(opts.choices.map((c) => c.label)).toEqual(['For this session', 'Once']);
    expect(opts.cancelLabel).toBe('No');
    expect(opts.focusCancel).toBe(true);
    expect(opts.literal).toBeUndefined();
  });

  it('writes "an agent" in lower case mid-sentence when the agent has no name', async () => {
    withWorkspace(() => ({}));
    choice.mockResolvedValueOnce(null);
    ask({ callerPtyId: 'unknown-pty' });
    // A dismissed dialog is a no.
    await vi.waitFor(() => expect(reply).toHaveBeenLastCalledWith('c1', 'no'));
    expect(choice.mock.calls[0][0].title).toBe('Let an agent use iPhone 17?');
  });

  it('calls a real device "your phone"', async () => {
    withWorkspace(() => ({}));
    choice.mockResolvedValueOnce('once');
    ask({ device: { name: 'Pixel 9', physical: true } });
    await vi.waitFor(() => expect(reply).toHaveBeenLastCalledWith('c1', 'once'));
    expect(choice.mock.calls[0][0].title).toBe('Let an agent use your phone Pixel 9?');
  });

  it('offers only "Open it" for a link and shows the URL as written', async () => {
    // A link is asked about every time; "for this session" would mean any link.
    withWorkspace(() => ({}));
    choice.mockResolvedValueOnce('once');
    ask({ everyTime: true, action: 'open a link', detail: 'acme://orders/42' });
    await vi.waitFor(() => expect(reply).toHaveBeenLastCalledWith('c1', 'once'));
    const opts = choice.mock.calls[0][0];
    expect(opts.title).toBe('Let an agent open this link on iPhone 17?');
    expect(opts.choices).toEqual([{ value: 'once', label: 'Open it' }]);
    expect(opts.literal).toBe('acme://orders/42');
  });

  it('answers null when no window shows the session', () => {
    otherSessionOnly();
    ask({});
    expect(reply).toHaveBeenLastCalledWith('c1', null);
    expect(choice).not.toHaveBeenCalled();
  });
});
