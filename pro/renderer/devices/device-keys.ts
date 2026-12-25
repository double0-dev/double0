/**
 * Keys in the device tab,
 * pure: `KeyboardEvent.code` (the physical key) to a USB HID keyboard usage
 * (page 0x07) - the same table for both platforms - and which keys stay the
 * app's.
 */

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const CODES: Record<string, number> = {};
for (let i = 0; i < 26; i++) CODES[`Key${LETTERS[i].toUpperCase()}`] = 0x04 + i;
for (let i = 1; i <= 9; i++) CODES[`Digit${i}`] = 0x1e + i - 1;
CODES.Digit0 = 0x27;
Object.assign(CODES, {
  Enter: 0x28,
  NumpadEnter: 0x58,
  Escape: 0x29,
  Backspace: 0x2a,
  Tab: 0x2b,
  Space: 0x2c,
  Minus: 0x2d,
  Equal: 0x2e,
  BracketLeft: 0x2f,
  BracketRight: 0x30,
  Backslash: 0x31,
  Semicolon: 0x33,
  Quote: 0x34,
  Backquote: 0x35,
  Comma: 0x36,
  Period: 0x37,
  Slash: 0x38,
  CapsLock: 0x39,
  F1: 0x3a,
  F2: 0x3b,
  F3: 0x3c,
  F4: 0x3d,
  F5: 0x3e,
  F6: 0x3f,
  F7: 0x40,
  F8: 0x41,
  F9: 0x42,
  F10: 0x43,
  F11: 0x44,
  F12: 0x45,
  Home: 0x4a,
  PageUp: 0x4b,
  Delete: 0x4c,
  End: 0x4d,
  PageDown: 0x4e,
  ArrowRight: 0x4f,
  ArrowLeft: 0x50,
  ArrowDown: 0x51,
  ArrowUp: 0x52,
  IntlBackslash: 0x64,
  ControlLeft: 0xe0,
  ShiftLeft: 0xe1,
  AltLeft: 0xe2,
  MetaLeft: 0xe3,
  ControlRight: 0xe4,
  ShiftRight: 0xe5,
  AltRight: 0xe6,
  MetaRight: 0xe7,
});

/** The HID usage of a physical key, or null for a key the device has no use for. */
export function hidUsage(code: string): number | null {
  return CODES[code] ?? null;
}

export type KeyLike = {
  code: string;
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
};

const MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'ShiftLeft',
  'ShiftRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
]);

/**
 * What a keydown in the device tab does: `paste` (the platform's paste key -
 * the host clipboard goes to the device), `copy` (the device clipboard comes
 * back after the device copies), `app` (the app's own shortcut: ⇧⌘Arrow walks
 * focus, other primary-modifier combos open the app's things) or `device`
 * (sent as HID). A primary-modifier combo reaches the device only for the text
 * editing keys a phone app understands: select all, undo, redo, cut, copy.
 */
export function deviceKeyAction(
  e: KeyLike,
  isMac: boolean,
): 'paste' | 'copy' | 'app' | 'device' | 'ignore' {
  // A modifier alone does nothing: it rides with the key it modifies (heldModifiers).
  if (MODIFIER_CODES.has(e.code)) return 'ignore';
  const primary = isMac ? e.metaKey : e.ctrlKey;
  if (primary && !e.altKey && e.code === 'KeyV') return 'paste';
  if (primary && e.shiftKey && e.code.startsWith('Arrow')) return 'app';
  if (primary) {
    if (!e.altKey && (e.code === 'KeyC' || e.code === 'KeyX')) return 'copy';
    if (!e.altKey && ['KeyA', 'KeyZ'].includes(e.code)) return 'device';
    return 'app';
  }
  // Off macOS, Ctrl+Shift combos are the app's (Ctrl+Shift+F, Ctrl+Shift+B…).
  if (!isMac && e.ctrlKey && e.shiftKey) return 'app';
  return hidUsage(e.code) === null ? 'app' : 'device';
}

/**
 * The modifiers held with a key, as HID usages: pressed before the key and
 * released after it, so a held key's auto-repeat and a capital letter both
 * reach the device as one combo each.
 */
export function heldModifiers(e: KeyLike): number[] {
  const out: number[] = [];
  if (e.ctrlKey) out.push(0xe0);
  if (e.shiftKey) out.push(0xe1);
  if (e.altKey) out.push(0xe2);
  if (e.metaKey) out.push(0xe3);
  return out;
}
