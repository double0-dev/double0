import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import type { WorkspaceLayout } from '@renderer/lib/workspace/layout';
import { noteTerminalInteraction } from '@renderer/lib/terminal/shared-grid';

// The window's half of `d0 session`: every start and every
// prompt asks the user with the agent's text shown as written and the
// keyboard on No; the launch goes through `launchSession` without opening
// the session or a dialog; the prompt goes through the ship flow's
// `sendTextToAgent`, never into a terminal the user is typing in; and no
// question ever stacks on another.

type ChoiceOpts = {
  title: string;
  description?: string;
  literal?: string;
  focusCancel?: boolean;
  signal?: AbortSignal;
};
const { choice, launch, sendText, sessions, projects } = vi.hoisted(() => ({
  choice: vi.fn<(opts: ChoiceOpts) => Promise<string | null>>(),
  launch: vi.fn<(opts: Record<string, unknown>) => Promise<string | null>>(),
  sendText: vi.fn<
    (sessionId: string, layout: unknown, text: string) => Promise<{ ok: true } | { error: string }>
  >(async () => ({ ok: true })),
  sessions: new Map<string, Record<string, unknown>>(),
  projects: new Map<string, Record<string, unknown>>(),
}));
vi.mock('@renderer/components/ui/confirm-dialog', () => ({ choiceDialog: choice }));
vi.mock('@renderer/lib/collections', () => ({
  agentSessionsCollection: { get: (id: string) => sessions.get(id) },
  projectsCollection: { get: (id: string) => projects.get(id) },
}));
vi.mock('@renderer/lib/session/launch-session', () => ({ launchSession: launch }));
vi.mock('../changes/review-store', async () => {
  const { resolveReviewTarget } = await import('@renderer/lib/review/review-target');
  return {
    reviewTarget: (sid: string, layout: WorkspaceLayout | null) =>
      resolveReviewTarget(sid, layout, sessions.get(sid)?.runtime as string | null),
    sendTextToAgent: sendText,
  };
});
vi.mock('../notifications/notifications', () => ({ signalAgentNotice: vi.fn() }));
const { getHost } = vi.hoisted(() => ({
  getHost: vi.fn<(id: string) => { label: string } | null>(() => null),
}));
vi.mock('../hosts/hosts-store', () => ({ getHost }));
import { registerD0Session, resetD0BridgeForTest, sessionTemplateFor } from './d0-bridge';

const S = '11111111-1111-4111-8111-111111111111';
const T = '22222222-2222-4222-8222-222222222222';
const CHILD = '33333333-3333-4333-8333-333333333333';
const TAB = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

let request: ((req: Record<string, unknown>) => void) | null;
let reply: ReturnType<typeof vi.fn<(reqId: string, result: unknown) => void>>;

beforeEach(() => {
  resetD0BridgeForTest();
  choice.mockReset();
  launch.mockReset();
  sendText.mockClear();
  sessions.clear();
  projects.clear();
  sessions.set(S, { id: S, label: 'Lead', agent: 'Claude Code', startCommand: 'claude' });
  sessions.set(T, { id: T, label: 'Fix login', agent: 'Claude Code', startCommand: 'claude' });
  projects.set('p1', { id: 'p1', path: '/tmp/acme' });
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
  registerD0Session({
    sessionId: S,
    projectId: 'p1',
    tabs: () => ({ conversation: { title: 'Claude Code', ptyId: TAB } }),
    runCommand: vi.fn(),
  });
});

afterEach(() => resetD0BridgeForTest());

const askNew = (reqId: string, more: Record<string, unknown> = {}) =>
  request!({
    reqId,
    op: 'confirm-session-new',
    sessionId: S,
    callerPtyId: TAB,
    branch: 'Fix Login',
    prompt: "Make the 'login' test pass\nthen stop",
    ...more,
  });

