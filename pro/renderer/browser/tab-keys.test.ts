import { describe, expect, it } from 'vitest';

import { browserTabKeyAction, type TabKey } from './tab-keys';

const key = (code: string, mods: Partial<TabKey> = {}): TabKey => ({
  code,
  meta: false,
  control: false,
  shift: false,
  alt: false,
  ...mods,
});

describe('browserTabKeyAction', () => {
  it('opens dev tools on the key the toolbar names, on every platform', () => {
    // Off macOS the layer waited for Ctrl+Alt+I, which main drops as AltGr
    // typing - the toolbar's Ctrl+Shift+I did nothing on Windows and Linux.
    expect(browserTabKeyAction(key('KeyI', { control: true, shift: true }), false)).toBe(
      'devtools',
    );
    expect(browserTabKeyAction(key('KeyI', { meta: true, alt: true }), true)).toBe('devtools');
  });

  it('leaves the other platform’s dev tools key alone', () => {
    // ⇧⌘I and Ctrl+Alt+I are not dev tools; they replay to the workspace.
    expect(browserTabKeyAction(key('KeyI', { meta: true, shift: true }), true)).toBeNull();
    expect(browserTabKeyAction(key('KeyI', { control: true, alt: true }), false)).toBeNull();
  });

  it('reloads and focuses the address on the primary modifier', () => {
    expect(browserTabKeyAction(key('KeyR', { meta: true }), true)).toBe('reload');
    expect(browserTabKeyAction(key('KeyR', { control: true }), false)).toBe('reload');
    expect(browserTabKeyAction(key('KeyL', { control: true }), false)).toBe('address');
    // Ctrl on a Mac is not the primary modifier.
    expect(browserTabKeyAction(key('KeyR', { control: true }), true)).toBeNull();
    expect(browserTabKeyAction(key('KeyR', { control: true, shift: true }), false)).toBeNull();
  });
});
