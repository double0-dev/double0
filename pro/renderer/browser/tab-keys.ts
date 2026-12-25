/** A key main handed back from a browser tab's page (`browser:key`). */
export type TabKey = {
  code: string;
  meta: boolean;
  control: boolean;
  shift: boolean;
  alt: boolean;
};

/**
 * The shortcuts a browser tab acts on itself; everything else is replayed to
 * the workspace. Dev tools are ⌥⌘I on macOS and Ctrl+Shift+I elsewhere -
 * Ctrl+Alt+I could never arrive off macOS, where main drops every Ctrl+Alt
 * press as AltGr typing a character (`isAppShortcut`, found 2026-10-29).
 */
export function browserTabKeyAction(
  k: TabKey,
  mac: boolean,
): 'reload' | 'address' | 'devtools' | null {
  const mod = mac ? k.meta : k.control;
  if (!mod) return null;
  if (!k.shift && k.code === 'KeyR') return 'reload';
  if (!k.shift && k.code === 'KeyL') return 'address';
  if (k.code === 'KeyI' && (mac ? k.alt && !k.shift : k.shift && !k.alt)) return 'devtools';
  return null;
}