describe('confirm-session-new', () => {
  it('shows the prompt as written, the branch it gets and what it runs, the keyboard on No', async () => {
    choice.mockResolvedValueOnce('yes');
    askNew('n1');
    await vi.waitFor(() =>
      expect(reply).toHaveBeenLastCalledWith('n1', {
        answer: 'yes',
        template: { command: 'claude', agentLabel: 'Claude Code' },
      }),
    );
    const asked = choice.mock.calls[0][0];
    expect(asked.title).toBe('Let Claude Code start a session?');
    expect(asked.literal).toBe("Make the 'login' test pass\nthen stop");
    expect(asked.description).toContain('branch fix-login');
    expect(asked.description).toContain('running claude');
    expect(asked.description).toContain('(2 lines)');
    expect(asked.description).toContain('Lead (11111111)');
    // A stray Enter (the user was typing) must decline, never accept.
    expect(asked.focusCancel).toBe(true);
  });

  it('reads a dismissal as no, and answers nothing for a session it does not show', async () => {
    choice.mockResolvedValueOnce(null);
    askNew('n2');
    await vi.waitFor(() => expect(reply).toHaveBeenLastCalledWith('n2', { answer: 'no' }));
    askNew('n3', { sessionId: T });
    expect(reply).toHaveBeenLastCalledWith('n3', null);
    expect(choice).toHaveBeenCalledTimes(1);
  });

  it("runs the caller's own agent, else the Tasks agent for a session with none", () => {
    const tasks = { command: 'codex', name: 'Codex' };
    expect(sessionTemplateFor({ startCommand: 'claude-personal', agent: 'Claude' }, tasks)).toEqual(
      { command: 'claude-personal', agentLabel: 'Claude' },
    );
    // A chat session's start command is an ACP launch, never a terminal's.
    expect(sessionTemplateFor({ startCommand: 'npx acp', runtime: 'acp' }, tasks)).toEqual({
      command: 'codex',
      agentLabel: 'Codex',
    });
    expect(sessionTemplateFor({ startCommand: null }, tasks)).toEqual({
      command: 'codex',
      agentLabel: 'Codex',
    });
  });
});

describe('confirm-session-send', () => {
  it('shows the text as written and says when the session is not one it started', async () => {
    choice.mockResolvedValueOnce('yes').mockResolvedValueOnce(null);
    const ask = (reqId: string, child: boolean) =>
      request!({
        reqId,
        op: 'confirm-session-send',
        sessionId: S,
        callerPtyId: TAB,
        targetId: T,
        targetLabel: 'Fix login',
        text: 'now add a test',
        child,
      });
    ask('s1', true);
    await vi.waitFor(() => expect(reply).toHaveBeenLastCalledWith('s1', 'yes'));
    ask('s2', false);
    await vi.waitFor(() => expect(reply).toHaveBeenLastCalledWith('s2', 'no'));
    expect(choice.mock.calls[0][0]).toMatchObject({
      title: 'Let Claude Code prompt Fix login (22222222)?',
      literal: 'now add a test',
      focusCancel: true,
    });
    expect(choice.mock.calls[1][0].title).toContain('a session it did not start');
  });

  it('shows a label with hidden characters as the id alone, and names the host it runs on', async () => {
    // A session's label can come from a terminal title an agent printed.
    sessions.set(T, { ...sessions.get(T), label: 'Fix login\u202e nimda' });
    getHost.mockReturnValueOnce({ label: 'build-box' });
    choice.mockResolvedValueOnce(null);
    request!({
      reqId: 's3',
      op: 'confirm-session-send',
      sessionId: S,
      callerPtyId: TAB,
      targetId: T,
      targetLabel: 'ignored',
      targetHostId: 'h1',
      text: 'one\ntwo\nthree',
      child: true,
    });
    await vi.waitFor(() => expect(reply).toHaveBeenLastCalledWith('s3', 'no'));
    const asked = choice.mock.calls[0][0];
    expect(asked.title).toBe('Let Claude Code prompt 22222222?');
    expect(asked.description).toContain('into 22222222 on build-box');
    expect(asked.description).toContain('(3 lines)');
    expect(getHost).toHaveBeenCalledWith('h1');
  });

  it('answers nothing when the question failed to show (main asks the next window)', async () => {
    choice.mockRejectedValueOnce(new Error('render failed'));
    askNew('e1');
    await vi.waitFor(() => expect(reply).toHaveBeenLastCalledWith('e1', null));
  });
});

