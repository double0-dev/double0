import { describe, expect, it } from 'vitest';
import {
  addTab,
  getPane,
  initialLayout,
  leafPanes,
  paneOf,
  type Tab,
  type WorkspaceLayout,
} from '@renderer/lib/workspace/layout';
import { workspaceReducer } from '@renderer/lib/workspace/reducer';
import { openFileActions, openKindTabActions, openTabActions } from './d0-placement';

// Where `d0 open` and `d0 tab new` put things: beside the
// agent, the active pane and the front tab of the agent's pane unchanged -
// the keyboard stays where the user (or the agent's terminal) has it.

const S = '11111111-1111-4111-8111-111111111111';
const AGENT = `conversation:${S}`;
let n = 0;
const mint = (): string => `id-${++n}`;
const apply = (layout: WorkspaceLayout, actions: ReturnType<typeof openFileActions>) =>
  actions.reduce(workspaceReducer, layout);

const front = (layout: WorkspaceLayout, paneId: string) => getPane(layout, paneId)?.activeTabId;

describe('d0 open placement', () => {
  it('splits a lone pane, showing the file there, the agent pane active and in front as before', () => {
    const before = initialLayout(S, 'Claude Code', 'claude');
    const after = apply(before, openFileActions(before, '/tmp/acme/a.ts', AGENT, mint));
    expect(leafPanes(after)).toHaveLength(2);
    const editor = Object.values(after.tabs).find((t) => t.filePath === '/tmp/acme/a.ts');
    expect(editor).toMatchObject({ kind: 'editor', title: 'a.ts' });
    const editorPane = paneOf(after, editor!.id)!;
    expect(editorPane).not.toBe(before.activePaneId);
    expect(front(after, editorPane)).toBe(editor!.id);
    expect(after.activePaneId).toBe(before.activePaneId);
    expect(front(after, before.activePaneId)).toBe('conversation');
  });

  it('uses a pane that is neither the agent’s nor the active one when there is one', () => {
    const base = initialLayout(S, 'Claude Code', 'claude');
    // Three panes: the agent's, the user's active one, a third.
    let layout = apply(base, openFileActions(base, '/tmp/acme/one.ts', AGENT, mint));
    const second = leafPanes(layout).find((p) => p.id !== base.activePaneId)!.id;
    layout = workspaceReducer(layout, { type: 'setActivePane', paneId: second });
    layout = workspaceReducer(layout, {
      type: 'splitNewTerminal',
      paneId: second,
      edge: 'bottom',
      tab: { id: 'shell', kind: 'terminal', title: 'zsh', ptyId: 'user-shell' },
      newPaneId: 'third',
      splitId: 'split-3',
    });
    layout = workspaceReducer(layout, { type: 'setActivePane', paneId: second });
    const after = apply(layout, openFileActions(layout, '/tmp/acme/two.ts', AGENT, mint));
    const editor = Object.values(after.tabs).find((t) => t.filePath === '/tmp/acme/two.ts')!;
    expect(paneOf(after, editor.id)).toBe('third');
    expect(after.activePaneId).toBe(second);
    expect(front(after, second)).toBe(front(layout, second));
  });

  it("keeps the user's active pane when the agent's pane is another one and there is no third", () => {
    // Two panes: the agent's (A) and the user's own shell, where they type (B).
    const base = initialLayout(S, 'Claude Code', 'claude');
    const a = base.activePaneId;
    const layout = workspaceReducer(base, {
      type: 'splitNewTerminal',
      paneId: a,
      edge: 'right',
      tab: { id: 'shell', kind: 'terminal', title: 'zsh', ptyId: 'user-shell' },
      newPaneId: 'b',
      splitId: 'split-b',
    });
    expect(layout.activePaneId).toBe('b');
    const after = apply(layout, openFileActions(layout, '/tmp/acme/c.ts', AGENT, mint));
    const editor = Object.values(after.tabs).find((t) => t.filePath === '/tmp/acme/c.ts')!;
    expect([a, 'b']).not.toContain(paneOf(after, editor.id));
    expect(after.activePaneId).toBe('b');
    expect(front(after, a)).toBe('conversation');
    expect(front(after, 'b')).toBe('shell');
    // A tab opened for the agent lands behind its terminal; the user's pane stays active.
    const tabbed = apply(layout, openTabActions(layout, { ptyId: 'p9', title: 'x' }, AGENT, mint));
    expect(tabbed.activePaneId).toBe('b');
    expect(front(tabbed, a)).toBe('conversation');
  });

  it('shows a file already open elsewhere where it is, without moving the active pane', () => {
    const base = initialLayout(S, 'Claude Code', 'claude');
    let layout = apply(base, openFileActions(base, '/tmp/acme/a.ts', AGENT, mint));
    const other = leafPanes(layout).find((p) => p.id !== base.activePaneId)!.id;
    layout = addTab(layout, other, { id: 'b', kind: 'editor', title: 'b.ts', filePath: '/tmp/b' });
    layout = workspaceReducer(layout, { type: 'setActivePane', paneId: base.activePaneId });
    const actions = openFileActions(layout, '/tmp/acme/a.ts', AGENT, mint);
    expect(actions.map((a) => a.type)).toEqual(['showTab']);
    const after = apply(layout, actions);
    const editor = Object.values(after.tabs).find((t) => t.filePath === '/tmp/acme/a.ts')!;
    expect(front(after, other)).toBe(editor.id);
    expect(after.activePaneId).toBe(base.activePaneId);
  });

  it('splits out a file open behind the agent’s terminal instead of hiding the terminal', () => {
    let layout = initialLayout(S, 'Claude Code', 'claude');
    const pane = layout.activePaneId;
    layout = addTab(layout, pane, { id: 'ed', kind: 'editor', title: 'a.ts', filePath: '/x/a.ts' });
    layout = workspaceReducer(layout, {
      type: 'setActiveTab',
      paneId: pane,
      tabId: 'conversation',
    });
    const after = apply(layout, openFileActions(layout, '/x/a.ts', AGENT, mint));
    expect(front(after, pane)).toBe('conversation');
    expect(paneOf(after, 'ed')).not.toBe(pane);
    expect(after.activePaneId).toBe(pane);
  });
});

