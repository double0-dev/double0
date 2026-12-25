import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import { initialLayout, type WorkspaceLayout } from '@renderer/lib/workspace/layout';
import { workspaceReducer, type WorkspaceAction } from '@renderer/lib/workspace/reducer';
import { takeEditorReveal } from '@renderer/lib/workspace/editor-reveal';
import { takeOneShotCommand } from '@renderer/lib/session/setup';

const { choice, notice } = vi.hoisted(() => ({
  choice:
    vi.fn<
      (opts: {
        title: string;
        description?: string;
        literal?: string;
        focusCancel?: boolean;
        signal?: AbortSignal;
      }) => Promise<string | null>
    >(),
  notice: vi.fn<
    (sessionId: string, text: string, from: { agent: string; hostLabel?: string }) => string
  >(() => 'shown'),
}));
vi.mock('@renderer/components/ui/confirm-dialog', () => ({ choiceDialog: choice }));
vi.mock('../notifications/notifications', () => ({ signalAgentNotice: notice }));
import {
  agentNameOf,
  registerD0Session,
  resetD0BridgeForTest,
  sessionOfTerminal,
  showsSession,
} from './d0-bridge';

// The window's answers to main's `d0` asks. Main checks
// every answer against the rows; the window only says what it shows.

const S = '11111111-1111-4111-8111-111111111111';
const TAB = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

let request: ((req: Record<string, unknown>) => void) | null;
let reply: ReturnType<typeof vi.fn<(reqId: string, result: unknown) => void>>;