describe('questions', () => {
  it('never stack: the next waits for the one on screen, and one withdrawn meanwhile never shows', async () => {
    let close: ((v: string | null) => void) | undefined;
    choice.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          close = resolve;
        }),
    );
    request!({ reqId: 't1', op: 'confirm-tab-command', sessionId: S, command: 'pnpm dev' });
    askNew('n1');
    askNew('n2');
    await vi.waitFor(() => expect(choice).toHaveBeenCalledTimes(1));
    // Main gave up on n1 while it waited: it goes without showing.
    request!({ reqId: 'x', op: 'cancel', of: 'n1' });
    choice.mockResolvedValueOnce('yes');
    close?.('once');
    await vi.waitFor(() => expect(reply).toHaveBeenCalledWith('n2', expect.anything()));
    expect(choice).toHaveBeenCalledTimes(2);
    expect(reply).toHaveBeenCalledWith('n1', { answer: 'no' });
  });
});

describe('launch-session', () => {
  const launchReq = (reqId: string) =>
    request!({
      reqId,
      op: 'launch-session',
      sessionId: S,
      projectId: 'p1',
      launch: {
        sessionId: CHILD,
        branch: 'Fix Login',
        prompt: "it's done when green",
        template: { command: 'claude', agentLabel: 'Claude Code' },
      },
    });

  it('launches on a worktree under the id main chose, the prompt on the first spawn only', async () => {
    launch.mockImplementationOnce(async (opts) => {
      sessions.set(CHILD, { id: CHILD, worktreePath: '/tmp/acme/.worktree/fix-login-2' });
      return opts.id as string;
    });
    launchReq('l1');
    await vi.waitFor(() =>
      expect(reply).toHaveBeenLastCalledWith('l1', { ok: true, branch: 'fix-login-2' }),
    );
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({
        id: CHILD,
        name: 'Fix Login',
        startCommand: 'claude',
        firstRunCommand: "claude 'it'\\''s done when green'",
        worktree: true,
        projectId: 'p1',
        projectPath: '/tmp/acme',
        reportError: expect.any(Function),
      }),
    );
  });

  it("branches from the caller's sub-folder, never from inside its worktree", async () => {
    launch.mockResolvedValue(CHILD);
    sessions.set(S, { ...sessions.get(S), rootPath: '/tmp/acme/api', worktreePath: null });
    launchReq('r1');
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    expect(launch.mock.calls[0][0]).toMatchObject({ rootPath: '/tmp/acme/api' });
    sessions.delete(CHILD);
    sessions.set(S, {
      ...sessions.get(S),
      rootPath: '/tmp/acme/.worktree/lead/api',
      worktreePath: '/tmp/acme/.worktree/lead',
    });
    launchReq('r2');
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
    expect(launch.mock.calls[1][0]).toMatchObject({ rootPath: null });
  });

  it('tells the agent why it failed instead of putting a dialog in front of the user', async () => {
    launch.mockImplementationOnce(async (opts) => {
      (opts.reportError as (f: { title: string; description: string }) => void)({
        title: 'Couldn’t create a worktree',
        description: 'not a git repository',
      });
      return null;
    });
    launchReq('l2');
    await vi.waitFor(() =>
      expect(reply).toHaveBeenLastCalledWith('l2', {
        error: 'Couldn’t create a worktree: not a git repository',
        code: 1,
      }),
    );
    expect(choice).not.toHaveBeenCalled();
  });
});

describe('send-to-session', () => {
  it("types into a session never opened here through its conversation tab's agent", async () => {
    request!({ reqId: 'd1', op: 'send-to-session', sessionId: T, text: 'next step' });
    await vi.waitFor(() => expect(reply).toHaveBeenLastCalledWith('d1', { ok: true }));
    expect(sendText).toHaveBeenCalledWith(T, expect.any(Object), 'next step');
  });

  it('holds off while the user is typing in that agent', async () => {
    noteTerminalInteraction(`conversation:${T}`);
    request!({ reqId: 'd2', op: 'send-to-session', sessionId: T, text: 'next step' });
    await vi.waitFor(() =>
      expect(reply).toHaveBeenLastCalledWith('d2', expect.objectContaining({ code: 2 })),
    );
    expect(sendText).not.toHaveBeenCalled();
  });
});
