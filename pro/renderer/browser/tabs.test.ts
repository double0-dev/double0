import { describe, expect, it } from 'vitest';
import {
  browserTab,
  focusedBrowserTab,
  registerBrowserTab,
  setBrowserTabFocused,
  tabOfGuest,
  type BrowserTabController,
} from './tabs';

const controller = (guest: number | null): BrowserTabController => ({
  navigate: () => {},
  guestId: () => guest,
  togglePick: () => {},
  reload: () => {},
  focusAddress: () => {},
  focusPage: () => {},
  setDevice: () => {},
});

describe('browser tab registry', () => {
  it('finds a tab by id and by its guest', () => {
    const off = registerBrowserTab('t1', controller(7));
    expect(browserTab('t1')?.guestId()).toBe(7);
    expect(tabOfGuest(7)).toBe('t1');
    expect(tabOfGuest(8)).toBeNull();
    off();
    expect(browserTab('t1')).toBeUndefined();
  });

  it('keeps a newer registration when an older one unregisters late', () => {
    const offOld = registerBrowserTab('t2', controller(1));
    const offNew = registerBrowserTab('t2', controller(2));
    offOld();
    expect(browserTab('t2')?.guestId()).toBe(2);
    offNew();
  });

  it('reports the focused tab only while it is registered', () => {
    const off = registerBrowserTab('t3', controller(3));
    setBrowserTabFocused('t3', true);
    expect(focusedBrowserTab()).toBe('t3');
    // Another tab losing focus does not clear this one.
    setBrowserTabFocused('t4', false);
    expect(focusedBrowserTab()).toBe('t3');
    off();
    expect(focusedBrowserTab()).toBeNull();
    setBrowserTabFocused('t3', false);
  });
});
