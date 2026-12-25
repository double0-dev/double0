import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceLayout } from '@renderer/lib/workspace/layout';
import type { BrowserReviewItem } from './element-prompt';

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

type Img = { mimeType: string; data: string };
const prompt =
  vi.fn<(key: string, text: string, images: Img[]) => Promise<{ ok?: boolean; error?: string }>>();
let acceptsImages = true;
vi.mock('../chat/chat-store', () => ({
  chatActions: { prompt: (key: string, text: string, images: Img[]) => prompt(key, text, images) },
  chatAcceptsImages: () => acceptsImages,
  cliViewKey: (ptyId: string) => `cli:${ptyId}`,
}));

const store = await import('./browser-review');

const layout: WorkspaceLayout = {
  rootId: 'p',
  activePaneId: 'p',
  nodes: { p: { type: 'pane', id: 'p', tabs: ['conversation', 'b1'], activeTabId: 'b1' } },
  tabs: {
    conversation: {
      id: 'conversation',
      kind: 'conversation',
      title: 'Claude Code',
      ptyId: 'conversation:s1',
      startupCommand: 'claude',
    },
    b1: { id: 'b1', kind: 'browser', title: 'Checkout', url: 'http://localhost:5173/checkout' },
  },
};

const item = (id: string, image: string | null = 'AAAA'): BrowserReviewItem => ({
  id,
  kind: 'element',
  image,
  comment: `fix ${id}`,
  element: {
    url: 'http://localhost:5173/checkout',
    title: 'Checkout',
    viewport: { width: 800, height: 600, dpr: 2, scale: 1, offsetX: 0, offsetY: 0 },
    selector: `#${id}`,
    path: [],
    tag: 'button',
    attributes: {},
    rect: { x: 0, y: 0, width: 100, height: 40 },
    styles: {},
    components: [],
  },
});

const send = () => store.sendBrowserReview('s1', layout, '/Users/emmaw/acme', { device: null });

beforeEach(() => {
  store.resetBrowserReviewsForTests();
  prompt.mockReset();
  acceptsImages = true;
  rows.clear();
  rows.set('s1', { runtime: null, status: 'idle' });
});

describe('browser review', () => {
  it('sends every item as one prompt to the conversation tab, with the images in order', async () => {
    // The browser tab is focused, so the target falls back to the session's agent tab.
    prompt.mockResolvedValue({ ok: true });
    store.addBrowserReviewItem('s1', item('a', 'IMGA'));
    store.addBrowserReviewItem('s1', item('b', 'IMGB'));
    expect(await send()).toEqual({ ok: true });
    const [key, text, images] = prompt.mock.calls[0];
    expect(key).toBe('cli:conversation:s1');
    expect(text).toContain('1. <button>');
    expect(text).toContain('→ fix a [image 1]');
    expect(text).toContain('→ fix b [image 2]');
    expect(images).toEqual([
      { mimeType: 'image/png', data: 'IMGA' },
      { mimeType: 'image/png', data: 'IMGB' },
    ]);
    expect(store.getBrowserReview('s1').items).toEqual([]);
  });

  it('keeps an item added while the send was in flight', async () => {
    let finish!: (v: { ok: boolean }) => void;
    prompt.mockReturnValue(new Promise((r) => (finish = r)));
    store.addBrowserReviewItem('s1', item('a'));
    const sending = send();
    expect(store.getBrowserReview('s1').sending).toBe(true);
    expect(await send()).toEqual({ error: 'Already sending.' });
    store.addBrowserReviewItem('s1', item('late'));
    finish({ ok: true });
    await sending;
    expect(store.getBrowserReview('s1').items.map((i) => i.id)).toEqual(['late']);
  });

  it("keeps the review and shows main's reason when the agent refuses", async () => {
    prompt.mockResolvedValue({ error: 'Claude Code is waiting on you - answer it first' });
    store.addBrowserReviewItem('s1', item('a'));
    expect(await send()).toEqual({ error: 'Claude Code is waiting on you - answer it first' });
    expect(store.getBrowserReview('s1')).toMatchObject({
      sending: false,
      error: 'Claude Code is waiting on you - answer it first',
    });
    expect(store.getBrowserReview('s1').items).toHaveLength(1);
  });

  it('drops the images and their notes for an agent that takes none', async () => {
    acceptsImages = false;
    prompt.mockResolvedValue({ ok: true });
    store.addBrowserReviewItem('s1', item('a'));
    await send();
    const [, text, images] = prompt.mock.calls[0];
    expect(images).toEqual([]);
    expect(text).not.toContain('[image');
  });

  it('sends the text alone when an agent of unknown support turns the images down', async () => {
    prompt
      .mockRejectedValueOnce(new Error("This agent doesn't accept images."))
      .mockResolvedValueOnce({ ok: true });
    store.addBrowserReviewItem('s1', item('a'));
    expect(await send()).toEqual({ ok: true });
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(prompt.mock.calls[0][2]).toHaveLength(1);
    const [, text, images] = prompt.mock.calls[1];
    expect(images).toEqual([]);
    expect(text).not.toContain('[image');
  });

  it('refuses more screenshots than one prompt can carry', async () => {
    for (let i = 0; i < 9; i++) store.addBrowserReviewItem('s1', item(`i${i}`));
    expect(await send()).toEqual({ error: 'At most 8 screenshots per send.' });
    expect(prompt).not.toHaveBeenCalled();
  });

  it('reports a session with no agent', async () => {
    store.addBrowserReviewItem('s1', item('a'));
    const empty: WorkspaceLayout = { ...layout, tabs: { b1: layout.tabs.b1 } };
    expect(await store.sendBrowserReview('s1', empty, null, { device: null })).toEqual({
      error: 'No agent in this session.',
    });
  });

  it('sends one item alone without touching the review', async () => {
    prompt.mockResolvedValue({ ok: true });
    store.addBrowserReviewItem('s1', item('a'));
    expect(
      await store.sendBrowserItem('s1', layout, item('solo'), null, { device: 'iPhone 15' }),
    ).toEqual({ ok: true });
    expect(prompt.mock.calls[0][1]).toContain('(iPhone 15)');
    expect(store.getBrowserReview('s1').items.map((i) => i.id)).toEqual(['a']);
  });

  it('edits and removes items, and drops the review when the session is archived', () => {
    store.addBrowserReviewItem('s1', item('a'));
    store.addBrowserReviewItem('s1', item('b'));
    store.updateBrowserReviewComment('s1', 'a', 'new words');
    store.removeBrowserReviewItem('s1', 'b');
    expect(store.getBrowserReview('s1').items).toMatchObject([{ id: 'a', comment: 'new words' }]);
    for (const l of sessionListeners)
      l([{ key: 's1', type: 'update', value: { status: 'archived' } }]);
    expect(store.getBrowserReview('s1').items).toEqual([]);
  });
});
