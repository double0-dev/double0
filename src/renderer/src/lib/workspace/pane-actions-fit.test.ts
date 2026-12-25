import { describe, expect, it } from 'vitest';
import { ACTION_WIDTH, fitPaneActions, TABS_ROOM } from './pane-actions-fit';

const KEYS = ['split', 'browser', 'kind:gadget', 'ide', 'changes'];
const PRIORITY = ['changes', 'split', 'browser'];
const widthFor = (actions: number): number => TABS_ROOM + 12 + actions * ACTION_WIDTH;

describe('fitPaneActions', () => {
  it('shows every action when the pane is wide enough, with no menu', () => {
    expect(fitPaneActions(KEYS, PRIORITY, widthFor(5))).toEqual({ shown: KEYS, overflow: [] });
  });

  it("keeps the session's changes and the split longest, in their own order", () => {
    // Three slots: two actions and the "more" menu.
    const r = fitPaneActions(KEYS, PRIORITY, widthFor(3));
    expect(r.shown).toEqual(['split', 'changes']);
    expect(r.overflow).toEqual(['browser', 'kind:gadget', 'ide']);
  });

  it('puts everything behind the menu when the tabs need all the room', () => {
    expect(fitPaneActions(KEYS, PRIORITY, 200)).toEqual({ shown: [], overflow: KEYS });
  });

  it('leaves the tabs what they need on one row, so they do not wrap', () => {
    // Two wide tabs need 450px: in a 560px pane two actions and the menu fit.
    const r = fitPaneActions(KEYS, PRIORITY, 560, 450);
    expect(r.shown).toEqual(['split', 'changes']);
    expect(r.overflow).toEqual(['browser', 'kind:gadget', 'ide']);
  });
});
