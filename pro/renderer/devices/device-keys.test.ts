import { describe, expect, it } from 'vitest';
import { deviceKeyAction, heldModifiers, hidUsage, type KeyLike } from './device-keys';

const key = (code: string, mods: Partial<KeyLike> = {}): KeyLike => ({
  code,
  key: '',
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

describe('hidUsage', () => {
  it('maps letters from a (0x04) to z (0x1d)', () => {
    expect(hidUsage('KeyA')).toBe(0x04);
    expect(hidUsage('KeyM')).toBe(0x10);
    expect(hidUsage('KeyZ')).toBe(0x1d);
  });

  it('maps digits 1-9 then 0, as the keyboard row runs', () => {
    expect(hidUsage('Digit1')).toBe(0x1e);
    expect(hidUsage('Digit9')).toBe(0x26);
    expect(hidUsage('Digit0')).toBe(0x27);
  });

  it('maps the arrows and editing keys', () => {
    expect(hidUsage('ArrowRight')).toBe(0x4f);
    expect(hidUsage('ArrowLeft')).toBe(0x50);
    expect(hidUsage('ArrowDown')).toBe(0x51);
    expect(hidUsage('ArrowUp')).toBe(0x52);
    expect(hidUsage('Enter')).toBe(0x28);
    expect(hidUsage('Backspace')).toBe(0x2a);
  });

  it('answers null for a key the device has no use for', () => {
    expect(hidUsage('F13')).toBeNull();
    expect(hidUsage('MediaPlayPause')).toBeNull();
    expect(hidUsage('')).toBeNull();
  });
});

describe('deviceKeyAction on macOS', () => {
  const mac = (code: string, mods: Partial<KeyLike> = {}) => deviceKeyAction(key(code, mods), true);

  it('pastes the host clipboard on Cmd+V', () => {
    expect(mac('KeyV', { metaKey: true })).toBe('paste');
    expect(mac('KeyV', { metaKey: true, shiftKey: true })).toBe('paste');
  });

  it('copies back from the device on Cmd+C and Cmd+X', () => {
    expect(mac('KeyC', { metaKey: true })).toBe('copy');
    expect(mac('KeyX', { metaKey: true })).toBe('copy');
  });

  it('sends select all and undo to the device', () => {
    expect(mac('KeyA', { metaKey: true })).toBe('device');
    expect(mac('KeyZ', { metaKey: true })).toBe('device');
    expect(mac('KeyZ', { metaKey: true, shiftKey: true })).toBe('device');
  });

  it("keeps other Cmd combos the app's", () => {
    expect(mac('KeyK', { metaKey: true })).toBe('app');
    expect(mac('KeyP', { metaKey: true, shiftKey: true })).toBe('app');
    expect(mac('KeyV', { metaKey: true, altKey: true })).toBe('app');
  });

  it('never lets the focus walk reach the device', () => {
    // Shift+Cmd+Arrow moves between panes; caught by the device it would trap focus.
    for (const code of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'])
      expect(mac(code, { metaKey: true, shiftKey: true })).toBe('app');
  });

  it('ignores a modifier pressed alone', () => {
    for (const code of ['MetaLeft', 'ShiftRight', 'ControlLeft', 'AltRight'])
      expect(mac(code, { metaKey: code.startsWith('Meta') })).toBe('ignore');
  });

  it('sends plain keys, and Ctrl combos, to the device', () => {
    expect(mac('KeyQ')).toBe('device');
    expect(mac('KeyQ', { shiftKey: true })).toBe('device');
    // Ctrl is not the primary modifier on macOS: Ctrl+A is the line start in a field.
    expect(mac('KeyA', { ctrlKey: true })).toBe('device');
  });

  it('keeps keys the device has no usage for', () => {
    expect(mac('F13')).toBe('app');
  });
});

describe('deviceKeyAction off macOS', () => {
  const pc = (code: string, mods: Partial<KeyLike> = {}) => deviceKeyAction(key(code, mods), false);

  it('reads Ctrl as the primary modifier', () => {
    expect(pc('KeyV', { ctrlKey: true })).toBe('paste');
    expect(pc('KeyC', { ctrlKey: true })).toBe('copy');
    expect(pc('KeyA', { ctrlKey: true })).toBe('device');
    // Meta is not the primary modifier here.
    expect(pc('KeyV', { metaKey: true })).toBe('device');
  });

  it("keeps Ctrl+Shift combos the app's", () => {
    expect(pc('KeyF', { ctrlKey: true, shiftKey: true })).toBe('app');
  });

  it('never lets the focus walk reach the device', () => {
    expect(pc('ArrowDown', { ctrlKey: true, shiftKey: true })).toBe('app');
  });
});

describe('heldModifiers', () => {
  it('lists held modifiers as HID usages in a fixed order', () => {
    expect(
      heldModifiers(key('KeyA', { metaKey: true, altKey: true, shiftKey: true, ctrlKey: true })),
    ).toEqual([0xe0, 0xe1, 0xe2, 0xe3]);
    expect(heldModifiers(key('KeyA', { shiftKey: true }))).toEqual([0xe1]);
    expect(heldModifiers(key('KeyA'))).toEqual([]);
  });
});
