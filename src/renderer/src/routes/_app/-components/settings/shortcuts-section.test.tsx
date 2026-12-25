import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ShortcutsSettingsSection } from './shortcuts-section';
import { getKeymap, resetAll } from '@renderer/lib/settings/keyboard-shortcuts';

afterEach(() => {
  cleanup();
  resetAll();
});

describe('ShortcutsSettingsSection capture', () => {
  it('rebinds the clicked command to the next key', () => {
    render(<ShortcutsSettingsSection />);
    // The first command row (a div with role=button) starts a capture.
    const row = screen.getAllByRole('button').find((b) => b.tagName === 'DIV')!;
    fireEvent.click(row);
    const before = JSON.stringify(getKeymap());
    const after = new KeyboardEvent('keydown', {
      code: 'KeyJ',
      key: 'j',
      ctrlKey: true,
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(true);
    expect(JSON.stringify(getKeymap())).not.toBe(before);
  });
});