describe('d0 tab new placement', () => {
  it('adds the tab behind the agent’s terminal, nothing brought to the front', () => {
    const before = initialLayout(S, 'Claude Code', 'claude');
    const after = apply(
      before,
      openTabActions(before, { ptyId: 'new-pty', title: 'pnpm dev' }, AGENT, mint),
    );
    const tab = Object.values(after.tabs).find((t) => t.ptyId === 'new-pty');
    expect(tab).toMatchObject({ kind: 'terminal', title: 'pnpm dev' });
    expect(tab?.startupCommand).toBeUndefined();
    expect(paneOf(after, tab!.id)).toBe(before.activePaneId);
    expect(front(after, before.activePaneId)).toBe('conversation');
    expect(after.activePaneId).toBe(before.activePaneId);
  });

  it('uses the active pane for a caller with no tab in the layout (a dock shell, a chat)', () => {
    const before = initialLayout(S, 'Claude Code', 'claude');
    const after = apply(
      before,
      openTabActions(before, { ptyId: 'p2', title: '' }, `commands:${S}:c1`, mint),
    );
    expect(Object.values(after.tabs).find((t) => t.ptyId === 'p2')?.title).toBe('Terminal');
    expect(front(after, before.activePaneId)).toBe('conversation');
  });
});

describe('d0 kind tab placement', () => {
  const deviceTab = (id: string) => ({ id, kind: 'device', title: 'Device' }) as unknown as Tab;

  it("adds the tab last in the agent's pane, its terminal kept in front and the pane kept active", () => {
    const before = initialLayout(S, 'Claude Code', 'claude');
    const after = apply(before, openKindTabActions(before, deviceTab('dev-1'), AGENT));
    expect(paneOf(after, 'dev-1')).toBe(before.activePaneId);
    expect(getPane(after, before.activePaneId)?.tabs.at(-1)).toBe('dev-1');
    expect(front(after, before.activePaneId)).toBe('conversation');
    expect(after.activePaneId).toBe(before.activePaneId);
  });

  it("keeps the user's active pane when the agent sits in another one", () => {
    // The user works in a second pane; the agent's verb must not pull them back.
    const base = initialLayout(S, 'Claude Code', 'claude');
    let layout = apply(base, openFileActions(base, '/tmp/acme/one.ts', AGENT, mint));
    const userPane = leafPanes(layout).find((p) => p.id !== base.activePaneId)!.id;
    layout = workspaceReducer(layout, { type: 'setActivePane', paneId: userPane });
    const userFront = front(layout, userPane);
    const after = apply(layout, openKindTabActions(layout, deviceTab('dev-2'), AGENT));
    expect(paneOf(after, 'dev-2')).toBe(base.activePaneId);
    expect(after.activePaneId).toBe(userPane);
    expect(front(after, userPane)).toBe(userFront);
    expect(front(after, base.activePaneId)).toBe('conversation');
  });

  it('uses the active pane for a caller with no tab in the layout', () => {
    const before = initialLayout(S, 'Claude Code', 'claude');
    const after = apply(before, openKindTabActions(before, deviceTab('dev-3'), 'chat:x'));
    expect(paneOf(after, 'dev-3')).toBe(before.activePaneId);
    expect(front(after, before.activePaneId)).toBe('conversation');
  });
});