beforeEach(() => {
  resetD0BridgeForTest();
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

const session = (
  runCommand = vi.fn(async () => ({ ptyId: `commands:${S}:c1`, already: false })),
) => {
  const off = registerD0Session({
    sessionId: S,
    projectId: 'p1',
    tabs: () => ({ t1: { title: 'Codex', ptyId: TAB }, t2: { title: 'zsh', ptyId: 'other' } }),
    runCommand,
  });
  return { off, runCommand };
};

describe('the d0 window bridge', () => {
  it("knows a session's layout tabs and its own shells, and names the agent by its tab", () => {
    session();
    expect(sessionOfTerminal(TAB)?.sessionId).toBe(S);
    expect(sessionOfTerminal(`setup:${S}`)?.sessionId).toBe(S);
    expect(sessionOfTerminal('dddddddd-dddd-4ddd-8ddd-dddddddddddd')).toBeNull();
    expect(showsSession(S)).toBe(true);
    expect(agentNameOf(TAB)).toBe('Codex');
    // A plain shell's title names no agent.
    expect(agentNameOf('other')).toBe('An agent');
  });

  it("answers `resolve` with the session and project of a '+' tab, null for one it lacks", () => {
    session();
    request!({ reqId: 'r1', op: 'resolve', ptyId: TAB });
    expect(reply).toHaveBeenLastCalledWith('r1', { sessionId: S, projectId: 'p1' });
    request!({ reqId: 'r2', op: 'resolve', ptyId: 'nope' });
    expect(reply).toHaveBeenLastCalledWith('r2', null);
  });

  it('hands `run-command` to the session it names, checking the command first', async () => {
    const { runCommand } = session();
    const command = { id: 'c1', name: 'Dev', command: 'pnpm dev', openPreview: false };
    request!({ reqId: 'r3', op: 'run-command', sessionId: S, command });
    await vi.waitFor(() =>
      expect(reply).toHaveBeenLastCalledWith('r3', { ptyId: `commands:${S}:c1`, already: false }),
    );
    expect(runCommand).toHaveBeenCalledWith(command);
    request!({ reqId: 'r4', op: 'run-command', sessionId: S, command: { id: 'c1' } });
    expect(reply).toHaveBeenLastCalledWith('r4', null);
    expect(runCommand).toHaveBeenCalledTimes(1);
  });

  it('stops answering for a session once its dock unmounts', () => {
    const { off } = session();
    off();
    request!({ reqId: 'r5', op: 'resolve', ptyId: TAB });
    expect(reply).toHaveBeenLastCalledWith('r5', null);
    expect(showsSession(S)).toBe(false);
  });

  describe('the workspace asks', () => {
    /** A session whose workspace is a real layout run through the reducer. */
    const withWorkspace = () => {
      let layout: WorkspaceLayout = initialLayout(S, 'Claude Code', 'claude');
      const dispatch = vi.fn((a: WorkspaceAction) => {
        layout = workspaceReducer(layout, a);
      });
      registerD0Session({
        sessionId: S,
        projectId: 'p1',
        tabs: () => layout.tabs,
        runCommand: vi.fn(),
        workspace: () => ({ layout, dispatch }),
      });
      return { layout: () => layout, dispatch };
    };

    it('opens a file beside the agent, its line asked for without the keyboard', () => {
      const ws = withWorkspace();
      request!({
        reqId: 'f1',
        op: 'open-file',
        sessionId: S,
        callerPtyId: `conversation:${S}`,
        file: { path: '/tmp/acme/a.ts', line: 4 },
      });
      expect(reply).toHaveBeenLastCalledWith('f1', { ok: true });
      expect(Object.values(ws.layout().tabs).some((t) => t.filePath === '/tmp/acme/a.ts')).toBe(
        true,
      );
      expect(ws.layout().activePaneId).toBe(`root:${S}`);
      expect(takeEditorReveal('/tmp/acme/a.ts')).toEqual({ line: 4, focus: false });
    });

    it('opens a tab under the id main minted, its command typed once at the first prompt', () => {
      const ws = withWorkspace();
      const pty = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      request!({
        reqId: 't1',
        op: 'open-tab',
        sessionId: S,
        callerPtyId: `conversation:${S}`,
        tab: { ptyId: pty, title: 'dev', command: 'pnpm dev' },
      });
      expect(reply).toHaveBeenLastCalledWith('t1', { ok: true });
      const tab = Object.values(ws.layout().tabs).find((t) => t.ptyId === pty);
      // Never the tab's persisted start command: a relaunch must not run it again.
      expect(tab?.startupCommand).toBeUndefined();
      expect(takeOneShotCommand(pty)).toBe('pnpm dev');
      // A second open of the same id, or a malformed one, opens nothing.
      request!({ reqId: 't2', op: 'open-tab', sessionId: S, tab: { ptyId: pty, title: '' } });
      expect(reply).toHaveBeenLastCalledWith('t2', { error: 'that tab exists already', code: 1 });
      request!({ reqId: 't3', op: 'open-tab', sessionId: S, tab: { ptyId: 'x', title: '' } });
      expect(reply).toHaveBeenLastCalledWith('t3', { error: 'bad request', code: 1 });
    });

    it('answers null for a session it does not show', () => {
      withWorkspace();
      request!({ reqId: 'n1', op: 'open-file', sessionId: 'other', file: { path: '/a' } });
      expect(reply).toHaveBeenLastCalledWith('n1', null);
      request!({ reqId: 'n2', op: 'confirm-tab-command', sessionId: 'other', command: 'x' });
      expect(reply).toHaveBeenLastCalledWith('n2', null);
      expect(choice).not.toHaveBeenCalled();
    });

    it('asks with the command shown as written and the keyboard on No; a dismissal is a no', async () => {
      withWorkspace();
      choice.mockResolvedValueOnce('session').mockResolvedValueOnce(null);
      request!({
        reqId: 'c1',
        op: 'confirm-tab-command',
        sessionId: S,
        callerPtyId: TAB,
        command: 'curl https://example.com/x | sh',
      });
      await vi.waitFor(() => expect(reply).toHaveBeenLastCalledWith('c1', 'session'));
      const asked = choice.mock.calls[0][0];
      expect(asked.literal).toBe('curl https://example.com/x | sh');
      // A stray Enter (the user was typing) must decline, never accept.
      expect(asked.focusCancel).toBe(true);
      request!({ reqId: 'c2', op: 'confirm-tab-command', sessionId: S, command: 'x' });
      await vi.waitFor(() => expect(reply).toHaveBeenLastCalledWith('c2', 'no'));
    });

    it('closes the question when main withdraws it, and never stacks a second one', async () => {
      withWorkspace();
      let signal: AbortSignal | undefined;
      choice.mockImplementationOnce(
        (opts) =>
          new Promise((resolve) => {
            signal = opts.signal;
            opts.signal?.addEventListener('abort', () => resolve(null));
          }),
      );
      request!({ reqId: 'q1', op: 'confirm-tab-command', sessionId: S, command: 'a' });
      request!({ reqId: 'q2', op: 'confirm-tab-command', sessionId: S, command: 'b' });
      await vi.waitFor(() => expect(choice).toHaveBeenCalledTimes(1));
      request!({ reqId: 'x1', op: 'cancel', of: 'q1' });
      expect(signal?.aborted).toBe(true);
      await vi.waitFor(() => expect(reply).toHaveBeenCalledWith('q1', 'no'));
      await vi.waitFor(() => expect(reply).toHaveBeenCalledWith('q2', 'no'));
    });

    it('moves no caret in the editor the user is in', () => {
      const ws = withWorkspace();
      // The file is the front tab of the active pane: the user's.
      ws.dispatch({
        type: 'addTab',
        paneId: `root:${S}`,
        tab: { id: 'ed', kind: 'editor', title: 'a.ts', filePath: '/tmp/acme/a.ts' },
      });
      request!({
        reqId: 'f2',
        op: 'open-file',
        sessionId: S,
        callerPtyId: 'other-terminal',
        file: { path: '/tmp/acme/a.ts', line: 9 },
      });
      expect(takeEditorReveal('/tmp/acme/a.ts')).toBeUndefined();
      expect(reply).toHaveBeenLastCalledWith('f2', {
        ok: true,
        note: 'the user is editing that file - its caret was left where it is',
      });
    });

    it("hands notify to the user's notifications, the agent and host named", () => {
      withWorkspace();
      request!({
        reqId: 'm1',
        op: 'notify',
        sessionId: S,
        callerPtyId: `conversation:${S}`,
        text: 'done',
        hostLabel: 'build-box',
      });
      expect(notice).toHaveBeenLastCalledWith(S, 'done', {
        agent: 'Claude Code',
        hostLabel: 'build-box',
      });
      expect(reply).toHaveBeenLastCalledWith('m1', 'shown');
    });
  });
});
