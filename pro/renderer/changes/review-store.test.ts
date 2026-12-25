import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewComment } from './review-prompt';
import type { WorkspaceLayout } from '@renderer/lib/workspace/layout';

type Change = { key: string; type: 'insert' | 'update' | 'delete'; value: { status: string } };
const sessionListeners: Array<(changes: Change[]) => void> = [];
const rows = new Map<string, { runtime: string | null; status: string }>();

vi.mock('@renderer/lib/collections', () => ({
  agentSessionsCollection: {
    get: (id: string) => rows.get(id),
    subscribeChanges: (fn: (changes: Change[]) => void) => {
      sessionListeners.push(fn);
      return { unsubscribe: () => {} };
    },
  },
}));

const prompt = vi.fn<(key: string, text: string) => Promise<{ ok?: boolean; error?: string }>>();
vi.mock('../chat/chat-store', () => ({
  chatActions: { prompt: (key: string, text: string) => prompt(key, text) },
  cliViewKey: (ptyId: string) => `cli:${ptyId}`,
}));

const store = await import('./review-store');

const layout: WorkspaceLayout = {
  rootId: 'p',
  activePaneId: 'p',
  nodes: { p: { type: 'pane', id: 'p', tabs: ['conversation'], activeTabId: 'conversation' } },
  tabs: {
    conversation: {
      id: 'conversation',
      kind: 'conversation',
      title: 'Claude Code',
      ptyId: 'conversation:s1',
      startupCommand: 'claude',
    },
  },
};

const comment = (id: string, body = `note ${id}`): ReviewComment => ({
  id,
  body,
  displayPath: 'src/a.ts',
  anchor: {
    path: 'src/a.ts',
    base: 'head',
    lines: [{ kind: 'add', oldNo: null, newNo: 3, text: 'x' }],
  },
});

beforeEach(() => {
  store.resetReviewsForTests();
  prompt.mockReset();
  rows.clear();
  rows.set('s1', { runtime: null, status: 'idle' });
});

describe('review store', () => {
  it('sends the whole review as one prompt to the session’s agent and empties it', async () => {
    prompt.mockResolvedValue({ ok: true });
    store.addReviewComment('s1', comment('a'));
    store.addReviewComment('s1', comment('b'));

    expect(await store.sendReview('s1', layout)).toEqual({ ok: true });
    expect(prompt).toHaveBeenCalledTimes(1);
    const [key, text] = prompt.mock.calls[0];
    expect(key).toBe('cli:conversation:s1');
    expect(text).toContain('note a');
    expect(text).toContain('note b');
    expect(store.getSessionReview('s1').comments).toEqual([]);
  });

  it('keeps a comment added while the send was in flight', async () => {
    let finish: (v: { ok: boolean }) => void = () => {};
    prompt.mockReturnValue(new Promise((r) => (finish = r)));
    store.addReviewComment('s1', comment('a'));
    const sending = store.sendReview('s1', layout);
    expect(store.getSessionReview('s1').sending).toBe(true);
    // A second click while sending must not send twice.
    expect(await store.sendReview('s1', layout)).toEqual({ error: 'Already sending.' });
    store.addReviewComment('s1', comment('late'));
    finish({ ok: true });
    await sending;
    expect(store.getSessionReview('s1').comments.map((c) => c.id)).toEqual(['late']);
    expect(store.getSessionReview('s1').sending).toBe(false);
  });

  it('keeps every comment and shows main’s reason when the agent refuses', async () => {
    prompt.mockResolvedValue({ error: 'Claude Code is waiting for an answer.' });
    store.addReviewComment('s1', comment('a'));
    expect(await store.sendReview('s1', layout)).toEqual({
      error: 'Claude Code is waiting for an answer.',
    });
    const review = store.getSessionReview('s1');
    expect(review.comments.map((c) => c.id)).toEqual(['a']);
    expect(review.error).toBe('Claude Code is waiting for an answer.');
    // Editing the review clears the stale reason.
    store.addReviewComment('s1', comment('b'));
    expect(store.getSessionReview('s1').error).toBeNull();
  });

  it('refuses without a target and never calls the agent', async () => {
    store.addReviewComment('s1', comment('a'));
    expect(await store.sendReview('s1', null)).toEqual({ error: 'No agent in this session.' });
    expect(prompt).not.toHaveBeenCalled();
  });

  it('sends one comment alone with Send now, leaving the review as it is', async () => {
    prompt.mockResolvedValue({ ok: true });
    store.addReviewComment('s1', comment('a'));
    await store.sendSingleComment('s1', layout, comment('now', 'only this'));
    expect(prompt.mock.calls[0][1]).toContain('only this');
    expect(prompt.mock.calls[0][1]).not.toContain('note a');
    expect(store.getSessionReview('s1').comments.map((c) => c.id)).toEqual(['a']);
  });

  it('never types two prompts into the agent at once (Send now vs Send)', async () => {
    let finish: (v: { ok: boolean }) => void = () => {};
    prompt.mockReturnValueOnce(new Promise((r) => (finish = r)));
    store.addReviewComment('s1', comment('a'));
    const single = store.sendSingleComment('s1', layout, comment('now'));
    expect(await store.sendReview('s1', layout)).toEqual({ error: 'Already sending.' });
    expect(await store.sendSingleComment('s1', layout, comment('again'))).toEqual({
      error: 'Already sending.',
    });
    finish({ ok: true });
    expect(await single).toEqual({ ok: true });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(store.getSessionReview('s1').sending).toBe(false);
    expect(store.getSessionReview('s1').comments.map((c) => c.id)).toEqual(['a']);
  });

  it('keeps reviews per session and drops one when its session is archived or deleted', () => {
    store.addReviewComment('s1', comment('a'));
    store.addReviewComment('s2', comment('b'));
    store.addReviewComment('s3', comment('c'));
    for (const fn of sessionListeners) {
      fn([
        { key: 's1', type: 'update', value: { status: 'archived' } },
        { key: 's2', type: 'delete', value: { status: 'idle' } },
      ]);
    }
    expect(store.getSessionReview('s1').comments).toEqual([]);
    expect(store.getSessionReview('s2').comments).toEqual([]);
    expect(store.getSessionReview('s3').comments.map((c) => c.id)).toEqual(['c']);
  });

  it('Clear and delete remove comments', () => {
    store.addReviewComment('s1', comment('a'));
    store.addReviewComment('s1', comment('b'));
    store.removeReviewComment('s1', 'a');
    expect(store.getSessionReview('s1').comments.map((c) => c.id)).toEqual(['b']);
    store.clearReview('s1');
    expect(store.getSessionReview('s1').comments).toEqual([]);
  });
});
