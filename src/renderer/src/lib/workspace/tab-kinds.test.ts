import { afterEach, describe, expect, it } from 'vitest';
import { initialLayout } from '@renderer/lib/workspace/layout';
import { workspaceReducer } from '@renderer/lib/workspace/reducer';
import {
  installRendererExtension,
  resetRendererExtensionForTest,
} from '@renderer/lib/extension/registry';
import type { BrowserSlot, ExtensionTabKind, SessionViewSlot } from '@renderer/lib/extension/types';
import {
  CORE_TAB_KINDS,
  extensionTabKind,
  isPageTabKind,
  rendersTabKind,
  showsView,
} from './tab-kinds';

afterEach(() => resetRendererExtensionForTest());

describe('rendersTabKind', () => {
  it('renders every kind an app without extensions has today', () => {
    // A kind leaves this list only when it moves to an extension.
    expect([...CORE_TAB_KINDS].sort()).toEqual(['conversation', 'editor', 'terminal'].sort());
    for (const kind of CORE_TAB_KINDS) expect(rendersTabKind(kind)).toBe(true);
  });

  it('renders page tabs only where an extension registered their kind', () => {
    // A layout written by a build with page tabs keeps them in a build
    // without - they show the placeholder. `webpage` stands for its kind.
    expect(rendersTabKind('webpage')).toBe(false);
    installRendererExtension({
      railTools: [],
      browser: { tabKind: 'webpage' } as BrowserSlot,
    });
    expect(rendersTabKind('webpage')).toBe(true);
  });

  it("renders a view's tabs, and shows a tab in it, only with the session-view slot", () => {
    // A tab a build with the view saved in it shows its terminal in a build
    // without it - which then takes the keys. `gadget` stands for any view.
    expect(rendersTabKind('gadget')).toBe(false);
    expect(showsView({ view: 'gadget' })).toBe(false);
    installRendererExtension({
      railTools: [],
      sessionView: { view: 'gadget' } as SessionViewSlot,
    });
    expect(rendersTabKind('gadget')).toBe(true);
    expect(showsView({ view: 'gadget' })).toBe(true);
    expect(showsView({ view: undefined })).toBe(false);
    // Another view's tab is not this one's.
    expect(showsView({ view: 'other' })).toBe(false);
  });

  it("renders an extension's own tab kinds only once it registers them", () => {
    // A layout saved by a build with the kind keeps its tab in a build
    // without; that build shows the placeholder. `gadget` stands for any kind.
    expect(rendersTabKind('gadget')).toBe(false);
    expect(extensionTabKind('gadget')).toBeUndefined();
    const gadget = { kind: 'gadget', label: 'Gadget' } as ExtensionTabKind;
    installRendererExtension({ railTools: [], tabKinds: [gadget] });
    expect(rendersTabKind('gadget')).toBe(true);
    expect(extensionTabKind('gadget')).toBe(gadget);
    // Another kind is still unknown, and a registered kind is no page tab.
    expect(rendersTabKind('widget')).toBe(false);
    expect(extensionTabKind('widget')).toBeUndefined();
    expect(isPageTabKind('gadget')).toBe(false);
  });

  it("names an extension kind's tab, and leaves every other tab's title alone", () => {
    // The kind's layer knows what the tab shows; shell, editor and page tabs
    // name themselves and must not be renamed through this.
    installRendererExtension({
      railTools: [],
      tabKinds: [{ kind: 'gadget', label: 'Gadget' } as ExtensionTabKind],
    });
    const base = initialLayout('pty-1');
    const pane = base.activePaneId;
    let layout = workspaceReducer(base, {
      type: 'addTab',
      paneId: pane,
      tab: { id: 'g1', kind: 'gadget', title: 'Gadget' },
    });
    layout = workspaceReducer(layout, { type: 'setTabTitle', tabId: 'g1', title: '  Acme one ' });
    expect(layout.tabs.g1.title).toBe('Acme one');
    // An empty title keeps the old one; the same title is no new layout.
    expect(workspaceReducer(layout, { type: 'setTabTitle', tabId: 'g1', title: ' ' })).toBe(layout);
    expect(workspaceReducer(layout, { type: 'setTabTitle', tabId: 'g1', title: 'Acme one' })).toBe(
      layout,
    );
    const shellTab = Object.values(layout.tabs).find((t) => t.kind !== 'gadget');
    expect(shellTab).toBeDefined();
    expect(
      workspaceReducer(layout, { type: 'setTabTitle', tabId: shellTab!.id, title: 'Renamed' }),
    ).toBe(layout);
  });

  it('does not render a kind it has never heard of', () => {
    expect(rendersTabKind('canvas')).toBe(false);
    expect(rendersTabKind('')).toBe(false);
  });
});
