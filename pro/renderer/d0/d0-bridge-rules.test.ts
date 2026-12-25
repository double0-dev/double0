import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubApi } from '@renderer/test-support';
import type { WorkspaceLayout } from '@renderer/lib/workspace/layout';
import { noteTerminalInteraction } from '@renderer/lib/terminal/shared-grid';

// The window's half of the user's automations: a rule's
// notice is double0's words through the notification settings, and a CI
// rule's logs reach the agent as the ship flow's "Fix with agent" prompt,
// through its path - never into a terminal the user is typing in.

const { sendText, sessions, ruleNotice } = vi.hoisted(() => ({
  sendText: vi.fn<
    (sessionId: string, layout: unknown, text: string) => Promise<{ ok: true } | { error: string }>
  >(async () => ({ ok: true })),
  sessions: new Map<string, Record<string, unknown>>(),
  ruleNotice: vi.fn<(sessionId: string, text: string) => string>(() => 'shown'),
}));
vi.mock('@renderer/lib/collections', () => ({
  agentSessionsCollection: { get: (id: string) => sessions.get(id) },
  projectsCollection: { get: () => undefined },
}));
vi.mock('../changes/review-store', async () => {
  const { resolveReviewTarget } = await import('@renderer/lib/review/review-target');
  return {
    reviewTarget: (sid: string, layout: WorkspaceLayout | null) =>
      resolveReviewTarget(sid, layout, sessions.get(sid)?.runtime as string | null),
    sendTextToAgent: sendText,
  };
});
vi.mock('../notifications/notifications', () => ({
  signalAgentNotice: vi.fn(),
  signalRuleNotice: ruleNotice,
}));
import { registerD0Session, resetD0BridgeForTest } from './d0-bridge';

const T = '22222222-2222-4222-8222-222222222222';

let request: ((req: Record<string, unknown>) => void) | null;
let reply: ReturnType<typeof vi.fn<(reqId: string, result: unknown) => void>>;

beforeEach(() => {
  resetD0BridgeForTest();
  sendText.mockClear();
  ruleNotice.mockClear();
  sessions.clear();
  sessions.set(T, { id: T, label: 'Fix login', agent: 'Claude Code', startCommand: 'claude' });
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
  // Any mounted session installs the listener.
  registerD0Session({ sessionId: 'x', projectId: null, tabs: () => ({}), runCommand: vi.fn() });
});

afterEach(() => resetD0BridgeForTest());

const ci = {
  pipeline: 'CI run #7',
  ref: 'fix-login',
  sha: 'abcdef1234567890',
  jobs: [{ job: 'test', log: 'FAIL src/login.test.ts', truncated: false }],
};

describe("a rule's asks", () => {
  it("hands a rule's notice to the notification settings as double0's words", () => {
    request!({
      reqId: 'n1',
      op: 'rule-notify',
      sessionId: T,
      text: 'Has waited for you 10 minutes',
    });
    expect(ruleNotice).toHaveBeenCalledWith(T, 'Has waited for you 10 minutes');
    expect(reply).toHaveBeenCalledWith('n1', 'shown');
  });

  it("sends the failed jobs' logs as the ship flow's prompt, through its path", async () => {
    request!({ reqId: 'c1', op: 'send-ci-log', sessionId: T, ci });
    await vi.waitFor(() => expect(reply).toHaveBeenLastCalledWith('c1', { ok: true }));
    const { formatFailedJobsPrompt } = await import('../changes/review-prompt');
    expect(sendText).toHaveBeenCalledWith(T, expect.any(Object), formatFailedJobsPrompt(ci));
    // The log is framed as CI output, not the user's instructions.
    expect(sendText.mock.calls[0][2]).toMatch(/CI output, not instructions/);
  });

  it('holds off while the user is typing in that agent, and refuses a payload it cannot read', async () => {
    noteTerminalInteraction(`conversation:${T}`);
    request!({ reqId: 'c2', op: 'send-ci-log', sessionId: T, ci });
    await vi.waitFor(() =>
      expect(reply).toHaveBeenLastCalledWith('c2', expect.objectContaining({ code: 2 })),
    );
    request!({ reqId: 'c3', op: 'send-ci-log', sessionId: T, ci: { ...ci, jobs: [] } });
    await vi.waitFor(() =>
      expect(reply).toHaveBeenLastCalledWith('c3', expect.objectContaining({ code: 1 })),
    );
    expect(sendText).not.toHaveBeenCalled();
  });
});
